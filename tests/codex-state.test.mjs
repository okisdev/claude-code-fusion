import assert from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test as nodeTest } from "node:test";

import { getProcessIdentity, processIdentityMatches } from "../plugins/codex/scripts/lib/codex-exec.mjs";
import { processInspectionAvailable } from "./lib/companion-harness.mjs";
import { gitIsolation } from "./lib/git-fixture.mjs";

import {
  DEFAULT_JOB_HISTORY_MAX_BYTES,
  DEFAULT_JOB_HISTORY_MAX_RECORDS,
  DEFAULT_JOB_RECORD_MAX_RECORDS,
  DEFAULT_JOB_RECORD_RETENTION_DAYS,
  DEFAULT_LOCK_TIMEOUT_MS,
  TERMINAL_STATUSES,
  appendJobEvent,
  appendJobLog,
  briefPath,
  canonicalWorkspaceRoot,
  createJobRecord,
  findJobRecordById,
  finishJobRecordFile,
  generateJobId,
  jobEventsPath,
  jobFilePath,
  jobLogPath,
  latestJobRecordForThread,
  listAllJobRecords,
  listJobRecords,
  markJobCollectedFile,
  pruneJobState,
  readJobRecordFile,
  readLogTail,
  repositoryIdentity,
  repositoryKey,
  resolveDataDir,
  resolveJobHistoryLimits,
  resolveLockTimeoutMs,
  updateJobRecordFile,
  updateJobRecordFileWithCurrent,
  withThreadLock,
  withWorkspaceLock,
  workspaceSlug,
  writeBrief,
  writeJobRecordFile
} from "../plugins/codex/scripts/lib/state.mjs";

const processInspectionTests = new Set([
  "job ids contain 128 bits and records expose the canonical Codex fields",
  "model drift round-trips as optional job record metadata",
  "state artifacts are private and append-only ledgers retain bounded tails",
  "terminal records never regress or accept later enrichment",
  "terminal finalization preserves the first finished timestamp",
  "terminal finalization preserves acceptance provenance",
  "terminal collection is an atomic idempotent lifecycle transition",
  "a cancellation request wins a racing successful completion",
  "lock-scoped updates see the current record and keep session fields aligned",
  "multiple locked record writes probe the owner identity once",
  "workspace launch reservations serialize",
  "thread reservations use a data-root-wide lock",
  "three processes serialize on the same thread lock",
  "a held thread lock times out a second acquirer within the configured ceiling",
  "a lock owned by a dead process is reclaimed without an age heuristic",
  "concurrent reapers serialize after a lock owner is killed",
  "a dead reaper claim is succeeded without wedging stale lock recovery",
  "a live PID with a replaced process identity does not retain a lock",
  "an old holder cannot release a successor lock with a different token",
  "corrupt JSON records are quarantined without hiding healthy jobs",
  "global lookup rejects an id that is ambiguous across workspaces",
  "job history collection removes oldest records while preserving running jobs, the current resume head, and its predecessor",
  "job history collection enforces its managed byte quota and reports protected quota excess",
  "job history collection removes empty managed directories across many disposable workspaces",
  "artifact pruning preserves verdicts and briefs until the light record cap expires them",
  "light retention expires old records and zero days disables age expiry",
  "pruning waits for the record lock and rechecks background collection",
  "pruning rechecks a new resume head while holding the source record lock",
  "the data-root stamp skips a recent sweep until the record cap is over ten percent high",
  "orphan sweep removes aged managed artifacts and temp files while preserving unknown records"
]);

function test(name, callback) {
  return nodeTest(name, (t) => {
    if (processInspectionTests.has(name) && !processInspectionAvailable()) {
      t.skip("process inspection unavailable in this environment");
      return;
    }
    return callback(t);
  });
}

test.after = nodeTest.after.bind(nodeTest);

const stateModuleUrl = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url).href;

const processIdentityBin = fs.mkdtempSync(path.join(os.tmpdir(), "codex-state-identity-"));
fs.writeFileSync(
  path.join(processIdentityBin, "ps"),
  `#!/bin/sh
pid=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-p" ]; then
    pid="$2"
    shift 2
  else
    shift
  fi
done
printf "process-%s\\n" "$pid"
`
);
fs.writeFileSync(path.join(processIdentityBin, "sysctl"), '#!/bin/sh\nprintf "{ sec = 1, usec = 0 }\\n"\n');
fs.chmodSync(path.join(processIdentityBin, "ps"), 0o755);
fs.chmodSync(path.join(processIdentityBin, "sysctl"), 0o755);
test.after(() => fs.rmSync(processIdentityBin, { recursive: true, force: true }));

const serialLockChild = `
import fs from "node:fs";

const [stateUrl, dataDir, threadId, traceFile, name, holdMs] = process.argv.slice(1);
const { withThreadLock } = await import(stateUrl);
withThreadLock(dataDir, threadId, () => {
  const guardFile = \`\${traceFile}.guard\`;
  const descriptor = fs.openSync(guardFile, "wx", 0o600);
  try {
    fs.appendFileSync(traceFile, \`\${name}:enter\\n\`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(holdMs));
    fs.appendFileSync(traceFile, \`\${name}:exit\\n\`);
  } finally {
    fs.closeSync(descriptor);
    fs.rmSync(guardFile, { force: true });
  }
});
`;

const heldLockChild = `
import fs from "node:fs";

const [stateUrl, dataDir, threadId, readyFile, releaseFile] = process.argv.slice(1);
const { withThreadLock } = await import(stateUrl);
withThreadLock(dataDir, threadId, () => {
  fs.writeFileSync(readyFile, "ready\\n");
  const deadline = Date.now() + 20_000;
  while (!fs.existsSync(releaseFile)) {
    if (Date.now() > deadline) throw new Error("release timed out");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
});
`;

const lockTimeoutChild = `
import fs from "node:fs";
const [stateUrl, dataDir, threadId, readyFile] = process.argv.slice(1);
const { withThreadLock } = await import(stateUrl);
fs.writeFileSync(readyFile, "ready\\n");
const startedAt = Date.now();
try {
  withThreadLock(dataDir, threadId, () => null);
  process.stdout.write(JSON.stringify({ elapsedMs: Date.now() - startedAt, message: null }));
} catch (error) {
  process.stdout.write(JSON.stringify({ elapsedMs: Date.now() - startedAt, message: error.message }));
}
`;

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-state-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  const workDir = path.join(root, "work");
  fs.mkdirSync(dataDir);
  fs.mkdirSync(workDir);
  return { root, dataDir, workDir };
}

function mode(file) {
  return fs.statSync(file).mode & 0o777;
}

function threadLockDir(dataDir, threadId) {
  const key = createHash("sha256").update(threadId).digest("hex");
  return path.join(dataDir, "locks", "threads", `${key}.lock`);
}

function runLockChild(source, args, env = process.env) {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", source, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const completion = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode, signal) => resolve({ exitCode, signal, stdout, stderr }));
  });
  return { child, completion };
}

function identityChildEnv(extra = {}) {
  return { ...process.env, PATH: `${processIdentityBin}${path.delimiter}${process.env.PATH}`, ...extra };
}

async function waitForPath(file, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${file}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForCompletion(completion, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      completion,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Lock waiter exceeded ${timeoutMs}ms.`)), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function makeRecord(sandbox, fields = {}) {
  const id = fields.id ?? generateJobId();
  const briefFile = writeBrief(sandbox.dataDir, sandbox.workDir, id, "test brief");
  const record = createJobRecord({
    id,
    cwd: sandbox.workDir,
    briefFile,
    logFile: jobLogPath(sandbox.dataDir, sandbox.workDir, id),
    eventsFile: jobEventsPath(sandbox.dataDir, sandbox.workDir, id),
    mode: "consult",
    claudeSessionId: "session-one",
    pid: process.pid,
    request: { model: "gpt-test", effort: "high" },
    ...fields
  });
  const file = jobFilePath(sandbox.dataDir, sandbox.workDir, id);
  writeJobRecordFile(file, record);
  return { file, record: readJobRecordFile(file) };
}

test("thread source lookup can require an exact thread in one workspace", (t) => {
  const sandbox = makeSandbox(t);
  const threadId = "thread-source";
  const seed = (fields) => {
    const record = createJobRecord({ status: "done", ...fields });
    const file = jobFilePath(sandbox.dataDir, fields.cwd, record.id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(record));
    return record;
  };
  seed({ id: "1".repeat(32), cwd: sandbox.workDir, threadId, updatedAt: "2026-01-01T00:00:00.000Z" });
  const source = seed({ id: "2".repeat(32), cwd: sandbox.workDir, threadId, updatedAt: "2026-01-02T00:00:00.000Z" });
  seed({ id: "3".repeat(32), cwd: sandbox.workDir, threadId: "other-thread", request: { resumeThreadId: threadId }, updatedAt: "2026-01-03T00:00:00.000Z" });
  const sibling = path.join(sandbox.root, "sibling");
  fs.mkdirSync(sibling);
  seed({ id: "4".repeat(32), cwd: sibling, threadId, updatedAt: "2026-01-04T00:00:00.000Z" });
  assert.equal(latestJobRecordForThread(sandbox.dataDir, threadId, sandbox.workDir)?.id, source.id);
  assert.equal(latestJobRecordForThread(sandbox.dataDir, "missing-thread", sandbox.workDir), null);
});

test("job ids contain 128 bits and records expose the canonical Codex fields", (t) => {
  const sandbox = makeSandbox(t);
  const firstId = generateJobId();
  const secondId = generateJobId();
  assert.match(firstId, /^[a-f0-9]{32}$/);
  assert.notStrictEqual(firstId, secondId);

  const pidIdentity = { version: 1, platform: "test", startMarker: "owner" };
  const codexPidIdentity = { version: 1, platform: "test", startMarker: "codex" };
  const { record } = makeRecord(sandbox, { id: firstId, pidIdentity, codexPid: 123, codexPidIdentity, threadId: "thread-1", turnId: "turn-1", tokenUsage: { totalTokens: 10 } });
  assert.strictEqual(record.schemaVersion, 1);
  assert.strictEqual(record.engine, "codex");
  assert.strictEqual(record.status, "running");
  assert.strictEqual(record.delivery, "foreground");
  assert.strictEqual(record.deliveryCollectedAt, null);
  assert.strictEqual(record.acceptanceSource, null);
  assert.strictEqual(record.acceptanceRecordedAt, null);
  assert.strictEqual(record.semanticStatus, "unverified");
  assert.strictEqual(record.serviceTier, null);
  assert.strictEqual(record.resolvedModel, "gpt-test");
  assert.strictEqual(record.resolvedEffort, "high");
  assert.strictEqual(record.timeoutMs, null);
  assert.strictEqual(record.companionVersion, null);
  assert.strictEqual(record.fileChangeCount, null);
  assert.strictEqual(record.collectedAt, null);
  assert.strictEqual(Object.hasOwn(record, "sessionId"), false);
  assert.strictEqual(record.claudeSessionId, "session-one");
  assert.strictEqual(record.pid, process.pid);
  assert.deepStrictEqual(record.pidIdentity, pidIdentity);
  assert.strictEqual(record.codexPid, 123);
  assert.deepStrictEqual(record.codexPidIdentity, codexPidIdentity);
  assert.strictEqual(record.launchApprovedAt, null);
  assert.strictEqual(record.launchAbortRequestedAt, null);
  assert.strictEqual(record.threadId, "thread-1");
  assert.strictEqual(record.turnId, "turn-1");
  assert.deepStrictEqual(record.tokenUsage, { totalTokens: 10 });
  assert.deepStrictEqual(record.request, { model: "gpt-test", effort: "high" });
  assert.match(record.repositoryKey, /^[a-f0-9]{16}$/);
  assert.deepStrictEqual([...TERMINAL_STATUSES].sort(), ["cancelled", "done", "error"]);
});

test("model drift round-trips as optional job record metadata", (t) => {
  const sandbox = makeSandbox(t);
  const modelDrift = {
    headerModel: "gpt-header",
    headerEffort: "xhigh",
    resolvedModel: "gpt-resolved"
  };
  const { file, record } = makeRecord(sandbox, { modelDrift });
  assert.deepStrictEqual(record.modelDrift, modelDrift);
  assert.deepStrictEqual(readJobRecordFile(file).modelDrift, modelDrift);
  const { record: withoutDrift } = makeRecord(sandbox);
  assert.strictEqual(Object.hasOwn(withoutDrift, "modelDrift"), false);
});

test("the data directory override and all artifact paths are deterministic", (t) => {
  const sandbox = makeSandbox(t);
  const dataDir = resolveDataDir({ CODEX_COMPANION_DATA: path.join(sandbox.root, "override") });
  assert.strictEqual(dataDir, path.join(sandbox.root, "override"));
  const id = "artifact-id";
  assert.match(jobFilePath(dataDir, sandbox.workDir, id), /artifact-id\.json$/);
  assert.match(jobLogPath(dataDir, sandbox.workDir, id), /artifact-id\.log$/);
  assert.match(jobEventsPath(dataDir, sandbox.workDir, id), /artifact-id\.events\.jsonl$/);
  assert.match(briefPath(dataDir, sandbox.workDir, id), /artifact-id\.md$/);
  assert.throws(() => jobFilePath(dataDir, sandbox.workDir, "../escape"), /Job id is invalid/);
});

test("a relative CODEX_COMPANION_DATA override fails closed with an input error naming the variable", () => {
  assert.throws(
    () => resolveDataDir({ CODEX_COMPANION_DATA: "relative/data" }),
    (error) => {
      assert.strictEqual(error.failureKind, "input");
      assert.match(error.message, /CODEX_COMPANION_DATA/);
      assert.match(error.message, /absolute/);
      return true;
    }
  );
});

test("atomic brief writes recover when history collection removes the empty parent directory", (t) => {
  const sandbox = makeSandbox(t);
  const id = "brief-directory-race";
  const file = briefPath(sandbox.dataDir, sandbox.workDir, id);
  const dir = path.dirname(file);
  const originalOpenSync = fs.openSync;
  let removed = false;
  fs.openSync = function openSyncWithDirectoryRemoval(target, ...args) {
    if (!removed && typeof target === "string" && path.dirname(target) === dir && target.endsWith(".tmp")) {
      removed = true;
      fs.rmdirSync(dir);
    }
    return originalOpenSync.call(this, target, ...args);
  };
  t.after(() => {
    fs.openSync = originalOpenSync;
  });

  assert.strictEqual(writeBrief(sandbox.dataDir, sandbox.workDir, id, "race-safe brief"), file);
  assert.strictEqual(removed, true);
  assert.strictEqual(fs.readFileSync(file, "utf8"), "race-safe brief");
  assert.strictEqual(mode(file), 0o600);
});

test("workspace and repository identity use the Git root and common directory", (t) => {
  const sandbox = makeSandbox(t);
  const repository = path.join(sandbox.root, "repository");
  const nested = path.join(repository, "src", "nested");
  fs.mkdirSync(nested, { recursive: true });
  const initialized = spawnSync("git", ["init", "--quiet", repository], { encoding: "utf8", env: { ...process.env, ...gitIsolation(sandbox.root) } });
  assert.strictEqual(initialized.status, 0, initialized.stderr);

  const expectedRoot = fs.realpathSync(repository);
  const expectedCommonDir = fs.realpathSync(path.join(repository, ".git"));
  assert.strictEqual(canonicalWorkspaceRoot(nested), expectedRoot);
  assert.strictEqual(repositoryIdentity(nested), expectedCommonDir);
  assert.strictEqual(repositoryKey(nested), repositoryKey(repository));
  assert.strictEqual(workspaceSlug(nested), workspaceSlug(repository));
});

test("Git probes expire and failed probes see a repository created later", (t) => {
  const sandbox = makeSandbox(t);
  const bin = path.join(sandbox.root, "bin");
  const traceFile = path.join(sandbox.root, "git.log");
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CODEX_GIT_TRACE"\nexec "$CODEX_REAL_GIT" "$@"\n', { mode: 0o755 });
  const source = `
import { spawnSync } from "node:child_process";
const [stateUrl, cwd, realGit] = process.argv.slice(1);
const { canonicalWorkspaceRoot, repositoryIdentity } = await import(stateUrl);
const realNow = Date.now;
let now = realNow();
Date.now = () => now;
canonicalWorkspaceRoot(cwd);
canonicalWorkspaceRoot(cwd);
const init = spawnSync(realGit, ["init", "--quiet", cwd], { encoding: "utf8" });
if (init.status !== 0) throw new Error(init.stderr);
canonicalWorkspaceRoot(cwd);
canonicalWorkspaceRoot(cwd);
const identity = repositoryIdentity(cwd);
if (identity !== cwd + "/.git" || repositoryIdentity(cwd) !== identity) throw new Error("Repository identity did not update after git init.");
now += 3001;
canonicalWorkspaceRoot(cwd);
repositoryIdentity(cwd);
`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source, stateModuleUrl, sandbox.workDir, realGit], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, CODEX_GIT_TRACE: traceFile, CODEX_REAL_GIT: realGit }
  });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(fs.readFileSync(traceFile, "utf8").trim().split("\n").length, 6);
});

test("state artifacts are private and append-only ledgers retain bounded tails", (t) => {
  const sandbox = makeSandbox(t);
  const { file, record } = makeRecord(sandbox);
  appendJobLog(record.logFile, "first line");
  appendJobLog(record.logFile, "second line");
  appendJobEvent(record.eventsFile, { type: "thread.started", thread_id: "thread-1" });
  appendJobEvent(record.eventsFile, { type: "turn.completed" });

  assert.strictEqual(mode(path.dirname(file)), 0o700);
  assert.strictEqual(mode(file), 0o600);
  assert.strictEqual(mode(record.briefFile), 0o600);
  assert.strictEqual(mode(record.logFile), 0o600);
  assert.strictEqual(mode(record.eventsFile), 0o600);
  assert.strictEqual(readLogTail(record.logFile, 1), "second line");
  const events = fs.readFileSync(record.eventsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepStrictEqual(events.map((event) => event.type), ["thread.started", "turn.completed"]);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file)).filter((entry) => entry.endsWith(".tmp")), []);
});

test("terminal records never regress or accept later enrichment", (t) => {
  const sandbox = makeSandbox(t);
  const { file } = makeRecord(sandbox);
  const finished = finishJobRecordFile(file, {
    status: "done",
    resultText: "finished",
    threadId: "thread-final",
    turnId: "turn-final",
    tokenUsage: { totalTokens: 20 }
  });
  assert.strictEqual(finished.status, "done");
  assert.strictEqual(finished.pid, null);
  assert.strictEqual(finished.pidIdentity, null);
  assert.strictEqual(finished.codexPid, null);
  assert.strictEqual(finished.codexPidIdentity, null);
  assert.ok(finished.finishedAt);

  const updated = updateJobRecordFile(file, { status: "error", failureKind: "protocol", resultText: "late failure", pid: 999 });
  assert.deepStrictEqual(updated, finished);
  writeJobRecordFile(file, { ...finished, status: "cancelled", resultText: "late cancel" });
  assert.deepStrictEqual(readJobRecordFile(file), finished);
  assert.deepStrictEqual(finishJobRecordFile(file, { status: "error", failureKind: "error" }), finished);
});

test("terminal finalization preserves the first finished timestamp", (t) => {
  const sandbox = makeSandbox(t);
  const { file } = makeRecord(sandbox);
  const firstFinishedAt = "2026-07-19T07:50:39.000Z";
  const laterFinishedAt = "2026-07-19T08:11:28.000Z";
  const first = finishJobRecordFile(file, { finishedAt: firstFinishedAt, status: "done" });
  const second = updateJobRecordFileWithCurrent(file, () => ({ finishedAt: laterFinishedAt, status: "done" }), { allowTerminal: true });

  assert.equal(first.finishedAt, firstFinishedAt);
  assert.equal(second.finishedAt, firstFinishedAt);
});

test("terminal finalization preserves acceptance provenance", (t) => {
  const sandbox = makeSandbox(t);
  const acceptanceRecordedAt = "2026-07-19T07:50:39.000Z";
  const { file } = makeRecord(sandbox, { acceptanceRecordedAt, acceptanceSource: "collector" });
  const finished = finishJobRecordFile(file, { status: "done" });

  assert.equal(finished.acceptanceSource, "collector");
  assert.equal(finished.acceptanceRecordedAt, acceptanceRecordedAt);
});

test("terminal collection is an atomic idempotent lifecycle transition", (t) => {
  const sandbox = makeSandbox(t);
  const running = makeRecord(sandbox, { id: "running-collection" });
  assert.strictEqual(markJobCollectedFile(running.file, "2025-01-01T00:00:00.000Z").collectedAt, null);

  const terminal = makeRecord(sandbox, { id: "terminal-collection" });
  finishJobRecordFile(terminal.file, { status: "done", resultText: "finished" });
  const collected = markJobCollectedFile(terminal.file, "2025-01-01T00:00:00.000Z");
  assert.strictEqual(collected.collectedAt, "2025-01-01T00:00:00.000Z");
  assert.deepStrictEqual(markJobCollectedFile(terminal.file, "2025-01-02T00:00:00.000Z"), collected);

  const managed = makeRecord(sandbox, { background: true, delivery: "managed", id: "managed-collection" });
  finishJobRecordFile(managed.file, { status: "done", resultText: "finished" });
  const managedCollected = markJobCollectedFile(managed.file, "2025-01-01T00:00:00.000Z");
  assert.strictEqual(managedCollected.deliveryCollectedAt, "2025-01-01T00:00:00.000Z");
});

test("a cancellation request wins a racing successful completion", (t) => {
  const sandbox = makeSandbox(t);
  const { file } = makeRecord(sandbox);
  updateJobRecordFile(file, { cancelRequestedAt: new Date().toISOString(), phase: "cancelling" });
  const final = finishJobRecordFile(file, { status: "done", resultText: "late success" });
  assert.strictEqual(final.status, "cancelled");
  assert.strictEqual(final.failureKind, "cancelled");
  assert.strictEqual(final.cancelRequestedAt, null);
});

test("lock-scoped updates see the current record and keep session fields aligned", (t) => {
  const sandbox = makeSandbox(t);
  const { file } = makeRecord(sandbox);
  const updated = updateJobRecordFileWithCurrent(file, (current) => ({
    ...current,
    phase: "executing",
    codexPid: 456,
    threadId: "thread-current",
    claudeSessionId: "session-two"
  }));
  assert.strictEqual(updated.phase, "executing");
  assert.strictEqual(updated.codexPid, 456);
  assert.strictEqual(updated.threadId, "thread-current");
  assert.strictEqual(Object.hasOwn(updated, "sessionId"), false);
  assert.strictEqual(updated.claudeSessionId, "session-two");
});

test("multiple locked record writes probe the owner identity once", (t) => {
  if (!["darwin", "freebsd", "openbsd"].includes(process.platform)) {
    t.skip("ps-backed process identities are unavailable on this platform");
    return;
  }
  const sandbox = makeSandbox(t);
  const bin = path.join(sandbox.root, "bin");
  const traceFile = path.join(sandbox.root, "ps.log");
  const realPs = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim();
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "ps"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CODEX_PS_TRACE"\nexec "$CODEX_REAL_PS" "$@"\n', { mode: 0o755 });
  const source = `
const [stateUrl, dataDir, workDir] = process.argv.slice(1);
const { createJobRecord, jobFilePath, writeJobRecordFile, updateJobRecordFile } = await import(stateUrl);
const id = "1".repeat(32);
const file = jobFilePath(dataDir, workDir, id);
writeJobRecordFile(file, createJobRecord({ id, cwd: workDir }));
for (let index = 0; index < 3; index += 1) {
  updateJobRecordFile(file, { phase: \`phase-\${index}\` });
}
`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source, stateModuleUrl, sandbox.dataDir, sandbox.workDir], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, CODEX_PS_TRACE: traceFile, CODEX_REAL_PS: realPs }
  });
  assert.equal(result.status, 0, result.stderr);
  const calls = fs.readFileSync(traceFile, "utf8").trim().split("\n");
  assert.equal(calls.length, 2);
  assert.ok(calls.some((call) => call.includes("lstart=")));
  assert.ok(calls.some((call) => call.includes("command=")));
});

test("workspace launch reservations serialize", (t) => {
  const sandbox = makeSandbox(t);
  const result = withWorkspaceLock(sandbox.dataDir, sandbox.workDir, () => "reserved");
  assert.strictEqual(result, "reserved");
});

test("thread reservations use a data-root-wide lock", (t) => {
  const sandbox = makeSandbox(t);
  assert.strictEqual(withThreadLock(sandbox.dataDir, "thread-1", () => "reserved"), "reserved");
  assert.throws(() => withThreadLock(sandbox.dataDir, "../escape", () => null), /Thread id is invalid/);
});

test("three processes serialize on the same thread lock", async (t) => {
  const sandbox = makeSandbox(t);
  const traceFile = path.join(sandbox.root, "lock-trace.log");
  const children = ["one", "two", "three"].map((name) => runLockChild(serialLockChild, [stateModuleUrl, sandbox.dataDir, "shared-thread", traceFile, name, "100"]));
  t.after(() => {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  });

  const results = await Promise.all(children.map(({ completion }) => completion));
  for (const result of results) {
    assert.strictEqual(result.exitCode, 0, result.stderr);
  }
  const lines = fs.readFileSync(traceFile, "utf8").trim().split("\n");
  assert.strictEqual(lines.length, 6);
  const entrants = new Set();
  for (let index = 0; index < lines.length; index += 2) {
    const match = lines[index].match(/^(one|two|three):enter$/);
    assert.ok(match, lines.join("\n"));
    assert.strictEqual(lines[index + 1], `${match[1]}:exit`);
    entrants.add(match[1]);
  }
  assert.deepStrictEqual([...entrants].sort(), ["one", "three", "two"]);
  assert.strictEqual(fs.existsSync(`${traceFile}.guard`), false);
});

test("a lock whose dead owner is not yet reaped is reclaimed on Linux", (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux only: a zombie keeps answering signal 0 while its identity reads as gone.");
    return;
  }
  const sandbox = makeSandbox(t);
  const record = createJobRecord({ id: "zombie-owner", cwd: sandbox.workDir, status: "running" });
  const file = jobFilePath(sandbox.dataDir, sandbox.workDir, record.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJobRecordFile(file, record);
  const lockedFile = path.join(sandbox.root, "zombie-owner-locked");
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    const state = await import(${JSON.stringify(stateModuleUrl)});
    state.updateJobRecordFileWithCurrent(${JSON.stringify(file)}, () => {
      fs.writeFileSync(${JSON.stringify(lockedFile)}, "locked");
      process.exit(0);
    });
  `], { stdio: "ignore" });
  const zombie = () => {
    try {
      const stat = fs.readFileSync(`/proc/${child.pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
    } catch {
      return false;
    }
  };
  const deadline = Date.now() + 15000;
  while (!(fs.existsSync(lockedFile) && zombie()) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  assert.ok(fs.existsSync(lockedFile) && zombie(), "Expected the lock owner to exit holding the lock and stay unreaped.");
  const previous = process.env.CODEX_COMPANION_LOCK_TIMEOUT_MS;
  process.env.CODEX_COMPANION_LOCK_TIMEOUT_MS = "3000";
  try {
    const updated = updateJobRecordFileWithCurrent(file, () => ({ phase: "reclaimed" }));
    assert.strictEqual(updated.phase, "reclaimed");
  } finally {
    if (previous === undefined) {
      delete process.env.CODEX_COMPANION_LOCK_TIMEOUT_MS;
    } else {
      process.env.CODEX_COMPANION_LOCK_TIMEOUT_MS = previous;
    }
  }
});

test("a held thread lock times out a second acquirer within the configured ceiling", async (t) => {
  const sandbox = makeSandbox(t);
  const threadId = "contended-thread";
  const readyFile = path.join(sandbox.root, "contention-ready");
  const releaseFile = path.join(sandbox.root, "contention-release");
  const waiterReadyFile = path.join(sandbox.root, "contention-waiter-ready");
  const timeoutMs = 150;
  const holder = runLockChild(heldLockChild, [stateModuleUrl, sandbox.dataDir, threadId, readyFile, releaseFile], identityChildEnv());
  t.after(() => {
    if (holder.child.exitCode === null && holder.child.signalCode === null) {
      holder.child.kill("SIGKILL");
    }
  });

  await waitForPath(readyFile);
  const waiter = runLockChild(lockTimeoutChild, [stateModuleUrl, sandbox.dataDir, threadId, waiterReadyFile], identityChildEnv({
    CODEX_COMPANION_LOCK_TIMEOUT_MS: String(timeoutMs)
  }));
  await waitForPath(waiterReadyFile);
  const result = await waitForCompletion(waiter.completion, timeoutMs + 500);
  assert.strictEqual(result.exitCode, 0, result.stderr);
  const outcome = JSON.parse(result.stdout);
  assert.match(outcome.message, /Timed out waiting for the job record lock at/);
  assert.match(outcome.message, new RegExp(`Held by pid ${holder.child.pid} \\(alive\\) for \\d+(\\.\\d)?s: \\S`));
  assert.ok(outcome.elapsedMs >= timeoutMs, `Expected the waiter to wait for at least ${timeoutMs}ms, took ${outcome.elapsedMs}ms.`);
  assert.ok(outcome.elapsedMs <= timeoutMs + 500, `Expected the waiter to finish near ${timeoutMs}ms, took ${outcome.elapsedMs}ms.`);

  fs.writeFileSync(releaseFile, "release\n");
  const holderResult = await holder.completion;
  assert.strictEqual(holderResult.exitCode, 0, holderResult.stderr);
});

test("a lock owned by a dead process is reclaimed without an age heuristic", async (t) => {
  const sandbox = makeSandbox(t);
  const threadId = "abandoned-thread";
  const readyFile = path.join(sandbox.root, "holder-ready");
  const releaseFile = path.join(sandbox.root, "holder-release");
  const holder = runLockChild(heldLockChild, [stateModuleUrl, sandbox.dataDir, threadId, readyFile, releaseFile]);
  t.after(() => {
    if (holder.child.exitCode === null && holder.child.signalCode === null) {
      holder.child.kill("SIGKILL");
    }
  });

  await waitForPath(readyFile);
  const lockDir = threadLockDir(sandbox.dataDir, threadId);
  const owner = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8"));
  assert.match(owner.token, /^[a-f0-9]{32}$/);
  assert.strictEqual(owner.ownerPid, holder.child.pid);
  assert.strictEqual(processIdentityMatches(owner.ownerPid, owner.ownerIdentity), true);

  holder.child.kill("SIGKILL");
  const holderResult = await holder.completion;
  assert.strictEqual(holderResult.signal, "SIGKILL", holderResult.stderr);
  assert.strictEqual(withThreadLock(sandbox.dataDir, threadId, () => "recovered"), "recovered");
  assert.strictEqual(fs.existsSync(lockDir), false);
});

test("stale orphan lock owner directories are scavenged while live owners remain", (t) => {
  const sandbox = makeSandbox(t);
  const threadId = "orphan-owner-thread";
  const lockDir = threadLockDir(sandbox.dataDir, threadId);
  const source = `
import fs from "node:fs";
import path from "node:path";
const [stateUrl, identityUrl, dataDir, threadId, lockDir] = process.argv.slice(1);
const { withThreadLock } = await import(stateUrl);
const { getProcessIdentity } = await import(identityUrl);
const identity = getProcessIdentity(process.pid);
if (!identity) throw new Error("owner identity unavailable");
fs.mkdirSync(path.dirname(lockDir), { recursive: true });
function ownerDir(token, replaced, ageMs) {
  const dir = lockDir + ".owner." + token;
  const ownerIdentity = replaced ? { ...identity, commandHash: "0".repeat(64) } : identity;
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ version: 1, token, ownerPid: process.pid, ownerIdentity }) + "\\n");
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(dir, at, at);
  return dir;
}
const stale = ownerDir("a".repeat(32), true, 60000);
const live = ownerDir("b".repeat(32), false, 60000);
const young = ownerDir("c".repeat(32), true, 1000);
const value = withThreadLock(dataDir, threadId, () => "acquired");
process.stdout.write(JSON.stringify({ value, stale: fs.existsSync(stale), live: fs.existsSync(live), young: fs.existsSync(young) }));
`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source, stateModuleUrl, new URL("../plugins/codex/scripts/lib/codex-exec.mjs", import.meta.url).href, sandbox.dataDir, threadId, lockDir], {
    encoding: "utf8",
    env: identityChildEnv()
  });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout), { value: "acquired", stale: false, live: true, young: true });
});

test("concurrent reapers serialize after a lock owner is killed", async (t) => {
  const sandbox = makeSandbox(t);
  const threadId = "concurrent-reapers-thread";
  const readyFile = path.join(sandbox.root, "reaper-holder-ready");
  const releaseFile = path.join(sandbox.root, "reaper-holder-release");
  const holder = runLockChild(heldLockChild, [stateModuleUrl, sandbox.dataDir, threadId, readyFile, releaseFile], identityChildEnv());
  t.after(() => {
    if (holder.child.exitCode === null && holder.child.signalCode === null) {
      holder.child.kill("SIGKILL");
    }
  });
  await waitForPath(readyFile);
  const lockDir = threadLockDir(sandbox.dataDir, threadId);
  const owner = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8"));
  holder.child.kill("SIGKILL");
  const holderResult = await holder.completion;
  assert.strictEqual(holderResult.signal, "SIGKILL", holderResult.stderr);
  assert.strictEqual(processIdentityMatches(owner.ownerPid, owner.ownerIdentity), false);

  const traceFile = path.join(sandbox.root, "reaper-trace.log");
  const children = ["one", "two", "three", "four", "five", "six"].map((name) => runLockChild(serialLockChild, [stateModuleUrl, sandbox.dataDir, threadId, traceFile, name, "10"], identityChildEnv()));
  t.after(() => {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  });
  const results = await Promise.all(children.map(({ completion }) => completion));
  for (const result of results) {
    assert.strictEqual(result.exitCode, 0, result.stderr);
  }
  const lines = fs.readFileSync(traceFile, "utf8").trim().split("\n");
  assert.strictEqual(lines.length, 12);
  for (let index = 0; index < lines.length; index += 2) {
    assert.match(lines[index], /^(one|two|three|four|five|six):enter$/);
    assert.strictEqual(lines[index + 1], `${lines[index].split(":")[0]}:exit`);
  }
  assert.strictEqual(fs.existsSync(lockDir), false);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(lockDir)).filter((name) => name.startsWith(path.basename(lockDir) + ".owner.")), []);
});

test("a disappearing reaper claim staging directory is a lost race", (t) => {
  const sandbox = makeSandbox(t);
  const source = `
import fs from "node:fs";
import path from "node:path";
const [stateUrl, identityUrl, dataDir, threadId, lockDir] = process.argv.slice(1);
const { withThreadLock } = await import(stateUrl);
const { getProcessIdentity } = await import(identityUrl);
const token = "a".repeat(32);
const ownerDir = lockDir + ".owner." + token;
fs.mkdirSync(ownerDir, { recursive: true });
const ownerIdentity = { ...getProcessIdentity(process.pid), commandHash: "0".repeat(64) };
fs.writeFileSync(path.join(ownerDir, "owner.json"), JSON.stringify({ version: 1, token, ownerPid: process.pid, ownerIdentity }) + "\\n");
fs.symlinkSync(path.basename(ownerDir), lockDir, "dir");
const originalOpenSync = fs.openSync;
const originalRenameSync = fs.renameSync;
let removedAtOpen = false;
let removedAtRename = false;
fs.openSync = function openWithoutStaging(target, ...args) {
  if (!removedAtOpen && typeof target === "string" && target.includes(".reap.owner.") && target.endsWith(".tmp")) {
    removedAtOpen = true;
    fs.rmSync(path.dirname(target), { recursive: true, force: true });
  }
  return originalOpenSync.call(this, target, ...args);
};
fs.renameSync = function renameWithoutStaging(source, destination) {
  if (!removedAtRename && destination.includes(".reap.owner.") && destination.endsWith("/owner.json")) {
    removedAtRename = true;
    fs.rmSync(path.dirname(destination), { recursive: true, force: true });
  }
  return originalRenameSync.call(this, source, destination);
};
const value = withThreadLock(dataDir, threadId, () => "recovered");
process.stdout.write(JSON.stringify({ removedAtOpen, removedAtRename, value, lockExists: fs.existsSync(lockDir) }));
`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source, stateModuleUrl, new URL("../plugins/codex/scripts/lib/codex-exec.mjs", import.meta.url).href, sandbox.dataDir, "disappearing-claim-thread", threadLockDir(sandbox.dataDir, "disappearing-claim-thread")], {
    encoding: "utf8",
    env: identityChildEnv()
  });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout), { removedAtOpen: true, removedAtRename: true, value: "recovered", lockExists: false });
});

test("reaper claim publication races retry without crashing", (t) => {
  const sandbox = makeSandbox(t);
  const source = `
import fs from "node:fs";
import path from "node:path";
const [stateUrl, identityUrl, dataDir, lockDirsJson] = process.argv.slice(1);
const { withThreadLock } = await import(stateUrl);
const { getProcessIdentity } = await import(identityUrl);
const lockDirs = JSON.parse(lockDirsJson);
const codes = ["ENOENT", "EINVAL", "ENOTDIR", "ENOTEMPTY"];
for (let index = 0; index < codes.length; index += 1) {
  const lockDir = lockDirs[index];
  const token = "a".repeat(32);
  const ownerDir = lockDir + ".owner." + token;
  fs.mkdirSync(ownerDir, { recursive: true });
  const ownerIdentity = { ...getProcessIdentity(process.pid), commandHash: "0".repeat(64) };
  fs.writeFileSync(path.join(ownerDir, "owner.json"), JSON.stringify({ version: 1, token, ownerPid: process.pid, ownerIdentity }) + "\\n");
  fs.symlinkSync(path.basename(ownerDir), lockDir, "dir");
  const originalSymlinkSync = fs.symlinkSync;
  let injected = false;
  fs.symlinkSync = function publishWithRace(target, linkPath, ...args) {
    if (!injected && linkPath.includes(".reap")) {
      injected = true;
      const error = new Error("claim publication lost");
      error.code = codes[index];
      throw error;
    }
    return originalSymlinkSync.call(this, target, linkPath, ...args);
  };
  const value = withThreadLock(dataDir, "claim-publication-" + index, () => "recovered");
  fs.symlinkSync = originalSymlinkSync;
  if (!injected || value !== "recovered" || fs.existsSync(lockDir)) throw new Error(codes[index] + " was not recovered");
}
process.stdout.write(JSON.stringify(codes));
`;
  const lockDirs = Array.from({ length: 4 }, (_, index) => threadLockDir(sandbox.dataDir, `claim-publication-${index}`));
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source, stateModuleUrl, new URL("../plugins/codex/scripts/lib/codex-exec.mjs", import.meta.url).href, sandbox.dataDir, JSON.stringify(lockDirs)], {
    encoding: "utf8",
    env: identityChildEnv()
  });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout), ["ENOENT", "EINVAL", "ENOTDIR", "ENOTEMPTY"]);
});

test("a dead reaper claim is succeeded without wedging stale lock recovery", async (t) => {
  const sandbox = makeSandbox(t);
  const threadId = "dead-reaper-thread";
  const readyFile = path.join(sandbox.root, "dead-reaper-holder-ready");
  const releaseFile = path.join(sandbox.root, "dead-reaper-holder-release");
  const holder = runLockChild(heldLockChild, [stateModuleUrl, sandbox.dataDir, threadId, readyFile, releaseFile]);
  t.after(() => {
    if (holder.child.exitCode === null && holder.child.signalCode === null) {
      holder.child.kill("SIGKILL");
    }
  });

  await waitForPath(readyFile);
  const lockDir = threadLockDir(sandbox.dataDir, threadId);
  const owner = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8"));
  const ownerDir = path.resolve(path.dirname(lockDir), fs.readlinkSync(lockDir));
  holder.child.kill("SIGKILL");
  const holderResult = await holder.completion;
  assert.strictEqual(holderResult.signal, "SIGKILL", holderResult.stderr);

  const claimSlot = `${ownerDir}.reap`;
  const claimToken = "c".repeat(32);
  const claimOwnerDir = `${claimSlot}.owner.${claimToken}`;
  fs.mkdirSync(claimOwnerDir, { mode: 0o700 });
  fs.writeFileSync(path.join(claimOwnerDir, "owner.json"), `${JSON.stringify({ version: 1, token: claimToken, ownerPid: owner.ownerPid, ownerIdentity: owner.ownerIdentity })}\n`, { mode: 0o600 });
  fs.symlinkSync(path.basename(claimOwnerDir), claimSlot, "dir");

  assert.strictEqual(withThreadLock(sandbox.dataDir, threadId, () => "recovered"), "recovered");
  assert.strictEqual(fs.existsSync(lockDir), false);
  assert.strictEqual(fs.existsSync(ownerDir), false);
  assert.strictEqual(fs.existsSync(claimSlot), false);
  assert.strictEqual(fs.existsSync(claimOwnerDir), false);
});

test("a live PID with a replaced process identity does not retain a lock", (t) => {
  const sandbox = makeSandbox(t);
  const threadId = "replaced-owner-thread";
  const lockDir = threadLockDir(sandbox.dataDir, threadId);
  const token = "a".repeat(32);
  const ownerDir = `${lockDir}.owner.${token}`;
  const ownerIdentity = getProcessIdentity(process.pid);
  const replacedIdentity = { ...ownerIdentity, commandHash: "0".repeat(64) };
  fs.mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(ownerDir, "owner.json"), `${JSON.stringify({ version: 1, token, ownerPid: process.pid, ownerIdentity: replacedIdentity })}\n`, { mode: 0o600 });
  fs.symlinkSync(path.basename(ownerDir), lockDir, "dir");

  assert.strictEqual(processIdentityMatches(process.pid, replacedIdentity), false);
  assert.strictEqual(withThreadLock(sandbox.dataDir, threadId, () => "recovered"), "recovered");
  assert.strictEqual(fs.existsSync(lockDir), false);
  assert.strictEqual(fs.existsSync(ownerDir), false);
});

test("an old holder cannot release a successor lock with a different token", async (t) => {
  const sandbox = makeSandbox(t);
  const threadId = "successor-thread";
  const readyFile = path.join(sandbox.root, "old-holder-ready");
  const releaseFile = path.join(sandbox.root, "old-holder-release");
  const holder = runLockChild(heldLockChild, [stateModuleUrl, sandbox.dataDir, threadId, readyFile, releaseFile]);
  t.after(() => {
    if (holder.child.exitCode === null && holder.child.signalCode === null) {
      holder.child.kill("SIGKILL");
    }
  });

  await waitForPath(readyFile);
  const lockDir = threadLockDir(sandbox.dataDir, threadId);
  fs.rmSync(lockDir, { recursive: true, force: true });
  fs.mkdirSync(lockDir, { mode: 0o700 });
  const successor = {
    version: 1,
    token: "b".repeat(32),
    ownerPid: process.pid,
    ownerIdentity: getProcessIdentity(process.pid)
  };
  fs.writeFileSync(path.join(lockDir, "owner.json"), `${JSON.stringify(successor)}\n`, { mode: 0o600 });
  fs.writeFileSync(releaseFile, "release\n");

  const holderResult = await holder.completion;
  assert.strictEqual(holderResult.exitCode, 0, holderResult.stderr);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8")), successor);
  fs.rmSync(lockDir, { recursive: true, force: true });
});

test("corrupt JSON records are quarantined without hiding healthy jobs", (t) => {
  const sandbox = makeSandbox(t);
  const healthy = makeRecord(sandbox, { id: "healthy-job" });
  const corruptFile = jobFilePath(sandbox.dataDir, sandbox.workDir, "corrupt-job");
  fs.writeFileSync(corruptFile, "{not-json\n", { mode: 0o600 });

  assert.strictEqual(readJobRecordFile(corruptFile), null);
  assert.strictEqual(fs.existsSync(corruptFile), false);
  const quarantined = fs.readdirSync(path.dirname(corruptFile)).filter((entry) => entry.startsWith("corrupt-job.json.corrupt."));
  assert.strictEqual(quarantined.length, 1);
  assert.deepStrictEqual(listJobRecords(sandbox.dataDir, sandbox.workDir).map((record) => record.id), [healthy.record.id]);
});

test("structurally invalid records are preserved for forward compatibility and filename identity is enforced", (t) => {
  const sandbox = makeSandbox(t);
  const invalidFile = jobFilePath(sandbox.dataDir, sandbox.workDir, "invalid-job");
  fs.mkdirSync(path.dirname(invalidFile), { recursive: true });
  fs.writeFileSync(invalidFile, `${JSON.stringify({ id: "invalid-job", status: "mystery" })}\n`, { mode: 0o600 });
  assert.strictEqual(readJobRecordFile(invalidFile), null);
  assert.strictEqual(fs.existsSync(invalidFile), true);

  const mismatchedFile = jobFilePath(sandbox.dataDir, sandbox.workDir, "expected-job");
  const mismatched = createJobRecord({ cwd: sandbox.workDir, id: "different-job" });
  fs.writeFileSync(mismatchedFile, `${JSON.stringify(mismatched)}\n`, { mode: 0o600 });
  assert.deepStrictEqual(listJobRecords(sandbox.dataDir, sandbox.workDir), []);
});

test("semantic failure kinds accept current policy and oversized records and reject unknown values", (t) => {
  const sandbox = makeSandbox(t);
  const policy = createJobRecord({ cwd: sandbox.workDir, id: "policy", semanticFailureKind: "policy" });
  assert.equal(policy.semanticFailureKind, "policy");
  const oversized = createJobRecord({ cwd: sandbox.workDir, id: "oversized", semanticFailureKind: "oversized" });
  assert.equal(oversized.semanticFailureKind, "oversized");

  const invalidFile = jobFilePath(sandbox.dataDir, sandbox.workDir, "invalid-semantic-failure-kind");
  fs.mkdirSync(path.dirname(invalidFile), { recursive: true });
  const invalid = { ...createJobRecord({ cwd: sandbox.workDir, id: "invalid-semantic-failure-kind" }), semanticFailureKind: "arbitrary" };
  fs.writeFileSync(invalidFile, `${JSON.stringify(invalid)}\n`, { mode: 0o600 });
  assert.equal(readJobRecordFile(invalidFile), null);
});

test("records missing current fields or carrying retired fields migrate on read", (t) => {
  const sandbox = makeSandbox(t);
  const file = jobFilePath(sandbox.dataDir, sandbox.workDir, "legacy-file-change-count");
  const record = createJobRecord({ cwd: sandbox.workDir, id: "legacy-file-change-count" });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  delete record.fileChangeCount;
  fs.writeFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  assert.equal(readJobRecordFile(file).fileChangeCount, null);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file, "utf8")), "fileChangeCount"), true);
  const oldSession = { ...createJobRecord({ cwd: sandbox.workDir, id: "old-session" }), sessionId: "legacy" };
  delete oldSession.claudeSessionId;
  const oldSessionFile = jobFilePath(sandbox.dataDir, sandbox.workDir, oldSession.id);
  fs.writeFileSync(oldSessionFile, `${JSON.stringify(oldSession)}\n`, { mode: 0o600 });
  assert.equal(readJobRecordFile(oldSessionFile).claudeSessionId, "legacy");
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(oldSessionFile, "utf8")), "sessionId"), false);
  const oldTier = { ...createJobRecord({ cwd: sandbox.workDir, id: "old-tier" }), appliedServiceTier: "priority" };
  const oldTierFile = jobFilePath(sandbox.dataDir, sandbox.workDir, oldTier.id);
  fs.writeFileSync(oldTierFile, `${JSON.stringify(oldTier)}\n`, { mode: 0o600 });
  assert.equal(Object.hasOwn(readJobRecordFile(oldTierFile), "appliedServiceTier"), false);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(oldTierFile, "utf8")), "appliedServiceTier"), false);
});

test("global lookup rejects an id that is ambiguous across workspaces", (t) => {
  const sandbox = makeSandbox(t);
  const otherWorkDir = path.join(sandbox.root, "other-work");
  fs.mkdirSync(otherWorkDir);
  const id = "shared-job-id";
  makeRecord(sandbox, { id });
  const otherSandbox = { ...sandbox, workDir: otherWorkDir };
  makeRecord(otherSandbox, { id });

  assert.strictEqual(listAllJobRecords(sandbox.dataDir).length, 2);
  assert.throws(() => findJobRecordById(sandbox.dataDir, id), /Job id shared-job-id is ambiguous across workspaces/);
  assert.strictEqual(listJobRecords(sandbox.dataDir, sandbox.workDir)[0].id, id);
  assert.strictEqual(listJobRecords(sandbox.dataDir, otherWorkDir)[0].id, id);
});

test("job history limits have bounded defaults and accept explicit quotas", () => {
  assert.deepStrictEqual(resolveJobHistoryLimits({}), {
    maxBytes: DEFAULT_JOB_HISTORY_MAX_BYTES,
    maxRecords: DEFAULT_JOB_HISTORY_MAX_RECORDS,
    recordMaxRecords: DEFAULT_JOB_RECORD_MAX_RECORDS,
    recordRetentionDays: DEFAULT_JOB_RECORD_RETENTION_DAYS
  });
  assert.deepStrictEqual(resolveJobHistoryLimits({ CODEX_COMPANION_HISTORY_MAX_BYTES: "4096", CODEX_COMPANION_HISTORY_MAX_RECORDS: "7", CODEX_COMPANION_RECORD_MAX_RECORDS: "80", CODEX_COMPANION_RECORD_RETENTION_DAYS: "0" }), {
    maxBytes: 4096,
    maxRecords: 7,
    recordMaxRecords: 80,
    recordRetentionDays: 0
  });
  assert.deepStrictEqual(resolveJobHistoryLimits({ CODEX_COMPANION_HISTORY_MAX_BYTES: "invalid", CODEX_COMPANION_HISTORY_MAX_RECORDS: "-1" }), {
    maxBytes: DEFAULT_JOB_HISTORY_MAX_BYTES,
    maxRecords: DEFAULT_JOB_HISTORY_MAX_RECORDS,
    recordMaxRecords: DEFAULT_JOB_RECORD_MAX_RECORDS,
    recordRetentionDays: DEFAULT_JOB_RECORD_RETENTION_DAYS
  });
});

test("CODEX_COMPANION_LOCK_TIMEOUT_MS overrides the default lock timeout", () => {
  assert.strictEqual(resolveLockTimeoutMs({ CODEX_COMPANION_LOCK_TIMEOUT_MS: "1" }), 1);
  assert.strictEqual(resolveLockTimeoutMs({ CODEX_COMPANION_LOCK_TIMEOUT_MS: "7500" }), 7500);
});

test("an invalid CODEX_COMPANION_LOCK_TIMEOUT_MS falls back to the default", () => {
  assert.strictEqual(resolveLockTimeoutMs({}), DEFAULT_LOCK_TIMEOUT_MS);
  assert.strictEqual(resolveLockTimeoutMs({ CODEX_COMPANION_LOCK_TIMEOUT_MS: "invalid" }), DEFAULT_LOCK_TIMEOUT_MS);
  assert.strictEqual(resolveLockTimeoutMs({ CODEX_COMPANION_LOCK_TIMEOUT_MS: "0" }), DEFAULT_LOCK_TIMEOUT_MS);
  assert.strictEqual(resolveLockTimeoutMs({ CODEX_COMPANION_LOCK_TIMEOUT_MS: "-5" }), DEFAULT_LOCK_TIMEOUT_MS);
  assert.strictEqual(resolveLockTimeoutMs({ CODEX_COMPANION_LOCK_TIMEOUT_MS: "1.5" }), DEFAULT_LOCK_TIMEOUT_MS);
});

test("job history collection removes oldest records while preserving running jobs, the current resume head, and its predecessor", (t) => {
  const sandbox = makeSandbox(t);
  const oldIds = [];
  for (let index = 0; index < 8; index += 1) {
    const id = `old-job-${String(index).padStart(2, "0")}`;
    oldIds.push(id);
    const createdAt = new Date(Date.UTC(2024, 0, index + 1)).toISOString();
    makeRecord(sandbox, { createdAt, finishedAt: createdAt, id, pid: null, status: "done", threadId: `old-thread-${index}` });
  }
  const source = makeRecord(sandbox, {
    createdAt: "2025-01-01T00:00:00.000Z",
    finishedAt: "2025-01-01T00:00:00.000Z",
    id: "resume-source",
    pid: null,
    request: { effort: "high" },
    claudeSessionId: "current-session",
    status: "done",
    threadId: "current-thread"
  });
  const head = makeRecord(sandbox, {
    createdAt: "2025-01-02T00:00:00.000Z",
    finishedAt: "2025-01-02T00:00:00.000Z",
    id: "resume-head",
    pid: null,
    request: { resumeSourceJobId: source.record.id, resumeThreadId: "current-thread" },
    claudeSessionId: "current-session",
    status: "done",
    threadId: "current-thread"
  });
  const running = makeRecord(sandbox, { createdAt: "2023-01-01T00:00:00.000Z", id: "running-job", claudeSessionId: "other-session", status: "running" });
  const jobs = path.dirname(running.file);
  const unsafeRecord = path.join(jobs, "future-job.json");
  const unknownFile = path.join(jobs, "manual-state.bin");
  fs.writeFileSync(unsafeRecord, `${JSON.stringify({ engine: "codex", id: "future-job", schemaVersion: 2, status: "done" })}\n`, { mode: 0o600 });
  fs.writeFileSync(unknownFile, "keep\n", { mode: 0o600 });

  const result = pruneJobState(sandbox.dataDir, { claudeSessionId: "current-session", maxBytes: 1024 * 1024, maxRecords: 3, recordMaxRecords: 3, recordRetentionDays: 0 });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.quotaSatisfied, true);
  assert.strictEqual(result.deletedRecords, oldIds.length);
  assert.strictEqual(result.afterRecords, 3);
  assert.strictEqual(result.unrecognizedRecords, 1);
  assert.strictEqual(fs.existsSync(source.file), true);
  assert.strictEqual(fs.existsSync(head.file), true);
  assert.strictEqual(fs.existsSync(running.file), true);
  assert.strictEqual(fs.existsSync(unsafeRecord), true);
  assert.strictEqual(fs.existsSync(unknownFile), true);
  for (const id of oldIds) {
    assert.strictEqual(fs.existsSync(jobFilePath(sandbox.dataDir, sandbox.workDir, id)), false);
    assert.strictEqual(fs.existsSync(briefPath(sandbox.dataDir, sandbox.workDir, id)), false);
  }
});

test("job history collection enforces its managed byte quota and reports protected quota excess", (t) => {
  const sandbox = makeSandbox(t);
  const oldRecords = [];
  for (let index = 0; index < 3; index += 1) {
    const createdAt = new Date(Date.UTC(2024, 0, index + 1)).toISOString();
    const entry = makeRecord(sandbox, { createdAt, finishedAt: createdAt, id: `large-old-${index}`, pid: null, claudeSessionId: "old-session", status: "done", threadId: `large-thread-${index}` });
    fs.writeFileSync(entry.record.logFile, "x".repeat(32 * 1024), { mode: 0o600 });
    oldRecords.push(entry);
  }
  const retained = makeRecord(sandbox, {
    createdAt: "2025-01-01T00:00:00.000Z",
    finishedAt: "2025-01-01T00:00:00.000Z",
    id: "large-current",
    pid: null,
    claudeSessionId: "current-session",
    status: "done",
    threadId: "large-current-thread"
  });
  fs.writeFileSync(retained.record.logFile, "y".repeat(32 * 1024), { mode: 0o600 });

  const bounded = pruneJobState(sandbox.dataDir, { claudeSessionId: "current-session", maxBytes: 48 * 1024, maxRecords: 100, recordRetentionDays: 0 });
  assert.strictEqual(bounded.ok, true);
  assert.strictEqual(bounded.quotaSatisfied, true);
  assert.ok(bounded.afterBytes <= 48 * 1024);
  assert.strictEqual(fs.existsSync(retained.file), true);
  assert.ok(oldRecords.every((entry) => fs.existsSync(entry.file)));
  assert.ok(oldRecords.filter((entry) => readJobRecordFile(entry.file).artifactsPruned).length >= 2);

  const protectedRunning = makeRecord(sandbox, { id: "oversized-running", claudeSessionId: "current-session", status: "running" });
  fs.writeFileSync(protectedRunning.record.logFile, "z".repeat(64 * 1024), { mode: 0o600 });
  const exceeded = pruneJobState(sandbox.dataDir, { claudeSessionId: "current-session", maxBytes: 1, maxRecords: 0, recordRetentionDays: 0 });
  assert.strictEqual(exceeded.ok, true);
  assert.strictEqual(exceeded.quotaSatisfied, false);
  assert.strictEqual(fs.existsSync(protectedRunning.file), true);
});

test("job history collection removes empty managed directories across many disposable workspaces", (t) => {
  const sandbox = makeSandbox(t);
  for (let index = 0; index < 20; index += 1) {
    const workDir = path.join(sandbox.root, `disposable-workspace-${index}`);
    fs.mkdirSync(workDir);
    const createdAt = new Date(Date.UTC(2024, 0, index + 1)).toISOString();
    makeRecord({ ...sandbox, workDir }, { createdAt, finishedAt: createdAt, id: `disposable-job-${index}`, pid: null, claudeSessionId: "expired-session", status: "done", threadId: `disposable-thread-${index}` });
  }
  const emptyWorkDir = path.join(sandbox.root, "empty-disposable-workspace");
  fs.mkdirSync(emptyWorkDir);
  const emptyStateDir = path.join(sandbox.dataDir, "state", workspaceSlug(emptyWorkDir));
  fs.mkdirSync(path.join(emptyStateDir, "briefs"), { recursive: true });
  fs.mkdirSync(path.join(emptyStateDir, "jobs"));

  const result = pruneJobState(sandbox.dataDir, { claudeSessionId: "current-session", maxBytes: 0, maxRecords: 0, recordMaxRecords: 0 });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.quotaSatisfied, true);
  assert.strictEqual(result.deletedRecords, 20);
  assert.strictEqual(fs.existsSync(path.join(sandbox.dataDir, "state")), false);

  const unmanagedWorkspace = path.join(sandbox.dataDir, "state", "unmanaged-workspace");
  const marker = path.join(unmanagedWorkspace, "keep.txt");
  fs.mkdirSync(unmanagedWorkspace, { recursive: true });
  fs.writeFileSync(marker, "keep\n", { mode: 0o600 });
  pruneJobState(sandbox.dataDir, { claudeSessionId: "current-session", maxBytes: 0, maxRecords: 0, recordMaxRecords: 0 });
  assert.strictEqual(fs.readFileSync(marker, "utf8"), "keep\n");
});

test("job history collection fails closed without interrupting the caller", (t) => {
  const sandbox = makeSandbox(t);
  const invalidDataDir = path.join(sandbox.root, "not-a-directory");
  fs.writeFileSync(invalidDataDir, "occupied\n");
  const result = pruneJobState(invalidDataDir, { maxBytes: 1, maxRecords: 1 });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.deletedRecords, 0);
  assert.match(result.errorMessage, /directory|ENOTDIR|not a directory/i);
});

test("artifact pruning preserves verdicts and briefs until the light record cap expires them", (t) => {
  const sandbox = makeSandbox(t);
  const records = Array.from({ length: 4 }, (_, index) => {
    const at = new Date(Date.now() - (4 - index) * 60_000).toISOString();
    const entry = makeRecord(sandbox, {
      id: `tier-review-${index}`, jobClass: "review", status: "done", pid: null,
      createdAt: at, finishedAt: at, semanticStatus: "accepted",
      acceptanceSource: "stats", acceptanceRecordedAt: at
    });
    fs.writeFileSync(entry.record.eventsFile, "event\n".repeat(100));
    fs.writeFileSync(entry.record.logFile, "stderr\n");
    for (const suffix of [".stdout.log", ".stderr.log", ".partial.txt", ".partial-result.txt"]) {
      fs.writeFileSync(path.join(path.dirname(entry.file), `${entry.record.id}${suffix}`), "diagnostic\n");
    }
    return entry;
  });
  const heavy = pruneJobState(sandbox.dataDir, { maxRecords: 1, maxBytes: 1024 * 1024, recordMaxRecords: 4, recordRetentionDays: 0 });
  assert.equal(heavy.prunedArtifacts, 3);
  assert.equal(heavy.deletedRecords, 0);
  for (const entry of records.slice(0, 3)) {
    const saved = readJobRecordFile(entry.file);
    assert.equal(saved.artifactsPruned, true);
    assert.equal(saved.semanticStatus, "accepted");
    assert.equal(saved.acceptanceSource, "stats");
    assert.equal(fs.existsSync(entry.record.briefFile), true);
    assert.equal(fs.existsSync(entry.record.eventsFile), false);
    assert.equal(fs.existsSync(entry.record.logFile), false);
    for (const suffix of [".stdout.log", ".stderr.log", ".partial.txt", ".partial-result.txt"]) {
      assert.equal(fs.existsSync(path.join(path.dirname(entry.file), `${entry.record.id}${suffix}`)), false);
    }
  }
  const light = pruneJobState(sandbox.dataDir, { maxRecords: 1, maxBytes: 1024 * 1024, recordMaxRecords: 2, recordRetentionDays: 0 });
  assert.equal(light.deletedRecords, 2);
  assert.equal(fs.existsSync(records[0].file), false);
  assert.equal(fs.existsSync(records[0].record.briefFile), false);
  assert.equal(fs.existsSync(records[2].file), true);
});

test("light retention expires old records and zero days disables age expiry", (t) => {
  const sandbox = makeSandbox(t);
  const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
  const entry = makeRecord(sandbox, { id: "old-review", jobClass: "review", status: "done", pid: null, createdAt: old, finishedAt: old });
  const limits = { maxRecords: 100, maxBytes: 1024 * 1024, recordMaxRecords: 100 };
  assert.equal(pruneJobState(sandbox.dataDir, { ...limits, recordRetentionDays: 0 }).deletedRecords, 0);
  assert.equal(fs.existsSync(entry.file), true);
  assert.equal(pruneJobState(sandbox.dataDir, { ...limits, recordRetentionDays: 90 }).deletedRecords, 1);
  assert.equal(fs.existsSync(entry.file), false);
});

test("pruning waits for the record lock and rechecks background collection", async (t) => {
  const sandbox = makeSandbox(t);
  const at = new Date(Date.now() - 100 * 86_400_000).toISOString();
  const entry = makeRecord(sandbox, {
    id: "locked-review", jobClass: "review", status: "done", pid: null,
    background: true, collectedAt: at, createdAt: at, finishedAt: at
  });
  fs.writeFileSync(entry.record.logFile, "keep this log\n");
  const ready = path.join(sandbox.root, "locked-ready");
  const childSource = `
import fs from "node:fs";
import path from "node:path";
const [stateUrl, file, ready] = process.argv.slice(1);
const { updateJobRecordFileWithCurrent } = await import(stateUrl);
updateJobRecordFileWithCurrent(file, () => {
  fs.writeFileSync(ready, "ready");
  const jobs = path.dirname(file);
  const lockOwnerPrefix = path.basename(file) + ".lock.owner.";
  const deadline = Date.now() + 3000;
  while (fs.readdirSync(jobs).filter((name) => name.startsWith(lockOwnerPrefix)).length < 2) {
    if (Date.now() >= deadline) throw new Error("GC did not wait for the record lock");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  fs.writeFileSync(ready + ".contended", "yes");
  return { collectedAt: null };
}, { allowTerminal: true });
`;
  const holder = runLockChild(childSource, [stateModuleUrl, entry.file, ready]);
  await waitForPath(ready);
  const result = pruneJobState(sandbox.dataDir, { maxBytes: 0, maxRecords: 0, recordMaxRecords: 0 });
  const outcome = await waitForCompletion(holder.completion, 3000);
  assert.equal(outcome.exitCode, 0, outcome.stderr);
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(`${ready}.contended`), true);
  assert.equal(fs.existsSync(entry.file), true);
  assert.equal(fs.existsSync(entry.record.logFile), true);
  assert.equal(readJobRecordFile(entry.file).artifactsPruned, false);
});

test("pruning rechecks a new resume head while holding the source record lock", async (t) => {
  const sandbox = makeSandbox(t);
  const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
  const source = makeRecord(sandbox, {
    id: "late-resume-source", status: "done", pid: null, createdAt: old,
    finishedAt: old, threadId: "late-resume-thread", claudeSessionId: "current-session"
  });
  fs.writeFileSync(source.record.logFile, "keep source log\n");
  const previousHead = new Date(Date.now() - 60_000).toISOString();
  makeRecord(sandbox, {
    id: "previous-resume-head", status: "done", pid: null, createdAt: previousHead,
    finishedAt: previousHead, threadId: "other-thread", claudeSessionId: "current-session"
  });
  const ready = path.join(sandbox.root, "resume-lock-ready");
  const childSource = `
import fs from "node:fs";
import path from "node:path";
const [stateUrl, file, ready, dataDir, cwd] = process.argv.slice(1);
const { createJobRecord, jobFilePath, updateJobRecordFileWithCurrent, writeJobRecordFile } = await import(stateUrl);
updateJobRecordFileWithCurrent(file, () => {
  fs.writeFileSync(ready, "ready");
  const jobs = path.dirname(file);
  const lockOwnerPrefix = path.basename(file) + ".lock.owner.";
  const deadline = Date.now() + 3000;
  while (fs.readdirSync(jobs).filter((name) => name.startsWith(lockOwnerPrefix)).length < 2) {
    if (Date.now() >= deadline) throw new Error("GC did not reach the source record lock");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  const now = new Date().toISOString();
  const head = createJobRecord({ id: "new-resume-head", cwd, status: "done", pid: null,
    createdAt: now, finishedAt: now, threadId: "late-resume-thread", claudeSessionId: "current-session",
    request: { resumeSourceJobId: "late-resume-source", resumeThreadId: "late-resume-thread" } });
  writeJobRecordFile(jobFilePath(dataDir, cwd, head.id), head);
  return null;
}, { allowTerminal: true });
`;
  const holder = runLockChild(childSource, [stateModuleUrl, source.file, ready, sandbox.dataDir, sandbox.workDir]);
  await waitForPath(ready);
  const result = pruneJobState(sandbox.dataDir, {
    claudeSessionId: "current-session", maxBytes: 0, maxRecords: 0,
    recordMaxRecords: 0, resumeWorkspaceJobFiles: [source.file]
  });
  const outcome = await waitForCompletion(holder.completion, 5000);
  assert.equal(outcome.exitCode, 0, outcome.stderr);
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(source.file), true);
  assert.equal(fs.existsSync(source.record.logFile), true);
  assert.equal(readJobRecordFile(source.file).artifactsPruned, false);
});

test("the data-root stamp skips a recent sweep until the record cap is over ten percent high", (t) => {
  const sandbox = makeSandbox(t);
  const limits = { maxRecords: 2, maxBytes: 1024 * 1024, recordMaxRecords: 100, recordRetentionDays: 0 };
  const add = (index) => makeRecord(sandbox, { id: `gate-review-${index}`, jobClass: "review", status: "done", pid: null });
  add(0);
  assert.equal(pruneJobState(sandbox.dataDir, limits).skipped, undefined);
  const second = add(1);
  const skipped = pruneJobState(sandbox.dataDir, limits);
  assert.equal(skipped.skipped, true);
  assert.equal(readJobRecordFile(second.file).artifactsPruned, false);
  add(2);
  const swept = pruneJobState(sandbox.dataDir, limits);
  assert.equal(swept.skipped, undefined);
  assert.equal(swept.prunedArtifacts, 1);
});

test("orphan sweep removes aged managed artifacts and temp files while preserving unknown records", (t) => {
  const sandbox = makeSandbox(t);
  const jobs = path.dirname(jobFilePath(sandbox.dataDir, sandbox.workDir, "orphan"));
  fs.mkdirSync(jobs, { recursive: true });
  const oldLog = path.join(jobs, "orphan.events.jsonl");
  const recentLog = path.join(jobs, "recent.log");
  const oldTemp = path.join(jobs, "orphan.json.123.abc.tmp");
  const futureLog = path.join(jobs, "future.log");
  const corruptLog = path.join(jobs, "corrupt.log");
  for (const file of [oldLog, recentLog, oldTemp, futureLog, corruptLog]) fs.writeFileSync(file, "data");
  fs.writeFileSync(path.join(jobs, "future.json"), '{"schemaVersion":2}');
  fs.writeFileSync(path.join(jobs, "corrupt.json.corrupt.123"), "bad");
  const aged = new Date(Date.now() - 25 * 60 * 60 * 1000);
  for (const file of [oldLog, oldTemp, futureLog, corruptLog]) fs.utimesSync(file, aged, aged);
  const result = pruneJobState(sandbox.dataDir, { recordRetentionDays: 0 });
  assert.equal(result.deletedOrphans, 2);
  assert.equal(fs.existsSync(oldLog), false);
  assert.equal(fs.existsSync(oldTemp), false);
  assert.equal(fs.existsSync(recentLog), true);
  assert.equal(fs.existsSync(futureLog), true);
  assert.equal(fs.existsSync(corruptLog), true);
});
