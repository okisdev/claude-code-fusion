import assert from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  handleInlineDelegationHook,
  normalizeAuditEvent,
  readAuditEvents
} from "../plugins/fusion/scripts/inline-delegation-guard.mjs";
import { messageCode, messageTag, tagMessage } from "../plugins/fusion/scripts/lib/user-messages.mjs";
import { buildSessionReport } from "../plugins/fusion/scripts/lib/stats/reports.mjs";
import { normalizeState } from "../plugins/fusion/scripts/lib/guard/state.mjs";
import { resolveAuditDir, resolveStateDir } from "../plugins/fusion/scripts/lib/guard/config.mjs";
import { ENGINES } from "../plugins/fusion/scripts/lib/engines.mjs";
import { createWorkerRecord, readWorkerRecord, readWorkerSessionState, updateWorkerRecord } from "../plugins/fusion/scripts/lib/worker-state.mjs";
import { handleLifecycleHook } from "../plugins/fusion/scripts/worker-lifecycle.mjs";
import {
  NO_OP_HEARTBEAT_REASON,
  advisoryContext,
  assertMessageTagged,
  assertSingleReplay,
  auditFiles,
  bashPayload,
  createSettledWorker,
  dispatchPayload,
  envFor,
  makeSandbox,
  readAuditLines,
  readAuditRecords,
  readPayload,
  readState,
  repoRoot,
  reviewWaveWorkerEnv,
  run,
  runAsync,
  runAsyncRaw,
  runRaw,
  runStartedVerification,
  script,
  seedInFlightWorker,
  settlementPayload,
  stateFileFor,
  stopReplaySession,
  taskControlPayload,
  testSummary,
  verificationPayload,
  verificationWorker,
  workerStateEnv,
  writeDispatchTranscript,
  writePayload,
  writeRoutingFixture
} from "./lib/inline-delegation-guard-fixtures.mjs";

test("a passing verification resets the write window", (t) => {
  const sandbox = makeSandbox(t, 400_000);
  for (let index = 0; index < 5; index += 1) {
    run(sandbox, writePayload(sandbox));
  }
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 5);

  const verified = run(sandbox, verificationPayload(sandbox));
  assert.strictEqual(verified.status, 0);
  assert.strictEqual(verified.stdout, "");
  assert.strictEqual(verified.stderr, "");
  const reset = readState(sandbox, "session-1");
  assert.strictEqual(reset.writesSinceDispatch, 0);
  assert.strictEqual(reset.writeReplayTokens, 0);
  assert.strictEqual(reset.writeTurnKey, null);

  const sixth = run(sandbox, writePayload(sandbox));
  assert.strictEqual(sixth.stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 1);
  const verifications = readAuditRecords(sandbox).filter((record) => record.event === "verification");
  assert.deepStrictEqual(verifications, [
    {
      schemaVersion: 1,
      at: verifications[0].at,
      session: "session-1",
      event: "verification",
      lane: "main",
      tool: "Bash",
      writeCount: 5,
      dispatchCount: 0,
      budget: 2_000_000,
      replayTokens: 2_000_000,
      evidence: "exit-status"
    }
  ]);
  assert.ok(verifications.every((record) => !Object.hasOwn(record, "messageCode")));
});

test("a verification whose exit status is masked by a later segment does not reset the window", (t) => {
  for (const command of ["npm test 2>&1 | tail -20", "npm test || true", "npm test; git status --short"]) {
    const sandbox = makeSandbox(t);
    for (let index = 0; index < 5; index += 1) {
      run(sandbox, writePayload(sandbox));
    }

    const verification = run(sandbox, verificationPayload(sandbox, { command }));
    if (command.includes("| tail")) assert.match(verification.stdout, /set -o pipefail;/);
    else assert.strictEqual(verification.stdout, "");
    assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 5, command);
    assert.strictEqual(readAuditRecords(sandbox).filter((record) => record.event === "verification").length, 0);
  }
});

for (const { name, command, output } of [
  {
    name: "redirected npm test followed by report filters",
    command: 'npm test 2>&1 > /tmp/x/suite.log; rg "^✖|not ok|^ℹ (tests|pass|fail|skipped)" /tmp/x/suite.log | head -20',
    output: testSummary()
  },
  {
    name: "node test piped to tail",
    command: "node --test --test-timeout=120000 tests/a.test.mjs tests/b.test.mjs 2>&1 | tail -15",
    output: testSummary()
  },
  {
    name: "node test piped to rg",
    command: 'node --test --test-timeout=120000 tests/a.test.mjs 2>&1 | rg "^ℹ (tests|pass|fail)"',
    output: testSummary({ tests: 171, pass: 171, skipped: 0 })
  },
  {
    name: "two node test pipelines after echo segments",
    command: 'S=/tmp/x; echo RUN-A; node --test tests/a.test.mjs 2>&1 | rg "^ℹ "; echo RUN-B; COMPANION_TEST_NO_PROCESS_INSPECTION=1 node --test tests/a.test.mjs 2>&1 | rg "^ℹ "',
    output: testSummary({ tests: 171, pass: 171, skipped: 0 })
  },
  {
    name: "npm test after a manifest generator",
    command: 'node plugins/fusion/scripts/generate-rules-manifest.mjs && npm test 2>&1 | rg "^✖|^ℹ (tests|pass|fail|skipped)"',
    output: testSummary()
  },
  {
    name: "npm test piped to tail with vitest output",
    command: "npm test 2>&1 | tail -20",
    output: "Test Files  3 passed (3)\nTests  42 passed (42)"
  },
  {
    name: "jest piped to tail",
    command: "npx jest --ci 2>&1 | tail -20",
    output: "Tests: 12 passed, 12 total"
  },
  {
    name: "pytest piped to tail",
    command: "pytest -q 2>&1 | tail -5",
    output: "3 passed in 0.12s"
  }
]) {
  test(`an output summary resets an unobservable verification for ${name}`, (t) => {
    const sandbox = makeSandbox(t);
    for (let index = 0; index < 5; index += 1) {
      run(sandbox, writePayload(sandbox));
    }

    const result = run(sandbox, verificationPayload(sandbox, { command, toolResponse: { is_error: false, output } }));
    if (name === "redirected npm test followed by report filters") {
      assert.strictEqual(result.stdout, "");
    } else {
      assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /set -o pipefail;/);
      assert.doesNotMatch(result.stdout, /Automatically accepted/);
    }
    assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 0);
    assert.strictEqual(readAuditRecords(sandbox).filter((record) => record.event === "verification")[0].evidence, "output-summary");
  });
}

for (const { name, command, toolResponse } of [
  {
    name: "a failing npm summary",
    command: 'npm test 2>&1 > /tmp/x/suite.log; rg "^✖|not ok|^ℹ (tests|pass|fail|skipped)" /tmp/x/suite.log | head -20',
    toolResponse: { is_error: false, output: testSummary({ fail: 1 }) }
  },
  {
    name: "a failure marker before a node tail",
    command: "node --test --test-timeout=120000 tests/a.test.mjs tests/b.test.mjs 2>&1 | tail -15",
    toolResponse: { is_error: false, output: testSummary({ failureLine: "✖ a failing test" }) }
  },
  {
    name: "a tool error after rg output",
    command: 'node --test --test-timeout=120000 tests/a.test.mjs 2>&1 | rg "^ℹ (tests|pass|fail)"',
    toolResponse: { is_error: true, output: testSummary({ tests: 171, pass: 171, skipped: 0 }) }
  },
  {
    name: "a TAP failure after two node pipelines",
    command: 'S=/tmp/x; echo RUN-A; node --test tests/a.test.mjs 2>&1 | rg "^ℹ "; echo RUN-B; COMPANION_TEST_NO_PROCESS_INSPECTION=1 node --test tests/a.test.mjs 2>&1 | rg "^ℹ "',
    toolResponse: { is_error: false, output: testSummary({ tests: 171, pass: 171, skipped: 0, failureLine: "not ok 1 - a failing test" }) }
  },
  {
    name: "a failing npm summary after a manifest generator",
    command: 'node plugins/fusion/scripts/generate-rules-manifest.mjs && npm test 2>&1 | rg "^✖|^ℹ (tests|pass|fail|skipped)"',
    toolResponse: { is_error: false, output: testSummary({ fail: 1 }) }
  },
  {
    name: "a failing vitest summary after a passing count",
    command: "npm test 2>&1 | tail -20",
    toolResponse: { is_error: false, output: "Tests  42 passed\nTest Files  1 failed" }
  }
]) {
  test(`an unobservable verification does not reset for ${name}`, (t) => {
    const sandbox = makeSandbox(t);
    for (let index = 0; index < 5; index += 1) {
      run(sandbox, writePayload(sandbox));
    }

    const result = run(sandbox, verificationPayload(sandbox, { command, toolResponse }));
    assert.strictEqual(result.stdout, "");
    assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 5);
    assert.strictEqual(readAuditRecords(sandbox).filter((record) => record.event === "verification").length, 0);
  });
}

test("a verification that ends the command resets the window through every separator", (t) => {
  for (const command of ["pnpm lint && npm test", "echo starting; npm run test:unit", "npm test > /tmp/out 2>&1", "npm test && git status --short", "set -o pipefail; npm test | tail", "set -euo pipefail; npm test 2>&1 | tail -20", "tsc --noEmit"]) {
    const sandbox = makeSandbox(t);
    for (let index = 0; index < 5; index += 1) {
      run(sandbox, writePayload(sandbox));
    }

    run(sandbox, verificationPayload(sandbox, { command }));
    assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 0, command);
    const sixth = run(sandbox, writePayload(sandbox));
    assert.strictEqual(sixth.stdout, "");
    assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 1);
  }
});

test("failed and interrupted verifications do not reset the write window", (t) => {
  for (const toolResponse of [
    { is_error: true }, { is_error: "true" }, { isError: true }, { interrupted: true },
    { exitCode: 1 }, { exit_code: 2 }, { code: -1 }, { returnCode: 3 }
  ]) {
    const sandbox = makeSandbox(t);
    for (let index = 0; index < 5; index += 1) {
      run(sandbox, writePayload(sandbox));
    }

    const verification = run(sandbox, verificationPayload(sandbox, { toolResponse }));
    assert.strictEqual(verification.stdout, "");
    assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 5);
    assert.strictEqual(readAuditRecords(sandbox).filter((record) => record.event === "verification").length, 0);
  }
});

test("a failing summary prevents observable verification credit", (t) => {
  const sandbox = makeSandbox(t);
  for (let index = 0; index < 5; index += 1) {
    run(sandbox, writePayload(sandbox));
  }
  const result = run(sandbox, verificationPayload(sandbox, {
    command: "npm test && echo done",
    toolResponse: { is_error: false, output: "ℹ pass 11\nℹ fail 1" }
  }));
  assert.strictEqual(result.stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 5);
  assert.strictEqual(readAuditRecords(sandbox).filter((record) => record.event === "verification").length, 0);
});

test("zero exit codes reset the write window", (t) => {
  for (const key of ["exitCode", "exit_code", "code", "returnCode"]) {
    const sandbox = makeSandbox(t);
    for (let index = 0; index < 5; index += 1) {
      run(sandbox, writePayload(sandbox));
    }
    run(sandbox, verificationPayload(sandbox, { toolResponse: { [key]: 0 } }));
    assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 0, key);
  }
});

test("a passing verification without writes records evidence with an empty write window", (t) => {
  const sandbox = makeSandbox(t);
  const verification = run(sandbox, verificationPayload(sandbox));
  assert.strictEqual(verification.status, 0);
  assert.strictEqual(verification.stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 0);
  const [event] = readAuditRecords(sandbox);
  assert.strictEqual(event.event, "verification");
  assert.strictEqual(event.writeCount, 0);
  assert.strictEqual(event.evidence, "exit-status");
});

test("dispatch, verify, and settle records evidence with zero inline writes", (t) => {
  const sandbox = makeSandbox(t);
  run(sandbox, dispatchPayload(sandbox, { subagentType: "codex:codex-rescue" }));
  const before = readState(sandbox, "session-1");
  assert.strictEqual(before.writesSinceDispatch, 0);
  const result = run(sandbox, verificationPayload(sandbox, { command: "npm test && node fusion-stats.mjs --record fusion-example=accepted" }));
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout, "");
  assert.deepStrictEqual({ ...readState(sandbox, "session-1"), updatedAt: before.updatedAt }, before);
  const [event] = readAuditRecords(sandbox).filter((record) => record.event === "verification");
  assert.strictEqual(event.writeCount, 0);
  assert.strictEqual(event.dispatchCount, 1);
  assert.strictEqual(event.evidence, "exit-status");
});



test("passing verification accepts matching packages in one advisory and clears the Stop demand", async (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox, { FUSION_TEST_NOW: "2026-07-21T00:01:00Z" }));
  fs.symlinkSync(sandbox.workDir, path.join(sandbox.workDir, "work tree"));
  const first = verificationWorker(sandbox, env, 1, { verificationCommand: "cd 'work tree' && node --test a.mjs 2>&1 | tail -20 && npm run lint" });
  const second = verificationWorker(sandbox, env, 2, { verificationCommand: "npm run lint" });
  const stop = { hook_event_name: "Stop", session_id: "session-1", cwd: sandbox.workDir, background_tasks: [] };
  assert.strictEqual((await handleLifecycleHook(stop, env)).decision, "block");
  const payload = verificationPayload(sandbox, { command: "set -o pipefail; cd -- work\\ tree && node   --test\ta.mjs 2>&1 | tail -20 && npm run lint 2>&1 | head -3", toolResponse: { exitCode: 0, stdout: "ℹ fail 0" } });
  const result = runStartedVerification(sandbox, payload, env);
  assert.strictEqual(result.status, 0, result.stderr);
  const advisory = JSON.parse(result.stdout).hookSpecificOutput;
  assert.strictEqual(advisory.hookEventName, "PostToolUse");
  assert.ok(advisory.additionalContext.includes(`--record ${first.taskId}=rejected ${second.taskId}=rejected --reason`));
  assert.match(advisory.additionalContext, /Wave settled\. Dispatch one cross family read only review/);
  assert.strictEqual(run(sandbox, settlementPayload(sandbox, first.taskId), env).stdout, "");
  for (const original of [first, second]) {
    const accepted = readWorkerRecord(original.taskId, env);
    assert.strictEqual(accepted.acceptance, "accepted");
    assert.strictEqual(accepted.acceptanceReason, `verification passed: ${original.verificationCommand}`);
    assert.strictEqual(accepted.awaitingVerdict, false);
    assert.ok(accepted.acceptanceRecordedAt);
  }
  assert.deepStrictEqual(await handleLifecycleHook(stop, env), {});
  assert.strictEqual(runStartedVerification(sandbox, payload, env).stdout, "");
});

test("verification leaves ineligible worker records untouched", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox, { FUSION_TEST_NOW: "2026-07-21T00:01:00Z" }));
  const records = [
    { verificationCommand: "npm test" },
    { verificationCommand: null },
    { verificationCommand: "  " },
    { packageType: "consult" },
    { transportStatus: "failed" },
    { peerTransportStatus: "error" },
    { agentType: "codex:codex-rescue", peerFailureKind: "timeout", peerReportComplete: true },
    { agentType: "codex:codex-rescue", peerReportComplete: false },
    { collectedAt: null },
    { finishedAt: null },
    { collectedAt: "2026-07-21T00:01:00Z" },
    { collectedAt: "2026-07-21T00:02:00Z" },
    { awaitingVerdict: false, acceptance: "rejected", acceptanceRecordedAt: "2026-07-21T00:00:01Z" },
    { sessionId: "another-session" }
  ].map((fields, index) => verificationWorker(sandbox, env, index, fields));
  const result = runStartedVerification(sandbox, verificationPayload(sandbox), env);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, "");
  assert.strictEqual(readAuditRecords(sandbox).filter((event) => event.event === "verification").length, 1);
  for (const record of records) assert.deepStrictEqual(readWorkerRecord(record.taskId, env), record);
});

test("settlement requires every whole command segment and an unconditional verification", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox, { FUSION_TEST_NOW: "2026-07-21T00:01:00Z" }));
  const bare = verificationWorker(sandbox, env, 1);
  const compound = verificationWorker(sandbox, env, 2, { verificationCommand: "node --test && npm run lint" });
  for (const command of [
    "node --test tests/other.test.mjs", "false && node --test || npm test", "node --test; npm test",
    "node --test;", "node --test | cat", "echo 'node --test' && npm test", "npm test # && node --test",
    "false && node --test && echo word\\ #tag || npm test", "node --test 2>&1 | grep 'fail|pass' || npm test"
  ]) {
    const result = runStartedVerification(sandbox, verificationPayload(sandbox, { command, toolResponse: { stdout: "ℹ fail 0" } }), env);
    if (command.includes(" | ")) {
      assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /set -o pipefail;/);
      assert.doesNotMatch(result.stdout, /Automatically accepted/);
    } else {
      assert.strictEqual(result.stdout, "", command);
    }
    assert.deepStrictEqual(readWorkerRecord(bare.taskId, env), bare);
  }
  const quoted = verificationPayload(sandbox, { command: "set -o pipefail; echo 'x || y; z' && node --test 2>&1 | head -20", toolResponse: { stdout: "ℹ fail 0" } });
  assert.match(runStartedVerification(sandbox, quoted, env).stdout, /Automatically accepted/);
  assert.strictEqual(readWorkerRecord(bare.taskId, env).acceptance, "accepted");
  assert.deepStrictEqual(readWorkerRecord(compound.taskId, env), compound);
});

test("verification credits matching chain segments, output filters and a full run of the same suite", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox, { FUSION_TEST_NOW: "2026-07-21T00:01:00Z" }));
  const companionCwd = path.join(sandbox.workDir, "peer");
  fs.mkdirSync(companionCwd);
  const filtered = "npm test -- tests/x.test.mjs";
  for (const [index, [command, stdout, verificationCommand, directory]] of [
    ["set -o pipefail; cd peer && CI='main shell' npm test -- tests/x.test.mjs 2>&1 | tail -n 20", "ℹ fail 0", filtered, companionCwd],
    ["cd peer && set -o pipefail && env CI=1 npm test 2>&1 | grep passed", "", filtered, companionCwd],
    ["echo setup; npm test -- tests/x.test.mjs && git status", "", filtered],
    ["false || npm test", "", filtered],
    ["npm test -- tests/x.test.mjs && echo done", "ℹ fail 0", filtered],
    ["set -o pipefail; npm test 2>&1 | grep 'fail|pass'", "ℹ fail 0", filtered]
  ].entries()) {
    const worker = verificationWorker(sandbox, env, index, { verificationCommand, companionCwd: directory ?? sandbox.workDir });
    const payload = verificationPayload(sandbox, { command, toolResponse: { exitCode: 0, stdout } });
    assert.match(runStartedVerification(sandbox, payload, env).stdout, /Automatically accepted/, command);
    assert.strictEqual(readWorkerRecord(worker.taskId, env).acceptanceReason, `verification passed: ${verificationCommand}`);
  }
});

test("a filtered test script settles only when the runner's exit status is visible", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox));
  const workers = [1, 2].map((index) => verificationWorker(sandbox, env, index, { verificationCommand: "npm test" }));
  fs.writeFileSync(path.join(sandbox.workDir, "package.json"), JSON.stringify({ scripts: { test: "node check.cjs" } }));
  const script = path.join(sandbox.workDir, "check.cjs");
  fs.writeFileSync(script, 'console.log("Tests  42 passed"); console.log("postcheck stopped"); process.exitCode = 1;');
  const pipeline = "npm test 2>&1 | tail -20";
  function verify(command, exitCode) {
    const result = spawnSync("bash", ["-c", command], { cwd: sandbox.workDir, env: { ...env, npm_config_cache: path.join(sandbox.root, "npm-cache") }, encoding: "utf8" });
    assert.strictEqual(result.status, exitCode, result.stderr);
    return runStartedVerification(sandbox, verificationPayload(sandbox, { command, toolResponse: { exitCode, stdout: result.stdout } }), env);
  }

  run(sandbox, writePayload(sandbox), env);
  const masked = verify(pipeline, 0);
  assert.strictEqual(JSON.parse(masked.stdout).hookSpecificOutput.additionalContext.match(/set -o pipefail;/g)?.length, 1);
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 0);
  assert.strictEqual(readAuditRecords(sandbox).at(-1).evidence, "output-summary");
  for (const worker of workers) assert.deepStrictEqual(readWorkerRecord(worker.taskId, env), worker);

  const protectedPipeline = "set -o pipefail; " + pipeline;
  verify(protectedPipeline, 1);
  for (const worker of workers) assert.deepStrictEqual(readWorkerRecord(worker.taskId, env), worker);
  fs.writeFileSync(script, 'console.log("Tests  42 passed");');
  assert.match(verify(protectedPipeline, 0).stdout, /Automatically accepted/);
  for (const worker of workers) assert.strictEqual(readWorkerRecord(worker.taskId, env).acceptance, "accepted");

  const redirected = verificationWorker(sandbox, env, 3, { verificationCommand: "npm test" });
  assert.match(verify('npm test > "suite output.log" 2>&1', 0).stdout, /Automatically accepted/);
  assert.strictEqual(readWorkerRecord(redirected.taskId, env).acceptance, "accepted");
});

test("only test scripts with file arguments after -- can be satisfied by a full run", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox));
  for (const [index, [actual, expected, accepted]] of [
    ["node --test", "node --test explicit.mjs", false],
    ["npx vitest run", "npx vitest run -- explicit.test.ts", false],
    ["pytest", "pytest test_explicit.py", false],
    ["npm test", "npm test explicit.mjs", false],
    ["pnpm test", "pnpm test -- explicit.test.ts", true],
    ["npm test -- explicit.mjs; echo done", "npm test -- explicit.mjs", false]
  ].entries()) {
    const worker = verificationWorker(sandbox, env, index, { verificationCommand: expected });
    runStartedVerification(sandbox, verificationPayload(sandbox, { command: actual, toolResponse: { stdout: "ℹ fail 0" } }), env);
    assert.strictEqual(readWorkerRecord(worker.taskId, env).acceptance, accepted ? "accepted" : "unverified", actual);
  }
});

test("full-suite credit requires a successful run of the same runner", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox, { FUSION_TEST_NOW: "2026-07-21T00:01:00Z" }));
  const worker = verificationWorker(sandbox, env, 1, { verificationCommand: "npm test -- tests/x.test.mjs" });
  for (const command of ["npm test -- tests/y.test.mjs", "pnpm test", "npm test | tail -n 20", "npm test || true", "true || npm test", "true || false || npm test", "npm test; npm run lint"]) {
    const result = runStartedVerification(sandbox, verificationPayload(sandbox, { command }), env);
    if (command.includes("| tail")) assert.match(result.stdout, /set -o pipefail;/);
    else assert.strictEqual(result.stdout, "", command);
    assert.deepStrictEqual(readWorkerRecord(worker.taskId, env), worker);
  }
});

test("settlement preserves every stage of a required pipeline", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox, { FUSION_TEST_NOW: "2026-07-21T00:01:00Z" }));
  for (const [index, filter] of ["grep -q integration", "tail -20"].entries()) {
    const verificationCommand = `npm test | ${filter}`;
    const worker = verificationWorker(sandbox, env, index, { verificationCommand });
    runStartedVerification(sandbox, verificationPayload(sandbox, { command: "npm test" }), env);
    assert.deepStrictEqual(readWorkerRecord(worker.taskId, env), worker);
    const command = `${verificationCommand} | head -10 && npm run lint`;
    runStartedVerification(sandbox, verificationPayload(sandbox, { command, toolResponse: { exitCode: 0 } }), env);
    assert.deepStrictEqual(readWorkerRecord(worker.taskId, env), worker);
    const payload = verificationPayload(sandbox, { command: `set -o pipefail; ${command}`, toolResponse: { exitCode: 0 } });
    assert.match(runStartedVerification(sandbox, payload, env).stdout, /Automatically accepted/);
    assert.strictEqual(readWorkerRecord(worker.taskId, env).acceptance, "accepted");
  }
});

test("settlement requires observable evidence for each matched step", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox, { FUSION_TEST_NOW: "2026-07-21T00:01:00Z" }));
  const verificationCommand = "npm test && npm run lint";
  const first = verificationWorker(sandbox, env, 1, { verificationCommand });
  const lint = verificationWorker(sandbox, env, 2, { verificationCommand: "npm run lint" });
  const masked = "npm test | tail -n 1 && npm run lint";
  for (const [command, stdout] of [
    [masked, ""],
    [`${masked} | tail -n 1`, "ℹ fail 0"],
    ["npm test && npm run lint | tail -1", ""],
    ["npm test && npm run lint | tail -1", "ℹ fail 0"],
    [`set -o pipefail; set +o pipefail && ${masked}`, ""],
    [`set -o pipefail; shopt -uo pipefail && ${masked}`, "ℹ fail 0"],
    ["npm test | tail -n 1 && set -o pipefail && npm run lint", ""]
  ]) {
    runStartedVerification(sandbox, verificationPayload(sandbox, { command, toolResponse: { exitCode: 0, stdout } }), env);
    assert.deepStrictEqual(readWorkerRecord(first.taskId, env), first, command);
  }
  assert.strictEqual(readWorkerRecord(lint.taskId, env).acceptance, "accepted");
  for (const [index, [command, stdout]] of [
    [`set -o pipefail; ${masked}`, ""], [verificationCommand, ""], ["set -o pipefail; npm test && npm run lint | tail -1", "ℹ fail 0"]
  ].entries()) {
    const worker = verificationWorker(sandbox, env, index + 3, { verificationCommand });
    runStartedVerification(sandbox, verificationPayload(sandbox, { command, toolResponse: { exitCode: 0, stdout } }), env);
    assert.strictEqual(readWorkerRecord(worker.taskId, env).acceptance, "accepted", command);
  }
});

test("settlement matches required steps in order and counts repeated steps", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox, { FUSION_TEST_NOW: "2026-07-21T00:01:00Z" }));
  const buildAndTest = verificationWorker(sandbox, env, 1, { verificationCommand: "npm run build && npm test" });
  const testTwice = verificationWorker(sandbox, env, 2, { verificationCommand: "npm test && npm test" });
  runStartedVerification(sandbox, verificationPayload(sandbox, { command: "npm test && npm run build" }), env);
  for (const worker of [buildAndTest, testTwice]) assert.deepStrictEqual(readWorkerRecord(worker.taskId, env), worker);
  runStartedVerification(sandbox, verificationPayload(sandbox, { command: "npm test && npm run build && npm run lint && npm test" }), env);
  for (const worker of [buildAndTest, testTwice]) assert.strictEqual(readWorkerRecord(worker.taskId, env).acceptance, "accepted");
});

test("rerunning the old suite leaves a collected SendMessage follow-up awaiting its verdict", async (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox));
  const agentId = "resumed-worker";
  const worker = verificationWorker(sandbox, env, 1, { agentId, acceptance: "accepted", awaitingVerdict: false });
  const session = { session_id: worker.sessionId, cwd: sandbox.workDir };
  await handleLifecycleHook({ ...session, hook_event_name: "PostToolUse", tool_name: "SendMessage", tool_input: { to: agentId, message: "check the screenshots" }, tool_response: { success: true, resumedAgentId: agentId } }, env);
  await handleLifecycleHook({ ...session, hook_event_name: "SubagentStop", agent_type: worker.agentType, agent_id: agentId, last_assistant_message: "screenshots checked\ndelivery: complete\nverification: passed" }, env);
  const collected = readWorkerRecord(worker.taskId, env);
  assert.strictEqual(collected.continuationCount, 1);
  assert.strictEqual(collected.transportStatus, "done");
  assert.ok(collected.collectedAt);
  assert.strictEqual(collected.awaitingVerdict, true);
  const afterCollection = new Date(Date.parse(collected.collectedAt) + 1000).toISOString();
  const payload = verificationPayload(sandbox, { command: worker.verificationCommand });
  const rerun = runStartedVerification(sandbox, payload, { ...env, FUSION_TEST_NOW: afterCollection });
  assert.strictEqual(rerun.status, 0, rerun.stderr);
  assert.match(JSON.parse(rerun.stdout).hookSpecificOutput.additionalContext, /^Wave settled\./);
  assert.doesNotMatch(rerun.stdout, /Automatically accepted/);
  assert.deepStrictEqual(readWorkerRecord(worker.taskId, env), collected);
  assert.strictEqual(collected.verificationCommand, null);
});

test("settlement compares the real verification directory to the package worktree", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox, { FUSION_TEST_NOW: "2026-07-21T00:01:00Z" }));
  const peerDir = path.join(sandbox.workDir, "peer tree");
  fs.mkdirSync(peerDir);
  fs.symlinkSync(peerDir, path.join(sandbox.workDir, "peer-link"));
  const peer = verificationWorker(sandbox, env, 1, { companionCwd: peerDir });
  for (const command of ["node --test", "cd missing && node --test", "cd peer-link && cd .. && node --test"]) {
    assert.strictEqual(runStartedVerification(sandbox, verificationPayload(sandbox, { command }), env).stdout, "");
    assert.deepStrictEqual(readWorkerRecord(peer.taskId, env), peer);
  }
  const main = verificationWorker(sandbox, env, 2);
  const command = 'cd -- "peer-link" && node --test';
  assert.match(runStartedVerification(sandbox, verificationPayload(sandbox, { command }), env).stdout, /Automatically accepted/);
  assert.deepStrictEqual(readWorkerRecord(main.taskId, env), main);
  assert.strictEqual(readWorkerRecord(peer.taskId, env).acceptance, "accepted");
});

test("overlapping Bash calls settle only packages finished and collected before their own start", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox));
  const first = { ...verificationPayload(sandbox), tool_use_id: "early" };
  const second = { ...first, tool_use_id: "late" };
  const at = (payload, time) => run(sandbox, payload, { ...env, FUSION_TEST_NOW: `2026-07-21T00:0${time}:00Z` });
  const during = "2026-07-21T00:02:00Z";
  const collected = verificationWorker(sandbox, env, 1, { collectedAt: during });
  const finished = verificationWorker(sandbox, env, 2, { finishedAt: during });
  at({ ...first, hook_event_name: "PreToolUse" }, 1);
  at({ ...second, hook_event_name: "PreToolUse" }, 3);
  for (const payload of [verificationPayload(sandbox), { ...first, tool_use_id: "unknown" }, first]) {
    assert.strictEqual(at(payload, 4).stdout, "");
    for (const record of [collected, finished]) assert.deepStrictEqual(readWorkerRecord(record.taskId, env), record);
  }
  assert.match(at(second, 5).stdout, /Automatically accepted/);
  for (const record of [collected, finished]) assert.strictEqual(readWorkerRecord(record.taskId, env).acceptance, "accepted");
  const next = verificationWorker(sandbox, env, 3);
  assert.strictEqual(at(second, 6).stdout, "");
  assert.deepStrictEqual(readWorkerRecord(next.taskId, env), next);
});

test("a settlement index write error preserves the hook's review suggestion and verification audit", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox, { FUSION_TEST_NOW: "2026-07-21T00:01:00Z" }));
  const worker = verificationWorker(sandbox, env, 1);
  const payload = settlementPayload(sandbox, worker.taskId);
  payload.tool_input.command += " && node --test";
  const file = path.join(env.FUSION_WORKER_STATE_DIR, "sessions", "session-1.json");
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  const result = runStartedVerification(sandbox, payload, env);
  assert.match(result.stdout, /Wave settled/);
  assert.strictEqual(readAuditRecords(sandbox).filter((event) => event.event === "verification").length, 1);
  assert.deepStrictEqual(readWorkerRecord(worker.taskId, env), worker);
});

test("a failed, backgrounded, or subagent verification cannot accept a package", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox, { FUSION_TEST_NOW: "2026-07-21T00:01:00Z" }));
  const record = verificationWorker(sandbox, env, 1);
  for (const overrides of [
    { tool_response: { exitCode: 1 } },
    { tool_response: { stdout: "# fail 1" } },
    { tool_response: { backgroundTaskId: "running-test" } },
    { tool_response: { toolUseResult: { status: "async_launched", stdout: "ℹ fail 0" } } },
    { tool_input: { command: "node --test", run_in_background: true } },
    { agent_id: "worker" }
  ]) {
    const result = runStartedVerification(sandbox, { ...verificationPayload(sandbox), ...overrides }, env);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, "");
    assert.deepStrictEqual(readWorkerRecord(record.taskId, env), record);
  }
  assert.strictEqual(readAuditRecords(sandbox).filter((event) => event.event === "verification").length, 0);
});

test("an accepted implementation settlement suggests one cross family review and throttles per session", (t) => {
  const sandbox = makeSandbox(t);
  const env = reviewWaveWorkerEnv(sandbox);
  const firstTaskId = `fusion-${"a".repeat(24)}`;
  const secondTaskId = `fusion-${"b".repeat(24)}`;
  createSettledWorker(sandbox, firstTaskId);
  createSettledWorker(sandbox, secondTaskId);

  const emitted = run(sandbox, settlementPayload(sandbox, firstTaskId), env);
  assert.strictEqual(emitted.status, 0, emitted.stderr);
  const context = JSON.parse(emitted.stdout).hookSpecificOutput.additionalContext;
  assert.strictEqual(
    context,
    "Wave settled. Dispatch one cross family read only review of this wave's changed files now, in the same message as your next work: agy:agy-rescue with header `agy-role: independence | read only | acceptance: findings cite file:line`, naming the changed files in the brief."
  );

  const throttled = run(sandbox, settlementPayload(sandbox, secondTaskId), env);
  assert.strictEqual(throttled.status, 0, throttled.stderr);
  assert.strictEqual(throttled.stdout, "");
  assert.ok(Number.isFinite(Date.parse(readState(sandbox, "session-1").reviewSuggestedAt)));
});

test("the last implementation collection suggests a review once, even when settlement is delayed", async (t) => {
  const sandbox = makeSandbox(t);
  const env = reviewWaveWorkerEnv(sandbox);
  const workerEnv = envFor(sandbox, env);
  const sessionId = "session-1";
  const earlier = verificationWorker(sandbox, workerEnv, 1, {
    createdAt: "2026-07-20T23:59:00Z", verificationCommand: null
  });
  const [first, last] = ["a", "b", "c"].map((id, index) => {
    const taskId = `fusion-${id.repeat(24)}`;
    const agentId = `agent-${id}`;
    createWorkerRecord({
      taskId, sessionId, agentType: "fusion:claude-worker", workspaceRoot: sandbox.workDir,
      dispatchToolUseId: `tool-${id}`, packageType: index < 2 ? "implementation" : "consult",
      verificationCommand: "node --test"
    }, workerEnv);
    return updateWorkerRecord(taskId, workerEnv, (record) => ({ ...record, agentId, transportStatus: "running" }));
  });
  const session = { session_id: sessionId, cwd: sandbox.workDir };
  const stop = {
    ...session, hook_event_name: "SubagentStop", agent_type: first.agentType, agent_id: first.agentId,
    last_assistant_message: "done\ndelivery: complete\nverification: passed"
  };
  assert.deepStrictEqual(await handleLifecycleHook(stop, workerEnv), {});
  assert.ok(readWorkerRecord(first.taskId, workerEnv).collectedAt);
  assert.strictEqual(run(sandbox, settlementPayload(sandbox, first.taskId), env).stdout, "");

  const result = {
    ...session, hook_event_name: "PostToolUse", tool_name: "Agent", tool_use_id: last.dispatchToolUseId,
    tool_input: { subagent_type: last.agentType }, tool_response: { status: "completed" }
  };
  const collected = await handleLifecycleHook(result, workerEnv);
  assert.strictEqual(
    collected.additionalContext,
    "Wave settled. Dispatch one cross family read only review of this wave's changed files now, in the same message as your next work: agy:agy-rescue with header `agy-role: independence | read only | acceptance: findings cite file:line`, naming the changed files in the brief."
  );
  assert.deepStrictEqual(await handleLifecycleHook(result, workerEnv), {});

  const lastCollectedAt = readWorkerRecord(last.taskId, workerEnv).collectedAt;
  const later = { ...env, FUSION_TEST_NOW: new Date(Date.parse(lastCollectedAt) + 31 * 60 * 1000).toISOString() };
  for (const worker of [first, last]) {
    const settlement = run(sandbox, settlementPayload(sandbox, worker.taskId), later);
    assert.strictEqual(settlement.status, 0, settlement.stderr);
    assert.strictEqual(settlement.stdout, "");
  }
  const verification = runStartedVerification(sandbox, verificationPayload(sandbox), later);
  assert.strictEqual(verification.status, 0, verification.stderr);
  const context = JSON.parse(verification.stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /Automatically accepted/);
  assert.doesNotMatch(context, /Wave settled/);
  assert.match(run(sandbox, settlementPayload(sandbox, earlier.taskId), later).stdout, /Wave settled/);
});

test("wave review waits for collection of terminal implementation siblings at collection and settlement", async (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox));
  const now = new Date().toISOString();
  const [first, last] = [1, 2].map((index) => verificationWorker(sandbox, env, index, {
    createdAt: now, finishedAt: now, runtimeAsync: true, collectedAt: null, awaitingVerdict: false,
    outputFile: path.join(sandbox.root, `worker-${index}.txt`)
  }));
  const collect = (record) => handleLifecycleHook({
    session_id: record.sessionId, cwd: sandbox.workDir, hook_event_name: "PostToolUse", tool_name: "Read",
    tool_input: { file_path: record.outputFile }, tool_response: { content: "finished" }
  }, env);
  assert.deepStrictEqual(await collect(first), {});
  const firstAt = readWorkerRecord(first.taskId, env).collectedAt;
  assert.ok(firstAt);
  assert.strictEqual(run(sandbox, settlementPayload(sandbox, first.taskId), env).stdout, "");
  assert.match((await collect(last)).additionalContext, /Wave settled/);
  assert.deepStrictEqual(readWorkerSessionState(first.sessionId, env).waveReview.collections, {
    [first.taskId]: firstAt, [last.taskId]: readWorkerRecord(last.taskId, env).collectedAt
  });
  assert.deepStrictEqual(await collect(last), {});
});

test("the settled review suggestion names Antigravity and only accepted implementation packages", (t) => {
  const sandbox = makeSandbox(t);
  const routing = path.join(sandbox.root, "model-routing.json");
  fs.writeFileSync(routing, JSON.stringify({
    schemaVersion: 1,
    updatedAt: "2026-07-01T00:00:00.000Z",
    costProfile: "",
    breadth: "devin",
    models: []
  }));
  const env = reviewWaveWorkerEnv(sandbox, { FUSION_MODEL_ROUTING: routing });
  const taskId = `fusion-${"c".repeat(24)}`;
  const consultTaskId = `fusion-${"d".repeat(24)}`;
  createSettledWorker(sandbox, taskId);
  createSettledWorker(sandbox, consultTaskId, { packageType: "consult" });

  for (const [label, payload] of [
    ["a consult package", settlementPayload(sandbox, consultTaskId)],
    ["a rejected verdict", settlementPayload(sandbox, taskId, { verdict: "rejected", toolResponse: { stdout: `Recorded rejected for Fusion worker task ${taskId}.\n` } })],
    ["an unrecorded acceptance", settlementPayload(sandbox, taskId, { toolResponse: { stdout: `Queued accepted for ${taskId}; applies when the record turns terminal.\n` } })],
    ["a failed settlement", settlementPayload(sandbox, taskId, { toolResponse: { exitCode: 1, stderr: `Failed to settle ${taskId}: boom\n` } })],
    ["an unknown task", settlementPayload(sandbox, `fusion-${"e".repeat(24)}`)]
  ]) {
    const result = run(sandbox, payload, env);
    assert.strictEqual(result.status, 0, `${label}: ${result.stderr}`);
    assert.strictEqual(result.stdout, "", label);
    const file = stateFileFor(sandbox, "session-1");
    assert.strictEqual(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).reviewSuggestedAt : null, null, label);
  }

  const emitted = run(sandbox, settlementPayload(sandbox, taskId), env);
  const context = JSON.parse(emitted.stdout).hookSpecificOutput.additionalContext;
  assert.strictEqual(
    context,
    "Wave settled. Dispatch one cross family read only review of this wave's changed files now, in the same message as your next work: agy:agy-rescue with header `agy-role: independence | read only | acceptance: findings cite file:line`, naming the changed files in the brief."
  );
});

test("the settled review suggestion falls back to the routed breadth engine when Antigravity consult health is unhealthy", (t) => {
  const sandbox = makeSandbox(t);
  const now = "2026-07-21T00:10:00.000Z";
  const routing = path.join(sandbox.root, "model-routing.json");
  fs.writeFileSync(routing, JSON.stringify({
    schemaVersion: 1,
    updatedAt: "2026-07-01T00:00:00.000Z",
    costProfile: "",
    breadth: "devin",
    models: []
  }));
  const env = reviewWaveWorkerEnv(sandbox, { FUSION_MODEL_ROUTING: routing });
  const taskId = `fusion-${"f".repeat(24)}`;
  const failureTaskId = `fusion-${"0".repeat(24)}`;
  createSettledWorker(sandbox, taskId, { agentType: "codex:codex-rescue" });
  const workerEnv = { ...process.env, ...env };
  createWorkerRecord({ taskId: failureTaskId, sessionId: "session-1", agentType: "agy:agy-rescue", workspaceRoot: sandbox.workDir, packageType: "consult", limits: {} }, workerEnv);
  updateWorkerRecord(failureTaskId, workerEnv, (record) => ({ ...record, transportStatus: "failed", failureKind: "auth", finishedAt: "2026-07-21T00:05:00.000Z" }));

  const emitted = run(sandbox, settlementPayload(sandbox, taskId), { ...env, FUSION_TEST_NOW: now });
  assert.strictEqual(emitted.status, 0, emitted.stderr);
  const context = JSON.parse(emitted.stdout).hookSpecificOutput.additionalContext;
  assert.strictEqual(
    context,
    "Wave settled. Dispatch one cross family read only review of this wave's changed files now, in the same message as your next work: devin:devin-rescue with header `devin-role: diversity | read only | acceptance: findings cite file:line`, naming the changed files in the brief."
  );
});

test("the settled review suggestion re-arms thirty minutes after the last emission", (t) => {
  const sandbox = makeSandbox(t);
  const env = reviewWaveWorkerEnv(sandbox);
  const taskId = `fusion-${"1".repeat(24)}`;
  createSettledWorker(sandbox, taskId);
  const at = (iso) => run(sandbox, settlementPayload(sandbox, taskId, { toolUseId: `settle-${iso}` }), { ...env, FUSION_TEST_NOW: iso });
  const first = at("2026-07-21T00:00:00.000Z");
  assert.match(JSON.parse(first.stdout).hookSpecificOutput.additionalContext, /^Wave settled\./);
  const repeat = at("2026-07-21T00:29:00.000Z");
  assert.strictEqual(repeat.stdout, "");
  const rearmed = at("2026-07-21T00:31:00.000Z");
  assert.match(JSON.parse(rearmed.stdout).hookSpecificOutput.additionalContext, /^Wave settled\./);
});

test("an unrecognized Bash command does not reset the write window", (t) => {
  const sandbox = makeSandbox(t);
  for (let index = 0; index < 5; index += 1) {
    run(sandbox, writePayload(sandbox));
  }

  const unrecognized = run(sandbox, verificationPayload(sandbox, { command: "git status --short" }));
  assert.strictEqual(unrecognized.stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 5);
  assert.strictEqual(readAuditRecords(sandbox).filter((record) => record.event === "verification").length, 0);
});

test("a verification reset leaves dispatch and fleet telemetry unchanged", (t) => {
  const sandbox = makeSandbox(t);
  run(sandbox, dispatchPayload(sandbox, { subagentType: "codex:codex-rescue" }));
  for (let index = 0; index < 3; index += 1) {
    run(sandbox, writePayload(sandbox));
  }
  const before = readState(sandbox, "session-1");
  const telemetryBefore = {
    dispatches: before.dispatches,
    dispatchEpoch: before.dispatchEpoch,
    lastDispatchAt: before.lastDispatchAt,
    dispatchLog: before.dispatchLog
  };

  const verification = run(sandbox, verificationPayload(sandbox));
  assert.strictEqual(verification.stdout, "");
  const after = readState(sandbox, "session-1");
  assert.deepStrictEqual(
    {
      dispatches: after.dispatches,
      dispatchEpoch: after.dispatchEpoch,
      lastDispatchAt: after.lastDispatchAt,
      dispatchLog: after.dispatchLog
    },
    telemetryBefore
  );
});

test("the write window resets on dispatch and on a passing verification", (t) => {
  const sandbox = makeSandbox(t);
  for (let index = 0; index < 2; index += 1) {
    run(sandbox, writePayload(sandbox, { toolInput: { new_string: "ab" } }));
  }
  const written = readState(sandbox, "session-1");
  assert.strictEqual(written.writesSinceDispatch, 2);

  run(sandbox, dispatchPayload(sandbox, { subagentType: "codex:codex-rescue" }));
  const dispatched = readState(sandbox, "session-1");
  assert.strictEqual(dispatched.writesSinceDispatch, 0);
  assert.strictEqual(dispatched.writeReplayTokens, 0);
  assert.strictEqual(dispatched.writeTurnKey, null);
  assert.strictEqual(dispatched.writeTurnTokens, 0);
  assert.strictEqual(dispatched.writeTurnWrites, 0);

  for (let index = 0; index < 3; index += 1) {
    run(sandbox, writePayload(sandbox, { toolInput: { new_string: "xyz" } }));
  }
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 3);

  run(sandbox, verificationPayload(sandbox));
  const verified = readState(sandbox, "session-1");
  assert.strictEqual(verified.writesSinceDispatch, 0);
  assert.strictEqual(verified.writeCount, 5);
});

