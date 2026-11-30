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

test("in-flight worker tasks deny no-op Bash true with the heartbeat reason", (t) => {
  const sandbox = makeSandbox(t);
  seedInFlightWorker(sandbox);
  const result = run(sandbox, bashPayload(sandbox, { command: "true" }), workerStateEnv(sandbox));
  assert.strictEqual(result.status, 0);
  const output = JSON.parse(result.stdout);
  assert.strictEqual(output.hookSpecificOutput.permissionDecision, "deny");
  assert.strictEqual(output.hookSpecificOutput.permissionDecisionReason, NO_OP_HEARTBEAT_REASON);
});

test("in-flight signature follows the session index without reading other sessions", (t) => {
  const sandbox = makeSandbox(t);
  const ownTaskId = "fusion-indexed-worker";
  const otherTaskId = "fusion-other-worker";
  seedInFlightWorker(sandbox, { taskId: ownTaskId });
  seedInFlightWorker(sandbox, { taskId: otherTaskId, sessionId: "session-2" });
  const sessionsDir = path.join(sandbox.root, "workers", "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(path.join(sessionsDir, "session-1.json"), JSON.stringify({ taskIds: [ownTaskId] }));
  fs.writeFileSync(path.join(sandbox.root, "workers", "jobs", `${otherTaskId}.json`), "not json");
  const result = run(sandbox, bashPayload(sandbox, { command: "true" }), workerStateEnv(sandbox));
  assert.strictEqual(result.status, 0);
  assert.strictEqual(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason, NO_OP_HEARTBEAT_REASON);
});

test("in-flight worker tasks allow a real Bash command untouched", (t) => {
  const sandbox = makeSandbox(t);
  seedInFlightWorker(sandbox);
  const result = run(sandbox, bashPayload(sandbox, { command: "ls -la" }), workerStateEnv(sandbox));
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout, "");
  assertSingleReplay(sandbox, "Bash", "read");
});

test("ordinary Bash PreToolUse does not read worker records", (t) => {
  const sandbox = makeSandbox(t);
  seedInFlightWorker(sandbox);
  const marker = path.join(sandbox.root, "worker-reads.txt");
  const jobsDir = path.join(sandbox.root, "workers", "jobs") + path.sep;
  const preloadFile = path.join(sandbox.root, "trace-worker-reads.mjs");
  fs.writeFileSync(preloadFile, `import fs from "node:fs";\nconst read = fs.readFileSync;\nfs.readFileSync = function (file, ...args) { if (String(file).startsWith(${JSON.stringify(jobsDir)})) fs.appendFileSync(${JSON.stringify(marker)}, String(file) + "\\n"); return read.call(this, file, ...args); };\n`);
  const env = { ...workerStateEnv(sandbox), NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preloadFile).href}`.trim() };
  const ordinary = run(sandbox, bashPayload(sandbox, { command: "ls -la" }), env);
  assert.strictEqual(ordinary.status, 0, ordinary.stderr);
  assert.strictEqual(ordinary.stdout, "");
  assert.strictEqual(fs.existsSync(marker), false);
  const noOp = run(sandbox, bashPayload(sandbox, { command: "true" }), env);
  assert.strictEqual(noOp.status, 0, noOp.stderr);
  assert.strictEqual(JSON.parse(noOp.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.match(fs.readFileSync(marker, "utf8"), /fusion-abcdef0123456789abcdef01\.json/);
});

test("no in-flight worker tasks allow no-op Bash true untouched", (t) => {
  const sandbox = makeSandbox(t);
  const result = run(sandbox, bashPayload(sandbox, { command: "true" }), workerStateEnv(sandbox));
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout, "");
  assertSingleReplay(sandbox, "Bash", "read");
});

test("heartbeat denials repeat on unchanged state", (t) => {
  const sandbox = makeSandbox(t);
  seedInFlightWorker(sandbox);
  const extraEnv = workerStateEnv(sandbox);

  const first = run(sandbox, bashPayload(sandbox, { command: "true" }), extraEnv);
  const repeated = run(sandbox, bashPayload(sandbox, { command: "true" }), extraEnv);
  assert.strictEqual(JSON.parse(first.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.strictEqual(JSON.parse(repeated.stdout).hookSpecificOutput.permissionDecision, "deny");

  const denials = readAuditRecords(sandbox).filter((record) => record.event === "deny" && record.tool === "Bash");
  assert.strictEqual(denials.length, 2);
  assert.ok(denials.every((record) => !Object.hasOwn(record, "suppressed")));
});

test("no-op Bash deny audits an enforcement event for Bash on the main lane", (t) => {
  const sandbox = makeSandbox(t);
  seedInFlightWorker(sandbox);
  run(sandbox, bashPayload(sandbox, { command: "true" }), workerStateEnv(sandbox));
  const denies = readAuditRecords(sandbox).filter((record) => record.event === "deny");
  assert.strictEqual(denies.length, 1);
  assert.deepStrictEqual(denies[0], {
    schemaVersion: 1,
    at: denies[0].at,
    session: "session-1",
    event: "deny",
    lane: "main",
    tool: "Bash",
    writeCount: 0,
    dispatchCount: 0,
    budget: 2_000_000,
    replayTokens: 0,
    mode: "enforce",
    messageCode: messageCode("inline-guard.no-op-heartbeat-deny")
  });
  assert.ok(!Object.hasOwn(denies[0], "path"));
});

test("TaskStop against a terminal Fusion worker redirects to its transcript", (t) => {
  const sandbox = makeSandbox(t);
  const taskId = "fusion-abcdef0123456789abcdef01";
  const agentId = "peer-reaped-stop";
  const transcriptPath = path.join(sandbox.root, "tasks", "peer-reaped-stop.jsonl");
  seedInFlightWorker(sandbox, { taskId, agentId, transportStatus: "cancelled", transcriptPath });

  const result = run(sandbox, taskControlPayload(sandbox, { toolName: "TaskStop", taskId: agentId }), workerStateEnv(sandbox));
  assert.strictEqual(result.status, 0);
  const output = JSON.parse(result.stdout);
  assert.strictEqual(output.hookSpecificOutput.permissionDecision, "deny");
  assert.match(output.hookSpecificOutput.permissionDecisionReason, new RegExp(transcriptPath));
  assertMessageTagged(output.hookSpecificOutput.permissionDecisionReason, "inline-guard.reaped-worker-redirect");
});


test("read calls within 1500 ms share a turn and unknown tools leave the streak alone", (t) => {
  const sandbox = makeSandbox(t, 400_000);
  const base = Date.parse("2026-07-21T00:00:00.000Z");
  const at = (offset) => ({ FUSION_TEST_NOW: new Date(base + offset).toISOString() });
  for (const offset of [0, 1500, 3000]) assert.strictEqual(run(sandbox, readPayload(sandbox), at(offset)).stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").readStreakTurns, 1);
  assert.strictEqual(run(sandbox, readPayload(sandbox, "Skill"), at(4501)).stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").readStreakTurns, 1);
  assert.strictEqual(run(sandbox, readPayload(sandbox, "Grep"), at(4501)).stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").readStreakTurns, 1);
  for (const [offset, tool] of [[6102, "Grep"], [7703, "Glob"], [9304, "Read"]]) {
    assert.strictEqual(run(sandbox, readPayload(sandbox, tool), at(offset)).stdout, "");
  }
  assert.strictEqual(readState(sandbox, "session-1").readStreakTurns, 4);
  const result = run(sandbox, bashPayload(sandbox, { command: "git status --short" }), at(10905));
  assert.strictEqual(JSON.parse(result.stdout).hookSpecificOutput.additionalContext,
    tagMessage("inline-guard.read-streak-advisory", "5 read only turns in a row replayed 2.0M tokens of context. Batch independent reads into one message, and send open ended reconnaissance to Explore."));
  assert.strictEqual(readState(sandbox, "session-1").readStreakTurns, 5);
  assert.strictEqual(readState(sandbox, "session-1").readStreakReplayTokens, 2_000_000);
  assert.strictEqual(readAuditRecords(sandbox).filter((event) => event.reason === "read-streak-advisory").length, 1);
});

test("read streak advises at five turns and each doubling", (t) => {
  const sandbox = makeSandbox(t, 400_000);
  const base = Date.parse("2026-07-21T00:00:00.000Z");
  const warnings = [];
  for (let turn = 1; turn <= 20; turn += 1) {
    const tool = ["Read", "Grep", "Glob"][turn % 3];
    const result = run(sandbox, readPayload(sandbox, tool), { FUSION_TEST_NOW: new Date(base + turn * 1600).toISOString() });
    if ([5, 10, 20].includes(turn)) {
      assert.strictEqual(JSON.parse(result.stdout).hookSpecificOutput.additionalContext,
        tagMessage("inline-guard.read-streak-advisory", `${turn} read only turns in a row replayed ${(turn * 0.4).toFixed(1)}M tokens of context. Batch independent reads into one message, and send open ended reconnaissance to Explore.`));
      warnings.push(turn);
    } else assert.strictEqual(result.stdout, "", `turn ${turn}`);
  }
  assert.deepStrictEqual(warnings, [5, 10, 20]);
  assert.strictEqual(readState(sandbox, "session-1").readStreakTurns, 20);
  assert.strictEqual(readState(sandbox, "session-1").readStreakReplayTokens, 8_000_000);
  assert.deepStrictEqual(readAuditRecords(sandbox).filter((event) => event.reason === "read-streak-advisory").map((event) => ({
    event: event.event, reason: event.reason, replayTokens: event.replayTokens, budget: event.budget,
    messageCode: event.messageCode, lane: event.lane, tool: event.tool
  })), [5, 10, 20].map((turn) => ({
    event: "warn", reason: "read-streak-advisory", replayTokens: turn * 400_000, budget: 2_000_000,
    messageCode: messageCode("inline-guard.read-streak-advisory"), lane: "main", tool: ["Read", "Grep", "Glob"][turn % 3]
  })));
});

test("Bash writes, edit tools, and dispatches reset the read streak", (t) => {
  for (const tool of ["Bash", "Edit", "Write", "NotebookEdit", "MultiEdit", "Agent", "Task", "SendMessage"]) {
    const sandbox = makeSandbox(t);
    const base = Date.parse("2026-07-21T00:00:00.000Z");
    for (let turn = 0; turn < 4; turn += 1) run(sandbox, readPayload(sandbox), { FUSION_TEST_NOW: new Date(base + turn * 1600).toISOString() });
    const payload = tool === "Bash" ? bashPayload(sandbox, { command: "node -v" }) :
      ["Agent", "Task", "SendMessage"].includes(tool) ? { ...dispatchPayload(sandbox, { toolName: tool }), hook_event_name: "PreToolUse" } : writePayload(sandbox, { toolName: tool });
    run(sandbox, payload, { FUSION_TEST_NOW: new Date(base + 6400).toISOString() });
    assert.strictEqual(readState(sandbox, "session-1").readStreakTurns, 0, tool);
    assert.strictEqual(readState(sandbox, "session-1").readStreakReplayTokens, 0, tool);
    assert.strictEqual(Object.hasOwn(readState(sandbox, "session-1"), "lastReadAt"), false, tool);
    assert.strictEqual(run(sandbox, readPayload(sandbox), { FUSION_TEST_NOW: new Date(base + 8000).toISOString() }).stdout, "", tool);
    assert.strictEqual(readState(sandbox, "session-1").readStreakTurns, 1, tool);
    assert.strictEqual(readState(sandbox, "session-1").readStreakReplayTokens, 20_000, tool);
  }
});

test("read streak reads skip a held state lock promptly without output", (t) => {
  const sandbox = makeSandbox(t);
  for (let turn = 0; turn < 4; turn += 1) {
    run(sandbox, readPayload(sandbox), { FUSION_TEST_NOW: new Date(Date.parse("2026-07-21T00:00:00.000Z") + turn * 1600).toISOString() });
  }
  const file = stateFileFor(sandbox, "session-1");
  const before = readAuditRecords(sandbox);
  fs.writeFileSync(`${file}.lock`, String(process.pid));
  for (const payload of [readPayload(sandbox, "Read"), readPayload(sandbox, "Grep"), readPayload(sandbox, "Glob"), bashPayload(sandbox, { command: "cat file" })]) {
    const start = performance.now();
    const result = run(sandbox, payload);
    assert.ok(performance.now() - start < 2000, payload.tool_name);
    assert.strictEqual(result.status, 0);
    assert.strictEqual(result.stdout, "");
    assert.strictEqual(result.stderr, "");
  }
  assert.strictEqual(readState(sandbox, "session-1").readStreakTurns, 4);
  assert.strictEqual(readState(sandbox, "session-1").readStreakReplayTokens, 80_000);
  assert.deepStrictEqual(readAuditRecords(sandbox), before);
});

test("subagent reads do not change the main loop streak", (t) => {
  const sandbox = makeSandbox(t);
  const base = Date.parse("2026-07-21T00:00:00.000Z");
  const at = (offset) => ({ FUSION_TEST_NOW: new Date(base + offset).toISOString() });
  assert.strictEqual(run(sandbox, readPayload(sandbox, "Read", "worker-1"), at(0)).stdout, "");
  assert.strictEqual(run(sandbox, { ...readPayload(sandbox), agent_id: "" }, at(0)).stdout, "");
  assert.strictEqual(fs.existsSync(stateFileFor(sandbox, "session-1")), false);
  run(sandbox, readPayload(sandbox), at(1600));
  assert.strictEqual(run(sandbox, bashPayload(sandbox, { command: "cat file", agentId: "worker-1" }), at(3200)).stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").readStreakTurns, 1);
  assert.strictEqual(readState(sandbox, "session-1").readStreakReplayTokens, 20_000);
  const records = readAuditRecords(sandbox);
  assert.deepStrictEqual(records, [{ schemaVersion: 1, at: new Date(base + 1600).toISOString(), session: "session-1", event: "replay", lane: "main", tool: "Read", turn: `t:${base + 1600}`, kind: "read", tokens: 20_000, measured: false }]);
});

for (const [contextTokens, advisoryTurn, formattedTokens] of [[800_000, 3, "2.4M"], [80_000, 25, "2.0M"], [2_000_000, 1, "2.0M"]]) {
  test(`${contextTokens} tokens of context advises on read turn ${advisoryTurn}`, (t) => {
    const sandbox = makeSandbox(t);
    const transcript = path.join(sandbox.root, "transcript.jsonl");
    const base = Date.parse("2026-07-21T00:00:00.000Z");
    const turnFormatted = contextTokens >= 1_000_000 ? `${(contextTokens / 1_000_000).toFixed(1)}M` : `${Math.round(contextTokens / 1000)}k`;
    for (let turn = 1; turn <= advisoryTurn; turn += 1) {
      const payload = { ...readPayload(sandbox), transcript_path: transcript, tool_use_id: `tool-${turn}` };
      fs.appendFileSync(transcript, `${JSON.stringify({ type: "assistant", message: { id: `msg_${turn}`, usage: { input_tokens: 1000, cache_read_input_tokens: contextTokens - 2000, cache_creation_input_tokens: 1000 }, content: [{ type: "tool_use", id: payload.tool_use_id }] } })}\n`);
      const result = run(sandbox, payload, { FUSION_TEST_NOW: new Date(base + turn * 1600).toISOString() });
      assert.strictEqual(result.status, 0);
      assert.strictEqual(result.stderr, "");
      const readStreak = turn === advisoryTurn ? tagMessage("inline-guard.read-streak-advisory", `${turn} read only ${turn === 1 ? "turn" : "turns"} in a row replayed ${formattedTokens} tokens of context. Batch independent reads into one message, and send open ended reconnaissance to Explore.`) : null;
      const highWater = turn === 1 && contextTokens >= 600_000 ? tagMessage("fleet-posture.context-advisory", `This turn replayed ${turnFormatted} tokens of context. Move reads, edits, and verification of separable work to a delegated lane, or compact the context.`) : null;
      if (readStreak && highWater) assert.strictEqual(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, `${readStreak}\n${highWater}`);
      else if (readStreak) assert.strictEqual(advisoryContext(result, "inline-guard.read-streak-advisory"), readStreak);
      else if (highWater) assert.strictEqual(advisoryContext(result, "fleet-posture.context-advisory"), highWater);
      else assert.strictEqual(result.stdout, "", `turn ${turn}`);
    }
    const state = readState(sandbox, "session-1");
    assert.strictEqual(state.readStreakTurns, advisoryTurn);
    assert.strictEqual(state.readStreakReplayTokens, contextTokens * advisoryTurn);
    assert.deepStrictEqual(state.turn, { id: `msg_${advisoryTurn}`, key: `msg_${advisoryTurn}`, at: new Date(base + advisoryTurn * 1600).toISOString(), kind: "read", tokens: contextTokens, measured: true });
    const records = readAuditRecords(sandbox);
    assert.strictEqual(records.filter((event) => event.event === "replay").length, advisoryTurn);
    const warnings = records.filter((event) => event.reason === "read-streak-advisory");
    assert.strictEqual(warnings.length, 1);
    assert.strictEqual(warnings[0].replayTokens, contextTokens * advisoryTurn);
    assert.strictEqual(warnings[0].budget, 2_000_000);
  });
}

test("context high-water advisory warns at 600k and each 200k step without repeating", (t) => {
  const sandbox = makeSandbox(t);
  const transcript = path.join(sandbox.root, "transcript.jsonl");
  const base = Date.parse("2026-07-21T00:00:00.000Z");
  const steps = [
    { tokens: 599_999, tool: "Read", expected: null, level: 0 },
    { tokens: 600_000, tool: "Read", expected: "600k", level: 600_000 },
    { tokens: 650_000, tool: "Grep", expected: null, level: 600_000 },
    { tokens: 800_000, tool: "Read", expected: "800k", level: 800_000 },
    { tokens: 500_000, tool: "Read", expected: null, level: 800_000 },
    { tokens: 650_000, tool: "Read", expected: null, level: 800_000 },
    { tokens: 1_000_000, tool: "Edit", expected: "1.0M", level: 1_000_000 }
  ];
  for (const [index, step] of steps.entries()) {
    const turn = index + 1;
    const basePayload = step.tool === "Edit" ? writePayload(sandbox) : readPayload(sandbox, step.tool);
    const payload = { ...basePayload, transcript_path: transcript, tool_use_id: `hw-${turn}` };
    fs.appendFileSync(transcript, `${JSON.stringify({ type: "assistant", message: { id: `msg_hw_${turn}`, usage: { input_tokens: 1000, cache_read_input_tokens: step.tokens - 2000, cache_creation_input_tokens: 1000 }, content: [{ type: "tool_use", id: payload.tool_use_id }] } })}\n`);
    const result = run(sandbox, payload, { FUSION_INLINE_REPLAY_BUDGET_TOKENS: "9000000", FUSION_TEST_NOW: new Date(base + turn * 1600).toISOString() });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stderr, "");
    if (step.expected) {
      assert.strictEqual(
        advisoryContext(result, "fleet-posture.context-advisory"),
        tagMessage("fleet-posture.context-advisory", `This turn replayed ${step.expected} tokens of context. Move reads, edits, and verification of separable work to a delegated lane, or compact the context.`)
      );
    } else {
      assert.strictEqual(result.stdout, "", `turn ${turn} (${step.tokens})`);
    }
    assert.strictEqual(readState(sandbox, "session-1").contextHighWaterTokens, step.level, `turn ${turn}`);
  }
  assert.deepStrictEqual(
    readAuditRecords(sandbox).filter((event) => event.reason === "context-high-water-advisory").map((event) => ({
      event: event.event,
      reason: event.reason,
      replayTokens: event.replayTokens,
      budget: event.budget,
      messageCode: event.messageCode,
      lane: event.lane,
      tool: event.tool
    })),
    [
      { event: "warn", reason: "context-high-water-advisory", replayTokens: 600_000, budget: 600_000, messageCode: messageCode("fleet-posture.context-advisory"), lane: "main", tool: "Read" },
      { event: "warn", reason: "context-high-water-advisory", replayTokens: 800_000, budget: 800_000, messageCode: messageCode("fleet-posture.context-advisory"), lane: "main", tool: "Read" },
      { event: "warn", reason: "context-high-water-advisory", replayTokens: 1_000_000, budget: 1_000_000, messageCode: messageCode("fleet-posture.context-advisory"), lane: "main", tool: "Edit" }
    ]
  );
  assert.strictEqual(normalizeState(null, "2026-07-21T00:00:00.000Z").contextHighWaterTokens, 0);
  for (const invalid of [-1, 1.5, "600000", Number.MAX_SAFE_INTEGER + 1, null]) {
    assert.strictEqual(normalizeState({ contextHighWaterTokens: invalid }, "2026-07-21T00:00:00.000Z").contextHighWaterTokens, 0);
  }
  assert.strictEqual(normalizeState({ contextHighWaterTokens: 800_000 }, "2026-07-21T00:00:00.000Z").contextHighWaterTokens, 800_000);
});

test("compound Bash reads count toward the replay budget", (t) => {
  const sandbox = makeSandbox(t);
  const result = run(sandbox, bashPayload(sandbox, { command: "sed -n 1,5p a; echo ---; grep x b" }));
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout, "");
  assert.strictEqual(result.stderr, "");
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.readStreakTurns, 1);
  assert.strictEqual(state.readStreakReplayTokens, 20_000);
  assert.strictEqual(state.turn.kind, "read");
  assert.deepStrictEqual(readAuditRecords(sandbox), [{ schemaVersion: 1, at: state.turn.at, session: "session-1", event: "replay", lane: "main", tool: "Bash", turn: state.turn.key, kind: "read", tokens: 20_000, measured: false }]);
});

test("parallel tool calls sharing an assistant message price one turn and one replay event", async (t) => {
  const sandbox = makeSandbox(t);
  const at = "2026-07-21T00:00:00.000Z";
  const payloads = ["Read", "Grep", "Glob"].map((tool, index) => ({ ...readPayload(sandbox, tool), transcript_path: path.join(sandbox.root, "transcript.jsonl"), tool_use_id: `parallel-${index}` }));
  writeDispatchTranscript(sandbox, [{ messageId: "msg_parallel", payloads }]);
  const results = await Promise.all(payloads.map((payload) => runAsync(sandbox, payload, { FUSION_TEST_NOW: at })));
  for (const result of results) assert.deepStrictEqual(result, { status: 0, stdout: "", stderr: "" });
  assert.strictEqual(readState(sandbox, "session-1").readStreakTurns, 1);
  assert.strictEqual(readState(sandbox, "session-1").readStreakReplayTokens, 20_000);
  const records = readAuditRecords(sandbox);
  assert.strictEqual(records.length, 1);
  assert.deepStrictEqual(records[0], { schemaVersion: 1, at, session: "session-1", event: "replay", lane: "main", tool: records[0].tool, turn: "msg_parallel", kind: "read", tokens: 20_000, measured: false });
  assert.ok(["Read", "Grep", "Glob"].includes(records[0].tool));
  assert.strictEqual(run(sandbox, payloads[0], { FUSION_TEST_NOW: "2026-07-21T00:10:00.000Z" }).stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").readStreakTurns, 1);
  assert.strictEqual(readState(sandbox, "session-1").turn.at, "2026-07-21T00:10:00.000Z");
  assert.deepStrictEqual(readAuditRecords(sandbox), records);
});

test("a later tool that outranks its turn emits another replay event with the same key", (t) => {
  const sandbox = makeSandbox(t);
  const at = "2026-07-21T00:00:00.000Z";
  const read = { ...readPayload(sandbox), transcript_path: path.join(sandbox.root, "transcript.jsonl"), tool_use_id: "first-read" };
  const write = { ...writePayload(sandbox), tool_use_id: "later-write" };
  writeDispatchTranscript(sandbox, [{ messageId: "msg_raise", payloads: [read, write] }]);
  assert.strictEqual(run(sandbox, read, { FUSION_TEST_NOW: at }).stdout, "");
  assert.strictEqual(run(sandbox, write, { FUSION_TEST_NOW: "2026-07-21T00:00:02.000Z" }).stdout, "");
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.turn.kind, "write");
  assert.strictEqual(state.readStreakTurns, 0);
  assert.strictEqual(state.readStreakReplayTokens, 0);
  const records = readAuditRecords(sandbox).filter((event) => event.event === "replay");
  assert.deepStrictEqual(records, [
    { schemaVersion: 1, at, session: "session-1", event: "replay", lane: "main", tool: "Read", turn: "msg_raise", kind: "read", tokens: 20_000, measured: false },
    { schemaVersion: 1, at: "2026-07-21T00:00:02.000Z", session: "session-1", event: "replay", lane: "main", tool: "Edit", turn: "msg_raise", kind: "write", tokens: 20_000, measured: false }
  ]);
  assert.strictEqual(run(sandbox, read, { FUSION_TEST_NOW: "2026-07-21T00:00:04.000Z" }).stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").turn.kind, "write");
  assert.deepStrictEqual(readAuditRecords(sandbox).filter((event) => event.event === "replay"), records);
});

test("state validates replay turns and token totals without migrating old fields", () => {
  const at = "2026-07-21T00:00:00.000Z";
  const turn = { id: "msg_valid", key: "msg_valid", at, kind: "read", tokens: 80_000, measured: true };
  assert.strictEqual(normalizeState(null, at).turn, null);
  assert.strictEqual(normalizeState(null, at).readStreakReplayTokens, 0);
  assert.strictEqual(normalizeState(null, at).writeReplayTokens, 0);
  assert.strictEqual(normalizeState(null, at).writeTurnKey, null);
  assert.strictEqual(normalizeState(null, at).writeTurnTokens, 0);
  assert.strictEqual(normalizeState(null, at).writeTurnWrites, 0);
  assert.deepStrictEqual(normalizeState({ turn, readStreakReplayTokens: 80_000 }, at).turn, turn);
  assert.deepStrictEqual(normalizeState({ turn: { ...turn, id: null, key: `t:${Date.parse(at)}` } }, at).turn, { ...turn, id: null, key: `t:${Date.parse(at)}` });
  for (const change of [{ id: "bad id" }, { id: undefined }, { key: "" }, { key: "bad key" }, { at: "bad" }, { kind: "unknown" }, { tokens: 0 }, { tokens: -1 }, { tokens: 1.5 }, { tokens: Number.MAX_SAFE_INTEGER + 1 }, { measured: "true" }]) {
    assert.strictEqual(normalizeState({ turn: { ...turn, ...change } }, at).turn, null, JSON.stringify(change));
  }
  for (const tokens of [-1, 1.5, "80000", Number.MAX_SAFE_INTEGER + 1, null]) {
    assert.strictEqual(normalizeState({ readStreakReplayTokens: tokens }, at).readStreakReplayTokens, 0);
    assert.strictEqual(normalizeState({ writeReplayTokens: tokens }, at).writeReplayTokens, 0);
    assert.strictEqual(normalizeState({ writeTurnTokens: tokens }, at).writeTurnTokens, 0);
    assert.strictEqual(normalizeState({ writeTurnWrites: tokens }, at).writeTurnWrites, 0);
  }
  for (const tokens of [0, 80_000, Number.MAX_SAFE_INTEGER]) {
    assert.strictEqual(normalizeState({ writeReplayTokens: tokens }, at).writeReplayTokens, tokens);
    assert.strictEqual(normalizeState({ writeTurnTokens: tokens }, at).writeTurnTokens, tokens);
    assert.strictEqual(normalizeState({ writeTurnWrites: tokens }, at).writeTurnWrites, tokens);
  }
  for (const key of [turn.key, `t:${Date.parse(at)}`]) {
    assert.strictEqual(normalizeState({ writeTurnKey: key }, at).writeTurnKey, key);
  }
  for (const key of ["", "bad key", 42, null]) {
    assert.strictEqual(normalizeState({ writeTurnKey: key }, at).writeTurnKey, null);
  }
  const legacy = normalizeState({ lastReadAt: at, readStreakTurns: 4 }, at);
  assert.strictEqual(legacy.turn, null);
  assert.strictEqual(legacy.readStreakReplayTokens, 0);
  assert.strictEqual(Object.hasOwn(legacy, "lastReadAt"), false);
});

test("every main lane tool is classified for replay before its existing handler", (t) => {
  const cases = [
    ...["Agent", "Task", "SendMessage"].map((tool) => [tool, { subagent_type: "Explore" }, "dispatch"]),
    ...["Edit", "Write", "NotebookEdit", "MultiEdit"].map((tool) => [tool, { file_path: "src/file.mjs" }, "write"]),
    ...["Read", "Grep", "Glob"].map((tool) => [tool, {}, "read"]),
    ["Write", { file_path: "/tmp/outside-replay-workspace.txt" }, "other"],
    ["Bash", { command: "npm test > results.log" }, "write"],
    ["Bash", { command: "npm test" }, "verify"],
    ["Bash", { command: "npm test && node fusion-stats.mjs --record job=accepted" }, "verify"],
    ["Bash", { command: "node fusion-stats.mjs --record job=accepted" }, "settle"],
    ["Bash", { command: "node fusion-stats.mjs --json" }, "other"],
    ["Bash", { command: "git status --short" }, "read"],
    ["Bash", { command: "node -v" }, "other"],
    ["TaskStop", { task_id: "unknown" }, "other"],
    ["Skill", {}, "other"]
  ];
  for (const [tool, toolInput, kind] of cases) {
    const sandbox = makeSandbox(t);
    const payload = { ...readPayload(sandbox, tool), tool_input: toolInput };
    const result = handleInlineDelegationHook(payload, envFor(sandbox));
    assert.deepStrictEqual(result, {}, `${tool} ${JSON.stringify(toolInput)}`);
    const state = readState(sandbox, "session-1");
    assert.strictEqual(state.turn.kind, kind);
    assert.strictEqual(state.turn.tokens, 20_000);
    assert.strictEqual(state.turn.measured, false);
    assert.strictEqual(state.readStreakReplayTokens, kind === "read" ? 20_000 : 0);
    const replay = readAuditRecords(sandbox).filter((event) => event.event === "replay");
    assert.deepStrictEqual(replay, [{ schemaVersion: 1, at: state.turn.at, session: "session-1", event: "replay", lane: "main", tool, turn: state.turn.key, kind, tokens: 20_000, measured: false }]);
  }
});

test("callbacks and subagent payloads do not price replay turns", (t) => {
  const sandbox = makeSandbox(t);
  for (const hook_event_name of ["PostToolUse", "PostToolUseFailure"]) {
    assert.deepStrictEqual(handleInlineDelegationHook({ ...readPayload(sandbox), hook_event_name }, envFor(sandbox)), {});
  }
  for (const agent_id of ["worker-1", ""]) {
    assert.deepStrictEqual(handleInlineDelegationHook({ ...readPayload(sandbox), agent_id }, envFor(sandbox)), {});
  }
  assert.strictEqual(fs.existsSync(stateFileFor(sandbox, "session-1")), false);
  assert.deepStrictEqual(readAuditRecords(sandbox), []);
});

test("legacy narrow wave state is discarded when the guard updates a session", (t) => {
  const sandbox = makeSandbox(t);
  const at = "2026-07-21T00:00:00.000Z";
  run(sandbox, readPayload(sandbox), { FUSION_TEST_NOW: at });
  const file = stateFileFor(sandbox, "session-1");
  fs.writeFileSync(file, JSON.stringify({ ...readState(sandbox, "session-1"), fleetWaveWidth: 1,
    consecutiveNarrowWaves: 2, lastAdvisedNarrowWaveStreak: 2, advisedNarrowWaveSignatures: ["a".repeat(64)] }));
  run(sandbox, readPayload(sandbox), { FUSION_TEST_NOW: "2026-07-21T00:00:01.600Z" });
  const state = readState(sandbox, "session-1");
  for (const key of ["fleetWaveWidth", "consecutiveNarrowWaves", "lastAdvisedNarrowWaveStreak", "advisedNarrowWaveSignatures"]) {
    assert.strictEqual(Object.hasOwn(state, key), false, key);
  }
});

