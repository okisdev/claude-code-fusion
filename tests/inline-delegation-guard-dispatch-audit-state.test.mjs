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

test("audit normalization accepts legacy event categories and discards retired fields", () => {
  const at = "2026-07-30T00:00:00.000Z";
  const verification = {
    at,
    session: "session-1",
    event: "verification",
    lane: "main",
    tool: "Bash",
    writeCount: 5,
    dispatchCount: 2,
    budget: 5,
    mode: "enforce",
  };
  assert.deepStrictEqual(normalizeAuditEvent(verification), { schemaVersion: 1, ...verification });
  assert.deepStrictEqual(normalizeAuditEvent({ ...verification, messageCode: 4321 }), { schemaVersion: 1, ...verification, messageCode: 4321 });
  assert.deepStrictEqual(normalizeAuditEvent({ ...verification, posture: "strict", remainingTailSlots: 2, remainingZeroDispatchWrites: 4, remainingZeroDispatchBytes: 100, exempt: "out-of-workspace", suppressed: true, streakTurns: 7 }), { schemaVersion: 1, ...verification });
  for (const invalidMessageCode of [999, 10000, 4321.5, "4321"]) {
    assert.ok(!Object.hasOwn(normalizeAuditEvent({ ...verification, messageCode: invalidMessageCode }), "messageCode"));
  }

  const legacyEvents = [
    { at, session: "session-1", event: "write", lane: "main", tool: "Edit", path: "file.txt", exempt: "out-of-workspace" },
    { at, session: "session-1", event: "tail-allowed", lane: "main", tool: "Edit", path: "file.txt", writeCount: 6, dispatchCount: 1, budget: 5, mode: "enforce", remainingTailSlots: 2 },
    {
      at,
      session: "session-1",
      event: "zero-dispatch-softened",
      lane: "main",
      tool: "Write",
      path: "file.txt",
      writeCount: 6,
      dispatchCount: 0,
      budget: 2_000_000,
      replayTokens: 2_000_000,
      mode: "enforce",
      remainingZeroDispatchWrites: 4,
      remainingZeroDispatchBytes: 100
    },
    { at, session: "session-1", event: "dispatch", lane: "codex", tool: "Agent", description: "legacy dispatch" },
    { at, session: "session-1", event: "warn", lane: "codex", tool: "Agent", reason: "missing-launch-recovered" },
    { at, session: "session-1", event: "deny", lane: "main", tool: "TaskStop", description: "reaped-worker-redirect", mode: "enforce" },
    { at, session: "session-1", event: "warn", lane: "main", tool: "TaskStop", description: "reaped-worker-redirect", mode: "advisory", suppressed: true },
    { at, session: "session-1", event: "deny", lane: "main", tool: "Edit", path: "file.txt", writeCount: 5, dispatchCount: 1, budget: 5, mode: "enforce" },
    { at, session: "session-1", event: "warn", lane: "main", tool: "Bash", writeCount: 5, dispatchCount: 1, budget: 5, mode: "advisory", suppressed: true },
    { at, session: "session-1", event: "warn", lane: "main", tool: "Read", reason: "read-streak-advisory", streakTurns: 7 }
  ];
  assert.ok(legacyEvents.every((event) => normalizeAuditEvent(event) !== null));
  assert.ok(legacyEvents.every((event) => !Object.hasOwn(normalizeAuditEvent(event), "posture")));
  for (const event of legacyEvents) {
    for (const key of ["remainingTailSlots", "remainingZeroDispatchWrites", "remainingZeroDispatchBytes", "exempt", "suppressed", "streakTurns"]) {
      assert.strictEqual(Object.hasOwn(normalizeAuditEvent(event), key), false, key);
    }
  }
  assert.ok(legacyEvents.every((event) => normalizeAuditEvent({ ...event, messageCode: 1000 }).messageCode === 1000));
  assert.ok(legacyEvents.every((event) => normalizeAuditEvent({ ...event, messageCode: 9999 }).messageCode === 9999));
});

test("dispatch audit keeps only valid assistant message IDs", () => {
  const event = { at: "2026-07-30T00:00:00.000Z", session: "session-1", event: "dispatch", lane: "codex", tool: "SendMessage" };
  for (const messageId of ["message_123-abc", "x".repeat(128)]) {
    assert.strictEqual(normalizeAuditEvent({ ...event, messageId }).messageId, messageId);
  }
  for (const messageId of ["", "x".repeat(129), "contains.dot", "has space", "has\nnewline", 42]) {
    assert.ok(!Object.hasOwn(normalizeAuditEvent({ ...event, messageId }), "messageId"));
  }
});

test("a PostToolUse-only dispatch recovers a missing launch and resets the write window", (t) => {
  const sandbox = makeSandbox(t);
  for (let index = 0; index < 5; index += 1) {
    run(sandbox, writePayload(sandbox));
  }
  const allowedWrite = run(sandbox, writePayload(sandbox));
  assert.strictEqual(allowedWrite.stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 6);

  const recovered = runRaw(sandbox, dispatchPayload(sandbox, { subagentType: "fusion:claude-worker", description: "recover the missing launch" }));
  assert.strictEqual(recovered.status, 0);
  assert.strictEqual(recovered.stdout, "");
  assert.strictEqual(recovered.stderr, "");

  const recoveredState = readState(sandbox, "session-1");
  assert.strictEqual(recoveredState.writesSinceDispatch, 0);
  assert.strictEqual(recoveredState.dispatchEpoch, 1);
  assert.deepStrictEqual(recoveredState.dispatches, { "fusion:claude-worker": 1 });
  assert.strictEqual(recoveredState.dispatchLog.length, 1);
  assert.strictEqual(recoveredState.dispatchLog[0].phase, "confirmed");
  assert.strictEqual(recoveredState.dispatchLog[0].description, "recover the missing launch");

  const recoveryWarnings = readAuditRecords(sandbox).filter((record) => record.event === "warn" && record.reason === "missing-launch-recovered");
  assert.deepStrictEqual(recoveryWarnings, [
    {
      schemaVersion: 1,
      at: recoveryWarnings[0].at,
      session: "session-1",
      event: "warn",
      lane: "fusion:claude-worker",
      tool: "Agent",
      reason: "missing-launch-recovered",
    }
  ]);

  const allowed = run(sandbox, writePayload(sandbox));
  assert.strictEqual(allowed.stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 1);
});

test("unavailable guard state leaves writes silent", (t) => {
  const sandbox = makeSandbox(t);
  fs.writeFileSync(sandbox.stateDir, "not a directory", "utf8");
  const result = run(sandbox, writePayload(sandbox));
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout, "");
  assert.strictEqual(result.stderr, "");
});

test("malformed, truncated, and array state leave writes silent and state intact", (t) => {
  for (const contents of ["not json", '{"writeCount":', '[{"writeCount":5}]']) {
    const sandbox = makeSandbox(t);
    fs.mkdirSync(sandbox.stateDir, { recursive: true });
    const file = stateFileFor(sandbox, "session-1");
    fs.writeFileSync(file, contents, "utf8");
    const result = run(sandbox, writePayload(sandbox));
    assert.strictEqual(result.status, 0);
    assert.strictEqual(result.stdout, "");
    assert.strictEqual(result.stderr, "");
    assert.strictEqual(fs.readFileSync(file, "utf8"), contents);
    assert.deepStrictEqual(readAuditRecords(sandbox), []);
  }
});

test("duplicate dispatch callbacks preserve the write window, state, and audit", (t) => {
  for (const toolName of ["Agent", "Task"]) {
    for (const launched of [false, true]) {
      const sandbox = makeSandbox(t);
      const payload = dispatchPayload(sandbox, { toolName, subagentType: "fusion:claude-worker" });
      if (launched) assert.strictEqual(runRaw(sandbox, { ...payload, hook_event_name: "PreToolUse" }).status, 0);
      assert.strictEqual(runRaw(sandbox, payload).status, 0);
      assert.strictEqual(run(sandbox, writePayload(sandbox)).status, 0);
      const file = stateFileFor(sandbox, "session-1");
      const before = fs.readFileSync(file, "utf8");
      const audit = readAuditRecords(sandbox);
      const repeated = runRaw(sandbox, payload);
      assert.strictEqual(repeated.status, 0);
      assert.strictEqual(repeated.stdout, "");
      assert.strictEqual(repeated.stderr, "");
      assert.strictEqual(fs.readFileSync(file, "utf8"), before);
      assert.deepStrictEqual(readAuditRecords(sandbox), audit);
      assert.deepStrictEqual(JSON.parse(before).dispatches, { "fusion:claude-worker": 1 });
      assert.strictEqual(JSON.parse(before).writesSinceDispatch, 1);
    }
  }
});

test("concurrent deliveries of a dispatch callback confirm it once", async (t) => {
  const sandbox = makeSandbox(t);
  const payload = dispatchPayload(sandbox, { subagentType: "fusion:claude-worker" });
  assert.strictEqual(runRaw(sandbox, { ...payload, hook_event_name: "PreToolUse" }).status, 0);
  const results = await Promise.all(Array.from({ length: 4 }, () => runAsyncRaw(sandbox, payload)));
  for (const result of results) assert.deepStrictEqual(result, { status: 0, stdout: "", stderr: "" });
  const state = readState(sandbox, "session-1");
  assert.deepStrictEqual(state.dispatches, { "fusion:claude-worker": 1 });
  assert.strictEqual(state.dispatchEpoch, 1);
  assert.strictEqual(state.dispatchLog.length, 1);
  assert.strictEqual(readAuditRecords(sandbox).filter((event) => event.event === "dispatch").length, 1);
});

test("dispatch callback deduplication survives log truncation and legacy state", (t) => {
  for (const legacy of [false, true]) {
    const sandbox = makeSandbox(t);
    const payload = dispatchPayload(sandbox, { subagentType: "fusion:claude-worker" });
    assert.strictEqual(run(sandbox, payload).status, 0);
    const file = stateFileFor(sandbox, "session-1");
    const state = readState(sandbox, "session-1");
    if (legacy) delete state.confirmedDispatchIds;
    else state.dispatchLog = [];
    fs.writeFileSync(file, `${JSON.stringify(state)}\n`);
    const before = fs.readFileSync(file, "utf8");
    const audit = readAuditRecords(sandbox);
    assert.strictEqual(runRaw(sandbox, payload).status, 0);
    assert.strictEqual(fs.readFileSync(file, "utf8"), before);
    assert.deepStrictEqual(readAuditRecords(sandbox), audit);
  }
});

test("agent dispatches are bucketed by lane from the subagent_type prefix", (t) => {
  const sandbox = makeSandbox(t);
  run(sandbox, dispatchPayload(sandbox, { subagentType: "grok:grok-rescue" }));
  run(sandbox, dispatchPayload(sandbox, { subagentType: "grok:grok-rescue" }));
  run(sandbox, dispatchPayload(sandbox, { subagentType: "codex:codex-rescue" }));
  run(sandbox, dispatchPayload(sandbox, { subagentType: "fusion:claude-worker" }));
  run(sandbox, dispatchPayload(sandbox, { subagentType: "fusion:trivial-worker" }));
  run(sandbox, dispatchPayload(sandbox, { subagentType: "Explore" }));
  run(sandbox, dispatchPayload(sandbox, { subagentType: null }));

  const state = readState(sandbox, "session-1");
  assert.deepStrictEqual(state.dispatches, {
    grok: 2,
    codex: 1,
    "fusion:claude-worker": 1,
    "fusion:trivial-worker": 1,
    builtin: 2
  });
});

test("generic Agent launches advise on PostToolUse without denying the dispatch", (t) => {
  for (const subagentType of ["fork", "general-purpose", "claude", null]) {
    const sandbox = makeSandbox(t);
    const payload = dispatchPayload(sandbox, { subagentType });
    const launch = runRaw(sandbox, { ...payload, hook_event_name: "PreToolUse" });
    assert.strictEqual(launch.stdout, "");
    const result = runRaw(sandbox, payload);
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    assert.strictEqual(output.hookEventName, "PostToolUse");
    assert.strictEqual(output.permissionDecision, undefined);
    assertMessageTagged(output.additionalContext, "inline-guard.generic-agent-advisory");
    assert.match(output.additionalContext, /outside Fusion collection and settlement/);
    assert.match(output.additionalContext, /codex:codex-rescue/);
    assert.match(output.additionalContext, /fusion:claude-worker/);
    assert.match(output.additionalContext, /Explore for read only search/);
    assert.strictEqual(readState(sandbox, "session-1").dispatches.builtin, 1);
  }
});

test("generic Agent skill runs are counted without an advisory", (t) => {
  const sandbox = makeSandbox(t);
  for (const prompt of ["/verify-pr 42", "Please run `/fusion:stats`.", "Review with the approve-pr skill.", "Use the Skill tool to verify the PR.", "Run the /review skill."]) {
    const payload = dispatchPayload(sandbox, { subagentType: "general-purpose" });
    payload.tool_input.prompt = prompt;
    assert.strictEqual(run(sandbox, { ...payload, hook_event_name: "PreToolUse" }).stdout, "");
    assert.strictEqual(run(sandbox, payload).stdout, "", prompt);
  }
  assert.strictEqual(readState(sandbox, "session-1").dispatches.builtin, 5);
  assert.strictEqual(readAuditRecords(sandbox).filter((event) => event.event === "dispatch").length, 5);
  for (const prompt of ["Use /tmp", "Use /etc", "Call /health.", "/login", "Run /tmp/verify-pr.sh", "Edit the verify-pr skill and document the MCP hooks."]) {
    const payload = dispatchPayload(sandbox, { subagentType: "general-purpose" });
    payload.tool_input.prompt = prompt;
    const output = JSON.parse(run(sandbox, payload).stdout).hookSpecificOutput;
    assertMessageTagged(output.additionalContext, "inline-guard.generic-agent-advisory");
  }
});

test("tracked agents, Explore, Task, and subagent launches do not receive the generic Agent advisory", (t) => {
  for (const options of [
    { subagentType: "codex:codex-rescue" },
    { subagentType: "fusion:claude-worker" },
    { subagentType: "Explore" },
    { toolName: "Task", subagentType: "fork" },
    { subagentType: "fork", agentId: "nested-agent" }
  ]) {
    const sandbox = makeSandbox(t);
    assert.strictEqual(run(sandbox, dispatchPayload(sandbox, options)).stdout, "");
  }
});

test("a Task dispatch is bucketed the same way as an Agent dispatch", (t) => {
  const sandbox = makeSandbox(t);
  const result = run(sandbox, dispatchPayload(sandbox, { toolName: "Task", subagentType: "codex:codex-rescue" }));
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout, "");
  const state = readState(sandbox, "session-1");
  assert.deepStrictEqual(state.dispatches, { codex: 1 });
});

test("launch timestamps remain in the dispatch ledger when confirmations span ten minutes", (t) => {
  const sandbox = makeSandbox(t);
  const baseMs = Date.parse("2026-07-21T00:00:00.000Z");
  const payloads = Array.from({ length: 4 }, (_, index) =>
    dispatchPayload(sandbox, { subagentType: "fusion:claude-worker", description: `package ${index + 1}` })
  );

  for (const [index, payload] of payloads.entries()) {
    const launched = runRaw(sandbox, { ...payload, hook_event_name: "PreToolUse" }, { FUSION_TEST_NOW: new Date(baseMs + index * 1000).toISOString() });
    assert.strictEqual(launched.status, 0);
    assert.strictEqual(launched.stdout, "");
  }

  for (const [index, payload] of payloads.entries()) {
    const confirmed = runRaw(sandbox, payload, { FUSION_TEST_NOW: new Date(baseMs + index * 200000).toISOString() });
    assert.strictEqual(confirmed.status, 0);
    assert.strictEqual(confirmed.stdout, "");
  }

  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.dispatchLog.length, 4);
  assert.ok(state.dispatchLog.every((entry) => entry.phase === "confirmed"));
  assert.deepStrictEqual(
    state.dispatchLog.map((entry) => entry.at),
    Array.from({ length: 4 }, (_, index) => new Date(baseMs + index * 1000).toISOString())
  );
});

test("an Agent PreToolUse attempt does not reset the write window before dispatch succeeds", (t) => {
  const sandbox = makeSandbox(t);
  for (let index = 0; index < 5; index += 1) {
    run(sandbox, writePayload(sandbox));
  }
  const attempted = dispatchPayload(sandbox, { subagentType: "fusion:claude-worker" });
  attempted.hook_event_name = "PreToolUse";
  run(sandbox, attempted);

  assert.deepStrictEqual(readState(sandbox, "session-1").dispatches, {});
  assert.strictEqual(readState(sandbox, "session-1").dispatchLog[0].phase, "launched");
  const allowedWrite = run(sandbox, writePayload(sandbox));
  assert.strictEqual(allowedWrite.stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 6);
});

test("Agent and Task dispatches append ledger entries with their computed lane", (t) => {
  const sandbox = makeSandbox(t);
  run(sandbox, dispatchPayload(sandbox, { subagentType: "grok:grok-rescue", description: "inspect the failure" }));
  run(sandbox, dispatchPayload(sandbox, { toolName: "Task", subagentType: "codex:codex-rescue", description: "implement the repair" }));

  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.dispatchLog.length, 2);
  assert.match(state.dispatchLog[0].at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepStrictEqual(state.dispatchLog[0], {
    at: state.dispatchLog[0].at,
    lane: "grok",
    phase: "confirmed",
    toolUseId: state.dispatchLog[0].toolUseId,
    subagentType: "grok:grok-rescue",
    description: "inspect the failure"
  });
  assert.deepStrictEqual(state.dispatchLog[1], {
    at: state.dispatchLog[1].at,
    lane: "codex",
    phase: "confirmed",
    toolUseId: state.dispatchLog[1].toolUseId,
    subagentType: "codex:codex-rescue",
    description: "implement the repair"
  });
});

test("assistant message IDs remain on dispatch records across time gaps", (t) => {
  const sandbox = makeSandbox(t);
  const first = dispatchPayload(sandbox, { subagentType: "codex:codex-rescue" });
  const second = dispatchPayload(sandbox, { subagentType: "grok:grok-rescue" });
  const third = dispatchPayload(sandbox, { subagentType: "codex:codex-rescue" });
  writeDispatchTranscript(sandbox, [
    { messageId: "wave_one", payloads: [first, second] },
    { messageId: "wave_two", payloads: [third] }
  ]);
  const baseMs = Date.parse("2026-07-21T00:00:00.000Z");
  const at = (offset) => ({ FUSION_TEST_NOW: new Date(baseMs + offset).toISOString() });

  assert.strictEqual(run(sandbox, first, at(0)).stdout, "");
  assert.strictEqual(run(sandbox, second, at(15000)).stdout, "");
  let state = readState(sandbox, "session-1");
  assert.deepStrictEqual(state.dispatchLog.map((entry) => entry.messageId), ["wave_one", "wave_one"]);

  assert.strictEqual(run(sandbox, third, at(16000)).stdout, "");
  state = readState(sandbox, "session-1");
  assert.deepStrictEqual(readAuditRecords(sandbox).filter((event) => event.event === "dispatch").map((event) => event.messageId), ["wave_one", "wave_one", "wave_two"]);
});

test("missing transcripts and invalid assistant IDs leave messageId absent", (t) => {
  const sandbox = makeSandbox(t);
  const missing = dispatchPayload(sandbox);
  assert.strictEqual(run(sandbox, missing).stdout, "");
  const invalid = dispatchPayload(sandbox);
  writeDispatchTranscript(sandbox, [{ messageId: "invalid.id", payloads: [invalid] }]);
  assert.strictEqual(run(sandbox, invalid).stdout, "");
  assert.ok(readState(sandbox, "session-1").dispatchLog.every((entry) => !Object.hasOwn(entry, "messageId")));
  assert.ok(readAuditRecords(sandbox).filter((event) => event.event === "dispatch").every((event) => !Object.hasOwn(event, "messageId")));
});

test("SendMessage continuations of same-session rescue wrappers count as dispatches", (t) => {
  const sandbox = makeSandbox(t);
  const jobsDir = path.join(sandbox.root, "workers", "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(path.join(jobsDir, "fusion-codex.json"), JSON.stringify({ taskId: "fusion-codex", sessionId: "session-1", agentType: "codex:codex-rescue", agentId: "codex-agent", backgroundTaskId: "codex-task", transportStatus: "done" }));
  fs.writeFileSync(path.join(jobsDir, "fusion-claude.json"), JSON.stringify({ taskId: "fusion-claude", sessionId: "session-1", agentType: "fusion:claude-worker", agentId: "claude-agent", transportStatus: "done" }));
  fs.writeFileSync(path.join(jobsDir, "fusion-other.json"), JSON.stringify({ taskId: "fusion-other", sessionId: "other-session", agentType: "grok:grok-rescue", agentId: "other-agent", transportStatus: "done" }));
  const env = { FUSION_WORKER_STATE_DIR: path.dirname(jobsDir) };
  const continuation = { ...dispatchPayload(sandbox, { toolName: "SendMessage" }), tool_input: { to: "codex-task", message: "continue" } };
  const agentContinuation = { ...dispatchPayload(sandbox, { toolName: "SendMessage" }), tool_input: { to: "codex-agent", message: "continue again" } };
  writeDispatchTranscript(sandbox, [{ messageId: "continuation_1", payloads: [continuation, agentContinuation] }]);

  for (const to of ["other-agent", "unknown-agent"]) {
    const ignored = { ...continuation, tool_input: { to, message: "continue" } };
    assert.strictEqual(runRaw(sandbox, { ...ignored, hook_event_name: "PreToolUse" }, env).stdout, "");
    assert.strictEqual(runRaw(sandbox, ignored, env).stdout, "");
  }
  assert.strictEqual(readState(sandbox, "session-1").writeCount, 0);
  assert.deepStrictEqual(readState(sandbox, "session-1").dispatches, {});
  assertSingleReplay(sandbox, "SendMessage", "dispatch");

  assert.strictEqual(runRaw(sandbox, { ...continuation, hook_event_name: "PreToolUse" }, env).stdout, "");
  assert.strictEqual(runRaw(sandbox, continuation, env).stdout, "");
  assert.strictEqual(runRaw(sandbox, { ...agentContinuation, hook_event_name: "PreToolUse" }, env).stdout, "");
  assert.strictEqual(runRaw(sandbox, agentContinuation, env).stdout, "");
  const state = readState(sandbox, "session-1");
  assert.deepStrictEqual(state.dispatches, { codex: 2 });
  assert.strictEqual(state.dispatchLog[0].lane, "codex");
  assert.strictEqual(state.dispatchLog[0].messageId, "continuation_1");
  assert.deepStrictEqual(readAuditRecords(sandbox).filter((event) => event.event === "dispatch").map((event) => ({ tool: event.tool, lane: event.lane, messageId: event.messageId })), [
    { tool: "SendMessage", lane: "codex", messageId: "continuation_1" },
    { tool: "SendMessage", lane: "codex", messageId: "continuation_1" }
  ]);
});

test("same-session Fusion worker SendMessage continuation counts as a dispatch", (t) => {
  const sandbox = makeSandbox(t);
  const jobsDir = path.join(sandbox.root, "workers", "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(path.join(jobsDir, "fusion-claude.json"), JSON.stringify({ taskId: "fusion-claude", sessionId: "session-1", agentType: "fusion:claude-worker", agentId: "claude-agent", backgroundTaskId: "claude-task", transportStatus: "done" }));
  const env = { FUSION_WORKER_STATE_DIR: path.dirname(jobsDir) };
  const continuation = { ...dispatchPayload(sandbox, { toolName: "SendMessage" }), tool_input: { to: "claude-task", message: "continue" } };
  writeDispatchTranscript(sandbox, [{ messageId: "fusion_continuation", payloads: [continuation] }]);

  assert.strictEqual(runRaw(sandbox, { ...continuation, hook_event_name: "PreToolUse" }, env).stdout, "");
  assert.strictEqual(runRaw(sandbox, continuation, env).stdout, "");
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.dispatchLog.length, 1);
  assert.strictEqual(state.dispatchLog[0].subagentType, "fusion:claude-worker");
  assert.strictEqual(state.dispatchLog[0].messageId, "fusion_continuation");
  assert.deepStrictEqual(readAuditRecords(sandbox).filter((event) => event.event === "dispatch").map((event) => ({ tool: event.tool, lane: event.lane, messageId: event.messageId })), [
    { tool: "SendMessage", lane: "fusion:claude-worker", messageId: "fusion_continuation" }
  ]);
});

test("writes and dispatches append minimal long-term audit records", (t) => {
  const sandbox = makeSandbox(t);
  const target = path.join(sandbox.workDir, "nested", "file.txt");
  run(sandbox, dispatchPayload(sandbox, { subagentType: "grok:grok-rescue", description: "inspect the failure" }));
  run(sandbox, dispatchPayload(sandbox, { toolName: "Task", subagentType: "codex:codex-rescue", description: "implement the repair" }));
  run(sandbox, writePayload(sandbox, { filePath: target }));

  const { events, malformedCount } = readAuditEvents({ auditDir: sandbox.auditDir });
  const records = events.filter((event) => event.event !== "replay");
  assert.strictEqual(events.filter((event) => event.event === "replay").length, 1);
  assert.strictEqual(records.length, 3);
  assert.strictEqual(malformedCount, 0);
  assert.deepStrictEqual(records[0], {
    schemaVersion: 1,
    at: records[0].at,
    session: "session-1",
    event: "dispatch",
    lane: "grok",
    tool: "Agent",
    description: "inspect the failure"
  });
  assert.deepStrictEqual(records[1], {
    schemaVersion: 1,
    at: records[1].at,
    session: "session-1",
    event: "dispatch",
    lane: "codex",
    tool: "Task",
    description: "implement the repair"
  });
  assert.deepStrictEqual(records[2], {
    schemaVersion: 1,
    at: records[2].at,
    session: "session-1",
    event: "write",
    lane: "main",
    tool: "Edit",
    path: "nested/file.txt",
    writeCount: 1,
    replayTokens: 20_000,
    budget: 2_000_000
  });
  assert.ok(records.every((record) => /^\d{4}-\d{2}-\d{2}T/.test(record.at)));
});

test("audit reader sorts events, filters by session and time, and degrades on a missing directory", (t) => {
  const sandbox = makeSandbox(t);
  const missing = readAuditEvents({ auditDir: path.join(sandbox.root, "missing") });
  assert.deepStrictEqual(missing, { events: [], malformedCount: 0 });

  fs.mkdirSync(sandbox.auditDir, { recursive: true });
  const records = [
    { at: "2026-07-14T00:02:00.000Z", session: "session-1", event: "write", lane: "main", tool: "Edit", path: "two.txt" },
    { at: "2026-07-14T00:01:00.000Z", session: "session-2", event: "dispatch", lane: "codex", tool: "Task", description: "middle" },
    { at: "2026-07-14T00:00:00.000Z", session: "session-1", event: "write", lane: "main", tool: "Write", path: "one.txt" }
  ];
  fs.writeFileSync(path.join(sandbox.auditDir, "events-2026-07-14.jsonl"), `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");

  const all = readAuditEvents({ auditDir: sandbox.auditDir });
  assert.deepStrictEqual(all.events.map((event) => event.at), ["2026-07-14T00:00:00.000Z", "2026-07-14T00:01:00.000Z", "2026-07-14T00:02:00.000Z"]);
  const filtered = readAuditEvents({ auditDir: sandbox.auditDir, sessionId: "session-1", sinceMs: Date.parse("2026-07-14T00:00:30.000Z") });
  assert.deepStrictEqual(filtered.events.map((event) => event.path), ["two.txt"]);
  assert.strictEqual(filtered.malformedCount, 0);
});

test("state and audit records omit full tool input and redact sensitive descriptions", (t) => {
  const sandbox = makeSandbox(t);
  const writeSecret = "write-secret-value";
  const promptSecret = "prompt-secret-value";
  const tokenSecret = "token-secret-value";
  const pathSecret = `sk-${"z".repeat(40)}`;
  const write = writePayload(sandbox, { filePath: path.join(sandbox.workDir, "safe", "file.txt") });
  write.tool_input.old_string = writeSecret;
  write.tool_input.new_string = writeSecret;
  write.tool_input.content = writeSecret;
  run(sandbox, write);
  run(sandbox, writePayload(sandbox, { filePath: path.join(sandbox.workDir, "safe", pathSecret) }));

  const dispatch = dispatchPayload(sandbox, {
    subagentType: "fusion:claude-worker",
    description: `inspect token=${tokenSecret} with Bearer ${"a".repeat(80)}`
  });
  dispatch.tool_input.prompt = promptSecret;
  dispatch.tool_input.password = promptSecret;
  run(sandbox, dispatch);

  const persisted = `${fs.readFileSync(stateFileFor(sandbox, "session-1"), "utf8")}\n${readAuditLines(sandbox).join("\n")}`;
  assert.doesNotMatch(persisted, new RegExp(writeSecret));
  assert.doesNotMatch(persisted, new RegExp(promptSecret));
  assert.doesNotMatch(persisted, new RegExp(tokenSecret));
  assert.doesNotMatch(persisted, new RegExp(pathSecret));
  assert.doesNotMatch(persisted, new RegExp(sandbox.workDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(persisted, /old_string|new_string|prompt|password|content/);
  assert.match(persisted, /\[redacted\]/);
});

test("audit retains writes whose paths cannot be safely recorded", (t) => {
  const sandbox = makeSandbox(t);
  const pathSecret = `sk-${"z".repeat(40)}`;
  run(sandbox, writePayload(sandbox, { filePath: path.join(sandbox.workDir, pathSecret) }));

  const writes = readAuditRecords(sandbox).filter((record) => record.event === "write");
  assert.strictEqual(writes.length, 1);
  assert.ok(!Object.hasOwn(writes[0], "path"));
  assert.doesNotMatch(readAuditLines(sandbox).join("\n"), new RegExp(pathSecret));
});

test("malformed or oversized subagent types fall back to builtin without entering state or audit", (t) => {
  const sandbox = makeSandbox(t);
  const secrets = ["fusion:bad\nsecret-value", `fusion:${"s".repeat(200)}`, "fusion:token=secret-value", "fusion:api-key-secret-value"];
  for (const subagentType of secrets) {
    run(sandbox, dispatchPayload(sandbox, { subagentType, description: "safe description" }));
  }

  const stateText = fs.readFileSync(stateFileFor(sandbox, "session-1"), "utf8");
  const auditText = readAuditLines(sandbox).join("\n");
  assert.deepStrictEqual(readState(sandbox, "session-1").dispatches, { builtin: 4 });
  assert.ok(readState(sandbox, "session-1").dispatchLog.every((entry) => !Object.hasOwn(entry, "subagentType")));
  assert.deepStrictEqual(readAuditRecords(sandbox).map((record) => record.lane), ["main", "builtin", "builtin", "builtin", "builtin"]);
  assert.strictEqual(readAuditRecords(sandbox)[0].event, "replay");
  assert.doesNotMatch(`${stateText}\n${auditText}`, /secret-value/);
  assert.doesNotMatch(`${stateText}\n${auditText}`, new RegExp("s".repeat(100)));
});

test("dispatch ledger descriptions are truncated at 120 characters", (t) => {
  const sandbox = makeSandbox(t);
  const description = "two words ".repeat(20);
  run(sandbox, dispatchPayload(sandbox, { description }));

  const [entry] = readState(sandbox, "session-1").dispatchLog;
  assert.strictEqual(entry.description, description.slice(0, 120));
  assert.strictEqual(entry.description.length, 120);
});

test("dispatch ledger retains only its 200 most recent entries", (t) => {
  const sandbox = makeSandbox(t);
  fs.mkdirSync(sandbox.stateDir, { recursive: true });
  fs.writeFileSync(
    stateFileFor(sandbox, "session-1"),
    JSON.stringify({
      writeCount: 0,
      dispatches: {},
      dispatchLog: Array.from({ length: 200 }, (_, index) => ({ at: `2026-07-10T00:00:${String(index % 60).padStart(2, "0")}.000Z`, lane: "builtin", description: String(index) })),
      createdAt: "2026-07-10T00:00:00.000Z",
      updatedAt: "2026-07-10T00:00:00.000Z"
    }),
    "utf8"
  );

  run(sandbox, dispatchPayload(sandbox, { description: "latest" }));
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.dispatchLog.length, 200);
  assert.strictEqual(state.dispatchLog[0].description, "1");
  assert.strictEqual(state.dispatchLog.at(-1).description, "latest");
});

test("dispatch ledger initializes when an existing state file has no dispatchLog", (t) => {
  const sandbox = makeSandbox(t);
  fs.mkdirSync(sandbox.stateDir, { recursive: true });
  fs.writeFileSync(
    stateFileFor(sandbox, "session-1"),
    JSON.stringify({ writeCount: 4, dispatches: { grok: 2 }, createdAt: "2026-07-10T00:00:00.000Z", updatedAt: "2026-07-10T00:00:00.000Z" }),
    "utf8"
  );

  run(sandbox, dispatchPayload(sandbox, { toolName: "Task", subagentType: "fusion:claude-worker" }));
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.writeCount, 4);
  assert.deepStrictEqual(state.dispatches, { grok: 2, "fusion:claude-worker": 1 });
  assert.strictEqual(state.dispatchLog.length, 1);
  assert.strictEqual(state.dispatchLog[0].lane, "fusion:claude-worker");
});

test("legacy dispatch ledger entries normalize as confirmed launches", (t) => {
  const sandbox = makeSandbox(t);
  fs.mkdirSync(sandbox.stateDir, { recursive: true });
  fs.writeFileSync(
    stateFileFor(sandbox, "session-1"),
    JSON.stringify({
      writeCount: 0,
      writesSinceDispatch: 0,
      dispatches: { builtin: 2 },
      dispatchLog: [
        { at: "2026-07-21T00:00:00.000Z", lane: "builtin", description: "first legacy launch" },
        { at: "2026-07-21T00:03:00.000Z", lane: "builtin", description: "second legacy launch" }
      ],
      createdAt: "2026-07-21T00:00:00.000Z",
      updatedAt: "2026-07-21T00:03:00.000Z"
    }),
    "utf8"
  );

  const result = run(sandbox, writePayload(sandbox));
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stderr, "");
  const state = readState(sandbox, "session-1");
  assert.ok(state.dispatchLog.every((entry) => entry.phase === "confirmed"));
  assert.ok(state.dispatchLog.every((entry) => !Object.hasOwn(entry, "toolUseId")));
});

test("a Skill invocation is ignored and does not touch the counters", (t) => {
  const sandbox = makeSandbox(t);
  for (let i = 0; i < 3; i += 1) {
    run(sandbox, writePayload(sandbox));
  }
  const skillResult = run(sandbox, {
    session_id: "session-1",
    transcript_path: path.join(sandbox.root, "transcript.jsonl"),
    cwd: sandbox.workDir,
    tool_name: "Skill",
    tool_input: {}
  });
  assert.strictEqual(skillResult.status, 0);
  assert.strictEqual(skillResult.stdout, "");
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.writeCount, 3);
  assert.deepStrictEqual(state.dispatches, {});
});

test("a subagent payload fails open and is never counted", (t) => {
  const sandbox = makeSandbox(t);
  for (let i = 0; i < 8; i += 1) {
    const result = run(sandbox, writePayload(sandbox, { agentId: "agent-123" }));
    assert.strictEqual(result.status, 0);
    assert.strictEqual(result.stdout, "");
  }
  const dispatchResult = run(sandbox, dispatchPayload(sandbox, { subagentType: "codex:codex-rescue", agentId: "agent-123" }));
  assert.strictEqual(dispatchResult.status, 0);
  assert.strictEqual(dispatchResult.stdout, "");
  assert.strictEqual(fs.existsSync(stateFileFor(sandbox, "session-1")), false);
});

test("malformed stdin fails open", (t) => {
  const sandbox = makeSandbox(t);
  const result = spawnSync(process.execPath, [script], {
    input: "{ not json",
    env: envFor(sandbox),
    encoding: "utf8"
  });
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout, "");
});

test("empty stdin fails open", (t) => {
  const sandbox = makeSandbox(t);
  const result = run(sandbox, undefined);
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout, "");
});

test("out-of-workspace writes are audited without entering the write window", (t) => {
  const sandbox = makeSandbox(t);
  const writes = [
    { toolName: "Edit", filePath: "/Users/x/.claude/projects/slug/memory/note.md" },
    { toolName: "Write", filePath: path.join(os.tmpdir(), "raw-args-transport", "payload.json"), toolInput: { content: "[]" } }
  ];
  for (const write of writes) {
    const result = run(sandbox, writePayload(sandbox, write), { });
    assert.strictEqual(result.status, 0);
    assert.strictEqual(result.stdout, "");
  }
  assert.strictEqual(readState(sandbox, "session-1").writeCount, 0);
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 0);
  assert.strictEqual(readState(sandbox, "session-1").turn.kind, "other");
  const records = readAuditRecords(sandbox).filter((event) => event.event !== "replay");
  assert.strictEqual(readAuditRecords(sandbox).filter((event) => event.event === "replay").length, 1);
  assert.strictEqual(records.length, 2);
  assert.ok(records.every((record) => record.event === "write" && !Object.hasOwn(record, "writeCount") && !Object.hasOwn(record, "path")));

  const inWorkspace = run(sandbox, writePayload(sandbox, { filePath: "repo-relative.txt" }));
  assert.strictEqual(inWorkspace.status, 0);
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 1);
  assert.deepStrictEqual(readAuditRecords(sandbox).at(-1), {
    schemaVersion: 1,
    at: readAuditRecords(sandbox).at(-1).at,
    session: "session-1",
    event: "write",
    lane: "main",
    tool: "Edit",
    path: "repo-relative.txt",
    writeCount: 1,
    replayTokens: 20_000,
    budget: 2_000_000
  });
});

test("FUSION_INLINE_REPLAY_BUDGET_TOKENS overrides the default threshold", (t) => {
  const sandbox = makeSandbox(t, 400_000);
  const base = Date.parse("2026-07-21T00:00:00.000Z");
  const runRead = (turn) => run(sandbox, readPayload(sandbox), { FUSION_INLINE_REPLAY_BUDGET_TOKENS: "800000", FUSION_TEST_NOW: new Date(base + turn * 1600).toISOString() });
  assert.strictEqual(runRead(1).stdout, "");
  const reason = advisoryContext(runRead(2), "inline-guard.read-streak-advisory");
  assert.match(reason, /^2 read only turns in a row replayed 800k tokens of context\./);
  assert.strictEqual(readAuditRecords(sandbox).at(-1).budget, 800_000);
});

test("a nonsense FUSION_INLINE_REPLAY_BUDGET_TOKENS value falls back to the default of 2,000,000 tokens", (t) => {
  const sandbox = makeSandbox(t, 400_000);
  const base = Date.parse("2026-07-21T00:00:00.000Z");
  for (let turn = 1; turn <= 5; turn += 1) {
    const result = run(sandbox, readPayload(sandbox), { FUSION_INLINE_REPLAY_BUDGET_TOKENS: "not-a-number", FUSION_TEST_NOW: new Date(base + turn * 1600).toISOString() });
    if (turn < 5) assert.strictEqual(result.stdout, "");
    else assert.match(advisoryContext(result, "inline-guard.read-streak-advisory"), /^5 read only turns in a row replayed 2\.0M tokens of context\./);
  }
  assert.strictEqual(readAuditRecords(sandbox).at(-1).budget, 2_000_000);
});

test("stale session state is pruned after 48 hours", (t) => {
  const sandbox = makeSandbox(t);
  fs.mkdirSync(sandbox.stateDir, { recursive: true });
  const staleFile = stateFileFor(sandbox, "old-session");
  fs.writeFileSync(staleFile, JSON.stringify({ writeCount: 5, dispatches: {}, createdAt: "x", updatedAt: "x" }), "utf8");
  const oldTime = new Date(Date.now() - 49 * 60 * 60 * 1000);
  fs.utimesSync(staleFile, oldTime, oldTime);

  run(sandbox, writePayload(sandbox, { sessionId: "session-2" }));
  assert.strictEqual(fs.existsSync(staleFile), false);
});

test("main-session Read lock counts stay constant after pruning as unrelated sessions grow", (t) => {
  const counts = [];
  for (const unrelatedSessions of [0, 100]) {
    const sandbox = makeSandbox(t);
    const payload = { ...readPayload(sandbox), transcript_path: path.join(sandbox.root, "transcript.jsonl"), tool_use_id: "read-call" };
    writeDispatchTranscript(sandbox, [{ messageId: "msg_first", payloads: [payload] }]);
    handleInlineDelegationHook(payload, envFor(sandbox));
    for (let index = 0; index < unrelatedSessions; index += 1) {
      fs.writeFileSync(stateFileFor(sandbox, `unrelated-${index}`), "{}");
    }
    const file = stateFileFor(sandbox, "session-1");
    const locks = [];
    const writes = [];
    let scans = 0;
    const open = fs.openSync;
    const readdir = fs.readdirSync;
    const rename = fs.renameSync;
    const openMock = t.mock.method(fs, "openSync", function (target, ...args) {
      if (String(target).endsWith(".lock")) locks.push(String(target));
      return open.call(this, target, ...args);
    });
    const readdirMock = t.mock.method(fs, "readdirSync", function (target, ...args) {
      if (target === sandbox.stateDir) scans += 1;
      return readdir.call(this, target, ...args);
    });
    const renameMock = t.mock.method(fs, "renameSync", function (source, target, ...args) {
      if (target === file) writes.push(JSON.parse(fs.readFileSync(source, "utf8")));
      return rename.call(this, source, target, ...args);
    });
    try {
      assert.deepStrictEqual(handleInlineDelegationHook(payload, envFor(sandbox)), {});
      const sameTurn = locks.length;
      assert.deepStrictEqual(locks, [`${file}.lock`]);
      writeDispatchTranscript(sandbox, [{ messageId: "msg_second", payloads: [payload] }]);
      locks.length = 0;
      assert.deepStrictEqual(handleInlineDelegationHook(payload, envFor(sandbox)), {});
      assert.strictEqual(locks.filter((lock) => lock === `${file}.lock`).length, 1);
      assert.strictEqual(scans, 0);
      assert.strictEqual(writes.length, 2);
      assert.strictEqual(writes[0].turn.key, "msg_first");
      assert.strictEqual(writes[0].readStreakTurns, 1);
      assert.strictEqual(writes[1].turn.key, "msg_second");
      assert.strictEqual(writes[1].readStreakTurns, 2);
      assert.strictEqual(writes[1].readStreakReplayTokens, 40_000);
      counts.push({ sameTurn, newTurn: locks.length });
      t.diagnostic(`${unrelatedSessions} unrelated sessions: ${sameTurn} locks for the same turn, ${locks.length} for a new turn`);
    } finally {
      openMock.mock.restore();
      readdirMock.mock.restore();
      renameMock.mock.restore();
    }
  }
  assert.deepStrictEqual(counts, [{ sameTurn: 1, newTurn: 2 }, { sameTurn: 1, newTurn: 2 }]);
});

test("stale pruning persists a ten minute throttle per data directory including callbacks", (t) => {
  const sandbox = makeSandbox(t);
  const now = Date.parse("2026-07-21T00:00:00.000Z");
  const payload = { ...readPayload(sandbox), hook_event_name: "PostToolUse" };
  const env = { FUSION_DATA_DIR: sandbox.dataDir, FUSION_INLINE_GUARD_STATE: "" };
  const directory = path.join(sandbox.dataDir, "inline-guard");
  fs.mkdirSync(directory, { recursive: true });
  const seed = (name, age) => {
    const file = path.join(directory, `${name}.json`);
    fs.writeFileSync(file, "{}");
    fs.utimesSync(file, new Date(now - age), new Date(now - age));
    return file;
  };
  const expired = seed("expired", 49 * 60 * 60 * 1000);
  const justExpired = seed("just-expired", 48 * 60 * 60 * 1000 + 1);
  const boundary = seed("boundary", 48 * 60 * 60 * 1000);
  const justFresh = seed("just-fresh", 48 * 60 * 60 * 1000 - 1);
  const fresh = seed("fresh", 47 * 60 * 60 * 1000);
  assert.strictEqual(fs.statSync(boundary).mtimeMs, now - 48 * 60 * 60 * 1000);
  assert.strictEqual(run(sandbox, payload, { ...env, FUSION_TEST_NOW: new Date(now).toISOString() }).status, 0);
  assert.strictEqual(fs.existsSync(expired), false);
  assert.strictEqual(fs.existsSync(justExpired), false);
  assert.strictEqual(fs.existsSync(boundary), true);
  assert.strictEqual(fs.existsSync(justFresh), true);
  assert.strictEqual(fs.existsSync(fresh), true);
  const marker = path.join(directory, ".prune");
  assert.strictEqual(JSON.parse(fs.readFileSync(marker, "utf8")), now);
  assert.strictEqual(fs.statSync(marker).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(directory).mode & 0o777, 0o700);
  const later = seed("later", 49 * 60 * 60 * 1000);
  for (const hook_event_name of ["PreToolUse", "PostToolUse", "PostToolUseFailure"]) {
    assert.strictEqual(run(sandbox, { ...payload, hook_event_name }, { ...env, FUSION_TEST_NOW: new Date(now + 599_999).toISOString() }).status, 0);
    assert.strictEqual(fs.existsSync(later), true);
    assert.strictEqual(JSON.parse(fs.readFileSync(marker, "utf8")), now);
  }
  assert.strictEqual(run(sandbox, payload, { ...env, FUSION_TEST_NOW: new Date(now + 600_000).toISOString() }).status, 0);
  assert.strictEqual(fs.existsSync(later), false);
  assert.strictEqual(fs.existsSync(boundary), false);
  assert.strictEqual(fs.existsSync(justFresh), false);
  assert.strictEqual(fs.existsSync(fresh), true);
  assert.strictEqual(JSON.parse(fs.readFileSync(marker, "utf8")), now + 600_000);
  const other = makeSandbox(t);
  fs.mkdirSync(other.stateDir, { recursive: true });
  const otherStale = stateFileFor(other, "expired");
  fs.writeFileSync(otherStale, "{}");
  fs.utimesSync(otherStale, new Date(now - 49 * 60 * 60 * 1000), new Date(now - 49 * 60 * 60 * 1000));
  assert.strictEqual(run(other, { ...readPayload(other), hook_event_name: "PostToolUse" }, { FUSION_TEST_NOW: new Date(now).toISOString() }).status, 0);
  assert.strictEqual(fs.existsSync(otherStale), false);
});

test("concurrent callbacks perform only one stale-session sweep", async (t) => {
  const sandbox = makeSandbox(t);
  const sweeps = path.join(sandbox.root, "sweeps");
  const preload = path.join(sandbox.root, "prune-count.mjs");
  fs.writeFileSync(preload, `import fs from 'node:fs'; const readdir = fs.readdirSync; fs.readdirSync = function (target, ...args) { if (target === ${JSON.stringify(sandbox.stateDir)}) fs.appendFileSync(${JSON.stringify(sweeps)}, 'scan\\n'); return readdir.call(this, target, ...args); };`);
  const results = await Promise.all(Array.from({ length: 6 }, () => runAsyncRaw(sandbox, { ...readPayload(sandbox), hook_event_name: "PostToolUse" }, { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href}`.trim() })));
  for (const result of results) {
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, "");
    assert.strictEqual(result.stderr, "");
  }
  assert.strictEqual(fs.readFileSync(sweeps, "utf8"), "scan\n");
  assert.strictEqual(fs.existsSync(path.join(sandbox.stateDir, ".prune.lock")), false);
});

test("stale state pruning skips a file held by another process", (t) => {
  const sandbox = makeSandbox(t);
  fs.mkdirSync(sandbox.stateDir, { recursive: true });
  const staleFile = stateFileFor(sandbox, "old-session");
  fs.writeFileSync(staleFile, "{}", "utf8");
  const oldTime = new Date(Date.now() - 49 * 60 * 60 * 1000);
  fs.utimesSync(staleFile, oldTime, oldTime);
  fs.writeFileSync(`${staleFile}.lock`, "other-process", "utf8");
  const now = Date.now();
  run(sandbox, writePayload(sandbox, { sessionId: "session-2" }), { FUSION_TEST_NOW: new Date(now).toISOString() });
  assert.strictEqual(fs.existsSync(staleFile), true);
  fs.rmSync(`${staleFile}.lock`);
  run(sandbox, writePayload(sandbox, { sessionId: "session-2" }), { FUSION_TEST_NOW: new Date(now + 600_000).toISOString() });
  assert.strictEqual(fs.existsSync(staleFile), false);
});

test("failed write callbacks undo only their matching unverified call", (t) => {
  const sandbox = makeSandbox(t);
  const first = { ...writePayload(sandbox), tool_use_id: "write-first" };
  const second = { ...writePayload(sandbox), tool_use_id: "write-second" };
  assert.strictEqual(run(sandbox, first).status, 0);
  assert.strictEqual(run(sandbox, second).status, 0);
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 2);
  assert.strictEqual(run(sandbox, { ...first, hook_event_name: "PostToolUseFailure" }).stdout, "");
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.writeCount, 1);
  assert.strictEqual(state.writesSinceDispatch, 1);
  assert.strictEqual(state.pendingWrites.length, 1);
  run(sandbox, { ...first, hook_event_name: "PostToolUseFailure" });
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 1);
  run(sandbox, { ...second, hook_event_name: "PostToolUse" });
  run(sandbox, { ...second, hook_event_name: "PostToolUseFailure" });
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 1);
});

test("failure callbacks release Edit, Write, NotebookEdit, and MultiEdit counts", (t) => {
  const sandbox = makeSandbox(t);
  for (const toolName of ["Edit", "Write", "NotebookEdit", "MultiEdit"]) {
    const payload = { ...writePayload(sandbox, { toolName, filePath: path.join(sandbox.workDir, `${toolName}.txt`) }), tool_use_id: `id-${toolName}` };
    run(sandbox, payload, { FUSION_INLINE_REPLAY_BUDGET_TOKENS: "8000000" });
    run(sandbox, { ...payload, hook_event_name: "PostToolUseFailure" }, { FUSION_INLINE_REPLAY_BUDGET_TOKENS: "8000000" });
    assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 0, toolName);
  }
  assert.strictEqual(readState(sandbox, "session-1").writeCount, 0);
});

test("audit appends after a malformed trailing line and readers skip only the damaged record", (t) => {
  const sandbox = makeSandbox(t);
  fs.mkdirSync(sandbox.auditDir, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  const file = path.join(sandbox.auditDir, `events-${date}.jsonl`);
  fs.writeFileSync(file, "{ malformed", "utf8");

  run(sandbox, writePayload(sandbox));
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  assert.strictEqual(lines.length, 3);
  assert.strictEqual(lines[0], "{ malformed");
  const audit = readAuditEvents({ auditDir: sandbox.auditDir });
  assert.strictEqual(audit.events.length, 2);
  assert.deepStrictEqual(audit.events.map((event) => event.event), ["replay", "write"]);
  assert.strictEqual(audit.malformedCount, 1);
});

test("audit rotates by size without losing write or replay records", (t) => {
  const sandbox = makeSandbox(t);
  const extraEnv = { FUSION_INLINE_GUARD_AUDIT_MAX_BYTES: "1", FUSION_INLINE_GUARD_AUDIT_MAX_FILES: "20", };
  for (let index = 0; index < 6; index += 1) {
    run(sandbox, writePayload(sandbox), extraEnv);
  }

  const audit = readAuditEvents({ auditDir: sandbox.auditDir });
  assert.strictEqual(auditFiles(sandbox).length, 12);
  assert.strictEqual(audit.events.length, 12);
  assert.strictEqual(audit.events.filter((event) => event.event === "replay").length, 6);
  assert.strictEqual(audit.events.filter((event) => event.event === "write").length, 6);
  assert.strictEqual(audit.events.filter((event) => event.event === "warn").length, 0);
  assert.strictEqual(audit.events.filter((event) => event.event === "deny").length, 0);
});

test("audit malformed counts include only segments and timestamps overlapping the window", (t) => {
  const sandbox = makeSandbox(t);
  fs.mkdirSync(sandbox.auditDir, { recursive: true });
  const event = { schemaVersion: 1, at: "2026-11-18T10:00:00.000Z", session: "session-1", event: "dispatch", lane: "codex", tool: "Agent" };
  for (const [day, lines] of [
    ["2026-11-07", ["{old", "null", JSON.stringify(event)]],
    ["2026-11-16", ["{boundary"]],
    ["2026-11-19", ["{recent", JSON.stringify({ at: event.at }), JSON.stringify({ at: "2026-11-07T10:00:00.000Z" }), JSON.stringify({ at: "2026-11-20T10:00:00.000Z" })]],
    ["2026-11-20", ["{future"]]
  ]) {
    fs.writeFileSync(path.join(sandbox.auditDir, `events-${day}.jsonl`), `${lines.join("\n")}\n`);
  }
  const sinceMs = Date.parse("2026-11-16T12:00:00.000Z");
  const untilMs = Date.parse("2026-11-19T12:00:00.000Z");
  const scoped = readAuditEvents({ auditDir: sandbox.auditDir, sinceMs, untilMs });
  assert.strictEqual(scoped.malformedCount, 3);
  assert.deepStrictEqual(scoped.events, [event]);
  assert.strictEqual(readAuditEvents({ auditDir: sandbox.auditDir, since: new Date(sinceMs).toISOString(), until: new Date(untilMs).toISOString() }).malformedCount, 3);
  assert.strictEqual(readAuditEvents({ auditDir: sandbox.auditDir }).malformedCount, 8);
});

test("audit enforces its rotated file cap", (t) => {
  const sandbox = makeSandbox(t);
  const extraEnv = { FUSION_INLINE_GUARD_AUDIT_MAX_BYTES: "1", FUSION_INLINE_GUARD_AUDIT_MAX_FILES: "2" };
  for (let index = 0; index < 4; index += 1) {
    run(sandbox, writePayload(sandbox), extraEnv);
  }

  assert.strictEqual(auditFiles(sandbox).length, 2);
  assert.strictEqual(readAuditEvents({ auditDir: sandbox.auditDir }).events.length, 2);
});

test("audit removes segments older than its retention window", (t) => {
  const sandbox = makeSandbox(t);
  fs.mkdirSync(sandbox.auditDir, { recursive: true });
  const staleFile = path.join(sandbox.auditDir, "events-2020-01-01.jsonl");
  fs.writeFileSync(staleFile, `${JSON.stringify({ at: "2020-01-01T00:00:00.000Z", session: "old-session", event: "write", lane: "main", tool: "Edit", path: "old.txt" })}\n`, "utf8");
  const oldTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  fs.utimesSync(staleFile, oldTime, oldTime);

  run(sandbox, writePayload(sandbox), { FUSION_INLINE_GUARD_AUDIT_RETENTION_DAYS: "1" });
  assert.strictEqual(fs.existsSync(staleFile), false);
  assert.deepStrictEqual(readAuditEvents({ auditDir: sandbox.auditDir }).events.map((event) => event.event), ["replay", "write"]);
});

test("audit pointer avoids a segment scan and retention waits for its hourly stamp", (t) => {
  const sandbox = makeSandbox(t);
  const start = "2026-07-21T00:00:00.000Z";
  const later = "2026-07-21T01:01:00.000Z";
  assert.strictEqual(run(sandbox, writePayload(sandbox), { FUSION_TEST_NOW: start }).status, 0);
  const pointer = path.join(sandbox.auditDir, ".current");
  const stamp = path.join(sandbox.auditDir, ".retention-stamp");
  assert.strictEqual(fs.readFileSync(pointer, "utf8").trim(), "events-2026-07-21.jsonl");
  const stampTime = fs.statSync(stamp).mtimeMs;
  const staleFile = path.join(sandbox.auditDir, "events-2020-01-01.jsonl");
  fs.writeFileSync(staleFile, "old\n");
  fs.utimesSync(staleFile, new Date("2020-01-01"), new Date("2020-01-01"));
  run(sandbox, writePayload(sandbox), { FUSION_TEST_NOW: "2026-07-21T00:01:00.000Z", FUSION_INLINE_GUARD_AUDIT_RETENTION_DAYS: "1" });
  assert.strictEqual(fs.existsSync(staleFile), true);
  assert.strictEqual(fs.statSync(stamp).mtimeMs, stampTime);
  run(sandbox, writePayload(sandbox), { FUSION_TEST_NOW: later, FUSION_INLINE_GUARD_AUDIT_RETENTION_DAYS: "1" });
  assert.strictEqual(fs.existsSync(staleFile), false);
  const records = readAuditEvents({ auditDir: sandbox.auditDir }).events;
  assert.strictEqual(records.length, 6);
  assert.strictEqual(records.filter((event) => event.event === "replay").length, 3);
  assert.strictEqual(records.filter((event) => event.event === "write").length, 3);
});

test("concurrent hook invocations serialize dispatch and write increments", async (t) => {
  const sandbox = makeSandbox(t);
  const extraEnv = { FUSION_INLINE_REPLAY_BUDGET_TOKENS: "400000000" };
  const calls = [];
  for (let index = 0; index < 16; index += 1) {
    calls.push(runAsync(sandbox, writePayload(sandbox), extraEnv));
    calls.push(runAsync(sandbox, dispatchPayload(sandbox, { subagentType: "grok:grok-rescue" }), extraEnv));
  }
  const results = await Promise.all(calls);
  for (const result of results) {
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, "");
  }
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.writeCount, 16);
  assert.deepStrictEqual(state.dispatches, { grok: 16 });
  assert.strictEqual(fs.existsSync(`${stateFileFor(sandbox, "session-1")}.lock`), false);
  const audit = readAuditEvents({ auditDir: sandbox.auditDir });
  assert.strictEqual(audit.events.filter((event) => event.event !== "replay").length, 32);
  assert.ok(audit.events.some((event) => event.event === "replay"));
  assert.strictEqual(audit.malformedCount, 0);
  assert.strictEqual(audit.events.filter((record) => record.event === "write").length, 16);
  assert.strictEqual(audit.events.filter((record) => record.event === "dispatch").length, 16);
  assert.strictEqual(fs.existsSync(path.join(sandbox.auditDir, ".append.lock")), false);
});

