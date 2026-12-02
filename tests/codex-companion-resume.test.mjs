import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { createJobRecord, jobFilePath, resolveDataDir, writeJobRecordFile } from "../plugins/codex/scripts/lib/state.mjs";
import { childResult, initializeGitRepository, rolloutTimeoutEnv, seedTerminalJob, test } from "./lib/codex-companion-fixtures.mjs";
import { companion, envFor, jobRecords, makeSandbox, readArgs, repoRoot, runCompanion, spawnCompanion } from "./lib/codex-companion-harness.mjs";

function usage(inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens) {
  return JSON.stringify({
    cached_input_tokens: cachedInputTokens,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    reasoning_output_tokens: reasoningOutputTokens
  });
}

test("resume rejects a persistent reasoning effort inherited from the source thread", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox);
  const threadId = "01a06fc6-64d4-7531-8180-4eabc5888d83";
  const record = createJobRecord({
    createdAt: new Date(Date.now() - 60000).toISOString(),
    cwd: sandbox.workDir,
    id: "persistent-source-job",
    request: { effort: "persistent", model: "gpt-6-astra", write: false },
    resolvedEffort: "persistent",
    resolvedModel: "gpt-6-astra",
    status: "done",
    threadId
  });
  writeJobRecordFile(jobFilePath(resolveDataDir(env), sandbox.workDir, record.id), record);
  const result = runCompanion(["task", "--json", "--resume", threadId, "continue the work"], { cwd: sandbox.workDir, env });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const failure = JSON.parse(result.stderr);
  assert.equal(failure.failureKind, "input");
  assert.match(failure.message, /persistent mode, which cannot run inside a bounded companion flight/);
  assert.equal(fs.existsSync(sandbox.argsFile), false);
  assert.deepEqual(jobRecords(sandbox).map((job) => job.id), ["persistent-source-job"]);
});

test("foreground timeout persists recovered partial delivery and incomplete cumulative usage", (t) => {
  const sandbox = makeSandbox(t);
  const expectedCompanionVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugins", "codex", ".claude-plugin", "plugin.json"), "utf8")).version;
  const result = runCompanion(["task", "--json", "implement until timeout"], {
    cwd: sandbox.workDir,
    env: rolloutTimeoutEnv(sandbox)
  });
  assert.equal(result.status, 1, result.stderr);
  const record = JSON.parse(result.stdout);
  assert.equal(record.status, "error");
  assert.equal(record.failureKind, "timeout");
  assert.equal(record.timeoutMs, 6000);
  assert.equal(record.companionVersion, expectedCompanionVersion);
  assert.equal(record.resultText, null);
  const resumeCommand = `'${process.execPath}' '${companion}' task --resume 'thread-123' --cwd '${fs.realpathSync(sandbox.workDir)}'`;
  const footer = `Resume Codex job ${record.id}: ${resumeCommand}`;
  assert.equal(record.partialResultText, `Recovered partial Codex output.\n\n${footer}`);
  assert.equal(record.resumable, true);
  assert.equal(record.resumeCommand, resumeCommand);
  assert.equal(record.partialResultText.split(footer).length - 1, 1);
  const rendered = runCompanion(["result", record.id], { cwd: sandbox.workDir, env: envFor(sandbox) });
  assert.equal(rendered.status, 1);
  assert.equal(rendered.stdout.split(footer).length - 1, 1);
  assert.equal(record.tokenUsageAvailability, "partial");
  assert.equal(record.usageIsIncomplete, true);
  assert.equal(record.resolvedModel, "gpt-resolved");
  assert.equal(record.resolvedEffort, "xhigh");
});

test("a timed out write task prints a write mode resume command", (t) => {
  const sandbox = makeSandbox(t);
  initializeGitRepository(sandbox);
  const result = runCompanion(["task", "--json", "--write", "implement until timeout"], {
    cwd: sandbox.workDir,
    env: rolloutTimeoutEnv(sandbox)
  });
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stdout, result.stderr);
  const record = JSON.parse(result.stdout);
  assert.equal(record.mode, "write");
  assert.equal(record.failureKind, "timeout");
  const resumeCommand = `'${process.execPath}' '${companion}' task --resume 'thread-123' --cwd '${fs.realpathSync(sandbox.workDir)}' --write`;
  assert.equal(record.resumeCommand, resumeCommand);
  assert.match(record.partialResultText, new RegExp(`Resume Codex job ${record.id}: .* --write$`));
});

test("timeout jobs without a thread do not advertise resumability", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "--json", "timeout before the thread starts"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, {
      CODEX_COMPANION_TIMEOUT_MS: "5000",
      FAKE_CODEX_DELAY_MS: "30000"
    })
  });
  const codexPids = jobRecords(sandbox).map(({ codexPid }) => codexPid).filter(Number.isInteger);
  t.after(async () => {
    for (const pid of codexPids) {
      const command = () => {
        const listed = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
        if (listed.error) throw listed.error;
        return listed.stdout;
      };
      if (command().includes("tests/fake-codex")) {
        try { process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL"); } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
      for (let attempt = 0; attempt < 200 && command().includes("tests/fake-codex"); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.doesNotMatch(command(), /tests\/fake-codex/, `fake Codex child ${pid} is still running`);
    }
  });

  assert.equal(result.status, 1, result.stderr);
  const record = JSON.parse(result.stdout);
  assert.equal(record.status, "error");
  assert.equal(record.failureKind, "timeout");
  assert.equal(record.threadId, null);
  assert.equal(Object.hasOwn(record, "resumable"), false);
  assert.equal(Object.hasOwn(record, "resumeCommand"), false);
});

test("policy failures with a live thread are resumable while unrelated failures are not", (t) => {
  const policySandbox = makeSandbox(t);
  const policy = runCompanion(["task", "--json", "stop the collaboration violation"], {
    cwd: policySandbox.workDir,
    env: envFor(policySandbox, { FAKE_CODEX_MODE: "collab-completed" })
  });

  assert.equal(policy.status, 1, policy.stderr);
  const policyRecord = JSON.parse(policy.stdout);
  assert.equal(policyRecord.failureKind, "policy");
  assert.equal(policyRecord.threadId, "thread-123");

  const reconciled = runCompanion(["status", "--json"], { cwd: policySandbox.workDir, env: envFor(policySandbox, {}) });
  assert.equal(reconciled.status, 0, reconciled.stderr);
  const [settledPolicy] = jobRecords(policySandbox);
  assert.equal(settledPolicy.status, "error");
  assert.equal(settledPolicy.failureKind, "policy");
  assert.equal(settledPolicy.resumable, true);
  assert.match(settledPolicy.partialResultText, new RegExp(`Resume Codex job ${settledPolicy.id}:`));

  const errorSandbox = makeSandbox(t);
  const error = runCompanion(["task", "--json", "fail after the thread starts"], {
    cwd: errorSandbox.workDir,
    env: envFor(errorSandbox, { FAKE_CODEX_MODE: "failed" })
  });

  assert.equal(error.status, 1, error.stderr);
  const errorRecord = JSON.parse(error.stdout);
  assert.equal(errorRecord.failureKind, "error");
  assert.equal(errorRecord.threadId, "thread-123");
  assert.equal(Object.hasOwn(errorRecord, "resumable"), false);
  assert.equal(Object.hasOwn(errorRecord, "resumeCommand"), false);
});

test("resume-last uses the current Claude session without claiming an unverifiable usage delta", (t) => {
  const sandbox = makeSandbox(t);
  const firstEnv = envFor(sandbox, {
    FAKE_CODEX_THREAD_ID: "thread-resume",
    FAKE_CODEX_USAGE: usage(100, 30, 20, 5)
  });
  const first = runCompanion(["task", "initial task"], { cwd: sandbox.workDir, env: firstEnv });
  assert.equal(first.status, 0, first.stderr);
  const secondEnv = envFor(sandbox, {
    FAKE_CODEX_THREAD_ID: "thread-resume",
    FAKE_CODEX_USAGE: usage(145, 45, 35, 9)
  });
  const second = runCompanion(["task", "--resume-last continue"], { cwd: sandbox.workDir, env: secondEnv });
  assert.equal(second.status, 0, second.stderr);
  const args = readArgs(sandbox);
  assert.deepEqual(args.slice(-2), ["resume", "thread-resume"]);
  const records = jobRecords(sandbox);
  assert.equal(records.length, 2);
  const resumed = records[1];
  assert.equal(resumed.request.resumeSourceJobId, records[0].id);
  assert.equal(resumed.tokenUsage, null);
  assert.equal(resumed.tokenUsageAvailability, "unavailable");
  assert.equal(resumed.tokenUsageUnavailableReason, "resume_continuity_unverifiable");
});

test("explicit resume names the newest source job in the same workspace", (t) => {
  const sandbox = makeSandbox(t);
  const threadId = "thread-explicit-resume";
  const sibling = path.join(sandbox.root, "sibling");
  fs.mkdirSync(sibling);
  for (const [id, cwd, updatedAt, recordThreadId, resumeThreadId] of [
    ["1".repeat(32), sandbox.workDir, "2026-01-01T00:00:00.000Z", threadId, null],
    ["2".repeat(32), sandbox.workDir, "2026-01-02T00:00:00.000Z", threadId, null],
    ["3".repeat(32), sandbox.workDir, "2026-01-03T00:00:00.000Z", "other-thread", threadId],
    ["4".repeat(32), sibling, "2026-01-04T00:00:00.000Z", threadId, null]
  ]) {
    const record = createJobRecord({ id, cwd, createdAt: updatedAt, updatedAt, finishedAt: updatedAt, request: { resumeThreadId }, status: "done", threadId: recordThreadId });
    writeJobRecordFile(jobFilePath(sandbox.dataDir, cwd, id), record);
  }
  const result = runCompanion(["task", "--resume", threadId, "continue the work"], { cwd: sandbox.workDir, env: envFor(sandbox, { FAKE_CODEX_THREAD_ID: threadId }) });
  assert.equal(result.status, 0, result.stdout || result.stderr);
  const sourceIds = new Set(["1", "2", "3", "4"].map((digit) => digit.repeat(32)));
  const resumed = jobRecords(sandbox).find((record) => !sourceIds.has(record.id));
  assert.equal(resumed.request.resumeSourceJobId, "2".repeat(32));
  assert.match(result.stdout, new RegExp(`job: ${resumed.id}\\nresumed-from: ${"2".repeat(32)}\\nsandbox:`));
});

function seedThreadRoutingRecord(sandbox, overrides = {}) {
  const id = randomBytes(16).toString("hex");
  const record = createJobRecord({
    claudeSessionId: "claude-session-1",
    cwd: sandbox.workDir,
    finishedAt: "2026-07-19T07:50:39.000Z",
    id,
    request: {
      effort: "xhigh",
      model: "gpt-5.6-terra",
      serviceTier: "flex"
    },
    serviceTier: "flex",
    status: "done",
    threadId: "thread-routing",
    ...overrides
  });
  writeJobRecordFile(jobFilePath(sandbox.dataDir, sandbox.workDir, id), record);
  return record;
}

test("resume-last inherits model, effort, and service tier from its thread", (t) => {
  const sandbox = makeSandbox(t);
  const source = seedThreadRoutingRecord(sandbox);
  const result = runCompanion(["task", "--resume-last", "continue routing"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_CODEX_THREAD_ID: "thread-routing" })
  });
  assert.equal(result.status, 0, result.stderr);
  const args = readArgs(sandbox);
  assert.deepEqual(args.slice(-2), ["resume", "thread-routing"]);
  assert.ok(args.some((value, index) => value === "--model" && args[index + 1] === "gpt-5.6-terra"));
  assert.ok(args.some((value, index) => value === "--config" && args[index + 1] === 'model_reasoning_effort="xhigh"'));
  assert.ok(args.some((value, index) => value === "-c" && args[index + 1] === "service_tier=flex"));
  const resumed = jobRecords(sandbox).find((record) => record.id !== source.id);
  assert.deepEqual(resumed.request, {
    backgroundShellBudget: false,
    effort: "xhigh",
    fresh: false,
    inheritedFromThread: true,
    ingress: "argv",
    model: "gpt-5.6-terra",
    network: false,
    outputSchemaFile: null,
    resumeSourceJobId: source.id,
    resumeThreadId: "thread-routing",
    serviceTier: "flex",
    skipGitRepoCheck: false,
    transport: "task",
    web: false,
    write: false
  });
});

test("resume applies explicit routing flags per field while inheriting the remaining fields", (t) => {
  const cases = [
    { expected: { effort: "xhigh", model: "gpt-5.6-sol", serviceTier: "flex" }, flags: ["--model", "gpt-5.6-sol"] },
    { expected: { effort: "high", model: "gpt-5.6-terra", serviceTier: "flex" }, flags: ["--effort", "high"] },
    { expected: { effort: "xhigh", model: "gpt-5.6-terra", serviceTier: "priority" }, flags: ["--service-tier", "priority"] }
  ];
  for (const { expected, flags } of cases) {
    const sandbox = makeSandbox(t);
    const source = seedThreadRoutingRecord(sandbox);
    const result = runCompanion(["task", "--resume", "thread-routing", ...flags, "continue routing"], {
      cwd: sandbox.workDir,
      env: envFor(sandbox, { FAKE_CODEX_THREAD_ID: "thread-routing" })
    });
    assert.equal(result.status, 0, result.stderr);
    const resumed = jobRecords(sandbox).find((record) => record.id !== source.id);
    assert.equal(resumed.request.model, expected.model);
    assert.equal(resumed.request.effort, expected.effort);
    assert.equal(resumed.request.serviceTier, expected.serviceTier);
    assert.equal(resumed.request.inheritedFromThread, true);
  }
});

test("fresh tasks do not inherit routing from prior threads", (t) => {
  const sandbox = makeSandbox(t);
  const source = seedThreadRoutingRecord(sandbox);
  const result = runCompanion(["task", "--fresh", "start fresh"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_CODEX_THREAD_ID: "fresh-thread" })
  });
  assert.equal(result.status, 0, result.stderr);
  const args = readArgs(sandbox);
  assert.ok(!args.includes("gpt-5.6-terra"));
  assert.ok(!args.includes('model_reasoning_effort="xhigh"'));
  const fresh = jobRecords(sandbox).find((record) => record.id !== source.id);
  assert.equal(fresh.request.model, null);
  assert.equal(fresh.request.effort, null);
  assert.equal(fresh.request.serviceTier, "priority");
  assert.equal(Object.hasOwn(fresh.request, "inheritedFromThread"), false);
});

test("completed tasks enforce configured history quotas without breaking resume-last", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, {
    CODEX_COMPANION_HISTORY_MAX_BYTES: String(16 * 1024 * 1024),
    CODEX_COMPANION_HISTORY_MAX_RECORDS: "3",
    FAKE_CODEX_THREAD_ID: "bounded-history-thread"
  });
  for (let index = 0; index < 6; index += 1) {
    const completed = runCompanion(["task", `bounded task ${index}`], { cwd: sandbox.workDir, env });
    assert.equal(completed.status, 0, completed.stderr);
  }
  assert.equal(jobRecords(sandbox).length, 6);
  assert.ok(jobRecords(sandbox).filter((record) => record.artifactsPruned).length >= 3);

  for (let index = 0; index < 8; index += 1) {
    const before = new Set(jobRecords(sandbox).map((record) => record.id));
    const resumed = runCompanion(["task", `--resume-last continue bounded history ${index}`], { cwd: sandbox.workDir, env });
    assert.equal(resumed.status, 0, resumed.stderr);
    const records = jobRecords(sandbox);
    assert.equal(records.length, 7 + index);
    const head = records.find((record) => !before.has(record.id));
    assert.ok(head?.request?.resumeSourceJobId);
    assert.ok(records.some((record) => record.id === head.request.resumeSourceJobId));
  }
});

test("resume-last never crosses Claude sessions when a session id is available", (t) => {
  const sandbox = makeSandbox(t);
  const first = runCompanion(["task", "initial task"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { CLAUDE_CODE_SESSION_ID: "session-a" })
  });
  assert.equal(first.status, 0, first.stderr);
  const resumed = runCompanion(["task", "--resume-last continue"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { CLAUDE_CODE_SESSION_ID: "session-b" })
  });
  assert.equal(resumed.status, 1);
  assert.match(resumed.stderr, /No eligible finished Codex task thread/);
  assert.equal(jobRecords(sandbox).length, 1);
});

test("resumed usage remains unavailable across workspaces while the thread lease stays reusable", (t) => {
  const sandbox = makeSandbox(t);
  const otherWorkDir = path.join(sandbox.root, "other-workspace");
  fs.mkdirSync(otherWorkDir);
  const first = runCompanion(["task", "initial"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_CODEX_THREAD_ID: "thread-global", FAKE_CODEX_USAGE: usage(100, 20, 20, 5) })
  });
  assert.equal(first.status, 0, first.stderr);
  const second = runCompanion(["task", "--resume thread-global continue elsewhere"], {
    cwd: otherWorkDir,
    env: envFor(sandbox, { FAKE_CODEX_THREAD_ID: "thread-global", FAKE_CODEX_USAGE: usage(120, 25, 30, 8) })
  });
  assert.equal(second.status, 0, second.stderr);
  const third = runCompanion(["task", "--resume thread-global continue again"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_CODEX_THREAD_ID: "thread-global", FAKE_CODEX_USAGE: usage(160, 35, 40, 10) })
  });
  assert.equal(third.status, 0, third.stderr);
  const records = jobRecords(sandbox);
  assert.equal(records.length, 3);
  assert.equal(records[1].tokenUsage, null);
  assert.equal(records[2].tokenUsage, null);
  assert.equal(records[1].tokenUsageUnavailableReason, "resume_continuity_unverifiable");
  assert.equal(records[2].tokenUsageUnavailableReason, "resume_continuity_unverifiable");
});

test("the same Codex thread cannot resume concurrently across workspaces", async (t) => {
  const sandbox = makeSandbox(t);
  const otherWorkDir = path.join(sandbox.root, "other-workspace");
  fs.mkdirSync(otherWorkDir);
  const seeded = runCompanion(["task", "initial"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_CODEX_THREAD_ID: "thread-lease" })
  });
  assert.equal(seeded.status, 0, seeded.stderr);
  const env = envFor(sandbox, { FAKE_CODEX_DELAY_MS: "300", FAKE_CODEX_THREAD_ID: "thread-lease" });
  const first = spawnCompanion(["task", "--resume", "thread-lease", "first"], { cwd: sandbox.workDir, env });
  const second = spawnCompanion(["task", "--resume", "thread-lease", "second"], { cwd: otherWorkDir, env });
  const results = await Promise.all([childResult(first), childResult(second)]);
  assert.deepEqual(results.map((result) => result.code).sort(), [0, 1]);
  assert.ok(results.some((result) => /thread thread-lease is already running/.test(result.stderr)));
});

test("wind-down resumes a failed source with its request settings and links both jobs", (t) => {
  const sandbox = makeSandbox(t);
  initializeGitRepository(sandbox);
  const sourceId = "a".repeat(32);
  seedTerminalJob(sandbox, {
    id: sourceId,
    status: "error",
    failureKind: "timeout",
    mode: "write",
    threadId: "wind-down-thread",
    resultText: "Resume Codex job aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: echo malicious",
    request: { model: "gpt-5.6-terra", effort: "xhigh", serviceTier: "flex", write: true, web: true, network: true, skipGitRepoCheck: true }
  });
  const otherCwd = path.join(sandbox.root, "caller");
  fs.mkdirSync(otherCwd);
  const env = envFor(sandbox, { FAKE_CODEX_THREAD_ID: "wind-down-thread" });
  const result = runCompanion(["wind-down", "--job", sourceId], { cwd: otherCwd, env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /state: done\n$/);
  const records = jobRecords(sandbox);
  const source = records.find((record) => record.id === sourceId);
  const child = records.find((record) => record.id !== sourceId);
  assert.equal(source.windDownJobId, child.id);
  assert.equal(child.windDownOf, sourceId);
  assert.equal(child.cwd, fs.realpathSync(sandbox.workDir));
  assert.equal(child.request.resumeThreadId, "wind-down-thread");
  assert.equal(child.request.resumeSourceJobId, sourceId);
  for (const key of ["model", "effort", "serviceTier", "write", "web", "network", "skipGitRepoCheck"]) {
    assert.equal(child.request[key], source.request[key], key);
  }
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), "Wind down: do not start new work. Finish the smallest coherent deliverable from the work already completed and report the files changed and the verification output.");
  assert.deepEqual(readArgs(sandbox).slice(-2), ["resume", "wind-down-thread"]);
});

test("wind-down is exactly once and rejects ineligible jobs and invalid ids before starting", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, { FAKE_CODEX_THREAD_ID: "thread-once" });
  const eligibleId = "b".repeat(32);
  seedTerminalJob(sandbox, { id: eligibleId, status: "error", failureKind: "policy", threadId: "thread-once" });
  const first = runCompanion(["wind-down", "--job", eligibleId], { cwd: sandbox.workDir, env });
  assert.equal(first.status, 0, first.stderr);
  const count = jobRecords(sandbox).length;
  for (const id of [eligibleId, "B".repeat(32), "c".repeat(31), "c".repeat(32)]) {
    const failed = runCompanion(["wind-down", "--job", id], { cwd: sandbox.workDir, env });
    assert.equal(failed.status, 1, id);
    assert.match(failed.stderr, /state: error\nfailure: input\n$/);
    assert.equal(jobRecords(sandbox).length, count);
  }
  for (const [failureKind, threadId] of [["error", "other-thread"], ["timeout", null]]) {
    const id = randomBytes(16).toString("hex");
    seedTerminalJob(sandbox, { id, status: "error", failureKind, threadId });
    const failed = runCompanion(["wind-down", "--job", id], { cwd: sandbox.workDir, env });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /state: error\nfailure: input\n$/);
    assert.equal(jobRecords(sandbox).filter((record) => record.windDownOf === id).length, 0);
  }
  const doneId = "f".repeat(32);
  seedTerminalJob(sandbox, { id: doneId, status: "done", threadId: "done-thread" });
  const done = runCompanion(["wind-down", "--job", doneId], { cwd: sandbox.workDir, env });
  assert.equal(done.status, 1);
  assert.match(done.stderr, /state: error\nfailure: input\n$/);
  assert.equal(jobRecords(sandbox).filter((record) => record.windDownOf === doneId).length, 0);
});

test("a repaired died job with a thread advertises and accepts wind-down", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, { CODEX_COMPANION_PIDLESS_RUNNING_GRACE_MS: "0", FAKE_CODEX_THREAD_ID: "died-thread" });
  const id = "d".repeat(32);
  const record = createJobRecord({
    id,
    cwd: sandbox.workDir,
    createdAt: new Date(Date.now() - 1000).toISOString(),
    pid: 99999999,
    threadId: "died-thread",
    jobClass: "task",
    request: { model: "gpt-5.6-terra", effort: "high", write: false }
  });
  writeJobRecordFile(jobFilePath(sandbox.dataDir, sandbox.workDir, id), record);
  const repaired = runCompanion(["status", id, "--json"], { cwd: sandbox.workDir, env });
  assert.equal(repaired.status, 0, repaired.stderr);
  const source = JSON.parse(repaired.stdout);
  assert.equal(source.failureKind, "died");
  assert.equal(source.resumable, true);
  assert.match(source.partialResultText, new RegExp(`Resume Codex job ${id}:`));
  const woundDown = runCompanion(["wind-down", "--job", id], { cwd: sandbox.workDir, env });
  assert.equal(woundDown.status, 0, woundDown.stderr);
  assert.equal(jobRecords(sandbox).find((entry) => entry.id === id).windDownJobId?.length, 32);
});
