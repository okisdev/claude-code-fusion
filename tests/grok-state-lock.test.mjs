import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createJobRecord,
  DEFAULT_LOCK_TIMEOUT_MS,
  jobFilePath,
  readJobRecordFile,
  resumeSessionLeasePath,
  resolveLockTimeoutMs
} from "../plugins/grok/scripts/lib/state.mjs";
import { makeSandbox, stateModulePath } from "./lib/companion-harness.mjs";

const processIdentityModuleUrl = new URL("../plugins/grok/scripts/lib/process-identity.mjs", import.meta.url).href;

const processIdentityBin = fs.mkdtempSync(path.join(os.tmpdir(), "grok-state-lock-identity-"));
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
test.after(() => {
  fs.rmSync(processIdentityBin, { recursive: true, force: true });
});

const heldLockChild = `
import fs from "node:fs";
const [stateUrl, jobFile, readyFile, releaseFile] = process.argv.slice(1);
const state = await import(stateUrl);
state.updateJobRecordFileWithCurrent(jobFile, (current) => {
  fs.writeFileSync(readyFile, "ready");
  const deadline = Date.now() + 20_000;
  while (!fs.existsSync(releaseFile)) {
    if (Date.now() > deadline) throw new Error("release timed out");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  return current;
});
`;

const lockTimeoutChild = `
import fs from "node:fs";
const [stateUrl, jobFile, readyFile] = process.argv.slice(1);
const state = await import(stateUrl);
fs.writeFileSync(readyFile, "ready\\n");
const startedAt = Date.now();
try {
  state.updateJobRecordFileWithCurrent(jobFile, (current) => current);
  process.stdout.write(JSON.stringify({ elapsedMs: Date.now() - startedAt, message: null }));
} catch (error) {
  process.stdout.write(JSON.stringify({ elapsedMs: Date.now() - startedAt, message: error.message }));
}
`;

const incrementChild = `
import fs from "node:fs";
const [stateUrl, jobFile, guardFile] = process.argv.slice(1);
const state = await import(stateUrl);
state.updateJobRecordFileWithCurrent(jobFile, (current) => {
  const descriptor = fs.openSync(guardFile, "wx");
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    return { ...current, revision: (current.revision ?? 0) + 1 };
  } finally {
    fs.closeSync(descriptor);
    fs.rmSync(guardFile, { force: true });
  }
});
`;

function makeRecord(sandbox, id) {
  const file = jobFilePath(sandbox.dataDir, sandbox.workDir, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(createJobRecord({ id, cwd: sandbox.workDir, mode: "consult", briefFile: path.join(sandbox.dataDir, `${id}.md`), background: false }))}\n`);
  return file;
}

function childEnv(extra = {}) {
  return {
    ...process.env,
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    GROK_COMPANION_LOCK_TIMEOUT_MS: "20000",
    ...extra,
    PATH: [processIdentityBin, extra.PATH ?? process.env.PATH].filter(Boolean).join(path.delimiter),
  };
}

function runChild(source, args, env = childEnv()) {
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
    child.once("close", (code, signal) => resolve({ code, signal, stderr, stdout }));
  });
  return { child, completion };
}

function runChildSync(source, args, extraEnv = {}) {
  return spawnSync(process.execPath, ["--input-type=module", "--eval", source, ...args], {
    encoding: "utf8",
    env: childEnv(extraEnv),
  });
}

function childIdentityMatches(pid, identity) {
  const source = `
const [moduleUrl, pid, identity] = process.argv.slice(1);
const { processIdentityMatches } = await import(moduleUrl);
process.stdout.write(JSON.stringify(processIdentityMatches(Number(pid), JSON.parse(identity))));
`;
  const result = runChildSync(source, [processIdentityModuleUrl, String(pid), JSON.stringify(identity)]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function childProcessIdentity(pid) {
  const source = `
const [moduleUrl, pid] = process.argv.slice(1);
const { getProcessIdentity } = await import(moduleUrl);
process.stdout.write(JSON.stringify(getProcessIdentity(Number(pid))));
`;
  const result = runChildSync(source, [processIdentityModuleUrl, String(pid)]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function updateRecordInChild(jobFile, patch, extraEnv = {}) {
  const source = `
const [stateUrl, jobFile, patch] = process.argv.slice(1);
const state = await import(stateUrl);
try {
  process.stdout.write(JSON.stringify({ record: state.updateJobRecordFile(jobFile, JSON.parse(patch)) }));
} catch (error) {
  process.stdout.write(JSON.stringify({ message: error.message }));
}
`;
  const result = runChildSync(source, [stateModulePath, jobFile, JSON.stringify(patch)], extraEnv);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function updateRecordWithCleanupFailureInChild(jobFile) {
  const source = `
import fs from "node:fs";
import path from "node:path";
const [stateUrl, jobFile] = process.argv.slice(1);
const state = await import(stateUrl);
const originalRmSync = fs.rmSync;
let failedOwnerDir = null;
fs.rmSync = function rmSyncWithFailure(target, ...args) {
  const isOwnerDir = typeof target === "string" && path.dirname(target) === path.dirname(jobFile) && path.basename(target).startsWith(path.basename(jobFile) + ".lock.owner.") && !path.basename(target).includes(".prepare.");
  if (typeof target === "string" && (target === failedOwnerDir || (!failedOwnerDir && isOwnerDir && !fs.existsSync(jobFile + ".lock")))) {
    failedOwnerDir ??= target;
    const error = new Error("injected cleanup failure");
    error.code = "EIO";
    throw error;
  }
  return originalRmSync.call(this, target, ...args);
};
try {
  process.stdout.write(JSON.stringify({ record: state.updateJobRecordFile(jobFile, { revision: 1 }), failedOwnerDir }));
} finally {
  fs.rmSync = originalRmSync;
}
`;
  const result = runChildSync(source, [stateModulePath, jobFile]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function waitForPath(file, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${file}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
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

async function waitFor(predicate, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function lockPaths(jobFile) {
  const lockDir = `${jobFile}.lock`;
  const ownerDir = path.resolve(path.dirname(lockDir), fs.readlinkSync(lockDir));
  const owner = JSON.parse(fs.readFileSync(path.join(ownerDir, "owner.json"), "utf8"));
  return { lockDir, ownerDir, owner };
}

test("process identity is stable across observer time zones", () => {
  const source = `
const [moduleUrl, pid] = process.argv.slice(1);
const { getProcessIdentity } = await import(moduleUrl);
process.stdout.write(JSON.stringify(getProcessIdentity(Number(pid))));
`;
  const observe = (timeZone) => spawnSync(process.execPath, ["--input-type=module", "--eval", source, processIdentityModuleUrl, String(process.pid)], {
    encoding: "utf8",
    env: childEnv({ TZ: timeZone })
  });
  const west = observe("America/Los_Angeles");
  const east = observe("Asia/Singapore");
  assert.equal(west.status, 0, west.stderr);
  assert.equal(east.status, 0, east.stderr);
  assert.deepEqual(JSON.parse(west.stdout), JSON.parse(east.stdout));
});

test("repeated lock acquisitions probe the current process and host boot once", (t) => {
  if (!["darwin", "freebsd", "openbsd"].includes(process.platform)) {
    t.skip("ps based identity is only used on BSD hosts");
    return;
  }
  const sandbox = makeSandbox(t);
  const jobFile = makeRecord(sandbox, "cached-own-identity");
  const bin = path.join(sandbox.root, "bin");
  fs.mkdirSync(bin);
  const psLog = path.join(sandbox.root, "ps.log");
  const bootLog = path.join(sandbox.root, "boot.log");
  const bootCommand = process.platform === "darwin" ? "sysctl" : "uptime";
  const realPs = ["/bin/ps", "/usr/bin/ps"].find((candidate) => fs.existsSync(candidate));
  const realBoot = [`/usr/sbin/${bootCommand}`, `/usr/bin/${bootCommand}`, `/sbin/${bootCommand}`, `/bin/${bootCommand}`].find((candidate) => fs.existsSync(candidate));
  assert.ok(realPs);
  assert.ok(realBoot);
  fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$PS_CALL_LOG"\nexec "${realPs}" "$@"\n`);
  fs.writeFileSync(path.join(bin, bootCommand), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$BOOT_CALL_LOG"\nexec "${realBoot}" "$@"\n`);
  fs.chmodSync(path.join(bin, "ps"), 0o755);
  fs.chmodSync(path.join(bin, bootCommand), 0o755);
  const source = `
const [stateUrl, jobFile] = process.argv.slice(1);
const state = await import(stateUrl);
for (let revision = 1; revision <= 3; revision += 1) {
  state.updateJobRecordFile(jobFile, { revision });
}
`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source, stateModulePath, jobFile], {
    encoding: "utf8",
    env: { ...process.env, LANG: "C", LC_ALL: "C", TZ: "UTC", PATH: `${bin}${path.delimiter}${process.env.PATH}`, PS_CALL_LOG: psLog, BOOT_CALL_LOG: bootLog }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(psLog, "utf8").trim().split("\n").length, 2);
  assert.equal(fs.readFileSync(bootLog, "utf8").trim().split("\n").length, 1);
  assert.equal(readJobRecordFile(jobFile).revision, 3);
});

test("a failed own identity probe is retried before it is cached", (t) => {
  if (!["darwin", "freebsd", "openbsd"].includes(process.platform)) {
    t.skip("ps based identity is only used on BSD hosts");
    return;
  }
  const sandbox = makeSandbox(t);
  const bin = path.join(sandbox.root, "bin");
  fs.mkdirSync(bin);
  const psLog = path.join(sandbox.root, "ps.log");
  const bootLog = path.join(sandbox.root, "boot.log");
  const failedFile = path.join(sandbox.root, "ps-failed");
  const bootCommand = process.platform === "darwin" ? "sysctl" : "uptime";
  const bootOutput = process.platform === "darwin" ? "{ sec = 1, usec = 0 }" : "2020-01-01 00:00:00";
  fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh\nprintf 'call\\n' >> "$PS_CALL_LOG"\nif [ ! -e "$PS_FAILED_FILE" ]; then\n  : > "$PS_FAILED_FILE"\n  exit 1\nfi\nexec "${path.join(processIdentityBin, "ps")}" "$@"\n`);
  fs.writeFileSync(path.join(bin, bootCommand), `#!/bin/sh\nprintf 'call\\n' >> "$BOOT_CALL_LOG"\nprintf '${bootOutput}\\n'\n`);
  fs.chmodSync(path.join(bin, "ps"), 0o755);
  fs.chmodSync(path.join(bin, bootCommand), 0o755);
  const source = `
const [identityUrl] = process.argv.slice(1);
const { getProcessIdentity } = await import(identityUrl);
const first = getProcessIdentity(process.pid);
const second = getProcessIdentity(process.pid);
const third = getProcessIdentity(process.pid);
process.stdout.write(JSON.stringify({ first, second, third }));
`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source, processIdentityModuleUrl], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, PS_CALL_LOG: psLog, PS_FAILED_FILE: failedFile, BOOT_CALL_LOG: bootLog }
  });
  assert.equal(result.status, 0, result.stderr);
  const { first, second, third } = JSON.parse(result.stdout);
  assert.equal(first, null);
  assert.ok(second);
  assert.deepEqual(third, second);
  assert.equal(fs.readFileSync(psLog, "utf8").trim().split("\n").length, 4);
  assert.equal(fs.readFileSync(bootLog, "utf8").trim().split("\n").length, 1);
});

test("concurrent reapers serialize after a lock owner is killed", async (t) => {
  const sandbox = makeSandbox(t);
  const jobFile = makeRecord(sandbox, "concurrent-reapers");
  const readyFile = path.join(sandbox.root, "holder-ready");
  const releaseFile = path.join(sandbox.root, "holder-release");
  const holder = runChild(heldLockChild, [stateModulePath, jobFile, readyFile, releaseFile]);
  t.after(() => {
    try {
      holder.child.kill("SIGKILL");
    } catch {}
  });
  await waitForPath(readyFile);
  await waitFor(() => fs.existsSync(`${jobFile}.lock`), `lock for ${jobFile}`);
  const { owner } = lockPaths(jobFile);
  assert.equal(owner.ownerPid, holder.child.pid);

  holder.child.kill("SIGKILL");
  const holderResult = await holder.completion;
  assert.equal(holderResult.signal, "SIGKILL", holderResult.stderr);
  await waitFor(
    () => !childIdentityMatches(owner.ownerPid, owner.ownerIdentity),
    `dead owner identity for pid ${owner.ownerPid}`
  );

  const guardFile = path.join(sandbox.root, "record.guard");
  const updaters = Array.from({ length: 4 }, () => runChild(incrementChild, [stateModulePath, jobFile, guardFile]));
  t.after(() => {
    for (const updater of updaters) {
      try {
        updater.child.kill("SIGKILL");
      } catch {}
    }
  });
  const results = await Promise.all(updaters.map((updater) => updater.completion));
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr);
  }
  assert.equal(readJobRecordFile(jobFile).revision, 4);
  assert.equal(fs.existsSync(`${jobFile}.lock`), false);
  assert.equal(fs.existsSync(guardFile), false);
  assert.deepEqual(fs.readdirSync(path.dirname(jobFile)).filter((entry) => entry.startsWith(`${path.basename(jobFile)}.lock.reap.`)), []);
});

test("a vanished reaper claim staging directory is a lost race", (t) => {
  const sandbox = makeSandbox(t);
  const source = `
import fs from "node:fs";
import path from "node:path";
const [stateUrl, identityUrl, jobFile, failureCode] = process.argv.slice(1);
const state = await import(stateUrl);
const { getProcessIdentity } = await import(identityUrl);
const lockDir = jobFile + ".lock";
const token = "a".repeat(32);
const ownerDir = lockDir + ".owner." + token;
const ownerIdentity = { ...getProcessIdentity(process.pid), commandHash: "0".repeat(64) };
fs.mkdirSync(ownerDir);
fs.writeFileSync(path.join(ownerDir, "owner.json"), JSON.stringify({ version: 1, token, ownerPid: process.pid, ownerIdentity }) + "\\n");
fs.symlinkSync(path.basename(ownerDir), lockDir, "dir");
const originalRenameSync = fs.renameSync;
let injected = false;
fs.renameSync = function renameWithoutStaging(from, to) {
  if (!injected && String(from).includes(".reap.") && String(from).endsWith(".tmp")) {
    injected = true;
    fs.rmSync(path.dirname(from), { recursive: true, force: true });
    if (failureCode !== "ENOENT") {
      const error = new Error("claim staging disappeared");
      error.code = failureCode;
      throw error;
    }
  }
  return originalRenameSync.call(this, from, to);
};
const record = state.updateJobRecordFile(jobFile, { revision: 1 });
const leftovers = fs.readdirSync(path.dirname(lockDir)).filter((entry) => entry.startsWith(path.basename(lockDir) + ".reap."));
process.stdout.write(JSON.stringify({ injected, revision: record.revision, leftovers }));
`;
  for (const code of ["ENOENT", "EINVAL", "ENOTDIR", "ENOTEMPTY"]) {
    const jobFile = makeRecord(sandbox, `vanished-reaper-staging-${code.toLowerCase()}`);
    const result = runChildSync(source, [stateModulePath, processIdentityModuleUrl, jobFile, code]);
    assert.equal(result.status, 0, `${code}: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), { injected: true, revision: 1, leftovers: [] }, code);
  }
});

test("a dead reaper claim is succeeded without wedging recovery", async (t) => {
  const sandbox = makeSandbox(t);
  const jobFile = makeRecord(sandbox, "dead-reaper");
  const readyFile = path.join(sandbox.root, "dead-reaper-ready");
  const releaseFile = path.join(sandbox.root, "dead-reaper-release");
  const holder = runChild(heldLockChild, [stateModulePath, jobFile, readyFile, releaseFile]);
  t.after(() => holder.child.kill("SIGKILL"));
  await waitForPath(readyFile);
  const { lockDir, ownerDir, owner } = lockPaths(jobFile);
  assert.equal(childIdentityMatches(owner.ownerPid, owner.ownerIdentity), true);
  holder.child.kill("SIGKILL");
  await holder.completion;

  const claimSlot = `${lockDir}.reap.${owner.token}`;
  const claimToken = "c".repeat(32);
  const claimOwnerDir = `${claimSlot}.owner.${claimToken}`;
  fs.mkdirSync(claimOwnerDir);
  fs.writeFileSync(path.join(claimOwnerDir, "owner.json"), `${JSON.stringify({ version: 1, token: claimToken, ownerPid: owner.ownerPid, ownerIdentity: owner.ownerIdentity })}\n`);
  fs.symlinkSync(path.basename(claimOwnerDir), claimSlot, "dir");

  assert.equal(updateRecordInChild(jobFile, { revision: 1 }).record.revision, 1);
  assert.equal(fs.existsSync(lockDir), false);
  assert.equal(fs.existsSync(ownerDir), false);
  assert.equal(fs.existsSync(claimSlot), false);
  assert.equal(fs.existsSync(claimOwnerDir), false);
});

test("a reused live PID cannot retain a replaced owner identity", (t) => {
  const sandbox = makeSandbox(t);
  const jobFile = makeRecord(sandbox, "replaced-owner");
  const source = `
import fs from "node:fs";
import path from "node:path";
const [stateUrl, identityUrl, jobFile] = process.argv.slice(1);
const state = await import(stateUrl);
const { getProcessIdentity, processIdentityMatches } = await import(identityUrl);
const lockDir = jobFile + ".lock";
const token = "a".repeat(32);
const ownerDir = lockDir + ".owner." + token;
const ownerIdentity = getProcessIdentity(process.pid);
const replacedIdentity = { ...ownerIdentity, commandHash: "0".repeat(64) };
fs.mkdirSync(ownerDir);
fs.writeFileSync(path.join(ownerDir, "owner.json"), JSON.stringify({ version: 1, token, ownerPid: process.pid, ownerIdentity: replacedIdentity }) + "\\n");
fs.symlinkSync(path.basename(ownerDir), lockDir, "dir");
const record = state.updateJobRecordFile(jobFile, { revision: 1 });
process.stdout.write(JSON.stringify({ matches: processIdentityMatches(process.pid, replacedIdentity), record, lockExists: fs.existsSync(lockDir), ownerExists: fs.existsSync(ownerDir) }));
`;
  const result = runChildSync(source, [stateModulePath, processIdentityModuleUrl, jobFile]);
  assert.equal(result.status, 0, result.stderr);
  const outcome = JSON.parse(result.stdout);
  assert.equal(outcome.matches, false);
  assert.equal(outcome.record.revision, 1);
  assert.equal(outcome.lockExists, false);
  assert.equal(outcome.ownerExists, false);
});

test("an old holder cannot release a successor lock with another token", async (t) => {
  const sandbox = makeSandbox(t);
  const jobFile = makeRecord(sandbox, "successor-owner");
  const readyFile = path.join(sandbox.root, "successor-ready");
  const releaseFile = path.join(sandbox.root, "successor-release");
  const holder = runChild(heldLockChild, [stateModulePath, jobFile, readyFile, releaseFile]);
  t.after(() => holder.child.kill("SIGKILL"));
  await waitForPath(readyFile);
  const old = lockPaths(jobFile);
  fs.unlinkSync(old.lockDir);

  const token = "b".repeat(32);
  const ownerDir = `${old.lockDir}.owner.${token}`;
  const successor = { version: 1, token, ownerPid: process.pid, ownerIdentity: childProcessIdentity(process.pid) };
  fs.mkdirSync(ownerDir);
  fs.writeFileSync(path.join(ownerDir, "owner.json"), `${JSON.stringify(successor)}\n`);
  fs.symlinkSync(path.basename(ownerDir), old.lockDir, "dir");
  fs.writeFileSync(releaseFile, "release");

  const result = await holder.completion;
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(old.lockDir, "owner.json"), "utf8")), successor);
  fs.unlinkSync(old.lockDir);
  fs.rmSync(ownerDir, { recursive: true, force: true });
  fs.rmSync(old.ownerDir, { recursive: true, force: true });
});

test("an unreadable linked lock fails closed without being unlinked", (t) => {
  const sandbox = makeSandbox(t);
  const corruptJob = makeRecord(sandbox, "corrupt-lock");
  const corruptLock = `${corruptJob}.lock`;
  const corruptOwner = `${corruptLock}.owner.${"d".repeat(32)}`;
  fs.mkdirSync(corruptOwner);
  fs.writeFileSync(path.join(corruptOwner, "owner.json"), "{broken\n");
  fs.symlinkSync(path.basename(corruptOwner), corruptLock, "dir");
  const staleTime = new Date(Date.now() - 11000);
  fs.utimesSync(corruptOwner, staleTime, staleTime);
  fs.lutimesSync(corruptLock, staleTime, staleTime);

  const result = updateRecordInChild(corruptJob, { revision: 1 }, { GROK_COMPANION_LOCK_TIMEOUT_MS: "100" });
  assert.match(result.message, /Timed out waiting for the job record lock/);
  assert.equal(fs.lstatSync(corruptLock).isSymbolicLink(), true);
  assert.equal(fs.existsSync(corruptOwner), true);
});

test("a held job record lock times out a second acquirer within the configured ceiling", async (t) => {
  const sandbox = makeSandbox(t);
  const jobFile = makeRecord(sandbox, "contended-lock");
  const readyFile = path.join(sandbox.root, "contention-ready");
  const releaseFile = path.join(sandbox.root, "contention-release");
  const waiterReadyFile = path.join(sandbox.root, "contention-waiter-ready");
  const timeoutMs = 3000;
  const holder = runChild(heldLockChild, [stateModulePath, jobFile, readyFile, releaseFile]);
  t.after(() => holder.child.kill("SIGKILL"));

  await waitForPath(readyFile);
  const waiter = runChild(lockTimeoutChild, [stateModulePath, jobFile, waiterReadyFile], childEnv({
    GROK_COMPANION_LOCK_TIMEOUT_MS: String(timeoutMs)
  }));
  await waitForPath(waiterReadyFile);
  const result = await waitForCompletion(waiter.completion, timeoutMs + 5000);
  assert.equal(result.code, 0, result.stderr);
  const outcome = JSON.parse(result.stdout);
  assert.match(outcome.message, /Timed out waiting for the job record lock at/);
  assert.ok(outcome.message.includes(`Held by pid ${holder.child.pid} (alive)`), outcome.message);
  assert.ok(outcome.message.includes(process.platform === "linux" ? path.basename(process.execPath) : `process-${holder.child.pid}`), outcome.message);
  assert.ok(outcome.elapsedMs >= timeoutMs, `Expected the waiter to wait for at least ${timeoutMs}ms, took ${outcome.elapsedMs}ms.`);
  assert.ok(outcome.elapsedMs <= timeoutMs + 5000, `Expected the waiter to finish near ${timeoutMs}ms, took ${outcome.elapsedMs}ms.`);

  fs.writeFileSync(releaseFile, "release\n");
  const holderResult = await holder.completion;
  assert.equal(holderResult.code, 0, holderResult.stderr);
});

test("GROK_COMPANION_LOCK_TIMEOUT_MS overrides the default lock timeout", () => {
  assert.equal(resolveLockTimeoutMs({ GROK_COMPANION_LOCK_TIMEOUT_MS: "1" }), 1);
  assert.equal(resolveLockTimeoutMs({ GROK_COMPANION_LOCK_TIMEOUT_MS: "7500" }), 7500);
});

test("lock candidate publication retries a vanished staging directory and propagates other errors", (t) => {
  const sandbox = makeSandbox(t);
  const source = `
import fs from "node:fs";
const [stateUrl, jobFile, failureCode] = process.argv.slice(1);
const state = await import(stateUrl);
const originalRenameSync = fs.renameSync;
let injected = false;
fs.renameSync = function renameWithoutStaging(from, to) {
  if (!injected && String(from).includes(".lock.owner.") && String(from).includes(".prepare.") && !String(to).endsWith("/owner.json")) {
    injected = true;
    if (failureCode === "ENOENT") {
      fs.rmSync(from, { recursive: true, force: true });
    } else {
      throw Object.assign(new Error("injected publication failure"), { code: failureCode });
    }
  }
  return originalRenameSync.call(this, from, to);
};
let record;
let errorCode;
try {
  record = state.updateJobRecordFile(jobFile, { revision: 1 });
} catch (error) {
  errorCode = error.code;
}
process.stdout.write(JSON.stringify({ injected, revision: record?.revision, errorCode, lockExists: fs.existsSync(jobFile + ".lock") }));
`;
  for (const code of ["ENOENT", "EIO"]) {
    const jobFile = makeRecord(sandbox, `publication-${code.toLowerCase()}`);
    const result = runChildSync(source, [stateModulePath, jobFile, code]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), code === "ENOENT"
      ? { injected: true, revision: 1, lockExists: false }
      : { injected: true, errorCode: "EIO", lockExists: false });
    assert.deepEqual(fs.readdirSync(path.dirname(jobFile)).filter((entry) => entry.startsWith(`${path.basename(jobFile)}.lock.owner.`)), []);
  }
});

test("an invalid GROK_COMPANION_LOCK_TIMEOUT_MS falls back to the default", () => {
  assert.equal(resolveLockTimeoutMs({}), DEFAULT_LOCK_TIMEOUT_MS);
  assert.equal(resolveLockTimeoutMs({ GROK_COMPANION_LOCK_TIMEOUT_MS: "invalid" }), DEFAULT_LOCK_TIMEOUT_MS);
  assert.equal(resolveLockTimeoutMs({ GROK_COMPANION_LOCK_TIMEOUT_MS: "0" }), DEFAULT_LOCK_TIMEOUT_MS);
  assert.equal(resolveLockTimeoutMs({ GROK_COMPANION_LOCK_TIMEOUT_MS: "-5" }), DEFAULT_LOCK_TIMEOUT_MS);
  assert.equal(resolveLockTimeoutMs({ GROK_COMPANION_LOCK_TIMEOUT_MS: "1.5" }), DEFAULT_LOCK_TIMEOUT_MS);
});

test("release cleanup failures do not lose a completed update and stale owners are scavenged", (t) => {
  const sandbox = makeSandbox(t);
  const jobFile = makeRecord(sandbox, "release-cleanup");
  const outcome = updateRecordWithCleanupFailureInChild(jobFile);
  const { failedOwnerDir, record: updated } = outcome;
  assert.equal(updated.revision, 1);
  assert.ok(failedOwnerDir);
  assert.equal(fs.existsSync(`${jobFile}.lock`), false);
  assert.equal(fs.existsSync(failedOwnerDir), true, failedOwnerDir);

  const staleTime = new Date(Date.now() - 11000);
  fs.utimesSync(failedOwnerDir, staleTime, staleTime);
  assert.equal(updateRecordInChild(jobFile, { revision: 2 }).record.revision, 2);
  assert.equal(fs.existsSync(failedOwnerDir), false);
});


test("reaper does not claim a lock after its dead owner is replaced", (t) => {
  const sandbox = makeSandbox(t);
  const jobFile = makeRecord(sandbox, "reaper-successor");
  const source = `
import fs from "node:fs";
import path from "node:path";
const [stateUrl, identityUrl, file] = process.argv.slice(1);
const state = await import(stateUrl);
const { getProcessIdentity } = await import(identityUrl);
const lock = file + ".lock";
const deadToken = "a".repeat(32);
const nextToken = "b".repeat(32);
const identity = getProcessIdentity(process.pid);
function owner(token, ownerIdentity) {
  const dir = lock + ".owner." + token;
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ version: 1, token, ownerPid: process.pid, ownerIdentity }));
  return dir;
}
const deadDir = owner(deadToken, { ...identity, commandHash: "0".repeat(64) });
const nextDir = owner(nextToken, identity);
fs.symlinkSync(path.basename(deadDir), lock, "dir");
const originalSymlink = fs.symlinkSync;
let replaced = false;
fs.symlinkSync = function(target, link, ...args) {
  if (!replaced && link === lock + ".reap." + deadToken) {
    replaced = true;
    fs.unlinkSync(lock);
    originalSymlink.call(this, path.basename(nextDir), lock, "dir");
  }
  return originalSymlink.call(this, target, link, ...args);
};
let message;
try { state.updateJobRecordFile(file, { revision: 1 }); }
catch (error) { message = error.message; }
process.stdout.write(JSON.stringify({ replaced, message, target: fs.readlinkSync(lock), revision: state.readJobRecordFile(file).revision ?? null }));
`;
  const result = runChildSync(source, [stateModulePath, processIdentityModuleUrl, jobFile], { GROK_COMPANION_LOCK_TIMEOUT_MS: "200" });
  assert.equal(result.status, 0, result.stderr);
  const outcome = JSON.parse(result.stdout);
  assert.equal(outcome.replaced, true);
  assert.match(outcome.message, /Timed out waiting for the job record lock/);
  assert.equal(outcome.target, `${path.basename(jobFile)}.lock.owner.${"b".repeat(32)}`);
  assert.equal(outcome.revision, null);
});

test("atomic job writes sync the file before rename and directory after", (t) => {
  const sandbox = makeSandbox(t);
  const file = makeRecord(sandbox, "durable-write");
  const source = `
import fs from "node:fs";
const [stateUrl, file] = process.argv.slice(1);
const state = await import(stateUrl);
const originalSync = fs.fsyncSync;
const originalRename = fs.renameSync;
const events = [];
fs.fsyncSync = function(fd) {
  events.push(fs.fstatSync(fd).isDirectory() ? "dir" : "file");
  return originalSync.call(this, fd);
};
fs.renameSync = function(from, to) {
  if (to === file) events.push("rename");
  return originalRename.call(this, from, to);
};
state.writeJobRecordFile(file, { ...state.readJobRecordFile(file), revision: 1 });
process.stdout.write(JSON.stringify(events));
`;
  const result = runChildSync(source, [stateModulePath, file]);
  assert.equal(result.status, 0, result.stderr);
  const events = JSON.parse(result.stdout);
  const rename = events.indexOf("rename");
  assert.ok(rename > 0, JSON.stringify(events));
  assert.equal(events[rename - 1], "file");
  assert.equal(events[rename + 1], "dir");
});

test("hourly Grok sweep removes only old dead leases and old monitor markers", (t) => {
  const sandbox = makeSandbox(t);
  const { dataDir, workDir } = sandbox;
  const now = Date.now();
  const old = new Date(now - 31 * 24 * 60 * 60 * 1000);
  const deadJob = makeRecord(sandbox, "dead-lease-owner");
  fs.writeFileSync(deadJob, JSON.stringify({ ...readJobRecordFile(deadJob), pid: 99999999, pidIdentity: null, createdAt: old.toISOString() }));
  const liveJob = makeRecord(sandbox, "live-lease-owner");
  fs.writeFileSync(liveJob, JSON.stringify({ ...readJobRecordFile(liveJob), pid: process.pid, pidIdentity: childProcessIdentity(process.pid), createdAt: old.toISOString() }));
  const leaseDir = path.dirname(resumeSessionLeasePath(dataDir, workDir, "dead"));
  fs.mkdirSync(leaseDir, { recursive: true });
  function lease(sessionId, ownerJobId, stale) {
    const file = resumeSessionLeasePath(dataDir, workDir, sessionId);
    fs.writeFileSync(file, JSON.stringify({ version: 1, sessionId, ownerJobId, claimedAt: old.toISOString() }));
    if (stale) fs.utimesSync(file, old, old);
    return file;
  }
  const dead = lease("dead", "dead-lease-owner", true);
  const live = lease("live", "live-lease-owner", true);
  const recent = lease("recent", "dead-lease-owner", false);
  const stateDir = path.dirname(leaseDir);
  const oldMarker = path.join(stateDir, "jobs-monitor-announced.old.json");
  const newMarker = path.join(stateDir, "jobs-monitor-announced.new.json");
  fs.writeFileSync(oldMarker, "{}");
  fs.writeFileSync(newMarker, "{}");
  fs.utimesSync(oldMarker, old, old);
  const startup = () => {
    const source = `
const [stateUrl, dataDir] = process.argv.slice(1);
const { ensurePrivateDataDir } = await import(stateUrl);
process.stdout.write(ensurePrivateDataDir(dataDir));
`;
    const result = runChildSync(source, [stateModulePath, dataDir]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, dataDir);
  };
  startup();
  const stampedAt = JSON.parse(fs.readFileSync(path.join(dataDir, ".grok-state-sweep.json"), "utf8")).sweptAt;
  assert.ok(stampedAt >= now);
  assert.equal(fs.existsSync(dead), false);
  assert.equal(fs.existsSync(live), true);
  assert.equal(fs.existsSync(recent), true);
  assert.equal(fs.existsSync(oldMarker), false);
  assert.equal(fs.existsSync(newMarker), true);
  fs.writeFileSync(oldMarker, "{}");
  fs.utimesSync(oldMarker, old, old);
  startup();
  assert.equal(fs.existsSync(oldMarker), true);
  fs.writeFileSync(path.join(dataDir, ".grok-state-sweep.json"), JSON.stringify({ sweptAt: stampedAt - 60 * 60 * 1000 - 1 }));
  startup();
  assert.equal(fs.existsSync(oldMarker), false);
});
