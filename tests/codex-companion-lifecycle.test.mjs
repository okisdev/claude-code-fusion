import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { createJobRecord, jobFilePath, resolveDataDir, writeJobRecordFile } from "../plugins/codex/scripts/lib/state.mjs";
import { getProcessIdentity } from "../plugins/codex/scripts/lib/codex-exec.mjs";
import { repairRunningRecordSync } from "../plugins/codex/scripts/codex-companion.mjs";
import { childResult, createTransport, initializeGitRepository, runGit, test } from "./lib/codex-companion-fixtures.mjs";
import { envFor, jobRecords, makeSandbox, runCompanion, spawnCompanion, waitFor } from "./lib/codex-companion-harness.mjs";

test("identity-replaced owners are terminalized without signaling the live replacement", async (t) => {
  const sandbox = makeSandbox(t);
  const signalFile = path.join(sandbox.root, "replacement-signals");
  const readyFile = path.join(sandbox.root, "replacement-ready");
  const replacement = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import fs from "node:fs";
const [signalFile, readyFile] = process.argv.slice(1);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => fs.appendFileSync(signalFile, signal + "\\n"));
}
fs.writeFileSync(readyFile, "ready");
setInterval(() => {}, 1000);`,
      signalFile,
      readyFile
    ],
    { stdio: "ignore" }
  );
  t.after(() => replacement.kill("SIGKILL"));
  await waitFor(() => (fs.existsSync(readyFile) ? true : null));
  const identity = getProcessIdentity(replacement.pid);
  assert.ok(identity, "Process identity probing is unavailable for the tracked replacement.");
  const pidIdentity = {
    ...identity,
    commandHash: identity.commandHash === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64)
  };
  const env = envFor(sandbox, { CODEX_COMPANION_PIDLESS_RUNNING_GRACE_MS: "0" });
  const id = "identity-replaced-owner";
  const record = createJobRecord({
    createdAt: new Date(Date.now() - 1000).toISOString(),
    cwd: sandbox.workDir,
    errorMessage: "Unable to verify lock owner process.",
    failureKind: "process",
    id,
    phase: "cleanup-required",
    pid: replacement.pid,
    pidIdentity
  });
  const file = jobFilePath(resolveDataDir(env), sandbox.workDir, id);
  writeJobRecordFile(file, record);

  const repaired = repairRunningRecordSync({ file, record }, env);

  assert.equal(repaired.status, "error");
  assert.equal(repaired.failureKind, "died");
  assert.equal(repaired.phase, null);
  assert.doesNotThrow(() => process.kill(replacement.pid, 0));
  assert.equal(fs.existsSync(signalFile), false);
});

function seedJobRecords(sandbox, entries) {
  const records = [];
  for (const entry of entries) {
    const id = randomBytes(16).toString("hex");
    const request = { background: false, write: true, ...entry.request };
    const createdAt = entry.createdAt ?? new Date(Date.now() - 1000).toISOString();
    const record = createJobRecord({
      background: Boolean(request.background),
      createdAt,
      cwd: sandbox.workDir,
      failureKind: entry.failureKind ?? null,
      finishedAt: createdAt,
      id,
      request,
      resolvedModel: entry.resolvedModel,
      status: entry.status ?? (entry.failureKind ? "error" : "done")
    });
    const file = jobFilePath(sandbox.dataDir, sandbox.workDir, id);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    records.push({ file, record });
  }
  return records;
}

function stubProcessInspection(bin) {
  fs.writeFileSync(path.join(bin, "ps"), '#!/bin/sh\npid=""\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "-p" ]; then pid="$2"; shift 2; else shift; fi\ndone\nprintf "process-%s\\n" "$pid"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "sysctl"), '#!/bin/sh\nprintf "{ sec = 1, usec = 0 }\\n"\n', { mode: 0o755 });
}

test("workspace reservation probes Git a bounded number of times across many jobs", (t) => {
  const sandbox = makeSandbox(t);
  initializeGitRepository(sandbox);
  seedJobRecords(sandbox, Array.from({ length: 120 }, () => ({ request: { model: "gpt-test" } })));
  const bin = path.join(sandbox.root, "bin");
  const traceFile = path.join(sandbox.root, "git.log");
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CODEX_GIT_TRACE"\nexec "$CODEX_REAL_GIT" "$@"\n', { mode: 0o755 });
  stubProcessInspection(bin);

  const result = runCompanion(["task", "reserve a workspace with many completed jobs"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      CODEX_GIT_TRACE: traceFile,
      CODEX_REAL_GIT: realGit
    })
  });
  assert.equal(result.status, 0, result.stderr);
  const calls = fs.readFileSync(traceFile, "utf8").trim().split("\n");
  assert.ok(calls.length > 0);
  assert.ok(calls.length <= 10, `Expected at most 10 Git calls, saw ${calls.length}.`);
  assert.equal(jobRecords(sandbox).length, 121);
});

test("the companion shares a workspace with readers and rejects only competing writers", (t) => {
  const sandbox = makeSandbox(t);
  initializeGitRepository(sandbox);
  const bin = path.join(sandbox.root, "bin");
  fs.mkdirSync(bin);
  stubProcessInspection(bin);
  const cwd = sandbox.workDir;
  const env = envFor(sandbox, { PATH: `${bin}${path.delimiter}${process.env.PATH}`, CODEX_COMPANION_PIDLESS_RUNNING_GRACE_MS: "60000" });
  for (const mode of ["consult", "write"]) {
    const id = randomBytes(16).toString("hex");
    const file = jobFilePath(sandbox.dataDir, cwd, id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(createJobRecord({ id, cwd, mode, phase: "queued" })));
    const reader = runCompanion(["task", "read alongside existing jobs"], { cwd, env });
    assert.equal(reader.status, 0, reader.stderr);
    const writer = runCompanion(["task", "--write", "edit alongside existing jobs"], { cwd, env });
    if (mode === "consult") assert.equal(writer.status, 0, writer.stderr);
    else {
      assert.equal(writer.status, 1, writer.stderr);
      assert.match(writer.stderr, new RegExp(`Codex job ${id} is already running in this workspace`));
    }
    assert.equal(jobRecords(sandbox).find((record) => record.id === id).status, "running");
  }
});

test("workspace status repairs only the orphan and result collects only the requested job", (t) => {
  const sandbox = makeSandbox(t);
  const bin = path.join(sandbox.root, "bin");
  fs.mkdirSync(bin);
  stubProcessInspection(bin);
  const cwd = sandbox.workDir;
  const env = envFor(sandbox, { PATH: `${bin}${path.delimiter}${process.env.PATH}`, CODEX_COMPANION_PIDLESS_RUNNING_GRACE_MS: "60000" });
  const [writer, orphan, reader] = seedJobRecords(sandbox, [
    { status: "running" },
    { status: "running", request: { write: false }, createdAt: new Date(Date.now() - 120_000).toISOString() },
    { status: "running", request: { write: false } }
  ]).map(({ record }) => record.id);
  const run = (...args) => runCompanion([...args, "--cwd", cwd, "--json"], { cwd, env });
  assert.equal(run("result").status, 1);
  assert.equal(JSON.parse(run("result", reader).stdout).id, reader);
  assert.equal(JSON.parse(run("status", writer).stdout).id, writer);
  assert.ok(jobRecords(sandbox).every((record) => record.status === "running"));
  const listing = run("status");
  assert.equal(listing.status, 0, listing.stderr);
  const jobs = JSON.parse(listing.stdout).jobs;
  assert.deepEqual(new Set(jobs.map((record) => record.id)), new Set([writer, orphan, reader]));
  assert.equal(jobs.find((record) => record.id === orphan).failureKind, "died");
  assert.equal(run("result", orphan).status, 1);
  for (const record of jobRecords(sandbox)) {
    assert.equal(record.status, record.id === orphan ? "error" : "running");
    assert.equal(Boolean(record.collectedAt), record.id === orphan);
    assert.equal(record.cancelRequestedAt, null);
  }
});

test("default cancel selects the sole writer or sole job and requires an id for ambiguous jobs", (t) => {
  const sandbox = makeSandbox(t);
  const bin = path.join(sandbox.root, "bin");
  fs.mkdirSync(bin);
  stubProcessInspection(bin);
  const cwd = sandbox.workDir;
  const env = envFor(sandbox, { PATH: `${bin}${path.delimiter}${process.env.PATH}`, CODEX_COMPANION_PIDLESS_RUNNING_GRACE_MS: "60000" });
  const cancel = (...ids) => runCompanion(["cancel", ...ids, "--cwd", cwd, "--json"], { cwd: sandbox.root, env });
  const [writer, otherWriter, reader, otherReader] = seedJobRecords(sandbox, [
    { status: "running" }, { status: "running" },
    { status: "running", request: { write: false } }, { status: "running", request: { write: false } }
  ]).map(({ record }) => record.id);
  function expectAmbiguous() {
    const before = jobRecords(sandbox);
    const result = cancel();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Provide the job id/);
    assert.deepEqual(jobRecords(sandbox), before);
  }
  function expectCancelled(id, ...args) {
    const before = jobRecords(sandbox).filter((record) => record.id !== id);
    const result = cancel(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).id, id);
    assert.equal(JSON.parse(result.stdout).status, "cancelled");
    assert.deepEqual(jobRecords(sandbox).filter((record) => record.id !== id), before);
  }
  expectAmbiguous();
  expectCancelled(otherWriter, otherWriter);
  expectCancelled(writer);
  expectAmbiguous();
  expectCancelled(otherReader, otherReader);
  expectCancelled(reader);
  assert.match(cancel().stderr, /No Codex job is running/);
});

test("workspace reservation makes simultaneous task launches single flight", async (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, { FAKE_CODEX_DELAY_MS: "2000" });
  initializeGitRepository(sandbox);
  const first = spawnCompanion(["task", "--write", "first task"], { cwd: sandbox.workDir, env });
  const second = spawnCompanion(["task", "--write", "second task"], { cwd: sandbox.workDir, env });
  const results = await Promise.all([childResult(first), childResult(second)]);
  assert.deepEqual(results.map((result) => result.code).sort(), [0, 1]);
  assert.equal(jobRecords(sandbox).length, 1);
  assert.ok(results.some((result) => /already running in this workspace/.test(result.stderr)));
  assert.equal(jobRecords(sandbox)[0].status, "done");
});

test("a single-flight bounce retains staged raw arguments for one retry", async (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, { FAKE_CODEX_DELAY_MS: "2000" });
  initializeGitRepository(sandbox);
  const first = spawnCompanion(["task", "--write", "first task"], { cwd: sandbox.workDir, env });
  await waitFor(() => jobRecords(sandbox).some((record) => record.status === "running"));
  const transport = createTransport(sandbox, "--write -- retry this staged task", env);

  const bounced = runCompanion(["task", "--raw-args-token", transport.token], { cwd: sandbox.workDir, env });

  assert.equal(bounced.status, 1);
  assert.match(bounced.stderr, /already running in this workspace/);
  assert.equal(fs.existsSync(transport.file), true);
  assert.equal(fs.existsSync(transport.ownerFile), true);
  const firstResult = await childResult(first);
  assert.equal(firstResult.code, 0, firstResult.stderr);

  const retried = runCompanion(["task", "--raw-args-token", transport.token], { cwd: sandbox.workDir, env });

  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), "retry this staged task");
  assert.equal(fs.existsSync(transport.file), false);
  assert.equal(fs.existsSync(transport.ownerFile), false);
  assert.equal(fs.existsSync(path.dirname(transport.file)), false);
});

test("main workspace and a sibling worktree admit concurrent tasks for the same repository", async (t) => {
  const sandbox = makeSandbox(t);
  const sibling = path.join(sandbox.root, "sibling-worktree");
  runGit(sandbox, ["init", "-q"]);
  runGit(sandbox, ["-c", "user.email=fusion-test@example.com", "-c", "user.name=fusion-test", "commit", "--allow-empty", "-q", "-m", "init"]);
  runGit(sandbox, ["worktree", "add", "-q", "-b", "sibling-worktree", sibling]);
  const env = envFor(sandbox, { FAKE_CODEX_DELAY_MS: "2000" });
  const mainTask = spawnCompanion(["task", "--write", "main workspace task"], { cwd: sandbox.workDir, env });
  const siblingTask = spawnCompanion(["task", "--write", "sibling worktree task"], { cwd: sibling, env });
  const resultsPromise = Promise.all([childResult(mainTask), childResult(siblingTask)]);
  const running = await waitFor(() => {
    const records = jobRecords(sandbox);
    return records.length === 2 && records.every((record) => record.status === "running") ? records : null;
  });
  assert.deepEqual(new Set(running.map((record) => record.workspaceRoot)), new Set([fs.realpathSync(sandbox.workDir), fs.realpathSync(sibling)]));
  assert.equal(new Set(running.map((record) => record.repositoryKey)).size, 1);
  const results = await resultsPromise;
  assert.deepEqual(results.map((result) => result.code), [0, 0]);
  assert.ok(results.every((result) => result.stderr === ""));
  const completed = jobRecords(sandbox);
  assert.equal(completed.length, 2);
  assert.ok(completed.every((record) => record.status === "done"));
});

test("cancel terminates the supervised process group and terminal state cannot be overwritten", async (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, { FAKE_CODEX_MODE: "hang" });
  const launched = runCompanion(["task", "--background hang"], { cwd: sandbox.workDir, env });
  assert.equal(launched.status, 0, launched.stderr);
  const running = await waitFor(() => {
    const record = jobRecords(sandbox)[0];
    return record?.codexPid ? record : null;
  });
  const cancelled = runCompanion(["cancel", running.id, "--cwd", sandbox.workDir, "--json"], {
    cwd: sandbox.workDir,
    env
  });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  const record = JSON.parse(cancelled.stdout);
  assert.equal(record.status, "cancelled");
  assert.equal(record.failureKind, "cancelled");
  assert.equal(record.pid, null);
  assert.equal(record.codexPid, null);
  const collected = runCompanion(["result", running.id, "--cwd", sandbox.workDir], { cwd: sandbox.workDir, env });
  assert.equal(collected.status, 1);
  assert.match(collected.stdout, /state: cancelled/);
  assert.equal(jobRecords(sandbox)[0].status, "cancelled");
});

for (const signal of ["SIGHUP", "SIGQUIT"]) {
  test(`${signal} stays attached until the foreground Codex group is cancelled`, async (t) => {
    if (process.platform === "win32") {
      t.skip(`${signal} is unavailable on Windows.`);
      return;
    }
    const sandbox = makeSandbox(t);
    const env = envFor(sandbox, { FAKE_CODEX_MODE: "hang" });
    const companionProcess = spawnCompanion(["task", `wait for ${signal}`], { cwd: sandbox.workDir, env });
    const running = await waitFor(() => {
      const record = jobRecords(sandbox)[0];
      return record?.codexPid ? record : null;
    });
    process.kill(companionProcess.pid, signal);
    const result = await childResult(companionProcess);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /state: cancelled/);
    const record = jobRecords(sandbox).find((candidate) => candidate.id === running.id);
    assert.equal(record.status, "cancelled");
    assert.equal(record.pid, null);
    assert.equal(record.codexPid, null);
  });
}

test("a second interrupt cannot bypass foreground cleanup", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX signal behavior is unavailable on Windows.");
    return;
  }
  const sandbox = makeSandbox(t);
  const readyFile = path.join(sandbox.root, "codex-ready");
  const interruptFile = path.join(sandbox.root, "codex-interrupt");
  const env = envFor(sandbox, { FAKE_CODEX_INT_FILE: interruptFile, FAKE_CODEX_MODE: "ignore-term", FAKE_CODEX_READY_FILE: readyFile });
  const companionProcess = spawnCompanion(["task", "wait for interrupts"], { cwd: sandbox.workDir, env });
  const running = await waitFor(() => {
    const record = jobRecords(sandbox)[0];
    return record?.codexPid ? record : null;
  });
  await waitFor(() => (fs.existsSync(readyFile) ? true : null));
  process.kill(companionProcess.pid, "SIGINT");
  await waitFor(() => (fs.existsSync(interruptFile) ? true : null));
  process.kill(companionProcess.pid, "SIGINT");
  const result = await childResult(companionProcess);
  assert.equal(result.code, 1, result.stderr);
  const record = jobRecords(sandbox).find((candidate) => candidate.id === running.id);
  assert.equal(record.status, "cancelled");
  assert.equal(record.pid, null);
  assert.equal(record.codexPid, null);
});

test("cancel retains a live PID when its ownership identity is unavailable", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox);
  const dataDir = resolveDataDir(env);
  const id = "unverified-owner";
  const record = createJobRecord({ cwd: sandbox.workDir, id, pid: process.pid });
  writeJobRecordFile(jobFilePath(dataDir, sandbox.workDir, id), record);
  const cancelled = runCompanion(["cancel", id, "--cwd", sandbox.workDir, "--json"], { cwd: sandbox.workDir, env });
  assert.equal(cancelled.status, 1);
  const retained = JSON.parse(cancelled.stdout);
  assert.equal(retained.status, "running");
  assert.equal(retained.phase, "cleanup-required");
  assert.equal(retained.pid, process.pid);
  assert.match(retained.errorMessage, /cleanup did not complete/);
});

test("an incomplete timeout cleanup retains process evidence for retry", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "--json", "wait for timeout"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { CODEX_COMPANION_TIMEOUT_MS: "6000", FAKE_CODEX_MODE: "inherited-pipe" })
  });
  assert.equal(result.status, 1, result.stderr);
  const record = JSON.parse(result.stdout);
  assert.equal(record.status, "running");
  assert.equal(record.phase, "cleanup-required");
  assert.ok(Number.isInteger(record.pid));
  assert.ok(Number.isInteger(record.codexPid));
  assert.equal(record.failureKind, "timeout");
});

test("session-end cancels only jobs owned by the ending Claude session", async (t) => {
  const sandbox = makeSandbox(t);
  const otherWorkDir = path.join(sandbox.root, "other-workspace");
  fs.mkdirSync(otherWorkDir);
  const firstEnv = envFor(sandbox, { CLAUDE_CODE_SESSION_ID: "session-a", FAKE_CODEX_MODE: "hang" });
  const secondEnv = envFor(sandbox, { CLAUDE_CODE_SESSION_ID: "session-b", FAKE_CODEX_MODE: "hang" });
  assert.equal(runCompanion(["task", "--background first"], { cwd: sandbox.workDir, env: firstEnv }).status, 0);
  assert.equal(runCompanion(["task", "--background second"], { cwd: otherWorkDir, env: secondEnv }).status, 0);
  await waitFor(() => jobRecords(sandbox).filter((record) => record.codexPid).length === 2);
  const ended = runCompanion(["session-end"], {
    cwd: sandbox.workDir,
    env: firstEnv,
    input: JSON.stringify({ session_id: "session-a" }),
    timeout: 5000
  });
  assert.equal(ended.status, 0, ended.stderr);
  assert.equal(ended.stdout, "");
  const records = jobRecords(sandbox);
  assert.equal(records.find((record) => record.claudeSessionId === "session-a").status, "cancelled");
  const other = records.find((record) => record.claudeSessionId === "session-b");
  assert.equal(other.status, "running");
  runCompanion(["cancel", other.id, "--cwd", otherWorkDir], { cwd: otherWorkDir, env: secondEnv });
});

test("status repairs an ownerless running record as died", async (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, { CODEX_COMPANION_PIDLESS_RUNNING_GRACE_MS: "0" });
  const dataDir = resolveDataDir(env);
  const id = "ownerless-job";
  const record = createJobRecord({
    createdAt: new Date(Date.now() - 1000).toISOString(),
    cwd: sandbox.workDir,
    id,
    pid: 99999999
  });
  writeJobRecordFile(jobFilePath(dataDir, sandbox.workDir, id), record);
  const status = runCompanion(["status", id, "--cwd", sandbox.workDir, "--json"], { cwd: sandbox.workDir, env });
  assert.equal(status.status, 0, status.stderr);
  const repaired = JSON.parse(status.stdout);
  assert.equal(repaired.status, "error");
  assert.equal(repaired.failureKind, "died");
  assert.match(repaired.errorMessage, /exited without recording a terminal outcome/);
});
