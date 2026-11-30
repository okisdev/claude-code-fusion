import assert from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { claudeWorkerStats, fusionRepositoryKey } from "../plugins/fusion/scripts/fusion-stats.mjs";
import { PEER_RESCUE_AGENTS } from "../plugins/fusion/scripts/lib/engines.mjs";
import { messageTag, tagMessage } from "../plugins/fusion/scripts/lib/user-messages.mjs";
import { finalReportFromTranscript, pendingBackgroundCommandFromTranscript, strandedHandbackFromTranscript } from "../plugins/fusion/scripts/lib/lifecycle/notifications.mjs";
import { settleReapedWorker, settleWrapperApiDeath, withClaudeQuotaFailure } from "../plugins/fusion/scripts/lib/lifecycle/collection.mjs";
import { createWorkerRecord, readWorkerSessionState, readWorkerRecords, recordWorkerAcceptance, refreshWorkerTranscript, reopenWorkerContinuation, updateWorkerRecord, updateWorkerSessionState, WORKER_COLLECTION_METHODS } from "../plugins/fusion/scripts/lib/worker-state.mjs";
import { needsCancellation, reverifyCancellationRecords, reverifyInFlightRecords, runtimeTaskMissing, settleOnlyRecords } from "../plugins/fusion/scripts/lib/lifecycle/stop.mjs";
import { engineInfraDenial, validateWorkerBrief } from "../plugins/fusion/scripts/lib/lifecycle/dispatch.mjs";
import { workerBudgetFailure, workerLimits } from "../plugins/fusion/scripts/lib/lifecycle/budget.mjs";
import { claimSettlementWaveReview } from "../plugins/fusion/scripts/lib/lifecycle/wave-review.mjs";
import { handleLifecycleHook } from "../plugins/fusion/scripts/worker-lifecycle.mjs";

const repoRoot = path.join(import.meta.dirname, "..");
const script = path.join(repoRoot, "plugins", "fusion", "scripts", "worker-lifecycle.mjs");
const statsScript = path.join(repoRoot, "plugins", "fusion", "scripts", "fusion-stats.mjs");
const WAVE_REVIEW_ADVISORY = /^Wave settled\. Dispatch one cross family read only review/;

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fusion-worker-test-")));
  const children = new Set();
  t.after(() => {
    for (const child of children) {
      if (!child.stdin.destroyed) child.stdin.end();
      child.kill("SIGKILL");
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const cwd = path.join(root, "repo");
  const state = path.join(root, "workers");
  const transcript = path.join(root, "parent.jsonl");
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(transcript, "", "utf8");
  return { root, cwd, state, transcript, children };
}

function envFor(box, extra = {}) {
  return {
    ...process.env,
    TMPDIR: box.root,
    HOME: box.root,
    FUSION_WORKER_STATE_DIR: box.state,
    FUSION_DATA_DIR: path.join(box.root, "fusion-data"),
    FUSION_CODEX_STATE: path.join(box.root, "codex-state"),
    FUSION_CODEX_STATE_DIR: path.join(box.root, "codex-state-compat"),
    CODEX_COMPANION_DATA: path.join(box.root, "codex-data"),
    GROK_COMPANION_DATA: path.join(box.root, "grok-data"),
    CURSOR_COMPANION_DATA: path.join(box.root, "cursor-data"),
    DEVIN_COMPANION_DATA: path.join(box.root, "devin-data"),
    FUSION_GROK_COMPANION: path.join(import.meta.dirname, "fixtures", "healthy-grok-companion.mjs"),
    ...extra,
  };
}

function routingFixture(box) {
  const file = path.join(box.root, "model-routing.json");
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    updatedAt: "2026-09-27T00:00:00.000Z",
    costProfile: "test",
    models: [
      ...["gpt-6-sol", "gpt-6-luna", "gpt-6-astra"].map((id) => ({ id, lane: "codex", intelligence: 5, taste: 5, cost: 5 })),
      ...["grok-4.7-build-fast", "grok-4.7", "grok-4.6"].map((id) => ({ id, lane: "grok", intelligence: 5, taste: 5, cost: 5 })),
      { id: "muse-spark-1.3", lane: "cursor", family: "meta", intelligence: 5, taste: 5, cost: 5 },
      { id: "composer-2.5", lane: "cursor", family: "cursor", intelligence: 5, taste: 5, cost: 5 }
    ],
    defaults: {
      codex: { quick: { model: "gpt-6-sol", effort: "high" }, volume: { model: "gpt-6-luna", effort: "medium" }, flagship: { model: "gpt-6-astra", effort: "max" } },
      grok: { burst: { model: "grok-4.7-build-fast", effort: "low" }, independence: { model: "grok-4.7", effort: "xhigh" } },
      cursor: { diversity: { model: "muse-spark-1.3", effort: "xhigh" }, burst: { model: "composer-2.5", effort: "default" } }
    }
  }));
  return { FUSION_MODEL_ROUTING: file };
}

function run(box, payload, extra = {}) {
  return spawnSync(process.execPath, [script], { input: JSON.stringify(payload), encoding: "utf8", env: envFor(box, extra), timeout: 30_000, killSignal: "SIGKILL" });
}

async function runWithClosedStdin(box, payload, extra = {}) {
  const child = spawn(process.execPath, [script], { env: envFor(box, extra), stdio: ["pipe", "pipe", "pipe"] });
  box.children.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  child.stdin.on("error", (error) => { if (error.code !== "EPIPE") stderr += error.message; });
  const completion = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  child.stdin.end(JSON.stringify(payload));
  try {
    const { code, signal } = await completion;
    return { status: code, signal, stdout, stderr };
  } finally {
    clearTimeout(timer);
    if (!child.stdin.destroyed) child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    box.children.delete(child);
  }
}

function writeCodexAcceptanceCompanion(box) {
  const companion = path.join(box.root, "codex-companion.mjs");
  fs.writeFileSync(companion, [
    'import fs from "node:fs";',
    "const argv = process.argv.slice(2);",
    "if (process.env.FUSION_TEST_CODEX_COMPANION_ARGS) {",
    "  fs.writeFileSync(process.env.FUSION_TEST_CODEX_COMPANION_ARGS, JSON.stringify(argv));",
    "}"
  ].join("\n"));
  return companion;
}

function seedCodexJobs(box, ids) {
  const directory = path.join(envFor(box).FUSION_CODEX_STATE, "workspace", "jobs");
  fs.mkdirSync(directory, { recursive: true });
  for (const id of ids) fs.writeFileSync(path.join(directory, `${id}.json`), JSON.stringify({ id, workspaceRoot: box.cwd, status: "done" }));
}

function brief() {
  return "fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: implement one fix\nscope: src/a.ts\nverification: node --test\n";
}

function collectorPrompt(engine, jobId) {
  return `engine: ${engine}\njob: ${jobId}\n`;
}

function dispatch(box, overrides = {}) {
  return {
    hook_event_name: "PreToolUse",
    session_id: "session-1",
    tool_use_id: "tool-1",
    transcript_path: box.transcript,
    cwd: box.cwd,
    tool_name: "Agent",
    tool_input: { subagent_type: "fusion:claude-worker", description: "fix a", prompt: brief(), ...overrides }
  };
}

function record(box) {
  const records = readWorkerRecords(envFor(box));
  assert.strictEqual(records.length, 1);
  return records[0];
}

function createSettleOnlyRecord(box, taskId) {
  const worker = createWorkerRecord({
    taskId,
    sessionId: "session-1",
    agentType: "fusion:claude-worker",
    workspaceRoot: box.cwd
  }, envFor(box));
  const collectedAt = new Date().toISOString();
  return updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, transportStatus: "done", collectedAt, collectionMethod: WORKER_COLLECTION_METHODS.SUBAGENT_STOP, awaitingVerdict: true, awaitingVerdictArmedAt: collectedAt }));
}

test("Stop and SubagentStop retire missing engine deliveries even after the retry cap", (t) => {
  const box = sandbox(t);
  const env = envFor(box, { HOME: box.root, CURSOR_COMPANION_DATA: path.join(box.root, "cursor"), FUSION_ACCEPTANCE_RETRY_BACKOFF_MS: "60000" });
  const jobId = "58b39b7735eb35642d878b6e9915bded";
  const taskId = `fusion-${"a".repeat(24)}`;
  createWorkerRecord({ taskId, sessionId: "session-1", agentType: "cursor:cursor-rescue", completionContract: "transport", workspaceRoot: box.cwd }, env);
  updateWorkerRecord(taskId, env, (record) => ({
    ...record,
    transportStatus: "done",
    peerEngine: "cursor",
    peerJobId: jobId,
    acceptance: "unverified",
    acceptanceSource: "main-loop",
    acceptanceRecordedAt: "2026-10-02T06:34:38.599Z",
    awaitingVerdict: false,
    engineSettlementError: "previous failure",
    engineAcceptanceDelivery: {
      status: "failed", attempts: 5, lastError: "previous failure",
      entries: [{ engine: "cursor", jobId, id: "old-delivery", acceptance: "unverified", source: "main-loop", status: "failed", attempts: 5, failures: 5, lastError: "previous failure", updatedAt: new Date().toISOString() }]
    }
  }));
  for (const hook_event_name of ["Stop", "SubagentStop", "Stop"]) {
    const result = run(box, { hook_event_name, session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, agent_id: "other-worker", agent_type: "fusion:claude-worker" }, env);
    assert.strictEqual(result.status, 0, result.stderr);
    const worker = record(box);
    assert.strictEqual(worker.acceptance, "unverified");
    assert.strictEqual(worker.acceptanceRecordedAt, "2026-10-02T06:34:38.599Z");
    assert.strictEqual(worker.engineAcceptanceDelivery.status, "skipped");
    assert.strictEqual(worker.engineAcceptanceDelivery.attempts, 5);
    assert.strictEqual(worker.engineAcceptanceDelivery.entries[0].skipReason, "record-missing");
    assert.strictEqual(worker.engineSettlementError, undefined);
    assert.deepStrictEqual(readWorkerSessionState("session-1", env).engineAcceptanceTaskIds, []);
  }
});

function createAcceptedCollectedRecord(box, taskId, agentId, agentType = "fusion:claude-worker") {
  const worker = createWorkerRecord({
    taskId,
    sessionId: "session-1",
    agentType,
    workspaceRoot: box.cwd
  }, envFor(box));
  const collectedAt = new Date().toISOString();
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId, backgroundTaskId: agentId, transportStatus: "done", collectedAt, collectionMethod: WORKER_COLLECTION_METHODS.SUBAGENT_STOP, awaitingVerdict: true, awaitingVerdictArmedAt: collectedAt }));
  recordWorkerAcceptance({ taskId: worker.taskId, acceptance: "accepted", env: envFor(box), source: "main-loop" });
  return record(box);
}

function stop(box) {
  return run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    background_tasks: []
  });
}

test("collection method write sites use the canonical set", () => {
  const allowed = new Set(Object.values(WORKER_COLLECTION_METHODS));
  assert.strictEqual(allowed.size, Object.keys(WORKER_COLLECTION_METHODS).length);
  for (const method of allowed) {
    assert.match(method, /^[a-z]+(?:_[a-z]+)*$/);
  }

  const lifecycleDir = path.join(repoRoot, "plugins", "fusion", "scripts", "lib", "lifecycle");
  const sources = [
    fs.readFileSync(script, "utf8"),
    fs.readFileSync(path.join(repoRoot, "plugins", "fusion", "scripts", "lib", "worker-state.mjs"), "utf8"),
    ...fs.readdirSync(lifecycleDir).filter((file) => file.endsWith(".mjs")).map((file) => fs.readFileSync(path.join(lifecycleDir, file), "utf8"))
  ];
  const assignments = sources.flatMap((source) => [...source.matchAll(/collectionMethod:\s*([^,\n}]+)/g)].map((match) => match[1].trim()));
  assert.ok(assignments.length > 0);
  assert.ok(assignments.every((expression) => expression === "null" || expression === "collectionMethod" || /^WORKER_COLLECTION_METHODS\.[A-Z_]+$/.test(expression)));

  const calls = sources.flatMap((source) => source.split("\n").filter((line) => line.includes("markWorkerCollected(") && !line.includes("export function")));
  assert.ok(calls.length > 0);
  assert.ok(calls.every((line) => line.includes("WORKER_COLLECTION_METHODS.") || line.includes(", collectionMethod, now")));
});

test("worker limits use recalibrated defaults and expose only the timing seams to the environment", () => {
  assert.deepStrictEqual(workerLimits("fusion:claude-worker", {}), {
    wallClockMs: 2_400_000,
    stallMs: 600_000,
    maxTurns: 100,
    maxOutputTokens: 192_000,
    maxUncachedTokens: 960_000
  });
  assert.deepStrictEqual(workerLimits("fusion:claude-worker", { FUSION_WORKER_WALL_CLOCK_MS: "120", FUSION_WORKER_STALL_MS: "60" }), {
    wallClockMs: 120,
    stallMs: 60,
    maxTurns: 100,
    maxOutputTokens: 192_000,
    maxUncachedTokens: 960_000
  });
  assert.deepStrictEqual(workerLimits("fusion:claude-worker", {}), workerLimits("fusion:claude-worker", {}));
});

test("a tracked launch cap refusal settles infrastructure failure before Stop", (t) => {
  const box = sandbox(t);
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  const refusal = run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUseFailure",
    tool_name: "Task",
    tool_response: { is_error: true, content: "Concurrent subagent limit reached. You can run 20 subagents at once." }
  }, { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "7" });
  assert.strictEqual(JSON.parse(refusal.stdout).hookSpecificOutput.additionalContext, tagMessage("worker-lifecycle.launch-cap-advisory", "The harness refused this launch: at most 7 subagents run at once (CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, default 20) and 0 Fusion tasks are in flight in this session. Relaunch after a completion notification instead of retrying now."));
  const settled = record(box);
  assert.strictEqual(settled.transportStatus, "failed");
  assert.strictEqual(settled.failureKind, "launch");
  assert.strictEqual(settled.acceptance, "rejected");
  assert.strictEqual(settled.acceptanceSource, "lifecycle");
  assert.strictEqual(settled.acceptanceReason, "launch refused by the concurrent subagent cap; nothing ran");
  assert.ok(settled.acceptanceRecordedAt);
  assert.strictEqual(settled.infraFailure, true);
  assert.strictEqual(stop(box).stdout, "");
});

test("launch cap refusals without a tracked dispatch still report the session count and default cap", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  for (const configuredCap of ["0", "7oops"]) {
    const refusal = run(box, {
      hook_event_name: "PostToolUseFailure",
      session_id: "session-1",
      cwd: box.cwd,
      tool_use_id: "untracked",
      tool_name: "Agent",
      tool_input: { subagent_type: "other:agent" },
      error: "Concurrent subagent limit reached"
    }, { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: configuredCap });
    assert.strictEqual(JSON.parse(refusal.stdout).hookSpecificOutput.additionalContext, tagMessage("worker-lifecycle.launch-cap-advisory", "The harness refused this launch: at most 20 subagents run at once (CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, default 20) and 1 Fusion tasks are in flight in this session. Relaunch after a completion notification instead of retrying now."));
  }
  assert.strictEqual(record(box).transportStatus, "dispatching");
});

test("the stall budget uses successful-call liveness without changing execution progress telemetry", (t) => {
  const box = sandbox(t);
  const limits = { FUSION_WORKER_WALL_CLOCK_MS: "999999", FUSION_WORKER_STALL_MS: "60" };
  run(box, dispatch(box), limits);
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "liveness-1",
    agent_type: "fusion:claude-worker"
  }, limits);

  const withoutCalls = record(box);
  assert.strictEqual(workerBudgetFailure(withoutCalls, Date.parse(withoutCalls.startedAt) + 60).failureKind, "stall");

  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "liveness-1",
    agent_type: "fusion:claude-worker",
    tool_name: "Read",
    tool_input: { file_path: "src/a.ts" }
  }, limits);
  const afterRead = record(box);
  assert.ok(afterRead.lastLivenessAt);
  assert.strictEqual(afterRead.progressEvents, 0);
  assert.strictEqual(workerBudgetFailure(afterRead, Date.parse(afterRead.lastLivenessAt) + 59), null);

  run(box, {
    hook_event_name: "PostToolUseFailure",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "liveness-1",
    agent_type: "fusion:claude-worker",
    tool_name: "Write",
    tool_input: { file_path: "src/a.ts" }
  }, limits);
  const afterFailure = record(box);
  assert.strictEqual(afterFailure.lastLivenessAt, afterRead.lastLivenessAt);
  assert.strictEqual(afterFailure.progressEvents, 0);
  assert.strictEqual(workerBudgetFailure(afterFailure, Date.parse(afterFailure.lastLivenessAt) + 60).failureKind, "stall");

  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "liveness-1",
    agent_type: "fusion:claude-worker",
    tool_name: "Write",
    tool_input: { file_path: "src/a.ts" }
  }, limits);
  assert.strictEqual(record(box).progressEvents, 1);
});

test("a worker with no tool call history stalls exactly as it did before in-flight tracking existed", (t) => {
  const box = sandbox(t);
  const limits = { FUSION_WORKER_WALL_CLOCK_MS: "999999", FUSION_WORKER_STALL_MS: "60" };
  run(box, dispatch(box), limits);
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "never-called",
    agent_type: "fusion:claude-worker"
  }, limits);
  const neverCalled = record(box);
  assert.strictEqual(neverCalled.inFlightSince, undefined);
  assert.strictEqual(workerBudgetFailure(neverCalled, Date.parse(neverCalled.startedAt) + 60).failureKind, "stall");
});

test("a surfaced worker tool call receives stall amnesty and refreshes liveness", (t) => {
  const box = sandbox(t);
  const limits = { FUSION_WORKER_WALL_CLOCK_MS: "999999", FUSION_WORKER_STALL_MS: "60" };
  run(box, dispatch(box), limits);
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "surfaced-stall",
    agent_type: "fusion:claude-worker"
  }, limits);
  const staleLivenessAt = new Date(Date.now() - 1_000).toISOString();
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, lastLivenessAt: staleLivenessAt }));

  const preTool = run(box, {
    hook_event_name: "PreToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "surfaced-stall",
    agent_type: "fusion:claude-worker",
    tool_name: "Write",
    tool_input: { file_path: "src/a.ts", content: "done" }
  }, limits);

  assert.strictEqual(preTool.status, 0, preTool.stderr);
  assert.strictEqual(preTool.stdout, "");
  const surfaced = record(box);
  assert.ok(Date.parse(surfaced.lastLivenessAt) > Date.parse(staleLivenessAt));
  assert.strictEqual(surfaced.failureKind, null);
  assert.notStrictEqual(surfaced.transportStatus, "cancel_requested");
  assert.ok(surfaced.inFlightSince);
});

test("an in-flight tool call suspends the stall budget but not the wall clock, and stalling resumes once it completes or fails", (t) => {
  const STALL_BUDGET_MS = 600_000;
  const box = sandbox(t);
  const limits = { FUSION_WORKER_WALL_CLOCK_MS: "999999", FUSION_WORKER_STALL_MS: String(STALL_BUDGET_MS) };
  run(box, dispatch(box), limits);
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "inflight-1",
    agent_type: "fusion:claude-worker"
  }, limits);

  run(box, {
    hook_event_name: "PreToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "inflight-1",
    agent_type: "fusion:claude-worker",
    tool_name: "Bash",
    tool_input: { command: "sleep 600" }
  }, limits);
  const admitted = record(box);
  assert.ok(admitted.inFlightSince);
  assert.strictEqual(workerBudgetFailure(admitted, Date.parse(admitted.inFlightSince) + STALL_BUDGET_MS + 300_000), null);
  assert.strictEqual(workerBudgetFailure(admitted, Date.parse(admitted.startedAt) + 999_999).failureKind, "timeout");

  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "inflight-1",
    agent_type: "fusion:claude-worker",
    tool_name: "Bash",
    tool_input: { command: "sleep 600" },
    tool_response: { content: "done" }
  }, limits);
  const completedCall = record(box);
  assert.strictEqual(completedCall.inFlightSince, undefined);
  assert.ok(completedCall.lastLivenessAt);
  assert.strictEqual(workerBudgetFailure(completedCall, Date.parse(completedCall.lastLivenessAt) + STALL_BUDGET_MS - 1), null);
  assert.strictEqual(workerBudgetFailure(completedCall, Date.parse(completedCall.lastLivenessAt) + STALL_BUDGET_MS).failureKind, "stall");

  run(box, {
    hook_event_name: "PreToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "inflight-1",
    agent_type: "fusion:claude-worker",
    tool_name: "Bash",
    tool_input: { command: "false" }
  }, limits);
  assert.ok(record(box).inFlightSince);

  run(box, {
    hook_event_name: "PostToolUseFailure",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "inflight-1",
    agent_type: "fusion:claude-worker",
    tool_name: "Bash",
    tool_input: { command: "false" },
    tool_response: { is_error: true }
  }, limits);
  const afterFailedCall = record(box);
  assert.strictEqual(afterFailedCall.inFlightSince, undefined);
  assert.strictEqual(afterFailedCall.lastLivenessAt, completedCall.lastLivenessAt);
  assert.strictEqual(workerBudgetFailure(afterFailedCall, Date.parse(afterFailedCall.lastLivenessAt) + STALL_BUDGET_MS).failureKind, "stall");
});

test("brief sizing hints scale dispatch limits", (t) => {
  const cases = [
    ["SMALL", { wallClockMs: 1_200_000, stallMs: 300_000, maxTurns: 50, maxOutputTokens: 96_000, maxUncachedTokens: 480_000 }],
    ["StAnDaRd", { wallClockMs: 2_400_000, stallMs: 600_000, maxTurns: 100, maxOutputTokens: 192_000, maxUncachedTokens: 960_000 }],
    ["large", { wallClockMs: 4_800_000, stallMs: 1_200_000, maxTurns: 200, maxOutputTokens: 384_000, maxUncachedTokens: 1_920_000 }]
  ];

  for (const [sizing, limits] of cases) {
    const box = sandbox(t);
    const launch = run(box, dispatch(box, { prompt: `${brief()}sizing: ${sizing}\n` }));
    assert.strictEqual(JSON.parse(launch.stdout).hookSpecificOutput.permissionDecision, "allow");
    assert.deepStrictEqual(record(box).limits, limits);
  }
});

test("brief sizing validation rejects invalid and repeated values", () => {
  const invalid = validateWorkerBrief(`${brief()}sizing: extra-large\n`, "fusion:claude-worker");
  assert.strictEqual(invalid.ok, false);
  assert.match(invalid.reason, /small.*standard.*large/);

  const repeated = validateWorkerBrief(`${brief()}sizing: small\nsizing: large\n`, "fusion:claude-worker");
  assert.strictEqual(repeated.ok, false);
  assert.match(repeated.reason, /may appear once/);
});

test("brief validation reports every missing envelope line with a copyable template", () => {
  const empty = validateWorkerBrief("implement the task", "fusion:claude-worker");
  assert.strictEqual(empty.ok, false);
  assert.match(empty.reason, /fusion-brief: v1 \(first line\), goal:.*scope:.*verification: or acceptance:/);
  assert.match(empty.reason, /fusion-brief: v1\ngoal: <task goal>\nscope: <files or boundaries>\nverification: <check or acceptance criterion>/);
  const partial = validateWorkerBrief("fusion-brief: v1\ngoal: inspect file\nacceptance: describe it", "fusion:deep-reasoner");
  assert.strictEqual(partial.ok, false);
  assert.match(partial.reason, /missing required lines: scope:\./);
  assert.doesNotMatch(partial.reason.split("Copy this envelope")[0], /verification: or acceptance:/);
});

test("a brief without context-mode still rejects transcript inheritance", () => {
  const validation = validateWorkerBrief(`${brief()}\nRead the full parent transcript.`, "fusion:claude-worker");
  assert.strictEqual(validation.ok, false);
  assert.match(validation.reason, /parent conversation or transcript/);
});

test("worker dispatch stores the verification command or null for acceptance alone", (t) => {
  for (const [field, expected] of [
    ["verification:  node --test Tests.mjs  ", "node --test Tests.mjs"],
    ["acceptance: report findings", null],
    ["acceptance: report findings\n\nverification:   \nverification: node --test", null],
    ["verification: inspect the screenshots", null]
  ]) {
    const box = sandbox(t);
    const prompt = brief().replace("verification: node --test", field);
    const launch = run(box, dispatch(box, { prompt }));
    assert.strictEqual(JSON.parse(launch.stdout).hookSpecificOutput.permissionDecision, "allow");
    assert.strictEqual(record(box).verificationCommand, expected);
  }
});

test("the timing seams override a brief sizing hint while the token budgets follow the hint", (t) => {
  const box = sandbox(t);
  const launch = run(box, dispatch(box, { prompt: `${brief()}sizing: large\n` }), { FUSION_WORKER_WALL_CLOCK_MS: "120", FUSION_WORKER_STALL_MS: "60" });
  assert.strictEqual(JSON.parse(launch.stdout).hookSpecificOutput.permissionDecision, "allow");
  assert.deepStrictEqual(record(box).limits, {
    wallClockMs: 120,
    stallMs: 60,
    maxTurns: 200,
    maxOutputTokens: 384_000,
    maxUncachedTokens: 1_920_000
  });
});

test("trivial worker limits raise token budgets and scale with the sizing hint", () => {
  assert.deepStrictEqual(workerLimits("fusion:trivial-worker", {}), {
    wallClockMs: 300_000,
    stallMs: 120_000,
    maxTurns: 24,
    maxOutputTokens: 32_000,
    maxUncachedTokens: 240_000
  });
  assert.deepStrictEqual(workerLimits("fusion:trivial-worker", {}, "small"), {
    wallClockMs: 150_000,
    stallMs: 60_000,
    maxTurns: 12,
    maxOutputTokens: 16_000,
    maxUncachedTokens: 120_000
  });
});

test("deep reasoner limits raise the advisory budgets", () => {
  assert.deepStrictEqual(workerLimits("fusion:deep-reasoner", {}), {
    wallClockMs: 2_400_000,
    stallMs: 900_000,
    maxTurns: 40,
    maxOutputTokens: 128_000,
    maxUncachedTokens: 960_000
  });
});

test("package-type envelopes validate, default, and persist their byte length", (t) => {
  for (const packageType of ["implementation", "consult", "review", "research", "design"]) {
    const prompt = `${brief()}package-type: ${packageType}\n`;
    const validation = validateWorkerBrief(prompt, "fusion:claude-worker");
    assert.strictEqual(validation.ok, true);
    assert.strictEqual(validation.packageType, packageType);
    assert.strictEqual(validation.briefBytes, Buffer.byteLength(prompt));
  }

  assert.strictEqual(validateWorkerBrief(brief(), "fusion:claude-worker").packageType, "implementation");
  assert.strictEqual(validateWorkerBrief("fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: inspect one file\nscope: src/a.ts\nacceptance: identify the behavior\n", "fusion:claude-worker").packageType, "consult");

  const duplicate = validateWorkerBrief(`${brief()}package-type: review\npackage-type: research\n`, "fusion:claude-worker");
  assert.strictEqual(duplicate.ok, false);
  assert.match(duplicate.reason, /may appear once/);

  const invalid = validateWorkerBrief(`${brief()}package-type: deployment\n`, "fusion:claude-worker");
  assert.strictEqual(invalid.ok, false);
  assert.match(invalid.reason, /implementation.*consult.*review.*research/);

  const box = sandbox(t);
  const prompt = `${brief()}package-type: review\n`;
  const launched = run(box, dispatch(box, { prompt }));
  assert.strictEqual(JSON.parse(launched.stdout).hookSpecificOutput.permissionDecision, "allow");
  assert.strictEqual(record(box).packageType, "review");
  assert.strictEqual(record(box).briefBytes, Buffer.byteLength(prompt));

  const peerCases = [
    ["rescue prompt --write", "implementation"],
    ["rescue prompt --transport-default-write", "implementation"],
    ["rescue prompt --write\npackage-type: review", "review"],
    ["bounded peer consult", "consult"],
    ["rescue prompt -- --write", "consult"]
  ];
  for (const [peerPrompt, packageType] of peerCases) {
    const peer = sandbox(t);
    const peerDispatch = dispatch(peer, { subagent_type: "codex:codex-rescue", prompt: peerPrompt });
    run(peer, peerDispatch);
    run(peer, {
      ...peerDispatch,
      hook_event_name: "PostToolUse",
      tool_response: { isAsync: true, status: "async_launched", agentId: `peer-package-${packageType}` }
    });
    assert.strictEqual(record(peer).packageType, packageType);
  }
});

test("verification manifest advisories identify missing suites and stay silent for complete verification", (t) => {
  const incomplete = sandbox(t);
  const prompt = "fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: update plugins/fusion/scripts/worker-lifecycle.mjs\nscope: plugins/fusion/scripts/worker-lifecycle.mjs\nverification: node --test tests/fusion-worker-lifecycle.test.mjs\n";
  const launched = JSON.parse(run(incomplete, dispatch(incomplete, { prompt })).stdout).hookSpecificOutput;
  assert.strictEqual(launched.permissionDecision, "allow");
  assert.match(launched.additionalContext, /Verification advisory/);
  assert.match(launched.additionalContext, /tests\/agent-budget-consistency\.test\.mjs/);
  assert.match(launched.additionalContext, /tests\/codex-wrapper-contract\.test\.mjs/);
  assert.strictEqual(launched.additionalContext.match(/Verification advisory/g).length, 1);

  const complete = sandbox(t);
  const completePrompt = `${prompt.trimEnd()} tests/agent-budget-consistency.test.mjs tests/codex-wrapper-contract.test.mjs\n`;
  const completeLaunch = JSON.parse(run(complete, dispatch(complete, { prompt: completePrompt })).stdout).hookSpecificOutput;
  assert.strictEqual(completeLaunch.permissionDecision, "allow");
  assert.strictEqual(completeLaunch.additionalContext, undefined);
});

test("verification manifest failures are silent and the environment override supplies requirements", (t) => {
  const missing = sandbox(t);
  const prompt = "fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: update plugins/fusion/scripts/worker-lifecycle.mjs\nscope: plugins/fusion/scripts/worker-lifecycle.mjs\nverification: node --test\n";
  const missingLaunch = JSON.parse(run(missing, dispatch(missing, { prompt }), { FUSION_VERIFICATION_MANIFEST: path.join(missing.root, "missing-manifest.json") }).stdout).hookSpecificOutput;
  assert.strictEqual(missingLaunch.permissionDecision, "allow");
  assert.strictEqual(missingLaunch.additionalContext, undefined);

  const overridden = sandbox(t);
  const manifest = path.join(overridden.root, "verification-manifest.json");
  fs.writeFileSync(manifest, JSON.stringify([{ paths: ["src/custom.mjs"], suites: ["tests/custom.test.mjs"] }]));
  const overridePrompt = "fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: update src/custom.mjs\nscope: src/custom.mjs\nverification: node --test\n";
  const overrideLaunch = JSON.parse(run(overridden, dispatch(overridden, { prompt: overridePrompt }), { FUSION_VERIFICATION_MANIFEST: manifest }).stdout).hookSpecificOutput;
  assert.strictEqual(overrideLaunch.permissionDecision, "allow");
  assert.match(overrideLaunch.additionalContext, /tests\/custom\.test\.mjs/);
});

test("oversized briefs without sizing advise a large package and combine with verification coverage", (t) => {
  const sizing = sandbox(t);
  const oversizedPrompt = `${brief()}${"x".repeat(8_193)}\n`;
  const sizingLaunch = JSON.parse(run(sizing, dispatch(sizing, { prompt: oversizedPrompt })).stdout).hookSpecificOutput;
  assert.strictEqual(sizingLaunch.permissionDecision, "allow");
  assert.match(sizingLaunch.additionalContext, /Sizing advisory/);
  assert.match(sizingLaunch.additionalContext, /sizing: large/);
  assert.match(sizingLaunch.additionalContext, /split the package/);

  const combined = sandbox(t);
  const combinedPrompt = `fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: update plugins/fusion/scripts/worker-lifecycle.mjs\nscope: plugins/fusion/scripts/worker-lifecycle.mjs\nverification: node --test tests/fusion-worker-lifecycle.test.mjs\n${"x".repeat(8_193)}\n`;
  const combinedLaunch = JSON.parse(run(combined, dispatch(combined, { prompt: combinedPrompt })).stdout).hookSpecificOutput;
  assert.strictEqual(combinedLaunch.permissionDecision, "allow");
  assert.match(combinedLaunch.additionalContext, /Verification advisory/);
  assert.match(combinedLaunch.additionalContext, /Sizing advisory/);
  assert.strictEqual(combinedLaunch.additionalContext.match(/Verification advisory/g).length, 1);
});

function completePeer(box, payload) {
  run(box, { ...payload, hook_event_name: "PostToolUse", tool_response: { status: "completed", content: [{ type: "text", text: "done" }] } });
}

test("parent context advisory fires once at 250k and once at 800k across peer dispatches", (t) => {
  const box = sandbox(t);
  const usage = (tokens) => fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 1000, cache_read_input_tokens: tokens - 1500, cache_creation_input_tokens: 500 } } })}\n`);
  usage(250000);
  fs.appendFileSync(box.transcript, JSON.stringify({ type: "api-request-blob", data: "x".repeat(600_000) }) + "\n");
  const atThreshold = run(box, dispatch(box));
  assert.match(JSON.parse(atThreshold.stdout).systemMessage, /main loop context is 250k tokens/);
  assert.strictEqual(JSON.parse(atThreshold.stdout).hookSpecificOutput.additionalContext, undefined);
  assert.strictEqual(readWorkerRecords(envFor(box))[0].parentContextTokensAtDispatch, 250000);

  usage(601000);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "assistant", isSidechain: true, message: { usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })}\n`);
  fs.appendFileSync(box.transcript, [
    { type: "user", message: { content: "<command-message>codex:rescue</command-message>\n<command-name>/codex:rescue</command-name>\n<command-args>repair</command-args>" } },
    { type: "user", isMeta: true, message: { content: [{ type: "text", text: "Run the Codex rescue workflow." }] } }
  ].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  const peer = run(box, { ...dispatch(box), tool_use_id: "peer-1", tool_input: { subagent_type: "codex:codex-rescue", prompt: "plain peer brief" } });
  completePeer(box, { ...dispatch(box), tool_use_id: "peer-1", tool_input: { subagent_type: "codex:codex-rescue", prompt: "plain peer brief" } });
  assert.strictEqual(peer.stdout, "");
  assert.strictEqual(readWorkerSessionState("session-1", envFor(box)).parentContextAdvisorySent, true);

  const repeated = run(box, { ...dispatch(box), tool_use_id: "peer-2", tool_input: { subagent_type: "codex:codex-rescue", prompt: "lane: codex quick\ngoal: repair" } }, routingFixture(box));
  completePeer(box, { ...dispatch(box), tool_use_id: "peer-2", tool_input: { subagent_type: "codex:codex-rescue", prompt: "lane: codex quick\ngoal: repair" } });
  assert.match(JSON.parse(repeated.stdout).hookSpecificOutput.additionalContext, /lane default/);
  assert.strictEqual(JSON.parse(repeated.stdout).systemMessage, undefined);

  usage(299999);
  const compacted = run(box, { ...dispatch(box), tool_use_id: "tool-2" });
  assert.strictEqual(JSON.parse(compacted.stdout).systemMessage, undefined);
  assert.strictEqual(readWorkerSessionState("session-1", envFor(box)).parentContextAdvisorySent, true);

  usage(601000);
  const injected = run(box, { ...dispatch(box), tool_use_id: "peer-3", tool_input: { subagent_type: "codex:codex-rescue", prompt: "lane: codex quick\ngoal: repair" } }, routingFixture(box));
  completePeer(box, { ...dispatch(box), tool_use_id: "peer-3", tool_input: { subagent_type: "codex:codex-rescue", prompt: "lane: codex quick\ngoal: repair" } });
  const injectedContext = JSON.parse(injected.stdout).hookSpecificOutput.additionalContext;
  assert.match(injectedContext, /lane default/);
  assert.strictEqual(JSON.parse(injected.stdout).systemMessage, undefined);

  usage(299999);
  run(box, { ...dispatch(box), tool_use_id: "tool-3" });
  usage(601000);
  const rearmed = run(box, { ...dispatch(box), tool_use_id: "tool-4" });
  assert.strictEqual(JSON.parse(rearmed.stdout).systemMessage, undefined);
  assert.strictEqual(readWorkerRecords(envFor(box)).find((record) => record.dispatchToolUseId === "tool-4").parentContextTokensAtDispatch, 601000);

  const disabled = sandbox(t);
  fs.writeFileSync(disabled.transcript, `${JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 1000, cache_read_input_tokens: 600000, cache_creation_input_tokens: 0 } } })}\n`);
  const zero = run(disabled, dispatch(disabled), { FUSION_PARENT_CONTEXT_ADVISORY_TOKENS: "0" });
  assert.strictEqual(JSON.parse(zero.stdout).systemMessage, undefined);
});

test("the dispatch guard requires a minimal isolated brief and explicit user background authorization", (t) => {
  const box = sandbox(t);
  const invalid = run(box, dispatch(box, { prompt: "do everything above" }));
  assert.strictEqual(invalid.status, 0);
  assert.strictEqual(JSON.parse(invalid.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.strictEqual(readWorkerRecords(envFor(box)).length, 0);

  const unauthorized = run(box, dispatch(box, { run_in_background: true }));
  assert.strictEqual(JSON.parse(unauthorized.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.strictEqual(readWorkerRecords(envFor(box)).length, 0);

  const spoofed = run(box, dispatch(box, { prompt: `${brief()}fusion-task-id: fusion-${"a".repeat(24)}\n` }));
  assert.strictEqual(JSON.parse(spoofed.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.match(JSON.parse(spoofed.stdout).hookSpecificOutput.permissionDecisionReason, /reserved/);
  assert.strictEqual(readWorkerRecords(envFor(box)).length, 0);

  fs.writeFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "do it --background" } })}\n`, "utf8");
  const authorized = run(box, dispatch(box, { run_in_background: true }));
  assert.strictEqual(JSON.parse(authorized.stdout).hookSpecificOutput.permissionDecision, "allow");
  assert.match(JSON.parse(authorized.stdout).hookSpecificOutput.updatedInput.prompt, /^fusion-brief: v1\nfusion-task-id: fusion-/);
  assert.strictEqual(record(box).expectedDelivery, "manual-background");

  const leadingBlank = sandbox(t);
  const leadingBlankPrompt = `\n\n${brief()}`;
  const leadingBlankLaunch = JSON.parse(run(leadingBlank, dispatch(leadingBlank, { prompt: leadingBlankPrompt })).stdout).hookSpecificOutput;
  assert.strictEqual(leadingBlankLaunch.permissionDecision, "allow");
  assert.match(leadingBlankLaunch.updatedInput.prompt, /^\n\nfusion-brief: v1\nfusion-task-id: fusion-/);
});

test("SubagentStart requires verdict envelopes for execution and coverage workers but not collectors", (t) => {
  const execution = sandbox(t);
  run(execution, dispatch(execution));
  const executionStart = run(execution, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: execution.cwd,
    transcript_path: execution.transcript,
    agent_id: "execution-envelope",
    agent_type: "fusion:claude-worker"
  });
  const executionInstruction = JSON.parse(executionStart.stdout).hookSpecificOutput.additionalContext;
  assert.match(executionInstruction, /End a successful execution report with separate lines `delivery: complete` and `verification: passed`/);
  assert.match(executionInstruction, /through a SubagentHandback call, they are the last lines of that call's message\./);
  assert.match(executionInstruction, /compact verdict envelope/);
  assert.match(executionInstruction, /changed file paths without diffs/);
  assert.match(executionInstruction, /pass and fail counts/);
  assert.match(executionInstruction, /environment findings/);
  assert.match(executionInstruction, /long unified diffs, full test logs, and long quoted file contents/);
  assert.match(executionInstruction, /At 85 percent of the output or uncached token budget/);
  assert.match(executionInstruction, /exactly one final Write of the deliverable is permitted/);
  assert.match(executionInstruction, /Write your deliverable artifact to a file early, before deep work, and keep updating it; your final message names its path, and a budget death must still leave a readable artifact\./);
  assert.ok(executionInstruction.endsWith(messageTag("worker-lifecycle.subagent-start-context")));

  const coverage = sandbox(t);
  run(coverage, dispatch(coverage, {
    subagent_type: "fusion:trivial-worker",
    prompt: "fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: inspect one file\nscope: src/a.ts\nacceptance: identify the behavior\n"
  }));
  const coverageStart = run(coverage, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: coverage.cwd,
    transcript_path: coverage.transcript,
    agent_id: "coverage-envelope",
    agent_type: "fusion:trivial-worker"
  });
  const coverageInstruction = JSON.parse(coverageStart.stdout).hookSpecificOutput.additionalContext;
  assert.match(coverageInstruction, /End the completed analysis with separate lines `delivery: complete` and `coverage: complete`/);
  assert.match(coverageInstruction, /compact verdict envelope/);
  assert.match(coverageInstruction, /Write your deliverable artifact to a file early, before deep work, and keep updating it; your final message names its path, and a budget death must still leave a readable artifact\./);

  const collector = sandbox(t);
  const peerJobId = "a".repeat(32);
  run(collector, dispatch(collector, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("codex", peerJobId) }));
  const collectorStart = run(collector, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: collector.cwd,
    transcript_path: collector.transcript,
    agent_id: "collector-envelope",
    agent_type: "fusion:job-collector"
  });
  const collectorInstruction = JSON.parse(collectorStart.stdout).hookSpecificOutput.additionalContext;
  assert.match(collectorInstruction, /Return the collector command output exactly, including its terminal `collector:` marker/);
  assert.doesNotMatch(collectorInstruction, /compact verdict envelope|changed file paths without diffs/);
  assert.doesNotMatch(collectorInstruction, /Write your deliverable artifact to a file early/);
});

test("claude-worker shares the fast worker lifecycle tier and hook matchers", (t) => {
  const box = sandbox(t);
  const launch = run(box, dispatch(box, { subagent_type: "fusion:claude-worker" }));
  assert.strictEqual(JSON.parse(launch.stdout).hookSpecificOutput.permissionDecision, "allow");
  assert.strictEqual(record(box).agentType, "fusion:claude-worker");
  assert.deepStrictEqual(record(box).limits, workerLimits("fusion:claude-worker", envFor(box)));

  const started = run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "claude-worker-start",
    agent_type: "fusion:claude-worker"
  });
  assert.match(JSON.parse(started.stdout).hookSpecificOutput.additionalContext, /Write your deliverable artifact to a file early/);

  const hooks = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugins", "fusion", "hooks", "hooks.json"), "utf8")).hooks;
  for (const event of ["SubagentStart", "SubagentStop"]) {
    assert.ok(hooks[event].some((group) => new RegExp(group.matcher).test("fusion:claude-worker")), event);
    assert.ok(hooks[event].some((group) => new RegExp(group.matcher).test("fusion:claude-worker")), event);
  }
  const compactCommand = hooks.SessionStart.find((group) => group.matcher === "compact")?.hooks?.[0]?.command;
  assert.match(compactCommand, /node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/session-start\.mjs" --compact$/);
  const compactEcho = /echo '([^']+)'/.exec(compactCommand)?.[1];
  assert.ok(compactEcho?.endsWith(messageTag("session.compact-reposture")));
});

test("parallel same-type workers correlate by their injected task ids even when they start out of order", (t) => {
  const box = sandbox(t);
  const firstDispatch = dispatch(box);
  firstDispatch.tool_use_id = "tool-first";
  firstDispatch.tool_input.description = "first";
  const secondDispatch = dispatch(box);
  secondDispatch.tool_use_id = "tool-second";
  secondDispatch.tool_input.description = "second";
  const firstPrompt = JSON.parse(run(box, firstDispatch).stdout).hookSpecificOutput.updatedInput.prompt;
  const secondPrompt = JSON.parse(run(box, secondDispatch).stdout).hookSpecificOutput.updatedInput.prompt;
  const firstTranscript = path.join(box.root, "subagents", "agent-agent-first.jsonl");
  const secondTranscript = path.join(box.root, "subagents", "agent-agent-second.jsonl");
  fs.mkdirSync(path.dirname(firstTranscript), { recursive: true });
  fs.writeFileSync(firstTranscript, `${JSON.stringify({ type: "user", message: { content: firstPrompt } })}\n`, "utf8");
  fs.writeFileSync(secondTranscript, `${JSON.stringify({ type: "user", message: { content: secondPrompt } })}\n`, "utf8");

  for (const [agentId, agentTranscript] of [["agent-second", secondTranscript], ["agent-first", firstTranscript]]) {
    run(box, {
      hook_event_name: "SubagentStart",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      agent_transcript_path: agentTranscript,
      agent_id: agentId,
      agent_type: "fusion:claude-worker"
    });
  }

  const byDispatch = new Map(readWorkerRecords(envFor(box)).map((worker) => [worker.dispatchToolUseId, worker]));
  assert.strictEqual(byDispatch.get("tool-first").agentId, "agent-first");
  assert.strictEqual(byDispatch.get("tool-second").agentId, "agent-second");
});

test("an async launch receipt persists its transcript path and starts the worker budget", (t) => {
  const box = sandbox(t);
  const outputFile = path.join(box.root, "tasks", "launch-receipt.output");
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.writeFileSync(outputFile, "", "utf8");
  run(box, dispatch(box));
  const launch = run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: {
      isAsync: true,
      status: "async_launched",
      agentId: "launch-receipt",
      content: `task started\noutput_file: ${outputFile}\n`
    }
  });
  assert.strictEqual(launch.status, 0, launch.stderr);
  const launched = record(box);
  assert.strictEqual(launched.transcriptPath, outputFile);
  assert.strictEqual(launched.outputFile, null);
  assert.ok(Number.isFinite(Date.parse(launched.startedAt)));
});

test("cancellation settlements replace task temp transcripts with durable subagent transcripts", (t) => {
  const taskStop = sandbox(t);
  const taskStopTemp = path.join(taskStop.root, "tasks", "task-stop.output");
  const taskStopDurable = path.join(path.dirname(taskStop.transcript), "subagents", "agent-task-stop-durable.jsonl");
  fs.mkdirSync(path.dirname(taskStopTemp), { recursive: true });
  fs.mkdirSync(path.dirname(taskStopDurable), { recursive: true });
  fs.writeFileSync(taskStopTemp, "temporary output\n", "utf8");
  fs.writeFileSync(taskStopDurable, "durable transcript\n", "utf8");
  const taskStopDispatch = dispatch(taskStop);
  run(taskStop, taskStopDispatch);
  run(taskStop, {
    ...taskStopDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "task-stop-durable", outputFile: taskStopTemp }
  });
  run(taskStop, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: taskStop.cwd,
    transcript_path: taskStop.transcript,
    tool_name: "TaskStop",
    tool_input: { task_id: "task-stop-durable" },
    tool_response: { status: "cancelled" }
  });
  assert.strictEqual(record(taskStop).transcriptPath, taskStopDurable);

  const notification = sandbox(t);
  const notificationTemp = path.join(notification.root, "tasks", "notification.output");
  const notificationDurable = path.join(path.dirname(notification.transcript), "subagents", "agent-notification-durable.jsonl");
  fs.mkdirSync(path.dirname(notificationTemp), { recursive: true });
  fs.mkdirSync(path.dirname(notificationDurable), { recursive: true });
  fs.writeFileSync(notificationTemp, "temporary output\n", "utf8");
  fs.writeFileSync(notificationDurable, "durable transcript\n", "utf8");
  const notificationDispatch = dispatch(notification);
  run(notification, notificationDispatch);
  run(notification, {
    ...notificationDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "notification-durable", outputFile: notificationTemp }
  });
  fs.appendFileSync(notification.transcript, `${JSON.stringify({ type: "user", message: { content: "<task-notification>\n<task-id>notification-durable</task-id>\n<status>cancelled</status>\n</task-notification>" } })}\n`, "utf8");
  run(notification, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: notification.cwd,
    transcript_path: notification.transcript,
    stop_hook_active: true,
    background_tasks: []
  });
  assert.strictEqual(record(notification).transcriptPath, notificationDurable);
});

test("Fusion peer dispatches fill missing routing options without changing explicit choices", (t) => {
  const box = sandbox(t);
  const routing = routingFixture(box);
  const cases = [
    ["codex:codex-rescue", "lane: codex quick\ngoal: repair", "--model gpt-6-sol --effort high -- lane: codex quick\ngoal: repair", "Filled --model gpt-6-sol --effort high"],
    ["codex:codex-rescue", "lane: codex volume\ngoal: repair", "--model gpt-6-luna --effort medium -- lane: codex volume\ngoal: repair", "Filled --model gpt-6-luna --effort medium"],
    ["codex:codex-rescue", "lane: codex flagship\ngoal: repair", "--model gpt-6-astra --effort max -- lane: codex flagship\ngoal: repair", "Filled --model gpt-6-astra --effort max"],
    ["codex:codex-rescue", "lane: codex other\ngoal: repair", "--model gpt-6-sol --effort high -- lane: codex other\ngoal: repair", "Filled --model gpt-6-sol --effort high"],
    ["codex:codex-rescue", "lane: codex\ngoal: repair", "--model gpt-6-sol --effort high -- lane: codex\ngoal: repair", "Filled --model gpt-6-sol --effort high"],
    ["codex:codex-rescue", "--model gpt-6-luna -- lane: codex volume\ngoal: repair", "--effort medium --model gpt-6-luna -- lane: codex volume\ngoal: repair", "Filled --effort medium"],
    ["codex:codex-rescue", "--model custom -- lane: codex quick", "--effort high --model custom -- lane: codex quick", "Filled --effort high"],
    ["codex:codex-rescue", "--model 'gpt-6-luna' -- lane: codex volume", "--effort medium --model 'gpt-6-luna' -- lane: codex volume", "Filled --effort medium"],
    ["codex:codex-rescue", "--cwd=\"/tmp/My Project\" --notes='a b' -- lane: codex volume", "--model gpt-6-luna --effort medium --cwd=\"/tmp/My Project\" --notes='a b' -- lane: codex volume", "Filled --model gpt-6-luna --effort medium"],
    ["grok:grok-rescue", "lane: grok; grok-role: independence\ngoal: review", "--model grok-4.7 --effort xhigh -- lane: grok; grok-role: independence\ngoal: review", "Filled --model grok-4.7 --effort xhigh"],
    ["grok:grok-rescue", "route | grok-role: burst\ngoal: help", "--model grok-4.7-build-fast --effort low -- route | grok-role: burst\ngoal: help", "Filled --model grok-4.7-build-fast --effort low"],
    ["grok:grok-rescue", "grok-role: burst\ngoal: help", "--model grok-4.7-build-fast --effort low -- grok-role: burst\ngoal: help", "Filled --model grok-4.7-build-fast --effort low"]
  ];
  for (const [agentType, prompt, expected, notice] of cases) {
    const result = run(box, dispatch(box, { subagent_type: agentType, prompt }), routing);
    assert.strictEqual(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    assert.strictEqual(output.permissionDecision, "allow");
    assert.strictEqual(output.updatedInput.prompt, expected);
    assert.match(output.additionalContext, new RegExp(notice));
    assert.ok(output.additionalContext.endsWith(messageTag("worker-lifecycle.lane-default-injection")));
  }
  fs.writeFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "/codex:rescue repair" } })}\n`, "utf8");
  for (const [agentType, prompt] of [
    ["codex:codex-rescue", "--model gpt-6-astra --effort max -- lane: codex flagship"],
    ["codex:codex-rescue", "goal: direct user request\n-- model is prose"],
    ["grok:grok-rescue", "Please debug grok-role: burst handling"],
    ["grok:grok-rescue", "grok-role: unknown\ngoal: review"],
    ["grok:grok-rescue", `${Array.from({ length: 12 }, (_, index) => index === 0 ? "lane: grok" : `header-${index}: value`).join("\n")}\ngrok-role: independence`]
  ]) {
    assert.strictEqual(run(box, dispatch(box, { subagent_type: agentType, prompt }), routing).stdout, "");
  }
});

test("roleless Codex dispatches use quick defaults unless the latest user message invokes Codex", (t) => {
  const box = sandbox(t);
  const routing = routingFixture(box);
  const prompt = "goal: repair";
  for (const messages of [
    ["Repair the issue."],
    ["/codex:rescue check the issue", "Repair the issue from that /codex:rescue report."]
  ]) {
    fs.writeFileSync(box.transcript, messages.map((content) => `${JSON.stringify({ type: "user", message: { content } })}\n`).join(""), "utf8");
    const result = run(box, dispatch(box, { subagent_type: "codex:codex-rescue", prompt }), routing);
    assert.strictEqual(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    assert.strictEqual(output.permissionDecision, "allow");
    assert.strictEqual(output.updatedInput.prompt, `--model gpt-6-sol --effort high -- ${prompt}`);
    assert.match(output.additionalContext, /codex quick lane default/);
  }
});

test("Cursor dispatches fill role defaults and preserve explicit model choices", (t) => {
  const box = sandbox(t);
  const routing = routingFixture(box);
  for (const [agentType, prompt, expected, staged] of [
    ["cursor:cursor-rescue", "lane: cursor diversity | goal: consult", "--model muse-spark-1.3 --effort xhigh -- lane: cursor diversity | goal: consult", true],
    ["cursor-rescue", "cursor-role: diversity\ngoal: consult", "--model muse-spark-1.3 --effort xhigh -- cursor-role: diversity\ngoal: consult", true],
    ["cursor:cursor-rescue", "lane: cursor burst\ngoal: implement", "--model composer-2.5 --effort default -- lane: cursor burst\ngoal: implement"],
    ["cursor:cursor-rescue", "--model composer-2.5-fast -- lane: cursor diversity", "--effort xhigh --model composer-2.5-fast -- lane: cursor diversity", true],
    ["cursor:cursor-rescue", "--model composer-2.5 -- lane: cursor diversity", "--effort default --model composer-2.5 -- lane: cursor diversity", true]
  ]) {
    const result = run(box, dispatch(box, { subagent_type: agentType, prompt }), routing);
    assert.strictEqual(result.status, 0, result.stderr);
    const updated = JSON.parse(result.stdout).hookSpecificOutput.updatedInput.prompt;
    if (staged) {
      const token = updated.match(/^fusion-staged-token: ([a-f0-9]{48})\nmode: read-only$/)?.[1];
      assert.ok(token);
      const file = path.join(box.root, `cursor-companion-input-${token}`, "request");
      assert.strictEqual(fs.readFileSync(file, "utf8"), expected);
      const discarded = spawnSync(process.execPath, [path.join(repoRoot, "plugins/cursor/scripts/cursor-companion.mjs"), "transport-discard", "--raw-args-token", token], { encoding: "utf8", env: { ...envFor(box), CLAUDE_CODE_SESSION_ID: "session-1" } });
      assert.strictEqual(discarded.status, 0, discarded.stderr);
      assert.strictEqual(fs.existsSync(file), false);
    } else {
      assert.strictEqual(updated, expected);
    }
  }
  for (const prompt of ["goal: consult", "lane: cursor\ngoal: consult", "cursor-role: unknown\ngoal: consult"]) {
    assert.strictEqual(run(box, dispatch(box, { subagent_type: "cursor:cursor-rescue", prompt }), routing).stdout, "");
  }
});

test("SendMessage fills peer options while preserving other fields and leaves a running wrapper open", (t) => {
  const box = sandbox(t);
  const routing = routingFixture(box);
  const worker = createWorkerRecord({ taskId: `fusion-${"1".repeat(24)}`, sessionId: "session-1", agentType: "codex:codex-rescue", workspaceRoot: box.cwd }, envFor(box));
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId: "running-peer", backgroundTaskId: "running-peer", transportStatus: "running" }));
  const toolInput = { to: "running-peer", message: "--cwd /tmp -- lane: codex quick\ngoal: continue", summary: "follow up", priority: "normal" };
  const result = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput }, routing);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout).hookSpecificOutput.updatedInput, { ...toolInput, message: "--model gpt-6-sol --effort high --cwd /tmp -- lane: codex quick\ngoal: continue" });
  assert.strictEqual(record(box).transportStatus, "running");
  assert.strictEqual(record(box).continuations, undefined);
  assert.strictEqual(record(box).continuationRequestedStatus, "running");
  assert.strictEqual(record(box).continuationRequestedTranscriptBytes, 0);
  assert.ok(record(box).continuationRequestedAt);
  assert.strictEqual(run(box, { hook_event_name: "PreToolUse", session_id: "other-session", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput }, routing).stdout, "");
  assert.strictEqual(record(box).continuationRequestedStatus, "running");
});

test("SendMessage reopens a settled peer round and notification collects the next job", (t) => {
  const box = sandbox(t);
  const routing = routingFixture(box);
  const firstJobId = "a".repeat(32);
  const nextJobId = "b".repeat(32);
  const taskId = `fusion-${"2".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "continued-peer", "codex:codex-rescue");
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, peerEngine: "codex", peerJobId: firstJobId, peerJobIds: [firstJobId], finishedAt: "2026-09-27T00:00:00.000Z", acceptanceReason: "first round passed", failureKind: "timeout" }));
  const settled = record(box);
  const message = "lane: codex quick\ngoal: continue";
  const sent = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "continued-peer", message } }, routing);
  assert.strictEqual(JSON.parse(sent.stdout).hookSpecificOutput.updatedInput.message, `--model gpt-6-sol --effort high -- ${message}`);
  assert.strictEqual(record(box).continuationRequestedTranscriptBytes, 0);
  assert.ok(Date.parse(record(box).continuationRequestedAt) > Date.parse(settled.finishedAt));
  const delivered = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "continued-peer", message } }, routing);
  assert.strictEqual(delivered.status, 0, delivered.stderr);
  const reopened = record(box);
  assert.strictEqual(reopened.transportStatus, "running");
  assert.strictEqual(reopened.runtimeAsync, true);
  assert.strictEqual(reopened.continuationCount, 1);
  assert.ok(reopened.lastContinuedAt);
  assert.strictEqual(reopened.finishedAt, null);
  assert.strictEqual(reopened.collectedAt, null);
  assert.strictEqual(reopened.collectionMethod, null);
  assert.strictEqual(reopened.peerJobId, null);
  assert.deepStrictEqual(reopened.peerJobIds, [firstJobId]);
  assert.strictEqual(reopened.acceptance, "unverified");
  assert.strictEqual(reopened.failureKind, null);
  assert.deepStrictEqual(reopened.continuations, [{
    at: reopened.lastContinuedAt,
    startedAt: settled.startedAt,
    finishedAt: settled.finishedAt,
    peerJobId: firstJobId,
    peerJobIds: [firstJobId],
    acceptance: "accepted",
    acceptanceReason: "first round passed",
    acceptanceFailureKind: null,
    acceptanceSource: "main-loop",
    acceptanceRecordedAt: settled.acceptanceRecordedAt,
    collectedAt: settled.collectedAt,
    collectionMethod: settled.collectionMethod,
    transportStatus: "done",
    failureKind: "timeout",
    peerFailureKind: null,
    infraFailure: null
  }]);

  const workerTranscript = path.join(box.root, "continued-peer.jsonl");
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `second round result\njob: ${nextJobId}\nstate: done` }] } })}\n`);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>continued-peer</task-id>\n<status>completed</status>\n<output-file>${workerTranscript}</output-file>\n</task-notification>` } })}\n`);
  run(box, { hook_event_name: "Stop", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, stop_hook_active: true, background_tasks: [] });
  const collected = record(box);
  assert.strictEqual(collected.transportStatus, "done");
  assert.strictEqual(collected.collectionMethod, "task_notification");
  assert.ok(collected.collectedAt);
  assert.strictEqual(collected.peerJobId, nextJobId);
  assert.deepStrictEqual(collected.peerJobIds, [firstJobId, nextJobId]);
  assert.strictEqual(collected.acceptance, "unverified");
  assert.deepStrictEqual(collected.continuations, reopened.continuations);
});

test("SendMessage collects an unscanned peer round before reopening and keeps the next job", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"8".repeat(24)}`;
  const firstJobId = "a".repeat(32);
  const nextJobId = "b".repeat(32);
  const firstTranscript = path.join(box.root, "first-peer.jsonl");
  const nextTranscript = path.join(box.root, "next-peer.jsonl");
  fs.writeFileSync(firstTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `first result\njob: ${firstJobId}\nstate: done` }] } })}\n`);
  fs.writeFileSync(nextTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `next result\njob: ${nextJobId}\nstate: done` }] } })}\n`);
  createWorkerRecord({ taskId, sessionId: "session-1", agentType: "codex:codex-rescue", workspaceRoot: box.cwd }, envFor(box));
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, agentId: "uncollected-peer", backgroundTaskId: "uncollected-peer", transportStatus: "ready_uncollected", finishedAt: "2026-09-27T00:00:00.000Z", parentTranscriptPath: box.transcript, transcriptPath: firstTranscript, peerEngine: "codex", peerJobId: firstJobId, peerJobIds: [firstJobId], acceptance: "accepted", acceptanceRecordedAt: "2026-09-27T00:00:00.000Z" }));
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>uncollected-peer</task-id>\n<status>completed</status>\n<output-file>${firstTranscript}</output-file>\n</task-notification>` } })}\n`);
  const toolInput = { to: "uncollected-peer", message: "lane: codex quick\ngoal: continue" };
  const pre = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: toolInput }, routingFixture(box));
  assert.strictEqual(JSON.parse(pre.stdout).hookSpecificOutput.updatedInput.message, `--model gpt-6-sol --effort high -- ${toolInput.message}`);
  assert.strictEqual(record(box).transportStatus, "ready_uncollected");
  assert.strictEqual(record(box).continuationRequestedTranscriptBytes, fs.statSync(box.transcript).size);
  const post = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: toolInput });
  assert.strictEqual(post.status, 0, post.stderr);
  const reopened = record(box);
  assert.strictEqual(reopened.transportStatus, "running");
  assert.strictEqual(reopened.continuationNotificationFloor, fs.statSync(box.transcript).size);
  assert.strictEqual(reopened.continuations[0].collectionMethod, "task_notification");
  assert.deepStrictEqual(reopened.continuations[0].peerJobIds, [firstJobId]);
  assert.strictEqual(reopened.continuationRequestedAt, undefined);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>uncollected-peer</task-id>\n<status>completed</status>\n<output-file>${nextTranscript}</output-file>\n</task-notification>` } })}\n`);
  stop(box);
  const collected = record(box);
  assert.strictEqual(collected.transportStatus, "done");
  assert.deepStrictEqual(collected.peerJobIds, [firstJobId, nextJobId]);
  assert.strictEqual(collected.peerJobId, nextJobId);
});

test("SendMessage collects a ready peer round without a parent notification before resuming it", (t) => {
  const box = sandbox(t);
  const firstJobId = "a".repeat(32);
  const nextJobId = "b".repeat(32);
  seedCodexJobs(box, [firstJobId, nextJobId]);
  const firstTranscript = path.join(box.root, "first-peer.jsonl");
  const nextTranscript = path.join(box.root, "next-peer.jsonl");
  const argsFile = path.join(box.root, "peer-acceptance.jsonl");
  const companion = path.join(box.root, "peer-acceptance.mjs");
  fs.writeFileSync(companion, 'import fs from "node:fs";\nfs.appendFileSync(process.env.FUSION_TEST_CODEX_COMPANION_ARGS, JSON.stringify(process.argv.slice(2)) + "\\n");\n');
  fs.writeFileSync(firstTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `first result\njob: ${firstJobId}\nstate: done` }] } })}\n`);
  fs.writeFileSync(nextTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `next result\njob: ${nextJobId}\nstate: done` }] } })}\n`);
  const taskId = `fusion-${"f".repeat(24)}`;
  createWorkerRecord({ taskId, sessionId: "session-1", agentType: "codex:codex-rescue", workspaceRoot: box.cwd }, envFor(box));
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, agentId: "ready-peer", backgroundTaskId: "ready-peer", transportStatus: "ready_uncollected", finishedAt: "2026-09-27T00:00:00.000Z", parentTranscriptPath: box.transcript, transcriptPath: firstTranscript, peerEngine: "codex", peerJobId: firstJobId, peerJobIds: [firstJobId] }));
  assert.strictEqual(recordWorkerAcceptance({ taskId, acceptance: "accepted", env: envFor(box), source: "main-loop" }).queued, true);
  const toolInput = { to: "ready-peer", message: "continue" };
  const pre = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: toolInput });
  assert.strictEqual(pre.status, 0, pre.stderr);
  assert.strictEqual(record(box).continuationRequestedStatus, "ready_uncollected");
  const post = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: toolInput, tool_response: JSON.stringify({ success: true, message: "Resuming agent ready-peer", resumedAgentId: "ready-peer" }) }, { FUSION_CODEX_COMPANION: companion, FUSION_TEST_CODEX_COMPANION_ARGS: argsFile });
  assert.strictEqual(post.status, 0, post.stderr);
  const reopened = record(box);
  assert.strictEqual(reopened.transportStatus, "running");
  assert.strictEqual(reopened.continuationCount, 1);
  assert.strictEqual(reopened.peerJobId, null);
  assert.deepStrictEqual(reopened.continuations.map((round) => ({ peerJobId: round.peerJobId, peerJobIds: round.peerJobIds, transportStatus: round.transportStatus, collectionMethod: round.collectionMethod, acceptance: round.acceptance })), [{ peerJobId: firstJobId, peerJobIds: [firstJobId], transportStatus: "done", collectionMethod: "task_notification", acceptance: "accepted" }]);
  assert.strictEqual(reopened.pendingVerdict, null);
  assert.strictEqual(reopened.continuationRequestedAt, undefined);
  assert.strictEqual(reopened.continuationRequestedStatus, undefined);
  assert.strictEqual(recordWorkerAcceptance({ taskId, acceptance: "rejected", env: envFor(box), source: "main-loop", reason: "second round failed", failureKind: "wrong_approach" }).queued, true);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>ready-peer</task-id>\n<status>completed</status>\n<output-file>${nextTranscript}</output-file>\n</task-notification>` } })}\n`);
  const stopped = run(box, { hook_event_name: "Stop", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, stop_hook_active: false, background_tasks: [] }, { FUSION_CODEX_COMPANION: companion, FUSION_TEST_CODEX_COMPANION_ARGS: argsFile });
  assert.strictEqual(stopped.status, 0, stopped.stderr);
  const settled = record(box);
  assert.strictEqual(settled.transportStatus, "done");
  assert.strictEqual(settled.collectionMethod, "task_notification");
  assert.strictEqual(settled.peerJobId, nextJobId);
  assert.deepStrictEqual(settled.peerJobIds, [firstJobId, nextJobId]);
  assert.strictEqual(settled.acceptance, "rejected");
  assert.strictEqual(settled.continuations[0].acceptance, "accepted");
  assert.strictEqual(settled.engineSettlementError, undefined);
  assert.deepStrictEqual(fs.readFileSync(argsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)[2]), [firstJobId, nextJobId]);
});

test("SendMessage attributes a notification arriving before PostToolUse to the resumed round", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"e".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "fast-worker");
  const toolInput = { to: "fast-worker", message: "continue" };
  const pre = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: toolInput });
  assert.strictEqual(pre.status, 0, pre.stderr);
  const floor = record(box).continuationRequestedTranscriptBytes;
  const workerTranscript = path.join(box.root, "fast-worker.jsonl");
  const finalMessage = "fast result\ndelivery: complete\nverification: passed";
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: finalMessage }] } })}\n`);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>fast-worker</task-id>\n<status>completed</status>\n<output-file>${workerTranscript}</output-file>\n</task-notification>` } })}\n`);
  assert.ok(fs.statSync(box.transcript).size > floor);
  const post = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: toolInput, tool_response: { success: true, message: "Resuming agent fast-worker", resumedAgentId: "fast-worker" } });
  assert.strictEqual(post.status, 0, post.stderr);
  const collected = record(box);
  assert.strictEqual(collected.continuationNotificationFloor, floor);
  assert.strictEqual(collected.continuationCount, 1);
  assert.strictEqual(collected.continuations[0].acceptance, "accepted");
  assert.strictEqual(collected.transportStatus, "done");
  assert.strictEqual(collected.collectionMethod, "task_notification");
  assert.strictEqual(fs.readFileSync(collected.outputFile, "utf8"), finalMessage);
});

test("Message queued does not reopen a worker that finishes before SendMessage PostToolUse", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"d".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "queued-worker");
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, transportStatus: "running", finishedAt: null, collectedAt: null, collectionMethod: null, acceptance: "unverified", acceptanceRecordedAt: null, continuations: [] }));
  const toolInput = { to: "queued-worker", message: "more detail" };
  const pre = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput });
  assert.strictEqual(pre.status, 0, pre.stderr);
  assert.strictEqual(record(box).continuationRequestedStatus, "running");
  const finishedAt = new Date().toISOString();
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, transportStatus: "done", finishedAt, collectedAt: finishedAt, collectionMethod: WORKER_COLLECTION_METHODS.SUBAGENT_STOP }));
  const finished = record(box);
  const post = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput, tool_response: { success: true, message: "Message queued for queued-worker to queued-worker at its next tool round." } });
  assert.strictEqual(post.status, 0, post.stderr);
  const afterPost = record(box);
  assert.strictEqual(afterPost.continuationRequestedAt, undefined);
  assert.strictEqual(afterPost.continuationRequestedTranscriptBytes, undefined);
  assert.strictEqual(afterPost.continuationRequestedStatus, undefined);
  assert.deepStrictEqual({ ...afterPost, updatedAt: finished.updatedAt }, (({ continuationRequestedAt, continuationRequestedTranscriptBytes, continuationRequestedStatus, ...rest }) => rest)(finished));
});

test("Resumed agent inline SendMessage response reopens a settled worker", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"c".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "inline-worker");
  const toolInput = { to: "inline-worker", message: "continue" };
  run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput });
  const post = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput, tool_response: { success: true, message: "Resumed agent. Its final report is not in this response.", inlineHandback: { status: "complete" } } });
  assert.strictEqual(post.status, 0, post.stderr);
  assert.strictEqual(record(box).transportStatus, "running");
  assert.strictEqual(record(box).continuationCount, 1);
  assert.strictEqual(record(box).continuations[0].acceptance, "accepted");
  assert.strictEqual(record(box).continuationRequestedStatus, undefined);
});

test("an unscanned prior notification cannot collect a continued Fusion worker", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"9".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "stale-notification-worker");
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "<task-notification>\n<task-id>stale-notification-worker</task-id>\n<status>completed</status>\n</task-notification>" } })}\n`);
  const oldNotificationEnd = fs.statSync(box.transcript).size;
  const toolInput = { to: "stale-notification-worker", message: "continue" };
  run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: toolInput });
  assert.strictEqual(record(box).continuationRequestedTranscriptBytes, oldNotificationEnd);
  run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: toolInput });
  assert.strictEqual(record(box).continuationNotificationFloor, oldNotificationEnd);
  stop(box);
  assert.strictEqual(record(box).collectedAt, null);
  assert.notStrictEqual(record(box).transportStatus, "done");
  const finalMessage = "new round result\ndelivery: complete\nverification: passed";
  const subagentStop = run(box, { hook_event_name: "SubagentStop", session_id: "session-1", cwd: box.cwd, agent_id: "stale-notification-worker", agent_type: "fusion:claude-worker", last_assistant_message: finalMessage });
  assert.strictEqual(subagentStop.status, 0, subagentStop.stderr);
  assert.strictEqual(record(box).transportStatus, "done");
  assert.strictEqual(record(box).collectionMethod, "subagent_stop");
  assert.strictEqual(fs.readFileSync(record(box).outputFile, "utf8"), finalMessage);
});

test("a notification after continuation collects the new Fusion worker round", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"a".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "new-notification-worker");
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "<task-notification>\n<task-id>new-notification-worker</task-id>\n<status>completed</status>\n</task-notification>" } })}\n`);
  const toolInput = { to: "new-notification-worker", message: "continue" };
  run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: toolInput, tool_response: { success: true, resumedAgentId: "new-notification-worker" } });
  const floor = record(box).continuationNotificationFloor;
  const workerTranscript = path.join(box.root, "new-round.jsonl");
  const finalMessage = "new notification result\ndelivery: complete\nverification: passed";
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: finalMessage }] } })}\n`);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>new-notification-worker</task-id>\n<status>completed</status>\n<output-file>${workerTranscript}</output-file>\n</task-notification>` } })}\n`);
  assert.ok(fs.statSync(box.transcript).size > floor);
  stop(box);
  assert.strictEqual(record(box).transportStatus, "done");
  assert.strictEqual(record(box).collectionMethod, "task_notification");
  assert.strictEqual(fs.readFileSync(record(box).outputFile, "utf8"), finalMessage);
});

test("failed SendMessage leaves a terminal peer round untouched", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"3".repeat(24)}`;
  const terminal = createAcceptedCollectedRecord(box, taskId, "failed-message-peer", "codex:codex-rescue");
  const toolInput = { to: "failed-message-peer", message: "lane: codex quick\ngoal: continue" };
  run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput }, routingFixture(box));
  const failed = run(box, { hook_event_name: "PostToolUseFailure", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput, error: "delivery failed" });
  assert.strictEqual(failed.status, 0, failed.stderr);
  const cleared = record(box);
  assert.strictEqual(cleared.continuationRequestedAt, undefined);
  assert.strictEqual(cleared.continuationRequestedTranscriptBytes, undefined);
  assert.deepStrictEqual({ ...cleared, updatedAt: terminal.updatedAt }, terminal);
});

test("SendMessage reopens a settled Fusion worker with a fresh round budget", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"4".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "continued-worker");
  updateWorkerRecord(taskId, envFor(box), (current) => ({
    ...current,
    startedAt: "2026-09-27T00:00:00.000Z",
    turns: 65,
    usage: { ...current.usage, outputTokens: 100_000, uncachedTokens: 750_000 },
    retryCount: 1,
    limits: { wallClockMs: 1_200_000, stallMs: 600_000, maxTurns: 60, maxOutputTokens: 96_000, maxUncachedTokens: 720_000 }
  }));
  const settled = record(box);
  const toolInput = { to: "continued-worker", message: "continue the fix" };
  const pre = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput });
  assert.strictEqual(pre.status, 0, pre.stderr);
  assert.strictEqual(pre.stdout, "");
  assert.strictEqual(record(box).continuationRequestedTranscriptBytes, 0);
  assert.ok(record(box).continuationRequestedAt);

  const sent = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput });
  assert.strictEqual(sent.status, 0, sent.stderr);
  const reopened = record(box);
  assert.strictEqual(reopened.transportStatus, "running");
  assert.strictEqual(reopened.runtimeAsync, true);
  assert.deepStrictEqual(reopened.budgetBaseline, { at: reopened.lastContinuedAt, turns: settled.turns, outputTokens: settled.usage.outputTokens, uncachedTokens: settled.usage.uncachedTokens, toolCalls: settled.toolCalls, usage: settled.usage });
  assert.strictEqual(reopened.retryCount, 0);
  assert.strictEqual(reopened.lastLivenessAt, reopened.lastContinuedAt);
  assert.strictEqual(reopened.continuations.length, 1);
  assert.strictEqual(reopened.continuations[0].acceptance, "accepted");
  assert.strictEqual(reopened.continuations[0].transportStatus, "done");

  const call = { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, agent_id: "continued-worker", agent_type: "fusion:claude-worker", tool_name: "Bash", tool_input: { command: "true" } };
  const allowed = run(box, call);
  assert.strictEqual(allowed.status, 0, allowed.stderr);
  assert.strictEqual(allowed.stdout, "");
  assert.strictEqual(record(box).transportStatus, "running");

  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, usage: { ...current.usage, outputTokens: settled.usage.outputTokens + current.limits.maxOutputTokens } }));
  const denied = run(box, call);
  assert.strictEqual(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.strictEqual(record(box).failureKind, "token_limit");
});

test("reopened Fusion worker enforces each round budget beyond retained transcript windows", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"e".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "long-round-worker");
  updateWorkerRecord(taskId, envFor(box), (current) => ({
    ...current,
    turns: 2_100,
    toolCalls: 2_100,
    usage: { inputTokens: 6_300, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 4_200, totalTokens: 10_500, uncachedTokens: 10_500 },
    usageMessages: Object.fromEntries(Array.from({ length: 512 }, (_, index) => [`old-${index}`, { inputTokens: 3, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 2, totalTokens: 5, uncachedTokens: 5 }])),
    turnIds: Array.from({ length: 512 }, (_, index) => `old-${index}`),
    toolUseIds: Array.from({ length: 2_048 }, (_, index) => `old-tool-${index}`)
  }));
  const sent = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "long-round-worker", message: "continue" }, tool_response: { success: true, resumedAgentId: "long-round-worker" } });
  assert.strictEqual(sent.status, 0, sent.stderr);
  let current = record(box);
  assert.deepStrictEqual([Object.keys(current.usageMessages).length, current.turnIds.length, current.toolUseIds.length], [0, 0, 0]);
  const transcript = path.join(box.root, "agent-long-round-worker.jsonl");
  const lines = Array.from({ length: 2_060 }, (_, index) => JSON.stringify({ type: "assistant", requestId: `round-${index}`, message: { id: `round-${index}`, usage: { input_tokens: 3, output_tokens: 2 }, content: [{ type: "tool_use", id: `round-tool-${index}` }] } }));
  fs.writeFileSync(transcript, `${lines.slice(0, -1).join("\n")}\n`);
  current = refreshWorkerTranscript(current, transcript);
  const at = Date.parse(current.budgetBaseline.at);
  const limits = { wallClockMs: 1_200_000, stallMs: 600_000, maxTurns: 2_060, maxOutputTokens: 4_120, maxUncachedTokens: 10_300 };
  const isolatedLimits = [
    [{ ...limits, maxOutputTokens: Infinity, maxUncachedTokens: Infinity }, "turn_limit"],
    [{ ...limits, maxTurns: Infinity, maxUncachedTokens: Infinity }, "token_limit"],
    [{ ...limits, maxTurns: Infinity, maxOutputTokens: Infinity }, "token_limit"]
  ];
  assert.deepStrictEqual([current.turns, current.toolCalls, current.usage.outputTokens, current.usage.uncachedTokens], [4_159, 4_159, 8_318, 20_795]);
  for (const [onlyLimit] of isolatedLimits) {
    assert.strictEqual(workerBudgetFailure({ ...current, limits: onlyLimit }, at), null);
  }
  fs.appendFileSync(transcript, `${lines.at(-1)}\n`);
  current = refreshWorkerTranscript(current, transcript);
  assert.deepStrictEqual([current.turns, current.toolCalls, current.usage.outputTokens, current.usage.uncachedTokens], [4_160, 4_160, 8_320, 20_800]);
  for (const [onlyLimit, failureKind] of isolatedLimits) {
    assert.strictEqual(workerBudgetFailure({ ...current, limits: onlyLimit }, at)?.failureKind, failureKind);
  }
});

test("synchronous tool-response usage becomes transcript accounting after Fusion worker reopen", (t) => {
  const box = sandbox(t);
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { status: "completed", agentId: "sync-continued-worker", totalToolUseCount: 7, usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 80, output_tokens: 6 } }
  });
  const firstRound = record(box);
  assert.strictEqual(firstRound.usageSource, "tool-response");
  updateWorkerRecord(firstRound.taskId, envFor(box), (current) => ({ ...current, limits: { wallClockMs: 1_200_000, stallMs: 600_000, maxTurns: 60, maxOutputTokens: 6, maxUncachedTokens: 100 } }));
  const sent = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "sync-continued-worker", message: "continue" }, tool_response: { success: true, resumedAgentId: "sync-continued-worker" } });
  assert.strictEqual(sent.status, 0, sent.stderr);
  const reopened = record(box);
  assert.strictEqual(reopened.usageSource, null);
  assert.deepStrictEqual([reopened.toolCalls, reopened.usage.outputTokens, reopened.usage.uncachedTokens], [7, 6, 36]);
  const transcript = path.join(box.root, "agent-sync-continued-worker.jsonl");
  fs.writeFileSync(transcript, `${JSON.stringify({ type: "assistant", requestId: "next", message: { id: "next", usage: { input_tokens: 4, output_tokens: 6 }, content: [{ type: "tool_use", id: "next-tool" }] } })}\n`);
  const call = { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: transcript, agent_id: "sync-continued-worker", agent_type: "fusion:claude-worker", tool_name: "Read" };
  const denied = run(box, call);
  assert.strictEqual(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  const updated = record(box);
  assert.deepStrictEqual([updated.turns, updated.toolCalls, updated.usage.outputTokens, updated.usage.uncachedTokens], [1, 8, 12, 46]);
  assert.strictEqual(updated.usageSource, "agent-transcript");
  assert.strictEqual(updated.failureKind, "token_limit");
});

test("reopened Fusion worker budgets and wind-down use only the current round", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"5".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "round-budget-worker");
  updateWorkerRecord(taskId, envFor(box), (current) => ({
    ...current,
    startedAt: "2026-09-27T00:00:00.000Z",
    turns: 100,
    usage: { ...current.usage, outputTokens: 200, uncachedTokens: 300 },
    limits: { wallClockMs: 60_000, stallMs: 60_000, maxTurns: 4, maxOutputTokens: 20, maxUncachedTokens: 40 }
  }));
  const toolInput = { to: "round-budget-worker", message: "continue" };
  run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput, tool_response: { success: true, resumedAgentId: "round-budget-worker" } });
  const reopened = record(box);
  const at = Date.parse(reopened.budgetBaseline.at);
  assert.strictEqual(workerBudgetFailure(reopened, at + 59_999), null);
  assert.strictEqual(workerBudgetFailure(reopened, at + 60_000).failureKind, "timeout");
  assert.strictEqual(workerBudgetFailure({ ...reopened, turns: 104 }, at).failureKind, "turn_limit");
  assert.strictEqual(workerBudgetFailure({ ...reopened, usage: { ...reopened.usage, outputTokens: 220 } }, at).failureKind, "token_limit");
  assert.strictEqual(workerBudgetFailure({ ...reopened, usage: { ...reopened.usage, uncachedTokens: 340 } }, at).failureKind, "token_limit");
  assert.strictEqual(workerBudgetFailure({ ...reopened, turns: 99, usage: { ...reopened.usage, outputTokens: 199, uncachedTokens: 299 } }, at), null);

  const post = { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, agent_id: "round-budget-worker", agent_type: "fusion:claude-worker", tool_name: "Read" };
  assert.strictEqual(run(box, post).stdout, "");
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, turns: 102 }));
  assert.match(run(box, post).stdout, /Turn budget wind-down/);
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, usage: { ...current.usage, outputTokens: 217 } }));
  assert.match(run(box, post).stdout, /Token budget wind-down/);
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, usage: { ...current.usage, uncachedTokens: 334 } }));
  assert.match(run(box, post).stdout, /Uncached token budget wind-down/);
});

test("reopened Fusion worker SubagentStop retries its marker then collects the final artifact", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"6".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "resumed-final-worker");
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, retryCount: 1 }));
  run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "resumed-final-worker", message: "finish" }, tool_response: { success: true, resumedAgentId: "resumed-final-worker" } });
  const stopPayload = { hook_event_name: "SubagentStop", session_id: "session-1", cwd: box.cwd, agent_id: "resumed-final-worker", agent_type: "fusion:claude-worker", stop_hook_active: false };
  const first = run(box, { ...stopPayload, last_assistant_message: "work remains" });
  assert.strictEqual(JSON.parse(first.stdout).decision, "block");
  assert.strictEqual(record(box).retryCount, 1);
  const finalMessage = "completed work\ndelivery: complete\nverification: passed";
  const second = run(box, { ...stopPayload, stop_hook_active: true, last_assistant_message: finalMessage });
  assert.strictEqual(second.status, 0, second.stderr);
  assert.strictEqual(second.stdout, "");
  const completed = record(box);
  assert.strictEqual(completed.transportStatus, "done");
  assert.strictEqual(completed.collectionMethod, "subagent_stop");
  assert.ok(completed.collectedAt);
  assert.strictEqual(completed.awaitingVerdict, true);
  assert.strictEqual(completed.acceptance, "unverified");
  assert.strictEqual(completed.outputFile, path.join(box.state, "jobs", `${taskId}.final.txt`));
  assert.strictEqual(fs.readFileSync(completed.outputFile, "utf8"), finalMessage);
  assert.strictEqual(completed.continuations[0].acceptance, "accepted");
});

test("resumed Fusion worker SubagentStop wins the SendMessage PostToolUse race", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"b".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "racing-worker");
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, verificationCommand: "node --test" }));
  const toolInput = { to: "racing-worker", message: "finish the next round" };
  run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: toolInput });
  const requestedAt = record(box).continuationRequestedAt;
  assert.ok(requestedAt);
  const stopPayload = { hook_event_name: "SubagentStop", session_id: "session-1", cwd: box.cwd, agent_id: "racing-worker", agent_type: "fusion:claude-worker" };
  const blocked = run(box, { ...stopPayload, last_assistant_message: "work remains" });
  assert.strictEqual(JSON.parse(blocked.stdout).decision, "block");
  assert.strictEqual(record(box).continuationCount, 1);
  assert.strictEqual(record(box).retryCount, 1);
  const finalMessage = "race result\ndelivery: complete\nverification: passed";
  const completed = run(box, { ...stopPayload, stop_hook_active: true, last_assistant_message: finalMessage });
  assert.strictEqual(completed.status, 0, completed.stderr);
  assert.strictEqual(completed.stdout, "");
  const beforePost = record(box);
  assert.strictEqual(beforePost.transportStatus, "done");
  assert.strictEqual(beforePost.verificationCommand, null);
  assert.strictEqual(beforePost.collectionMethod, "subagent_stop");
  assert.strictEqual(fs.readFileSync(beforePost.outputFile, "utf8"), finalMessage);
  run(box, { ...stopPayload, stop_hook_active: true, last_assistant_message: finalMessage });
  assert.strictEqual(record(box).continuationCount, 1);
  const post = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: toolInput });
  assert.strictEqual(post.status, 0, post.stderr);
  const afterPost = record(box);
  assert.strictEqual(afterPost.transportStatus, "done");
  assert.strictEqual(afterPost.continuationCount, 1);
  assert.strictEqual(afterPost.continuationRequestedAt, undefined);
  assert.strictEqual(afterPost.outputFile, beforePost.outputFile);
});

test("reopened round counters do not cancel or reap a resumed worker at Stop", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"c".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "counter-worker");
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, stopBlockCount: 6, cancelAttemptCount: 2, retryCount: 1 }));
  run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: { to: "counter-worker", message: "continue" }, tool_response: { success: true, resumedAgentId: "counter-worker" } });
  const reopened = record(box);
  assert.deepStrictEqual([reopened.stopBlockCount, reopened.cancelAttemptCount, reopened.retryCount], [0, 0, 0]);
  const stopped = stop(box);
  assert.strictEqual(stopped.status, 0, stopped.stderr);
  const afterStop = record(box);
  assert.notStrictEqual(afterStop.transportStatus, "cancel_requested");
  assert.notStrictEqual(afterStop.transportStatus, "failed");
  assert.strictEqual(afterStop.cancelAttemptCount, 0);
});

test("notification recovery uses reopened round turns for missing final text", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"d".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "no-final-worker");
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, turns: 70, limits: { ...current.limits, maxTurns: 60 } }));
  run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: { to: "no-final-worker", message: "continue" }, tool_response: { success: true, resumedAgentId: "no-final-worker" } });
  const reopened = record(box);
  assert.strictEqual(reopened.budgetBaseline.turns, 70);
  const workerTranscript = path.join(box.root, "no-final-worker.jsonl");
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool-1" }] } })}\n`);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>no-final-worker</task-id>\n<status>completed</status>\n<output-file>${workerTranscript}</output-file>\n</task-notification>` } })}\n`);
  stop(box);
  const incomplete = record(box);
  assert.strictEqual(incomplete.transportStatus, "incomplete");
  assert.strictEqual(incomplete.failureKind, "missing_final_text");
  assert.strictEqual(incomplete.turns, 70);
});

test("failed SendMessage leaves a terminal Fusion worker round untouched", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"7".repeat(24)}`;
  const terminal = createAcceptedCollectedRecord(box, taskId, "failed-message-worker");
  const toolInput = { to: "failed-message-worker", message: "continue" };
  run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput });
  assert.ok(record(box).continuationRequestedAt);
  const failed = run(box, { hook_event_name: "PostToolUseFailure", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput, error: "delivery failed" });
  assert.strictEqual(failed.status, 0, failed.stderr);
  const cleared = record(box);
  assert.strictEqual(cleared.continuationRequestedAt, undefined);
  assert.strictEqual(cleared.continuationRequestedTranscriptBytes, undefined);
  assert.deepStrictEqual({ ...cleared, updatedAt: terminal.updatedAt }, terminal);
});

test("peer wrapper Agents reject runtime background mode while the managed review runner remains exempt", (t) => {
  const box = sandbox(t);
  for (const subagentType of ["codex:codex-rescue", "grok:grok-rescue"]) {
    const payload = dispatch(box, { subagent_type: subagentType, prompt: "bounded peer brief", run_in_background: true });
    const result = run(box, payload);
    assert.strictEqual(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, "deny");
    assert.match(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason, /foreground delivery/);
  }
  const managed = run(box, dispatch(box, { subagent_type: "grok:grok-review-runner", prompt: "review", run_in_background: true }));
  assert.strictEqual(managed.stdout, "");
  assert.strictEqual(readWorkerRecords(envFor(box)).length, 0);
});

test("an unexpected async peer wrapper allows Stop while in flight and remains owned until Read collects its terminal output", (t) => {
  const box = sandbox(t);
  const peerDispatch = dispatch(box, { subagent_type: "codex:codex-rescue", prompt: "bounded peer brief" });
  const outputFile = path.join(box.root, "peer-async.output");
  fs.writeFileSync(outputFile, "peer result");
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "peer-async", outputFile }
  });
  assert.strictEqual(record(box).transportStatus, "pending_async");
  assert.strictEqual(record(box).failureKind, "unexpected_async");

  const inFlight = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  const inFlightOutput = JSON.parse(inFlight.stdout);
  assert.strictEqual(inFlightOutput.decision, undefined);
  assert.match(inFlightOutput.systemMessage, /still in flight/);
  assert.strictEqual(inFlightOutput.hookSpecificOutput, undefined);
  assert.strictEqual(record(box).awaitingCollection, true);
  assert.ok(record(box).awaitingCollectionArmedAt);

  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: outputFile },
    tool_response: { status: "completed", content: "peer result" }
  });
  assert.strictEqual(record(box).transportStatus, "pending_async");
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, transportStatus: "ready_uncollected" }));

  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: outputFile },
    tool_response: { status: "completed", content: "peer result" }
  });
  assert.strictEqual(record(box).transportStatus, "done");
  assert.strictEqual(record(box).failureKind, null);
  assert.strictEqual(record(box).deliveryMode, "harness_async");
  assert.strictEqual(record(box).collectionMethod, "output_file_read");
  assert.ok(record(box).collectedAt);
  const collectedAt = record(box).collectedAt;

  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: outputFile },
    tool_response: { status: "completed", content: "peer result" }
  });
  assert.strictEqual(record(box).collectionMethod, "output_file_read");
  assert.strictEqual(record(box).collectedAt, collectedAt);
});

test("a wrapper API death auto-settles for redispatch and reports its persisted brief", (t) => {
  const box = sandbox(t);
  const peerDispatch = dispatch(box, { subagent_type: "codex:codex-rescue", prompt: "redispatch this exact wrapper brief" });
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "api-death-wrapper" }
  });
  const launched = record(box);
  assert.ok(launched.briefFile);
  assert.strictEqual(fs.readFileSync(launched.briefFile, "utf8"), "redispatch this exact wrapper brief");
  const outputFile = path.join(box.root, "wrapper-output.txt");
  fs.writeFileSync(outputFile, "partial wrapper output\n", "utf8");
  updateWorkerRecord(launched.taskId, envFor(box), (current) => ({ ...current, outputFile }));

  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "api-death-wrapper",
    agent_type: "codex:codex-rescue",
    stop_hook_active: true,
    last_assistant_message: "terminated early due to an API error"
  });
  const settled = record(box);
  assert.strictEqual(settled.transportStatus, "failed");
  assert.strictEqual(settled.failureKind, "delivery");
  assert.strictEqual(settled.acceptance, "rejected");
  assert.strictEqual(settled.acceptanceSource, "lifecycle");
  assert.strictEqual(settled.acceptanceReason, "wrapper died on a harness API error before dispatch; redispatch the brief");
  assert.strictEqual(settled.peerJobId, null);
  assert.strictEqual(settled.infraFailure, true);

  const advised = stop(box);
  const advisory = JSON.parse(advised.stdout);
  assert.strictEqual(advisory.decision, undefined);
  assert.match(advisory.hookSpecificOutput.additionalContext, new RegExp(settled.taskId));
  assert.match(advisory.hookSpecificOutput.additionalContext, new RegExp(settled.briefFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(advisory.hookSpecificOutput.additionalContext, /redispatch/);
});

test("wrapper API deaths with a peer job in state or final text remain unverified", (t) => {
  for (const variant of ["peer-job", "job-footer"]) {
    const box = sandbox(t);
    const peerDispatch = dispatch(box, { subagent_type: "grok:grok-rescue", prompt: "bounded peer brief" });
    run(box, peerDispatch);
    run(box, {
      ...peerDispatch,
      hook_event_name: "PostToolUse",
      tool_response: { isAsync: true, status: "async_launched", agentId: `api-death-${variant}` }
    });
    if (variant === "peer-job") {
      updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, peerJobId: "a".repeat(32), peerEngine: "grok" }));
    }
    run(box, {
      hook_event_name: "SubagentStop",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      agent_id: `api-death-${variant}`,
      agent_type: "grok:grok-rescue",
      stop_hook_active: true,
      last_assistant_message: variant === "job-footer" ? `Connection closed mid-response\r\njob: ${"b".repeat(32)}\r\n` : "Connection closed mid-response"
    });
    const unresolved = record(box);
    assert.notStrictEqual(unresolved.acceptanceSource, "lifecycle");
    assert.notStrictEqual(unresolved.acceptance, "rejected");
  }
});

test("a managed review runner API death stays on its ordinary collection path", (t) => {
  const box = sandbox(t);
  const worker = createWorkerRecord({ taskId: `fusion-${"e".repeat(24)}`, sessionId: "session-1", agentType: "grok:grok-review-runner", workspaceRoot: box.cwd }, envFor(box));
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId: "review-runner" }));
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    agent_id: "review-runner",
    agent_type: "grok:grok-review-runner",
    stop_hook_active: true,
    last_assistant_message: "Connection closed mid-response"
  });
  assert.notStrictEqual(record(box).acceptanceSource, "lifecycle");
  assert.notStrictEqual(record(box).infraFailure, true);
});

test("Read backfills zero telemetry from the harness task transcript", (t) => {
  const box = sandbox(t);
  const peerDispatch = dispatch(box, { subagent_type: "codex:codex-rescue", prompt: "bounded peer brief" });
  const outputFile = path.join(box.root, "peer-backfill.output");
  fs.writeFileSync(outputFile, "peer result");
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "peer-backfill", outputFile }
  });
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, transportStatus: "ready_uncollected" }));
  const taskTranscript = path.join(box.root, "subagents", "agent-peer-backfill.jsonl");
  fs.mkdirSync(path.dirname(taskTranscript), { recursive: true });
  fs.writeFileSync(taskTranscript, [
    JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 11, cache_creation_input_tokens: 3, cache_read_input_tokens: 5, output_tokens: 4 }, content: [{ type: "tool_use", id: "tool-1" }, { type: "tool_use", id: "tool-2" }] } }),
    JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 7, cache_read_input_tokens: 2, output_tokens: 6 }, content: [{ type: "text", text: "done" }, { type: "tool_use", id: "tool-3" }] } })
  ].join("\n"), "utf8");

  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: outputFile },
    tool_response: { status: "completed", content: "peer result" }
  });

  const collected = record(box);
  assert.strictEqual(collected.turns, 2);
  assert.strictEqual(collected.toolCalls, 3);
  assert.strictEqual(collected.usageSource, "harness-task-transcript");
  assert.strictEqual(collected.usageAvailability, "available");
  assert.deepStrictEqual(collected.usage, {
    inputTokens: 18,
    cacheCreationInputTokens: 3,
    cacheReadInputTokens: 7,
    outputTokens: 10,
    totalTokens: 38,
    uncachedTokens: 31
  });
});

test("Read skips an oversized harness task transcript without interrupting collection", (t) => {
  const box = sandbox(t);
  const peerDispatch = dispatch(box, { subagent_type: "grok:grok-rescue", prompt: "bounded peer brief" });
  const outputFile = path.join(box.root, "peer-oversized.output");
  fs.writeFileSync(outputFile, "peer result");
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "peer-oversized", outputFile }
  });
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, transportStatus: "ready_uncollected" }));
  const taskTranscript = path.join(box.root, "subagents", "agent-peer-oversized.jsonl");
  fs.mkdirSync(path.dirname(taskTranscript), { recursive: true });
  fs.writeFileSync(taskTranscript, "{}\n", "utf8");
  fs.truncateSync(taskTranscript, 50 * 1024 * 1024 + 1);

  const result = run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: outputFile },
    tool_response: { status: "completed", content: "peer result" }
  });

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(record(box).transportStatus, "done");
  assert.strictEqual(record(box).usageAvailability, "unreported");
  assert.deepStrictEqual(record(box).usage, {
    inputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    uncachedTokens: 0
  });
});

test("SubagentStop collects a persisted async result and reclassifies the unexpected async marker", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "agent-stop-async" }
  });
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, failureKind: "unexpected_async" }));
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "agent-stop-async",
    agent_type: "fusion:claude-worker"
  });
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "agent-stop-async",
    agent_type: "fusion:claude-worker",
    stop_hook_active: false,
    last_assistant_message: "summary\ndelivery: complete\nverification: passed"
  });
  assert.strictEqual(record(box).transportStatus, "done");
  assert.strictEqual(record(box).collectionMethod, "subagent_stop");
  assert.ok(record(box).collectedAt);
  assert.strictEqual(record(box).awaitingVerdict, true);
  assert.strictEqual(record(box).failureKind, null);
  assert.strictEqual(record(box).recoveredFailureKind, undefined);
  assert.strictEqual(record(box).deliveryMode, "harness_async");
  const finalTextFile = record(box).outputFile;
  assert.ok(finalTextFile);

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  const output = JSON.parse(blocked.stdout);
  assert.strictEqual(output.decision, undefined);
  assert.match(output.hookSpecificOutput.additionalContext, /Acceptance remains unverified for 1 collected Fusion worker/);
  assert.doesNotMatch(output.hookSpecificOutput.additionalContext, /Call Read with file_path=/);
});

test("a moved collector completes seven counted turns without denying its resume Read", (t) => {
  const box = sandbox(t);
  const agentId = "moved-collector";
  const backgroundId = "moved-collection";
  const workerTranscript = path.join(box.root, `agent-${agentId}.jsonl`);
  const outputFile = path.join(box.root, "collection.output");
  const peerJobId = "a".repeat(32);
  const finalMessage = `collected result\ncollector: state=done semantic=unverified engine=grok job=${peerJobId} elapsed=181s`;
  fs.writeFileSync(workerTranscript, "");
  const launch = dispatch(box, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("grok", peerJobId) });
  assert.strictEqual(run(box, launch).status, 0);
  const workerEvent = { session_id: "session-1", cwd: box.cwd, transcript_path: workerTranscript, agent_transcript_path: workerTranscript, agent_id: agentId, agent_type: "fusion:job-collector" };
  assert.strictEqual(run(box, { ...workerEvent, hook_event_name: "SubagentStart" }).status, 0);
  const append = (entry) => fs.appendFileSync(workerTranscript, `${JSON.stringify(entry)}\n`);
  for (const [index, toolName] of ["Bash", "Read", "Write", "Bash"].entries()) {
    const toolId = `collector-tool-${index}`;
    const toolInput = toolName === "Bash" ? { command: "collect" } : { file_path: outputFile };
    append({ type: "assistant", requestId: `collector-turn-${index + 1}`, message: { content: [{ type: "tool_use", id: toolId, name: toolName, input: toolInput }] } });
    const pre = run(box, { ...workerEvent, hook_event_name: "PreToolUse", tool_name: toolName, tool_input: toolInput });
    assert.strictEqual(pre.status, 0, pre.stderr);
    assert.notStrictEqual(pre.stdout && JSON.parse(pre.stdout).hookSpecificOutput?.permissionDecision, "deny");
    append({ type: "user", ...(index === 3 ? { toolUseResult: { backgroundTaskId: backgroundId, timedOutAfterMs: 180000 } } : {}), message: { content: [{ type: "tool_result", tool_use_id: toolId, content: index === 3 ? "Command was moved to the background" : "ok" }] } });
    const post = run(box, { ...workerEvent, hook_event_name: "PostToolUse", tool_name: toolName, tool_input: toolInput });
    assert.strictEqual(post.status, 0, post.stderr);
    assert.strictEqual(post.stdout, "");
  }
  const waitingLine = `waiting on ${backgroundId}`;
  append({ type: "assistant", requestId: "collector-turn-5", message: { content: [{ type: "text", text: waitingLine }] } });
  const waiting = run(box, { ...workerEvent, hook_event_name: "SubagentStop", last_assistant_message: waitingLine });
  assert.strictEqual(waiting.status, 0, waiting.stderr);
  assert.strictEqual(waiting.stdout, "");
  assert.strictEqual(record(box).turns, 5);
  assert.strictEqual(record(box).awaitingBackgroundCommand, backgroundId);
  assert.strictEqual(record(box).windDownContextSentAt, undefined);
  append({ type: "user", message: { content: `<task-notification><task-id>${backgroundId}</task-id><status>completed</status></task-notification>` } });
  append({ type: "assistant", requestId: "collector-turn-6", message: { content: [{ type: "tool_use", id: "collector-resume-read", name: "Read", input: { file_path: outputFile } }] } });
  fs.writeFileSync(outputFile, finalMessage);
  const resumeRead = { ...workerEvent, tool_name: "Read", tool_input: { file_path: outputFile } };
  const resumed = run(box, { ...resumeRead, hook_event_name: "PreToolUse" });
  assert.strictEqual(resumed.status, 0, resumed.stderr);
  assert.notStrictEqual(resumed.stdout && JSON.parse(resumed.stdout).hookSpecificOutput?.permissionDecision, "deny");
  assert.strictEqual(record(box).turns, 6);
  append({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "collector-resume-read", content: finalMessage }] } });
  const read = run(box, { ...resumeRead, hook_event_name: "PostToolUse", tool_response: { content: finalMessage } });
  assert.strictEqual(read.status, 0, read.stderr);
  assert.strictEqual(read.stdout, "");
  append({ type: "assistant", requestId: "collector-turn-7", message: { content: [{ type: "text", text: finalMessage }] } });
  const delivered = run(box, { ...workerEvent, hook_event_name: "SubagentStop", last_assistant_message: finalMessage });
  assert.strictEqual(delivered.status, 0, delivered.stderr);
  assert.strictEqual(delivered.stdout, "");
  const completed = record(box);
  assert.strictEqual(completed.limits.maxTurns, 9);
  assert.strictEqual(completed.turns, 7);
  assert.strictEqual(completed.turnIds.length, 7);
  assert.strictEqual(completed.transportStatus, "done");
  assert.strictEqual(completed.failureKind, null);
  assert.strictEqual(completed.retryCount, 0);
  assert.strictEqual(completed.awaitingBackgroundCommand, undefined);
  assert.strictEqual(fs.readFileSync(completed.outputFile, "utf8"), finalMessage);
});

for (const agentType of ["codex:codex-rescue", "grok:grok-rescue", "grok:grok-review-runner", "cursor:cursor-rescue", "devin:devin-rescue", "fusion:claude-worker", "fusion:trivial-worker", "fusion:deep-reasoner", "fusion:job-collector"]) {
  test(`${agentType} relays a background Bash result after its interim stop without a delivery retry`, (t) => {
    for (const status of ["completed", "failed"]) {
      const box = sandbox(t);
      const agentId = "background-relay";
      const backgroundId = "b69c0ev82";
      const workerTranscript = path.join(box.root, `agent-${agentId}.jsonl`);
      const outputFile = path.join(box.root, `${backgroundId}.output`);
      const peerJobId = "a".repeat(32);
      const collector = agentType === "fusion:job-collector";
      const completionContract = collector ? "collector" : agentType === "fusion:deep-reasoner" ? "coverage" : agentType.startsWith("fusion:") ? "verification" : "transport";
      const worker = createWorkerRecord({
        taskId: `fusion-${"b".repeat(24)}`,
        sessionId: "session-1",
        agentType,
        workspaceRoot: box.cwd,
        parentTranscriptPath: box.transcript,
        parentTranscriptBytesAtDispatch: 0,
        completionContract,
        limits: workerLimits(agentType, {}),
        ...(collector ? { expectedPeerEngine: "grok", expectedPeerJobId: peerJobId } : {})
      }, envFor(box));
      const before = new Date(Date.now() - 10_000).toISOString();
      updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId, backgroundTaskId: agentId, runtimeAsync: true, transportStatus: "running", startedAt: before, lastLivenessAt: before, inFlightSince: before }));
      const moved = {
        type: "user",
        toolUseResult: { backgroundTaskId: backgroundId, timedOutAfterMs: 180000, subagentCapApplied: true },
        message: { content: [{ type: "tool_result", tool_use_id: "bash-companion", content: `Command was moved to the background (ID: ${backgroundId}) after running for 180s. Output is being written to: ${outputFile}` }] }
      };
      fs.writeFileSync(workerTranscript, `${JSON.stringify(moved)}\n${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `waiting on ${backgroundId}` }] } })}\n`);
      const stopPayload = {
        hook_event_name: "SubagentStop",
        session_id: "session-1",
        cwd: box.cwd,
        transcript_path: box.transcript,
        agent_transcript_path: workerTranscript,
        agent_id: agentId,
        agent_type: agentType,
        stop_hook_active: false,
        last_assistant_message: `waiting on ${backgroundId}`
      };
      const waiting = run(box, stopPayload);
      assert.strictEqual(waiting.status, 0, waiting.stderr);
      assert.strictEqual(waiting.stdout, "");
      const paused = record(box);
      assert.strictEqual(paused.transportStatus, "running");
      assert.strictEqual(paused.awaitingBackgroundCommand, backgroundId);
      assert.strictEqual(paused.inFlightSince, undefined);
      assert.ok(Date.parse(paused.lastLivenessAt) > Date.parse(before));
      assert.strictEqual(paused.retryCount, 0);
      assert.strictEqual(paused.relayFooterMissing, undefined);
      assert.strictEqual(paused.failureKind, null);
      assert.strictEqual(paused.finishedAt, null);
      assert.strictEqual(paused.collectedAt, null);
      assert.strictEqual(paused.outputFile, null);
      const between = stop(box);
      assert.strictEqual(between.status, 0, between.stderr);
      assert.strictEqual(JSON.parse(between.stdout).decision, undefined);
      assert.match(JSON.parse(between.stdout).systemMessage, /still in flight/);

      fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>${agentId}</task-id>\n<status>completed</status>\n<summary>Agent "X" is waiting on its own background work</summary>\n</task-notification>` } })}\n`);
      const parentStop = {
        hook_event_name: "Stop",
        session_id: "session-1",
        cwd: box.cwd,
        transcript_path: box.transcript,
        stop_hook_active: false,
        background_tasks: [{ id: agentId, type: "subagent", status: "completed", agent_type: agentType }]
      };
      const interim = run(box, parentStop);
      assert.strictEqual(interim.status, 0, interim.stderr);
      assert.strictEqual(interim.stdout, "");
      assert.strictEqual(readWorkerSessionState("session-1", envFor(box)).taskNotificationScanOffset, fs.statSync(box.transcript).size);
      assert.strictEqual(record(box).transportStatus, "pending_async");
      assert.strictEqual(record(box).awaitingBackgroundCommand, backgroundId);
      assert.strictEqual(record(box).awaitingVerdict, false);
      assert.strictEqual(record(box).collectedAt, null);
      assert.strictEqual(record(box).failureKind, null);
      assert.strictEqual(record(box).retryCount, 0);
      assert.strictEqual(record(box).relayFooterMissing, undefined);

      const finalMessage = collector
        ? `collected result\ncollector: state=done semantic=unverified engine=grok job=${peerJobId} elapsed=181s`
        : completionContract === "transport"
          ? `companion output\njob: ${peerJobId}\nstate: ${status === "completed" ? "done" : "error"}`
          : `summary\ndelivery: complete\n${completionContract === "coverage" ? "coverage: complete" : "verification: passed"}`;
      fs.writeFileSync(outputFile, `${finalMessage}\n[exited with code ${status === "completed" ? 0 : 1}]\n`);
      const notification = { type: "user", isMeta: true, origin: { kind: "task-notification" }, message: { content: `<task-notification>\n<task-id>${backgroundId}</task-id>\n<status>${status}</status>\n<output-file>${outputFile}</output-file>\n</task-notification>` } };
      fs.appendFileSync(workerTranscript, `${JSON.stringify(notification)}\n${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "read-output", name: "Read", input: { file_path: outputFile } }] } })}\n${JSON.stringify({ type: "user", toolUseResult: { content: finalMessage }, message: { content: [{ type: "tool_result", tool_use_id: "read-output", content: finalMessage }] } })}\n${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: finalMessage }] } })}\n`);
      const resumed = run(box, { ...stopPayload, hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: outputFile }, tool_response: { content: finalMessage } });
      assert.strictEqual(resumed.status, 0, resumed.stderr);
      const delivered = run(box, { ...stopPayload, last_assistant_message: finalMessage });
      assert.strictEqual(delivered.status, 0, delivered.stderr);
      assert.strictEqual(delivered.stdout, "");
      assert.strictEqual(record(box).awaitingBackgroundCommand, undefined);
      assert.strictEqual(record(box).retryCount, 0);

      fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>${agentId}</task-id>\n<status>completed</status>\n<summary>Agent "X" completed</summary>\n</task-notification>` } })}\n`);
      const finished = run(box, { ...parentStop, background_tasks: [] });
      assert.strictEqual(finished.status, 0, finished.stderr);
      const completed = record(box);
      assert.strictEqual(completed.transportStatus, "done");
      assert.strictEqual(completed.failureKind, null);
      assert.strictEqual(completed.retryCount, 0);
      assert.strictEqual(completed.awaitingBackgroundCommand, undefined);
      assert.strictEqual(completed.relayFooterMissing, undefined);
      assert.ok(completed.collectedAt);
      assert.strictEqual(fs.readFileSync(completed.outputFile, "utf8").trimEnd(), finalMessage);
    }
  });
}

test("a readable transcript without a pending command retries waiting on confirmation", (t) => {
  const box = sandbox(t);
  const agentId = "waiting-confirmation";
  const agentType = "codex:codex-rescue";
  const workerTranscript = path.join(box.root, `agent-${agentId}.jsonl`);
  const message = "waiting on confirmation";
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", requestId: "confirmation-turn", message: { content: [{ type: "text", text: message }] } })}\n`);
  const worker = createWorkerRecord({ taskId: "fusion-wait-confirmation", sessionId: "session-1", agentType, workspaceRoot: box.cwd, completionContract: "transport", limits: workerLimits(agentType, {}) }, envFor(box));
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId, transportStatus: "running" }));
  const stopped = run(box, { hook_event_name: "SubagentStop", session_id: "session-1", cwd: box.cwd, agent_transcript_path: workerTranscript, agent_id: agentId, agent_type: agentType, last_assistant_message: message });
  assert.strictEqual(stopped.status, 0, stopped.stderr);
  assert.strictEqual(JSON.parse(stopped.stdout).decision, "block");
  assert.match(JSON.parse(stopped.stdout).reason, /transport relay is incomplete/);
  assert.strictEqual(record(box).retryCount, 1);
  assert.strictEqual(record(box).awaitingBackgroundCommand, undefined);
});

test("the wrapper's waiting line keeps it in flight when its transcript is unreadable", (t) => {
  const box = sandbox(t);
  const agentType = "codex:codex-rescue";
  const agentId = "agent-no-transcript";
  const worker = createWorkerRecord({
    taskId: `fusion-${"d".repeat(24)}`,
    sessionId: "session-1",
    agentType,
    workspaceRoot: box.cwd,
    parentTranscriptPath: box.transcript,
    parentTranscriptBytesAtDispatch: 0,
    completionContract: "transport",
    limits: workerLimits(agentType, {})
  }, envFor(box));
  const before = new Date(Date.now() - 10_000).toISOString();
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId, backgroundTaskId: agentId, runtimeAsync: true, transportStatus: "running", startedAt: before, lastLivenessAt: before, inFlightSince: before }));
  const stopped = run(box, { hook_event_name: "SubagentStop", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, agent_transcript_path: path.join(box.root, `agent-${agentId}.jsonl`), agent_id: agentId, agent_type: agentType, stop_hook_active: false, last_assistant_message: "waiting on bmissing" });
  assert.strictEqual(stopped.status, 0, stopped.stderr);
  assert.strictEqual(stopped.stdout, "");
  assert.strictEqual(record(box).awaitingBackgroundCommand, "bmissing");
  assert.strictEqual(record(box).retryCount, 0);
  assert.strictEqual(record(box).relayFooterMissing, undefined);
});

test("a TaskStop waiting wrapper reopened by SendMessage reaches its delivery retry", (t) => {
  const box = sandbox(t);
  const agentId = "stopped-waiting-peer";
  const agentType = "codex:codex-rescue";
  const workerTranscript = path.join(box.root, `agent-${agentId}.jsonl`);
  const worker = createWorkerRecord({ taskId: "fusion-stopped-waiting-peer", sessionId: "session-1", agentType, workspaceRoot: box.cwd, completionContract: "transport", limits: workerLimits(agentType, {}) }, envFor(box));
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId, backgroundTaskId: agentId, runtimeAsync: true, transportStatus: "running" }));
  const workerEvent = { session_id: "session-1", cwd: box.cwd, agent_transcript_path: workerTranscript, agent_id: agentId, agent_type: agentType };
  const waiting = run(box, { ...workerEvent, hook_event_name: "SubagentStop", last_assistant_message: "waiting on stopped-command" });
  assert.strictEqual(waiting.status, 0, waiting.stderr);
  assert.strictEqual(waiting.stdout, "");
  assert.strictEqual(record(box).awaitingBackgroundCommand, "stopped-command");
  const cancelled = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "TaskStop", tool_input: { task_id: agentId }, tool_response: { status: "stopped" } });
  assert.strictEqual(cancelled.status, 0, cancelled.stderr);
  assert.strictEqual(record(box).transportStatus, "cancelled");
  assert.strictEqual(record(box).awaitingBackgroundCommand, undefined);
  const send = { session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: agentId, message: "continue the relay" } };
  assert.strictEqual(run(box, { ...send, hook_event_name: "PreToolUse" }).status, 0);
  const resumed = run(box, { ...send, hook_event_name: "PostToolUse", tool_response: { resumedAgentId: agentId } });
  assert.strictEqual(resumed.status, 0, resumed.stderr);
  assert.strictEqual(record(box).transportStatus, "running");
  assert.strictEqual(record(box).awaitingBackgroundCommand, undefined);
  const retry = run(box, { ...workerEvent, hook_event_name: "SubagentStop", last_assistant_message: "report is incomplete" });
  assert.strictEqual(retry.status, 0, retry.stderr);
  assert.strictEqual(JSON.parse(retry.stdout).decision, "block");
  assert.match(JSON.parse(retry.stdout).reason, /transport relay is incomplete/);
  assert.strictEqual(record(box).retryCount, 1);
});

test("reopened, reaped, and API-dead workers clear persisted background waits", (t) => {
  const box = sandbox(t);
  const worker = createWorkerRecord({ taskId: "fusion-stale-background-wait", sessionId: "session-1", agentType: "codex:codex-rescue", workspaceRoot: box.cwd }, envFor(box));
  const now = new Date().toISOString();
  const waiting = { ...worker, awaitingBackgroundCommand: "stale-command" };
  for (const transportStatus of ["done", "failed", "cancelled", "incomplete"]) {
    const reopened = reopenWorkerContinuation({ ...waiting, transportStatus }, now);
    assert.strictEqual(reopened.transportStatus, "running");
    assert.strictEqual(reopened.awaitingBackgroundCommand, undefined);
  }
  const reaped = settleReapedWorker(waiting, now, envFor(box));
  assert.strictEqual(reaped.failureKind, "task_reaped");
  assert.strictEqual(reaped.awaitingBackgroundCommand, undefined);
  const dead = settleWrapperApiDeath(waiting, "terminated early due to an API error", now, envFor(box));
  assert.strictEqual(dead.transportStatus, "failed");
  assert.strictEqual(dead.acceptance, "rejected");
  assert.strictEqual(dead.awaitingBackgroundCommand, undefined);
});

test("an interim notification before SubagentStop keeps the waiting wrapper active", (t) => {
  const box = sandbox(t);
  const agentId = "slow-stop-peer";
  const agentType = "codex:codex-rescue";
  const backgroundId = "slow-stop-command";
  const workerTranscript = path.join(box.root, `agent-${agentId}.jsonl`);
  const waitingLine = `waiting on ${backgroundId}`;
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "user", toolUseResult: { backgroundTaskId: backgroundId, timedOutAfterMs: 180000 } })}\n${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: waitingLine }] } })}\n`);
  const worker = createWorkerRecord({ taskId: "fusion-slow-subagent-stop", sessionId: "session-1", agentType, workspaceRoot: box.cwd, parentTranscriptPath: box.transcript, completionContract: "transport", limits: workerLimits(agentType, {}) }, envFor(box));
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId, backgroundTaskId: agentId, runtimeAsync: true, transportStatus: "running", transcriptPath: workerTranscript }));
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification><task-id>${agentId}</task-id><status>completed</status><summary>Agent "X" is waiting on its own background work</summary></task-notification>` } })}\n`);
  const parent = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: { to: "untracked-peer", message: "status" } });
  assert.strictEqual(parent.status, 0, parent.stderr);
  const interim = record(box);
  assert.strictEqual(interim.transportStatus, "running");
  assert.strictEqual(interim.awaitingBackgroundCommand, undefined);
  assert.strictEqual(interim.outputFile, null);
  assert.strictEqual(interim.collectedAt, null);
  assert.strictEqual(interim.failureKind, null);
  assert.strictEqual(readWorkerSessionState("session-1", envFor(box)).taskNotificationScanOffset, fs.statSync(box.transcript).size);
  const stopped = run(box, { hook_event_name: "SubagentStop", session_id: "session-1", cwd: box.cwd, agent_transcript_path: workerTranscript, agent_id: agentId, agent_type: agentType, last_assistant_message: waitingLine });
  assert.strictEqual(stopped.status, 0, stopped.stderr);
  assert.strictEqual(stopped.stdout, "");
  assert.strictEqual(record(box).awaitingBackgroundCommand, backgroundId);
  assert.strictEqual(record(box).retryCount, 0);
  assert.strictEqual(record(box).collectedAt, null);
});

test("a relayed peer report settles while the wrapper still has a background child", (t) => {
  const box = sandbox(t);
  const agentType = "codex:codex-rescue";
  const agentId = "agent-live-child";
  const backgroundId = "bwaitchild";
  const peerJobId = "a".repeat(32);
  const workerTranscript = path.join(box.root, `agent-${agentId}.jsonl`);
  const worker = createWorkerRecord({
    taskId: `fusion-${"c".repeat(24)}`,
    sessionId: "session-1",
    agentType,
    workspaceRoot: box.cwd,
    parentTranscriptPath: box.transcript,
    parentTranscriptBytesAtDispatch: 0,
    completionContract: "transport",
    limits: workerLimits(agentType, {})
  }, envFor(box));
  const before = new Date(Date.now() - 10_000).toISOString();
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId, backgroundTaskId: agentId, runtimeAsync: true, transportStatus: "running", startedAt: before, lastLivenessAt: before, inFlightSince: before }));
  const report = `companion output\njob: ${peerJobId}\nstate: done`;
  const moved = { type: "user", toolUseResult: { backgroundTaskId: backgroundId, timedOutAfterMs: 180000, subagentCapApplied: true }, message: { content: [{ type: "tool_result", tool_use_id: "bash-wait", content: `Command was moved to the background (ID: ${backgroundId}) after running for 180s.` }] } };
  fs.writeFileSync(workerTranscript, `${JSON.stringify(moved)}\n${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: report }] } })}\n`);
  const stopped = run(box, { hook_event_name: "SubagentStop", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, agent_transcript_path: workerTranscript, agent_id: agentId, agent_type: agentType, stop_hook_active: false, last_assistant_message: report });
  assert.strictEqual(stopped.status, 0, stopped.stderr);
  assert.strictEqual(record(box).transportStatus, "ready_uncollected");
  assert.strictEqual(record(box).awaitingBackgroundCommand, undefined);
  assert.strictEqual(record(box).failureKind, null);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>${agentId}</task-id>\n<status>completed</status>\n<summary>Agent "X" is waiting on its own background work</summary>\n</task-notification>` } })}\n`);
  const parent = run(box, { hook_event_name: "Stop", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, stop_hook_active: false, background_tasks: [] });
  assert.strictEqual(parent.status, 0, parent.stderr);
  const settled = record(box);
  assert.strictEqual(settled.transportStatus, "done");
  assert.strictEqual(settled.peerJobId, peerJobId);
  assert.strictEqual(fs.readFileSync(settled.outputFile, "utf8").trimEnd(), report);
});

test("only harness-moved background results establish a pending wait", (t) => {
  const box = sandbox(t);
  const transcript = path.join(box.root, "background-origins.jsonl");
  for (const result of [
    { timedOutAfterMs: 180000 },
    { timedOutAfterMs: 0 },
    { backgroundedToDeliverMessage: true },
    { backgroundedByTurnAbort: true },
    { backgroundedByUser: true }
  ]) {
    fs.writeFileSync(transcript, `${JSON.stringify({ type: "user", toolUseResult: { backgroundTaskId: "moved-command", ...result } })}\n`);
    assert.strictEqual(pendingBackgroundCommandFromTranscript(transcript), "moved-command", JSON.stringify(result));
  }
  for (const result of [
    {},
    { timedOutAfterMs: null },
    { backgroundedToDeliverMessage: false, backgroundedByTurnAbort: false, backgroundedByUser: false },
    { backgroundedToDeliverMessage: "true", backgroundedByTurnAbort: 1, backgroundedByUser: "true" }
  ]) {
    fs.writeFileSync(transcript, `${JSON.stringify({ type: "user", toolUseResult: { backgroundTaskId: "explicit-command", ...result } })}\n`);
    assert.strictEqual(pendingBackgroundCommandFromTranscript(transcript), null, JSON.stringify(result));
  }
});

test("an explicit background Bash gets the normal delivery retry", (t) => {
  for (const agentType of ["codex:codex-rescue", "fusion:claude-worker"]) {
    const box = sandbox(t);
    const agentId = "explicit-background";
    const workerTranscript = path.join(box.root, `agent-${agentId}.jsonl`);
    const waitingLine = "waiting on explicit-command";
    const entries = [
      { type: "assistant", requestId: "explicit-launch", message: { content: [{ type: "tool_use", id: "explicit-bash", name: "Bash", input: { command: "work", run_in_background: true } }] } },
      { type: "user", toolUseResult: { backgroundTaskId: "explicit-command", backgroundedToDeliverMessage: false, backgroundedByTurnAbort: false, backgroundedByUser: false }, message: { content: [{ type: "tool_result", tool_use_id: "explicit-bash", content: "Command running in background with ID: explicit-command" }] } },
      { type: "assistant", requestId: "explicit-wait", message: { content: [{ type: "text", text: waitingLine }] } }
    ];
    fs.writeFileSync(workerTranscript, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    const worker = createWorkerRecord({ taskId: "fusion-explicit-background", sessionId: "session-1", agentType, workspaceRoot: box.cwd, completionContract: agentType.startsWith("fusion:") ? "verification" : "transport", limits: workerLimits(agentType, {}) }, envFor(box));
    updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId, transportStatus: "running" }));
    const stopped = run(box, { hook_event_name: "SubagentStop", session_id: "session-1", cwd: box.cwd, agent_transcript_path: workerTranscript, agent_id: agentId, agent_type: agentType, last_assistant_message: waitingLine });
    assert.strictEqual(stopped.status, 0, stopped.stderr);
    assert.strictEqual(JSON.parse(stopped.stdout).decision, "block");
    assert.match(JSON.parse(stopped.stdout).reason, /This is the only retry/);
    assert.strictEqual(record(box).retryCount, 1);
    assert.strictEqual(record(box).awaitingBackgroundCommand, undefined);
    assert.strictEqual(record(box).finishedAt, null);
  }
});

test("background Bash waits follow the latest launch and require a later matching notification", (t) => {
  const box = sandbox(t);
  const transcript = path.join(box.root, "background-sequence.jsonl");
  const launched = (id) => JSON.stringify({ type: "user", toolUseResult: { backgroundTaskId: id, timedOutAfterMs: 180000 } });
  const notified = (id, status = "completed") => JSON.stringify({ type: "user", isMeta: true, origin: { kind: "task-notification" }, message: { content: [{ type: "text", text: `<task-notification><task-id>${id}</task-id><status>${status}</status></task-notification>` }] } });
  fs.writeFileSync(transcript, [launched("first"), notified("first"), notified("latest"), launched("latest"), "malformed json", notified("unrelated"), JSON.stringify({ type: "assistant", message: { content: "<task-notification><task-id>latest</task-id><status>completed</status></task-notification>" } }), ""].join("\n"));
  assert.strictEqual(pendingBackgroundCommandFromTranscript(transcript), "latest");
  for (const status of ["completed", "failed"]) {
    fs.appendFileSync(transcript, `${notified("latest", status)}\n`);
    assert.strictEqual(pendingBackgroundCommandFromTranscript(transcript, "latest"), null);
    fs.appendFileSync(transcript, `${launched("latest")}\n`);
    assert.strictEqual(pendingBackgroundCommandFromTranscript(transcript), "latest");
  }
});

test("background Bash waits survive bounded tail truncation and clear on notification", (t) => {
  const box = sandbox(t);
  const transcript = path.join(box.root, "background-tail.jsonl");
  const launch = JSON.stringify({ type: "user", toolUseResult: { backgroundTaskId: "tail-command", timedOutAfterMs: 180000 } });
  fs.writeFileSync(transcript, `${"x".repeat(400 * 1024)}\n${launch}\n`);
  assert.strictEqual(pendingBackgroundCommandFromTranscript(transcript), "tail-command");
  fs.appendFileSync(transcript, `${JSON.stringify({ type: "progress", content: "x".repeat(400 * 1024) })}\n`);
  assert.strictEqual(pendingBackgroundCommandFromTranscript(transcript, "tail-command"), "tail-command");
  fs.appendFileSync(transcript, `${JSON.stringify({ type: "user", isMeta: true, origin: { kind: "task-notification" }, message: { content: "<task-notification><task-id>tail-command</task-id><status>completed</status></task-notification>" } })}\n`);
  assert.strictEqual(pendingBackgroundCommandFromTranscript(transcript, "tail-command"), null);
  assert.strictEqual(pendingBackgroundCommandFromTranscript(path.join(box.root, "missing.jsonl"), "tail-command"), "tail-command");
});

test("background Bash waits still expire under wall clock and stall budgets", (t) => {
  for (const agentType of ["codex:codex-rescue", "fusion:claude-worker", "fusion:job-collector"]) {
    for (const failureKind of ["timeout", "stall"]) {
      const box = sandbox(t);
      const agentId = "background-budget";
      const workerTranscript = path.join(box.root, `agent-${agentId}.jsonl`);
      fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "user", toolUseResult: { backgroundTaskId: "never-returns", timedOutAfterMs: 180000 } })}\n`);
      const worker = createWorkerRecord({ taskId: `fusion-${"c".repeat(24)}`, sessionId: "session-1", agentType, workspaceRoot: box.cwd, limits: workerLimits(agentType, {}) }, envFor(box));
      updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId, backgroundTaskId: agentId, transportStatus: "running", inFlightSince: new Date().toISOString() }));
      const payload = { hook_event_name: "SubagentStop", session_id: "session-1", cwd: box.cwd, agent_id: agentId, agent_type: agentType, agent_transcript_path: workerTranscript, last_assistant_message: "waiting on never-returns" };
      assert.strictEqual(run(box, payload).stdout, "");
      assert.strictEqual(record(box).awaitingBackgroundCommand, "never-returns");
      const expired = new Date(Date.now() - 120_000).toISOString();
      updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, ...(failureKind === "timeout" ? { startedAt: expired } : { lastLivenessAt: expired }), limits: { ...current.limits, [failureKind === "timeout" ? "wallClockMs" : "stallMs"]: 60_000 } }));
      const stopped = run(box, { hook_event_name: "Stop", session_id: "session-1", cwd: box.cwd, stop_hook_active: false, background_tasks: [{ id: agentId, type: "subagent", status: "completed", agent_type: agentType }] });
      assert.strictEqual(stopped.status, 0, stopped.stderr);
      assert.strictEqual(JSON.parse(stopped.stdout).decision, "block");
      assert.match(JSON.parse(stopped.stdout).reason, /TaskStop/);
      assert.strictEqual(record(box).transportStatus, "cancel_requested");
      assert.strictEqual(record(box).failureKind, failureKind);
      const terminal = run(box, { ...payload, stop_hook_active: true });
      assert.strictEqual(terminal.status, 0, terminal.stderr);
      assert.strictEqual(terminal.stdout, "");
      assert.strictEqual(record(box).transportStatus, "failed");
      assert.strictEqual(record(box).failureKind, failureKind);
      assert.strictEqual(record(box).retryCount, 0);
      assert.strictEqual(record(box).awaitingBackgroundCommand, undefined);
    }
  }
});

test("SubagentStop clears stale budget failures after successful completion", (t) => {
  for (const failureKind of ["stall", "timeout", "token_limit", "turn_limit"]) {
    const box = sandbox(t);
    run(box, dispatch(box));
    run(box, {
      hook_event_name: "SubagentStart",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      agent_id: `recovered-${failureKind}`,
      agent_type: "fusion:claude-worker"
    });
    updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, failureKind }));
    run(box, {
      hook_event_name: "SubagentStop",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      agent_id: `recovered-${failureKind}`,
      agent_type: "fusion:claude-worker",
      stop_hook_active: false,
      last_assistant_message: "summary\ndelivery: complete\nverification: passed"
    });
    const completed = record(box);
    assert.strictEqual(completed.transportStatus, "done");
    assert.strictEqual(completed.failureKind, null);
    assert.strictEqual(completed.recoveredFailureKind, failureKind);
  }
});

test("SubagentStop keeps a newly evaluated budget failure instead of recovering a stale one", (t) => {
  const box = sandbox(t);
  const limits = { FUSION_WORKER_WALL_CLOCK_MS: "1", FUSION_WORKER_STALL_MS: "999999" };
  run(box, dispatch(box), limits);
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "fresh-budget-failure",
    agent_type: "fusion:claude-worker"
  }, limits);
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({
    ...current,
    failureKind: "stall",
    startedAt: new Date(Date.now() - 1_000).toISOString()
  }));
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "fresh-budget-failure",
    agent_type: "fusion:claude-worker",
    stop_hook_active: false,
    last_assistant_message: "summary\ndelivery: complete\nverification: passed"
  }, limits);
  const completed = record(box);
  assert.strictEqual(completed.transportStatus, "done");
  assert.strictEqual(completed.failureKind, "timeout");
  assert.strictEqual(completed.collectionMethod, "subagent_stop");
  assert.ok(completed.collectedAt);
  assert.strictEqual(completed.recoveredFailureKind, undefined);
});

test("SubagentStop terminalizes a stalled worker that does not surface with a tool call", (t) => {
  const box = sandbox(t);
  const limits = { FUSION_WORKER_WALL_CLOCK_MS: "999999", FUSION_WORKER_STALL_MS: "60" };
  run(box, dispatch(box), limits);
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "subagent-stop-stall",
    agent_type: "fusion:claude-worker"
  }, limits);
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, lastLivenessAt: new Date(Date.now() - 1_000).toISOString() }));

  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "subagent-stop-stall",
    agent_type: "fusion:claude-worker",
    stop_hook_active: true,
    last_assistant_message: "partial result"
  }, limits);

  const stopped = record(box);
  assert.strictEqual(stopped.transportStatus, "failed");
  assert.strictEqual(stopped.failureKind, "stall");
  assert.strictEqual(stopped.collectionMethod, "subagent_stop");
});

test("SubagentStop retains failed and incomplete workers on their existing collection path", (t) => {
  const failed = sandbox(t);
  const limits = { FUSION_WORKER_WALL_CLOCK_MS: "1", FUSION_WORKER_STALL_MS: "999999" };
  run(failed, dispatch(failed), limits);
  run(failed, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: failed.cwd,
    transcript_path: failed.transcript,
    agent_id: "failed-terminal",
    agent_type: "fusion:claude-worker"
  }, limits);
  updateWorkerRecord(record(failed).taskId, envFor(failed), (current) => ({ ...current, startedAt: new Date(Date.now() - 1_000).toISOString() }));
  run(failed, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: failed.cwd,
    transcript_path: failed.transcript,
    agent_id: "failed-terminal",
    agent_type: "fusion:claude-worker",
    stop_hook_active: true,
    last_assistant_message: "partial result"
  }, limits);
  assert.strictEqual(record(failed).transportStatus, "failed");
  assert.strictEqual(record(failed).failureKind, "timeout");
  assert.strictEqual(record(failed).collectionMethod, "subagent_stop");
  assert.ok(record(failed).collectedAt);

  const incomplete = sandbox(t);
  run(incomplete, dispatch(incomplete));
  run(incomplete, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: incomplete.cwd,
    transcript_path: incomplete.transcript,
    agent_id: "incomplete-terminal",
    agent_type: "fusion:claude-worker"
  });
  run(incomplete, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: incomplete.cwd,
    transcript_path: incomplete.transcript,
    agent_id: "incomplete-terminal",
    agent_type: "fusion:claude-worker",
    stop_hook_active: true,
    last_assistant_message: "partial result"
  });
  assert.strictEqual(record(incomplete).transportStatus, "incomplete");
  assert.strictEqual(record(incomplete).failureKind, "delivery");
  assert.strictEqual(record(incomplete).collectionMethod, "subagent_stop");
  assert.ok(record(incomplete).collectedAt);
});

test("a TaskStop no-task error marks a matching unexpected async peer wrapper as reaped", (t) => {
  const box = sandbox(t);
  const peerDispatch = dispatch(box, { subagent_type: "grok:grok-rescue", prompt: "bounded peer brief" });
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "peer-reaped-stop" }
  });

  run(box, {
    hook_event_name: "PostToolUseFailure",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "TaskStop",
    tool_input: { task_id: "peer-reaped-stop" },
    error: "No task found with ID: peer-reaped-stop"
  });

  const reaped = record(box);
  assert.strictEqual(reaped.transportStatus, "failed");
  assert.strictEqual(reaped.failureKind, "task_reaped");
  assert.strictEqual(reaped.collectionMethod, "task_reaped");
  assert.ok(reaped.finishedAt);
  assert.ok(reaped.collectedAt);
});

test("Stop emits one reaped notice when the harness no longer tracks a cancel-requested worker", (t) => {
  const box = sandbox(t);
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "reaped-cancellation" }
  });
  const taskId = record(box).taskId;
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, transportStatus: "cancel_requested", failureKind: "timeout" }));

  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: []
  });

  const output = JSON.parse(stopped.stdout);
  assert.strictEqual(output.decision, undefined);
  assert.match(output.hookSpecificOutput.additionalContext, new RegExp(`Fusion task IDs ${taskId} were settled as task_reaped because the harness no longer tracks their runtime tasks`));
  assert.doesNotMatch(stopped.stdout, /Call TaskStop/);
  const settled = record(box);
  assert.strictEqual(settled.transportStatus, "failed");
  assert.strictEqual(settled.failureKind, "task_reaped");
  assert.strictEqual(settled.collectionMethod, "task_reaped");
  assert.ok(settled.finishedAt);
  assert.ok(settled.collectedAt);
});

test("Stop emits one TaskStop demand while the harness tracks a cancel-requested worker", (t) => {
  const box = sandbox(t);
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "live-cancellation" }
  });
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, transportStatus: "cancel_requested", failureKind: "timeout" }));

  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    background_tasks: [{ id: "live-cancellation", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
  });

  assert.deepStrictEqual(JSON.parse(stopped.stdout), {
    decision: "block",
    reason: tagMessage("worker-lifecycle.over-budget-stop-block", "Call TaskStop for over-budget task live-cancellation and report the cancellation before finishing. TaskStop is a deferred tool; load it with ToolSearch (select:TaskStop) first if it is not available.")
  });
  assert.strictEqual(record(box).transportStatus, "cancel_requested");
});

test("Stop emits one combined TaskStop demand and reaped notice for mixed cancellations", (t) => {
  const box = sandbox(t);
  const absent = createWorkerRecord({
    taskId: `fusion-${"c".repeat(24)}`,
    sessionId: "session-1",
    agentType: "fusion:claude-worker",
    workspaceRoot: box.cwd
  }, envFor(box));
  const live = createWorkerRecord({
    taskId: `fusion-${"d".repeat(24)}`,
    sessionId: "session-1",
    agentType: "fusion:claude-worker",
    workspaceRoot: box.cwd
  }, envFor(box));
  updateWorkerRecord(absent.taskId, envFor(box), (current) => ({ ...current, agentId: "absent-cancellation", backgroundTaskId: "absent-cancellation", transportStatus: "cancel_requested", failureKind: "timeout" }));
  updateWorkerRecord(live.taskId, envFor(box), (current) => ({ ...current, agentId: "live-cancellation", backgroundTaskId: "live-cancellation", transportStatus: "cancel_requested", failureKind: "timeout" }));

  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: [{ id: "live-cancellation", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
  });

  const output = JSON.parse(stopped.stdout);
  assert.deepStrictEqual(output, {
    decision: "block",
    reason: tagMessage("worker-lifecycle.over-budget-stop-block", `Call TaskStop for over-budget task live-cancellation and report the cancellation before finishing. Fusion task IDs ${absent.taskId} were settled as task_reaped because the harness no longer tracks their runtime tasks. TaskStop is a deferred tool; load it with ToolSearch (select:TaskStop) first if it is not available.`)
  });
  const records = readWorkerRecords(envFor(box));
  const settled = records.find((candidate) => candidate.taskId === absent.taskId);
  const pending = records.find((candidate) => candidate.taskId === live.taskId);
  assert.strictEqual(settled.transportStatus, "failed");
  assert.strictEqual(settled.failureKind, "task_reaped");
  assert.strictEqual(pending.transportStatus, "cancel_requested");
});

test("Stop emits one reaped notice while applying a queued rejected verdict", (t) => {
  const box = sandbox(t);
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "reaped-rejected" }
  });
  const worker = updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, transportStatus: "cancel_requested", failureKind: "timeout" }));
  const queued = recordWorkerAcceptance({ taskId: worker.taskId, acceptance: "rejected", env: envFor(box), source: "main-loop", reason: "Runtime result was not delivered." });
  assert.strictEqual(queued.queued, true);

  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: []
  });

  const output = JSON.parse(stopped.stdout);
  assert.strictEqual(output.decision, undefined);
  assert.match(output.hookSpecificOutput.additionalContext, new RegExp(`Fusion task IDs ${worker.taskId} were settled as task_reaped because the harness no longer tracks their runtime tasks`));
  const settled = record(box);
  assert.strictEqual(settled.transportStatus, "failed");
  assert.strictEqual(settled.failureKind, "task_reaped");
  assert.strictEqual(settled.acceptance, "rejected");
  assert.strictEqual(settled.acceptanceReason, "Runtime result was not delivered.");
  assert.ok(settled.acceptanceRecordedAt);
  assert.strictEqual(settled.pendingVerdict, undefined);
});

test("Stop without a runtime task list emits one response and settles after two unobserved cancellation attempts", (t) => {
  const box = sandbox(t);
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "unobserved-cancellation" }
  });
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, transportStatus: "cancel_requested", failureKind: "timeout" }));
  const attempt = {
    hook_event_name: "PreToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "TaskStop",
    tool_input: { task_id: "unobserved-cancellation" }
  };

  run(box, attempt);
  const firstStopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true
  });
  const firstOutput = JSON.parse(firstStopped.stdout);
  assert.strictEqual(firstOutput.decision, "block");
  assert.match(firstOutput.reason, /Call TaskStop for over-budget task unobserved-cancellation/);
  assert.strictEqual(record(box).cancelAttemptCount, 1);
  assert.strictEqual(record(box).transportStatus, "cancel_requested");

  run(box, attempt);
  const secondStopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true
  });
  const secondOutput = JSON.parse(secondStopped.stdout);
  assert.strictEqual(secondOutput.decision, undefined);
  assert.match(secondOutput.hookSpecificOutput.additionalContext, /settled as task_reaped because the harness no longer tracks their runtime tasks/);
  assert.strictEqual(record(box).cancelAttemptCount, 2);
  assert.strictEqual(record(box).transportStatus, "failed");
  assert.strictEqual(record(box).failureKind, "task_reaped");
});

test("PreToolUse TaskStop ignores subagents and stamps only matching active main-session workers", (t) => {
  const box = sandbox(t);
  const active = createWorkerRecord({
    taskId: `fusion-${"a".repeat(24)}`,
    sessionId: "session-1",
    agentType: "fusion:claude-worker",
    workspaceRoot: box.cwd
  }, envFor(box));
  const terminal = createWorkerRecord({
    taskId: `fusion-${"b".repeat(24)}`,
    sessionId: "session-1",
    agentType: "fusion:claude-worker",
    workspaceRoot: box.cwd
  }, envFor(box));
  updateWorkerRecord(active.taskId, envFor(box), (current) => ({ ...current, agentId: "shared-cancellation", backgroundTaskId: "shared-cancellation", transportStatus: "cancel_requested" }));
  const terminalBefore = updateWorkerRecord(terminal.taskId, envFor(box), (current) => ({ ...current, agentId: "shared-cancellation", backgroundTaskId: "shared-cancellation", transportStatus: "done", finishedAt: new Date().toISOString() }));

  const subagentAttempt = run(box, {
    hook_event_name: "PreToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "calling-worker",
    agent_type: "fusion:claude-worker",
    tool_name: "TaskStop",
    tool_input: { task_id: "shared-cancellation" }
  });

  assert.strictEqual(subagentAttempt.stdout, "");
  assert.strictEqual(readWorkerRecords(envFor(box)).find((candidate) => candidate.taskId === active.taskId).cancelAttemptCount, undefined);

  const mainAttempt = run(box, {
    hook_event_name: "PreToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "TaskStop",
    tool_input: { task_id: "shared-cancellation" }
  });

  assert.strictEqual(mainAttempt.stdout, "");
  const records = readWorkerRecords(envFor(box));
  const stamped = records.find((candidate) => candidate.taskId === active.taskId);
  const untouched = records.find((candidate) => candidate.taskId === terminal.taskId);
  assert.strictEqual(stamped.cancelAttemptCount, 1);
  assert.ok(stamped.lastCancelAttemptAt);
  assert.deepStrictEqual(untouched, terminalBefore);
});

test("no-task errors ignore unmatched task ids and terminal worker records", (t) => {
  const box = sandbox(t);
  const peerDispatch = dispatch(box, { subagent_type: "codex:codex-rescue", prompt: "bounded peer brief" });
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "peer-terminal" }
  });

  run(box, {
    hook_event_name: "PostToolUseFailure",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "TaskStop",
    tool_input: { task_id: "unknown-peer" },
    error: "No task found with ID: unknown-peer"
  });
  assert.strictEqual(record(box).transportStatus, "pending_async");
  assert.strictEqual(record(box).failureKind, "unexpected_async");

  const terminal = updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({
    ...current,
    transportStatus: "done",
    finishedAt: "2026-07-19T00:00:00.000Z",
    collectedAt: "2026-07-19T00:00:01.000Z",
    collectionMethod: "task_output"
  }));
  run(box, {
    hook_event_name: "PostToolUseFailure",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "TaskStop",
    tool_input: { task_id: "peer-terminal" },
    error: "No task found with ID: peer-terminal"
  });
  assert.deepStrictEqual(record(box), terminal);
});

test("Stop does not demand collection for a reaped peer wrapper", (t) => {
  const box = sandbox(t);
  const peerDispatch = dispatch(box, { subagent_type: "codex:codex-rescue", prompt: "bounded peer brief" });
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "peer-reaped-stop-gate" }
  });
  run(box, {
    hook_event_name: "PostToolUseFailure",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "TaskStop",
    tool_input: { task_id: "peer-reaped-stop-gate" },
    error: "No task found with ID: peer-reaped-stop-gate"
  });

  const stop = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  const output = JSON.parse(stop.stdout);
  assert.strictEqual(output.decision, undefined);
  assert.doesNotMatch(JSON.stringify(output), /collect the terminal result/);
  assert.match(output.hookSpecificOutput.additionalContext, /Acceptance remains unverified/);
});

test("lifecycle enforcement fails closed when private worker state is unavailable", (t) => {
  const box = sandbox(t);
  fs.writeFileSync(box.state, "not a directory", "utf8");
  const denied = run(box, dispatch(box));
  assert.strictEqual(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.match(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecisionReason, /state is unavailable/);

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  assert.strictEqual(JSON.parse(blocked.stdout).decision, "block");
  assert.match(JSON.parse(blocked.stdout).reason, /state is unavailable/);

  const corruptBox = sandbox(t);
  fs.mkdirSync(path.join(corruptBox.state, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(corruptBox.state, "jobs", "corrupt.json"), "{", "utf8");
  const corrupt = run(corruptBox, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: corruptBox.cwd,
    transcript_path: corruptBox.transcript,
    background_tasks: []
  });
  assert.strictEqual(JSON.parse(corrupt.stdout).decision, "block");
  assert.match(JSON.parse(corrupt.stdout).reason, /state is unavailable/);

  const corruptWorkerTool = run(corruptBox, {
    hook_event_name: "PreToolUse",
    session_id: "session-1",
    cwd: corruptBox.cwd,
    transcript_path: corruptBox.transcript,
    agent_id: "agent-corrupt",
    agent_type: "fusion:claude-worker",
    tool_name: "Read",
    tool_input: { file_path: "src/a.ts" }
  });
  assert.strictEqual(JSON.parse(corruptWorkerTool.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.match(JSON.parse(corruptWorkerTool.stdout).hookSpecificOutput.permissionDecisionReason, /state is unavailable/);
});

test("an armed async worker is collected by SubagentStop and remains verdict gated", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  const task = record(box);
  const transcriptPath = path.join(box.root, "tasks", "agent-a1.output");
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, "", "utf8");
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "a1", outputFile: transcriptPath, resolvedModel: "claude-sonnet-5" }
  });
  const pending = record(box);
  assert.strictEqual(pending.taskId, task.taskId);
  assert.strictEqual(pending.agentId, "a1");
  assert.strictEqual(pending.backgroundTaskId, "a1");
  assert.strictEqual(pending.transportStatus, "pending_async");
  assert.strictEqual(pending.resolvedModel, "claude-sonnet-5");
  assert.strictEqual(pending.transcriptPath, transcriptPath);
  assert.strictEqual(pending.outputFile, null);

  const firstStop = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: "done",
    background_tasks: [{ id: "a1", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
  });
  assert.strictEqual(JSON.parse(firstStop.stdout).decision, undefined);
  assert.strictEqual(record(box).awaitingCollection, true);
  const armedAt = record(box).awaitingCollectionArmedAt;
  assert.ok(armedAt);

  const secondStop = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: "done",
    background_tasks: [{ id: "a1", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
  });
  assert.strictEqual(secondStop.stdout, "");
  assert.strictEqual(record(box).awaitingCollectionArmedAt, armedAt);

  const finalMessage = "completed result\ndelivery: complete\nverification: passed";
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, failureKind: "turn_limit" }));
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_transcript_path: transcriptPath,
    agent_id: "a1",
    agent_type: "fusion:claude-worker",
    stop_hook_active: false,
    last_assistant_message: finalMessage
  });
  const finalTextFile = record(box).outputFile;
  assert.ok(finalTextFile);
  assert.notStrictEqual(finalTextFile, transcriptPath);
  assert.strictEqual(record(box).transportStatus, "done");
  assert.strictEqual(record(box).collectionMethod, "subagent_stop");
  assert.ok(record(box).collectedAt);
  assert.strictEqual(record(box).awaitingCollection, false);
  assert.strictEqual(record(box).awaitingCollectionArmedAt, null);
  assert.strictEqual(record(box).awaitingVerdict, true);

  const terminalStop = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: "done",
    background_tasks: [{ id: "a1", type: "subagent", status: "completed", agent_type: "fusion:claude-worker" }]
  });
  const decision = JSON.parse(terminalStop.stdout);
  assert.strictEqual(decision.decision, undefined);
  assert.match(decision.hookSpecificOutput.additionalContext, /Acceptance remains unverified for 1 collected Fusion worker/);
  assert.doesNotMatch(decision.hookSpecificOutput.additionalContext, /Call Read with file_path=/);
  assert.match(decision.hookSpecificOutput.additionalContext, /unverified/);
  assert.strictEqual(record(box).failureKind, null);
  assert.strictEqual(record(box).recoveredFailureKind, "turn_limit");

  const collectedStop = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  assert.strictEqual(collectedStop.stdout, "");

  recordWorkerAcceptance({ taskId: record(box).taskId, acceptance: "accepted", env: envFor(box), source: "main-loop" });
  const settledStop = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  assert.strictEqual(settledStop.stdout, "");
});

test("a completed async worker is collected at SubagentStop and remains verdict gated", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  const transcriptPath = path.join(box.root, "tasks", "agent-collected.output");
  const finalMessage = "completed result\ndelivery: complete\nverification: passed";
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, `${finalMessage}\n`, "utf8");
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "agent-collected", outputFile: transcriptPath }
  });
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "agent-collected",
    agent_type: "fusion:claude-worker"
  });
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_transcript_path: transcriptPath,
    agent_id: "agent-collected",
    agent_type: "fusion:claude-worker",
    stop_hook_active: false,
    last_assistant_message: finalMessage
  });
  const stopped = record(box);
  const taskId = stopped.taskId;
  const finalTextFile = stopped.outputFile;
  assert.strictEqual(stopped.transportStatus, "done");
  assert.strictEqual(stopped.collectionMethod, "subagent_stop");
  assert.ok(stopped.collectedAt);
  assert.strictEqual(stopped.awaitingVerdict, true);
  assert.strictEqual(stopped.transcriptPath, transcriptPath);
  assert.strictEqual(finalTextFile, path.join(box.state, "jobs", `${stopped.taskId}.final.txt`));
  assert.strictEqual(fs.readFileSync(finalTextFile, "utf8"), finalMessage);
  assert.strictEqual(fs.statSync(finalTextFile).mode & 0o777, 0o600);

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: "done",
    background_tasks: []
  });
  const blockedOutput = JSON.parse(blocked.stdout);
  assert.strictEqual(blockedOutput.decision, undefined);
  assert.match(blockedOutput.hookSpecificOutput.additionalContext, /Acceptance remains unverified for 1 collected Fusion worker/);
  assert.doesNotMatch(blockedOutput.hookSpecificOutput.additionalContext, /Call Read with file_path=/);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    run(box, {
      hook_event_name: "PostToolUse",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      tool_name: "Read",
      tool_input: { file_path: finalTextFile },
      tool_response: { content: "completed" }
    });
    assert.strictEqual(record(box).transportStatus, "done");
    assert.strictEqual(record(box).collectionMethod, "subagent_stop");
  }

  recordWorkerAcceptance({ taskId, acceptance: "accepted", env: envFor(box), source: "main-loop" });
  const allowed = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: "done",
    background_tasks: []
  });
  assert.strictEqual(allowed.stdout, "");
});

test("SubagentStop bounds an oversized final-text artifact to a 72KB payload with a truncation marker", async (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "oversized-final",
    agent_type: "fusion:claude-worker"
  });
  const finalMessage = `${"h".repeat(65_536)}${"m".repeat(200_000)}${"t".repeat(130_000)}\ndelivery: complete\nverification: passed`;
  const stopped = await runWithClosedStdin(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "oversized-final",
    agent_type: "fusion:claude-worker",
    stop_hook_active: false,
    last_assistant_message: finalMessage
  });
  assert.strictEqual(stopped.status, 0, stopped.stderr || `hook exited on ${stopped.signal}`);

  const artifact = fs.readFileSync(record(box).outputFile);
  const source = Buffer.from(finalMessage, "utf8");
  const omitted = source.length - 24_576 - 49_152;
  const marker = Buffer.from(`\n[fusion: truncated ${omitted} bytes]\n`, "utf8");
  assert.deepStrictEqual(artifact, Buffer.concat([source.subarray(0, 24_576), marker, source.subarray(source.length - 49_152)]));
  assert.strictEqual(artifact.length, 72 * 1024 + marker.length);
});

test("SubagentStop finalizes the record when the final-text artifact write fails", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "artifact-write-failure",
    agent_type: "fusion:claude-worker"
  });
  const taskId = record(box).taskId;
  fs.mkdirSync(path.join(box.state, "jobs", `${taskId}.final.txt`), { recursive: true });

  const stopped = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "artifact-write-failure",
    agent_type: "fusion:claude-worker",
    stop_hook_active: false,
    last_assistant_message: "summary\ndelivery: complete\nverification: passed"
  });
  assert.strictEqual(stopped.status, 0, stopped.stderr);
  assert.strictEqual(stopped.stdout, "");
  const parent = { hook_event_name: "Stop", session_id: "session-1", cwd: box.cwd, stop_hook_active: true };
  assert.match(JSON.parse(run(box, parent).stdout).hookSpecificOutput.additionalContext, WAVE_REVIEW_ADVISORY);
  assert.doesNotMatch(run(box, parent).stdout, /Wave settled/);

  const completed = record(box);
  assert.strictEqual(completed.transportStatus, "done");
  assert.strictEqual(completed.failureKind, null);
  assert.strictEqual(completed.outputFile, null);
  assert.ok(completed.collectedAt);
});

test("foreground structured usage is canonical and transport completion remains unverified", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: {
      status: "completed",
      agentId: "fg1",
      resolvedModel: "claude-sonnet-5",
      totalTokens: 116,
      totalDurationMs: 1200,
      totalToolUseCount: 3,
      usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 80, output_tokens: 6 }
    }
  });
  const completed = record(box);
  assert.strictEqual(completed.transportStatus, "done");
  assert.strictEqual(completed.acceptance, "unverified");
  assert.strictEqual(completed.usageSource, "tool-response");
  assert.deepStrictEqual(completed.usage, {
    inputTokens: 10,
    cacheCreationInputTokens: 20,
    cacheReadInputTokens: 80,
    outputTokens: 6,
    totalTokens: 116,
    uncachedTokens: 36
  });
  assert.strictEqual(completed.toolCalls, 3);
});

test("terminal workers emit one repository-scoped token observation", (t) => {
  const box = sandbox(t);
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  const completion = {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: {
      status: "completed",
      agentId: "observed-worker",
      totalTokens: 116,
      usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 80, output_tokens: 6 }
    }
  };
  run(box, completion);

  const completed = record(box);
  const repositoryKey = fusionRepositoryKey(box.cwd);
  const sidecar = path.join(envFor(box).FUSION_DATA_DIR, "observations", repositoryKey, "token-usage.jsonl");
  const observations = fs.readFileSync(sidecar, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.strictEqual(observations.length, 1);
  const [observation] = observations;
  assert.deepStrictEqual({ ...observation, observedAt: "timestamp" }, {
    schemaVersion: 1,
    jobId: completed.taskId,
    engine: "claude",
    workspaceRoot: box.cwd,
    repositoryKey,
    availability: "available",
    tokenUsage: {
      inputTokens: 10,
      cachedInputTokens: 80,
      outputTokens: 6,
      reasoningOutputTokens: null,
      totalTokens: 116
    },
    reason: null,
    threadId: null,
    turnId: null,
    source: "worker-record",
    observedAt: "timestamp"
  });
  assert.ok(Number.isFinite(Date.parse(observation.observedAt)));

  run(box, completion);
  assert.strictEqual(fs.readFileSync(sidecar, "utf8").trim().split("\n").length, 1);
});

test("Stop advises on collected unverified workers without blocking and stays quiet after acceptance", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: { status: "completed", agentId: "advisory-1" }
  });
  const completed = record(box);
  assert.ok(completed.collectedAt);
  assert.strictEqual(completed.collectionMethod, "agent_result");
  assert.strictEqual(completed.awaitingVerdict, true);
  assert.ok(completed.awaitingVerdictArmedAt);

  const advisory = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  const output = JSON.parse(advisory.stdout);
  assert.strictEqual(output.decision, undefined);
  assert.match(output.hookSpecificOutput.additionalContext, /Acceptance remains unverified for 1 collected Fusion worker/);
  assert.ok(output.hookSpecificOutput.additionalContext.includes(`node "${statsScript}" --record ${completed.taskId}=accepted|rejected|unverified`));
  assert.ok(fs.existsSync(statsScript));
  assert.ok(path.isAbsolute(statsScript));
  assert.match(output.hookSpecificOutput.additionalContext, /pairs are <id>=<verdict> with id either a fusion task id \(fusion- plus 24 lowercase hex\) or an engine job id \(32 lowercase hex\), verdict one of accepted\|rejected\|unverified/);

  recordWorkerAcceptance({ taskId: completed.taskId, acceptance: "accepted", env: envFor(box), source: "main-loop" });
  assert.strictEqual(record(box).awaitingVerdict, false);
  assert.strictEqual(record(box).awaitingVerdictArmedAt, null);
  const quiet = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  assert.strictEqual(quiet.stdout, "");
});

test("Stop reports an in-flight worker as a system message without hook context", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "visible-running" }
  });
  const taskId = record(box).taskId;
  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    background_tasks: [{ id: "visible-running", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
  });
  assert.strictEqual(stopped.status, 0, stopped.stderr);
  assert.deepStrictEqual(JSON.parse(stopped.stdout), {
    systemMessage: tagMessage("worker-lifecycle.in-flight-context", `Fusion task ${taskId} is still in flight. Collection is armed and will be required after terminal notification.`)
  });
  assert.strictEqual(record(box).awaitingCollection, true);
});

test("Stop in-flight advisory emits only when the in-flight set changes", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "a1", resolvedModel: "claude-sonnet-5" }
  });
  const backgroundTasks = [{ id: "a1", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }];

  const firstStop = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: "done",
    background_tasks: backgroundTasks
  });
  const firstOutput = JSON.parse(firstStop.stdout);
  assert.strictEqual(firstOutput.decision, undefined);
  assert.match(firstOutput.systemMessage, /still in flight/);
  assert.match(firstOutput.systemMessage, /Collection is armed/);
  assert.strictEqual(firstOutput.hookSpecificOutput, undefined);
  assert.strictEqual(record(box).awaitingCollection, true);
  const armedAt = record(box).awaitingCollectionArmedAt;
  assert.ok(armedAt);

  const unchanged = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: "done",
    background_tasks: backgroundTasks
  });
  assert.strictEqual(unchanged.stdout, "");

  const reentered = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    last_assistant_message: "done",
    background_tasks: backgroundTasks
  });
  assert.strictEqual(reentered.stdout, "");
  assert.strictEqual(record(box).awaitingCollection, true);
  assert.strictEqual(record(box).awaitingCollectionArmedAt, armedAt);

  const secondDispatch = { ...dispatch(box, { description: "fix b" }), tool_use_id: "tool-2" };
  run(box, secondDispatch);
  run(box, {
    ...secondDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "a2", resolvedModel: "claude-sonnet-5" }
  });
  const expandedBackgroundTasks = [...backgroundTasks, { id: "a2", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }];
  const changed = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: "done",
    background_tasks: expandedBackgroundTasks
  });
  assert.match(JSON.parse(changed.stdout).systemMessage, /Collection is armed/);

  const emptied = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: "done",
    background_tasks: expandedBackgroundTasks.map((task) => ({ ...task, status: "completed" }))
  });
  assert.strictEqual(JSON.parse(emptied.stdout).decision, "block");
  for (const worker of readWorkerRecords(envFor(box))) {
    updateWorkerRecord(worker.taskId, envFor(box), (current) => ({
      ...current,
      transportStatus: "done",
      collectedAt: new Date().toISOString(),
      awaitingCollection: false,
      awaitingCollectionArmedAt: null,
      awaitingVerdict: false,
      awaitingVerdictArmedAt: null
    }));
  }

  const thirdDispatch = { ...dispatch(box, { description: "fix c" }), tool_use_id: "tool-3" };
  run(box, thirdDispatch);
  run(box, {
    ...thirdDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "a3", resolvedModel: "claude-sonnet-5" }
  });
  const newWave = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: "done",
    background_tasks: [{ id: "a3", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
  });
  assert.match(JSON.parse(newWave.stdout).systemMessage, /Collection is armed/);
});

test("Stop re-emits after a terminal task leaves while terminal blocks remain exempt", (t) => {
  const box = sandbox(t);
  const firstDispatch = dispatch(box);
  run(box, firstDispatch);
  run(box, {
    ...firstDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "a1", resolvedModel: "claude-sonnet-5" }
  });
  const running = [{ id: "a1", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }];
  const first = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    background_tasks: running
  });
  assert.match(JSON.parse(first.stdout).systemMessage, /still in flight/);
  let expectedSignature = readWorkerRecords(envFor(box)).map((worker) => worker.taskId).sort().join(",");
  assert.strictEqual(readWorkerSessionState("session-1", envFor(box)).stopAdvisorySignatures["in-flight"], expectedSignature);

  const repeat = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    background_tasks: running
  });
  assert.strictEqual(repeat.stdout, "");

  const secondDispatch = { ...dispatch(box, { description: "fix b" }), tool_use_id: "tool-2" };
  run(box, secondDispatch);
  run(box, {
    ...secondDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "a2", resolvedModel: "claude-sonnet-5" }
  });
  running.push({ id: "a2", type: "subagent", status: "running", agent_type: "fusion:claude-worker" });
  const grown = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    background_tasks: running
  });
  assert.match(JSON.parse(grown.stdout).systemMessage, /still in flight/);
  expectedSignature = readWorkerRecords(envFor(box)).map((worker) => worker.taskId).sort().join(",");
  assert.strictEqual(readWorkerSessionState("session-1", envFor(box)).stopAdvisorySignatures["in-flight"], expectedSignature);

  const withTerminal = [{ ...running[0], status: "completed" }, running[1]];
  const terminal = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    background_tasks: withTerminal
  });
  assert.strictEqual(JSON.parse(terminal.stdout).decision, "block");
  assert.strictEqual(readWorkerSessionState("session-1", envFor(box)).stopAdvisorySignatures["in-flight"], expectedSignature);

  const terminalRepeat = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    background_tasks: withTerminal
  });
  assert.strictEqual(JSON.parse(terminalRepeat.stdout).decision, "block");

  const firstWorker = readWorkerRecords(envFor(box)).find((worker) => worker.agentId === "a1");
  updateWorkerRecord(firstWorker.taskId, envFor(box), (current) => ({
    ...current,
    transportStatus: "done",
    collectedAt: new Date().toISOString(),
    awaitingCollection: false,
    awaitingCollectionArmedAt: null,
    awaitingVerdict: true,
    awaitingVerdictArmedAt: new Date().toISOString()
  }));
  recordWorkerAcceptance({ taskId: firstWorker.taskId, acceptance: "accepted", env: envFor(box), source: "main-loop" });
  const afterTerminal = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    background_tasks: [running[1]]
  });
  assert.match(JSON.parse(afterTerminal.stdout).systemMessage, /still in flight/);
});

test("a successfully terminal async worker without a final-text artifact demands a Read of its transcript", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  const transcriptPath = path.join(box.root, "tasks", "agent-a1.output");
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, "", "utf8");
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "a1", outputFile: transcriptPath, resolvedModel: "claude-sonnet-5" }
  });
  assert.strictEqual(record(box).outputFile, null);
  assert.strictEqual(record(box).transcriptPath, transcriptPath);

  const terminalStop = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    last_assistant_message: "done",
    background_tasks: [{ id: "a1", type: "subagent", status: "completed", agent_type: "fusion:claude-worker" }]
  });
  const decision = JSON.parse(terminalStop.stdout);
  assert.strictEqual(decision.decision, "block");
  assert.strictEqual(record(box).transportStatus, "ready_uncollected");
  assert.strictEqual(record(box).collectedAt, null);
  assert.match(decision.reason, /ended without a final report\. Call Read with file_path=\S*agent-a1\.output /);
});

function handbackWorker(box, agentId, completionContract, agentType = "fusion:claude-worker", runtimeAsync = true) {
  const workerTranscript = path.join(box.root, `agent-${agentId}.jsonl`);
  const worker = createWorkerRecord({
    taskId: `fusion-${"e".repeat(24)}`,
    sessionId: "session-1",
    agentType,
    workspaceRoot: box.cwd,
    parentTranscriptPath: box.transcript,
    parentTranscriptBytesAtDispatch: 0,
    completionContract,
    limits: workerLimits(agentType, {})
  }, envFor(box));
  const startedAt = new Date().toISOString();
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId, backgroundTaskId: agentId, runtimeAsync, transportStatus: "running", startedAt, lastLivenessAt: startedAt, transcriptPath: workerTranscript }));
  return workerTranscript;
}

function writeHandback(workerTranscript, message, result = {}) {
  fs.writeFileSync(workerTranscript, [
    { type: "assistant", message: { content: [{ type: "thinking", thinking: "report" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "handback-1", name: "SubagentHandback", input: { message } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "handback-1", content: [{ type: "text", text: "{\"success\":true}" }], ...result }] } },
    { type: "attachment", attachment: { type: "hook_success", hookEvent: "PostToolUse" } }
  ].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
}

function handbackStop(box, agentId, workerTranscript, agentType = "fusion:claude-worker", lastAssistantMessage = "") {
  return run(box, { hook_event_name: "SubagentStop", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, agent_transcript_path: workerTranscript, agent_id: agentId, agent_type: agentType, stop_hook_active: false, last_assistant_message: lastAssistantMessage });
}

test("SubagentStop prefers last_assistant_message without reading the accounted transcript", async (t) => {
  const box = sandbox(t);
  const agentId = "message-only";
  const workerTranscript = handbackWorker(box, agentId, "coverage");
  writeHandback(workerTranscript, "older report\ndelivery: complete\ncoverage: complete");
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => refreshWorkerTranscript(current, workerTranscript));
  const finalMessage = "current report\ndelivery: complete\ncoverage: complete";
  const open = fs.openSync;
  let transcriptReads = 0;
  t.mock.method(fs, "openSync", (file, ...args) => {
    if (file === workerTranscript) transcriptReads += 1;
    return open(file, ...args);
  });

  const output = await handleLifecycleHook({ hook_event_name: "SubagentStop", session_id: "session-1", cwd: box.cwd, agent_id: agentId, agent_type: "fusion:claude-worker", last_assistant_message: finalMessage }, envFor(box));

  assert.deepStrictEqual(output, {});
  assert.strictEqual(transcriptReads, 0);
  const collected = record(box);
  assert.strictEqual(collected.transportStatus, "done");
  assert.strictEqual(collected.collectionMethod, "subagent_stop");
  assert.strictEqual(fs.readFileSync(collected.outputFile, "utf8"), finalMessage);
});

test("SubagentStop keeps transcript usage accounting with last_assistant_message", (t) => {
  const box = sandbox(t);
  const agentId = "message-usage";
  const workerTranscript = handbackWorker(box, agentId, "coverage");
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { id: "usage-1", usage: { input_tokens: 11, output_tokens: 4 }, content: [{ type: "text", text: "earlier progress" }] } })}\n`);
  const finalMessage = "current report\ndelivery: complete\ncoverage: complete";

  const stopped = handbackStop(box, agentId, workerTranscript, "fusion:claude-worker", finalMessage);

  assert.strictEqual(stopped.stdout, "", stopped.stderr);
  const collected = record(box);
  assert.strictEqual(collected.collectionMethod, "subagent_stop");
  assert.strictEqual(collected.usage.inputTokens, 11);
  assert.strictEqual(collected.usage.outputTokens, 4);
  assert.strictEqual(collected.turns, 1);
  assert.strictEqual(fs.readFileSync(collected.outputFile, "utf8"), finalMessage);
});

test("a report delivered through SubagentHandback settles the worker at SubagentStop", (t) => {
  const box = sandbox(t);
  const workerTranscript = handbackWorker(box, "handback-done", "coverage");
  const report = "(1) Final recommendation: merge as-is\ndelivery: complete\ncoverage: complete";
  writeHandback(workerTranscript, report);
  const stopped = handbackStop(box, "handback-done", workerTranscript);
  assert.strictEqual(stopped.status, 0, stopped.stderr);
  assert.strictEqual(stopped.stdout, "");
  const settled = record(box);
  assert.strictEqual(settled.transportStatus, "done");
  assert.strictEqual(settled.failureKind, null);
  assert.strictEqual(settled.collectionMethod, "subagent_stop");
  assert.strictEqual(fs.readFileSync(settled.outputFile, "utf8"), report);
  assert.doesNotMatch(stop(box).stdout, /"decision":"block"/);
});

test("SubagentStop recovers a final handback instead of its nonempty preamble", (t) => {
  for (const accounted of [false, true]) {
    const box = sandbox(t);
    const workerTranscript = handbackWorker(box, "handback-preamble", "coverage");
    const preamble = "Here are the verification results.";
    const report = "verified report\ndelivery: complete\ncoverage: complete";
    writeHandback(workerTranscript, report);
    fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: preamble }] } })}\n${fs.readFileSync(workerTranscript, "utf8")}`);
    if (accounted) updateWorkerRecord(record(box).taskId, envFor(box), (current) => refreshWorkerTranscript(current, workerTranscript));
    const stopped = handbackStop(box, "handback-preamble", workerTranscript, "fusion:claude-worker", preamble);
    assert.strictEqual(stopped.status, 0, stopped.stderr);
    assert.strictEqual(stopped.stdout, "");
    const collected = record(box);
    assert.strictEqual(collected.transportStatus, "done");
    assert.strictEqual(collected.collectionMethod, "subagent_stop");
    assert.strictEqual(fs.readFileSync(collected.outputFile, "utf8"), report);
  }
});

test("pending handbacks recover their report before the tool result is written", (t) => {
  const box = sandbox(t);
  const workerTranscript = path.join(box.root, "pending-handback.jsonl");
  for (const message of ["completed report", "waiting on pending-job"]) {
    writeHandback(workerTranscript, message);
    const entries = fs.readFileSync(workerTranscript, "utf8").trimEnd().split("\n");
    fs.writeFileSync(workerTranscript, `${entries.slice(0, -2).join("\n")}\n`);
    assert.deepStrictEqual(finalReportFromTranscript(workerTranscript), { text: message, handback: true });
    assert.strictEqual(strandedHandbackFromTranscript(workerTranscript), message.startsWith("waiting on"));
    writeHandback(workerTranscript, message, { is_error: true });
    assert.strictEqual(finalReportFromTranscript(workerTranscript), null);
    assert.strictEqual(strandedHandbackFromTranscript(workerTranscript), false);
  }
});

for (const [name, followUp, newRun] of [
  ["a meta follow-up prompt", { isMeta: true, message: { role: "user", content: [{ type: "text", text: "The coordinator sent a message while you were working: --write --cwd /example/repo -- finish the next package" }] } }, true],
  ["a follow-up prompt", { message: { content: [{ type: "text", text: "Verify the next package and report the results." }] } }, true],
  ["a string follow-up prompt", { message: { content: "Verify the next package and report the results." } }, true],
  ["a background-task notification", { message: { content: [{ type: "text", text: "<task-notification><task-id>background-1</task-id><status>completed</status></task-notification>" }] } }, false],
  ["a background-task notification without status fields", { message: { content: "<task-notification>The background task finished.</task-notification>" } }, false],
  ["stop hook feedback", { message: { content: [{ type: "text", text: "Stop hook feedback: return the completed report." }] } }, false],
  ["a SubagentStop blocking reminder", { message: { content: [{ type: "text", text: "<system-reminder>\nSubagentStop hook blocking error: return the completed report.\n</system-reminder>" }] } }, false],
  ["text accompanying a tool result", { message: { content: [{ type: "text", text: "The prior report was delivered." }, { type: "tool_result", tool_use_id: "handback-1", content: "success" }] } }, false]
]) {
  test(`pending handbacks respect run boundaries after ${name}`, (t) => {
    const box = sandbox(t);
    const workerTranscript = path.join(box.root, "resumed-handback.jsonl");
    const report = "run 2 report";
    writeHandback(workerTranscript, "run 1 report");
    fs.appendFileSync(workerTranscript, [
      { type: "user", ...followUp },
      { type: "assistant", message: { content: [{ type: "tool_use", id: "bash-2", name: "Bash", input: { command: "node --version" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "bash-2", content: "v26.13.1" }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", id: "handback-2", name: "SubagentHandback", input: { message: report } }] } }
    ].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    assert.deepStrictEqual(finalReportFromTranscript(workerTranscript), newRun ? { text: report, handback: true } : null);
  });
}

test("SubagentStop accepts a resumed Codex rescue pending handback without a retry", (t) => {
  for (const runtimeAsync of [true, false]) {
    const box = sandbox(t);
    const agentId = "resumed-peer";
    const workerTranscript = handbackWorker(box, agentId, "transport", "codex:codex-rescue", runtimeAsync);
    const jobId = "b".repeat(32);
    const report = `run 2 companion output\njob: ${jobId}\nstate: done`;
    writeHandback(workerTranscript, `run 1 companion output\njob: ${"a".repeat(32)}\nstate: done`);
    fs.appendFileSync(workerTranscript, [
      { type: "user", isMeta: true, message: { role: "user", content: [{ type: "text", text: "The coordinator sent a message while you were working: --write --cwd /example/repo -- finish the next package" }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", id: "bash-2", name: "Bash", input: { command: "node --version" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "bash-2", content: "v26.13.1" }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", id: "handback-2", name: "SubagentHandback", input: { message: report } }] } }
    ].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    const stopped = handbackStop(box, agentId, workerTranscript, "codex:codex-rescue");
    assert.strictEqual(stopped.status, 0, stopped.stderr);
    assert.strictEqual(stopped.stdout, "", stopped.stderr);
    const resumed = record(box);
    assert.strictEqual(resumed.retryCount, 0);
    assert.strictEqual(resumed.transportStatus, runtimeAsync ? "ready_uncollected" : "done");
    assert.strictEqual(resumed.collectedAt != null, !runtimeAsync);
    assert.strictEqual(resumed.failureKind, null);
    assert.strictEqual(resumed.peerJobId, jobId);
  }
});

test("SubagentStop accepts a pending Codex rescue handback without a retry", (t) => {
  for (const runtimeAsync of [true, false]) {
    const box = sandbox(t);
    const workerTranscript = handbackWorker(box, "pending-peer", "transport", "codex:codex-rescue", runtimeAsync);
    const jobId = "a".repeat(32);
    const report = `companion output\njob: ${jobId}\nstate: done`;
    writeHandback(workerTranscript, report);
    fs.writeFileSync(workerTranscript, `${fs.readFileSync(workerTranscript, "utf8").trimEnd().split("\n").slice(0, -2).join("\n")}\n`);
    assert.deepStrictEqual(finalReportFromTranscript(workerTranscript), { text: report, handback: true });
    const stopped = handbackStop(box, "pending-peer", workerTranscript, "codex:codex-rescue");
    assert.strictEqual(stopped.status, 0, stopped.stderr);
    assert.strictEqual(stopped.stdout, "");
    const pending = record(box);
    assert.strictEqual(pending.retryCount, 0);
    assert.strictEqual(pending.transportStatus, runtimeAsync ? "ready_uncollected" : "done");
    assert.strictEqual(pending.collectedAt != null, !runtimeAsync);
    assert.strictEqual(pending.failureKind, null);
    assert.strictEqual(pending.peerJobId, jobId);
  }
});

test("SubagentStop never writes a placeholder last assistant message as its report", (t) => {
  for (const placeholder of ["waiting on pending-report", "await-output: pending"]) {
    const box = sandbox(t);
    const workerTranscript = handbackWorker(box, "placeholder-message", "coverage");
    fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "still working" }] } })}\n`);
    const stopped = handbackStop(box, "placeholder-message", workerTranscript, "fusion:claude-worker", placeholder);
    assert.strictEqual(stopped.status, 0, stopped.stderr);
    assert.strictEqual(JSON.parse(stopped.stdout).decision, "block");
    assert.strictEqual(record(box).outputFile, null);
    assert.strictEqual(record(box).collectedAt, null);
  }
});

test("a SubagentHandback report without markers is collected at SubagentStop and asks only for a verdict", (t) => {
  const box = sandbox(t);
  const workerTranscript = handbackWorker(box, "handback-bare", "coverage");
  const report = "(1) Final recommendation: merge as-is";
  writeHandback(workerTranscript, report);
  const stopped = handbackStop(box, "handback-bare", workerTranscript);
  assert.strictEqual(stopped.stdout, "");
  const incomplete = record(box);
  assert.strictEqual(incomplete.transportStatus, "incomplete");
  assert.strictEqual(incomplete.failureKind, "delivery");
  assert.strictEqual(incomplete.retryCount ?? 0, 0);
  assert.ok(incomplete.collectedAt);
  assert.strictEqual(incomplete.collectionMethod, "subagent_stop");
  assert.strictEqual(incomplete.awaitingVerdict, true);
  assert.strictEqual(fs.readFileSync(incomplete.outputFile, "utf8"), report);
  const decision = JSON.parse(stop(box).stdout);
  assert.strictEqual(decision.decision, undefined);
  assert.match(decision.hookSpecificOutput.additionalContext, /Acceptance remains unverified/);
  assert.match(decision.hookSpecificOutput.additionalContext, new RegExp(incomplete.taskId));
  assert.doesNotMatch(decision.hookSpecificOutput.additionalContext, /Call Read|terminal-collection-block/);
  assert.strictEqual(stop(box).stdout, "");
});

test("a placeholder handed back by a Fusion worker is still collected at SubagentStop", (t) => {
  const box = sandbox(t);
  const workerTranscript = handbackWorker(box, "handback-fusion-placeholder", "coverage");
  const report = "waiting on bg-fusion-1";
  writeHandback(workerTranscript, report);
  handbackStop(box, "handback-fusion-placeholder", workerTranscript);
  const settled = record(box);
  assert.ok(settled.collectedAt);
  assert.strictEqual(settled.collectionMethod, "subagent_stop");
  assert.strictEqual(fs.readFileSync(settled.outputFile, "utf8"), report);
});

test("a placeholder handed back by a peer rescue wrapper is not collected and the Stop gate still asks for collection", (t) => {
  for (const runtimeAsync of [true, false]) {
    for (const report of ["waiting on bg-peer-1", "await-output: pending"]) {
      const box = sandbox(t);
      const workerTranscript = handbackWorker(box, "handback-peer-placeholder", "transport", "grok:grok-rescue", runtimeAsync);
      writeHandback(workerTranscript, report);
      handbackStop(box, "handback-peer-placeholder", workerTranscript, "grok:grok-rescue");
      const pending = record(box);
      assert.strictEqual(pending.collectedAt ?? null, null, report);
      assert.notStrictEqual(pending.transportStatus, "done", report);
      if (runtimeAsync) {
        assert.strictEqual(JSON.parse(stop(box).stdout).decision, "block", report);
      }
    }
  }
});

test("a peer handback recorded at PostToolUse settles at SubagentStop while the wrapper transcript lags", (t) => {
  const fixture = fs.readFileSync(path.join(import.meta.dirname, "fixtures", "agy-handback", "wrapper-transcript.jsonl"), "utf8").trimEnd().split("\n");
  const report = JSON.parse(fixture[2]).message.content[0].input.message;
  for (const agentType of ["agy:agy-rescue", "codex:codex-rescue", "grok:grok-rescue", "devin:devin-rescue", "cursor:cursor-rescue"]) {
    const box = sandbox(t);
    const agentId = `lag-${agentType.split(":")[0]}`;
    const workerTranscript = handbackWorker(box, agentId, "transport", agentType);
    fs.writeFileSync(workerTranscript, `${fixture.slice(0, 2).join("\n")}\n`);
    const posted = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, agent_transcript_path: workerTranscript, agent_id: agentId, agent_type: agentType, tool_name: "SubagentHandback", tool_input: { message: report }, tool_response: { success: true, message: "Report delivered to your caller." } });
    assert.strictEqual(posted.status, 0, posted.stderr);

    const stopped = handbackStop(box, agentId, workerTranscript, agentType);
    assert.strictEqual(stopped.status, 0, stopped.stderr);
    assert.strictEqual(stopped.stdout, "", agentType);
    const settled = record(box);
    assert.strictEqual(settled.retryCount, 0, agentType);
    assert.strictEqual(settled.relayFooterMissing, undefined, agentType);
    assert.strictEqual(settled.transportStatus, "ready_uncollected", agentType);
    assert.strictEqual(settled.peerJobId, "9ada8fbc97cf39480be3cb47c8df1808", agentType);

    fs.writeFileSync(workerTranscript, `${fixture.join("\n")}\n`);
    fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>${agentId}</task-id>\n<status>completed</status>\n<summary>Agent "probe" finished</summary>\n<result>This agent's report was delivered to you as a message from "${agentId}" (its SubagentHandback call).</result>\n</task-notification>` } })}\n`);
    assert.doesNotMatch(stop(box).stdout, /"decision":"block"/, agentType);
    const collected = record(box);
    assert.strictEqual(collected.transportStatus, "done", agentType);
    assert.strictEqual(collected.collectionMethod, "task_notification", agentType);
    assert.strictEqual(collected.peerJobId, "9ada8fbc97cf39480be3cb47c8df1808", agentType);
    assert.strictEqual(fs.readFileSync(collected.outputFile, "utf8"), report);
  }
});

test("a completed notification collects a SubagentHandback report that SubagentStop never settled", (t) => {
  const box = sandbox(t);
  const workerTranscript = handbackWorker(box, "handback-notified", "coverage");
  const report = "(1) Final recommendation: merge as-is";
  writeHandback(workerTranscript, report);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>handback-notified</task-id>\n<status>completed</status>\n<summary>Agent "verify" finished</summary>\n<result>This agent's report was delivered to you as a message from "handback-notified" (its SubagentHandback call).</result>\n</task-notification>` } })}\n`);
  const parent = stop(box);
  assert.doesNotMatch(parent.stdout, /"decision":"block"/);
  const collected = record(box);
  assert.strictEqual(collected.transportStatus, "done");
  assert.strictEqual(collected.collectionMethod, "task_notification");
  assert.strictEqual(fs.readFileSync(collected.outputFile, "utf8"), report);
});

test("completed notifications leave placeholder final text uncollected for Stop and Read", (t) => {
  for (const agentType of ["fusion:claude-worker", "grok:grok-rescue"]) {
    for (const handback of [false, true]) {
      for (const placeholder of ["waiting on pending-report", "await-output: pending"]) {
        const box = sandbox(t);
        const workerTranscript = handbackWorker(box, "placeholder-notified", "coverage", agentType);
        if (handback) writeHandback(workerTranscript, placeholder);
        else fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: placeholder }] } })}\n`);
        fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "<task-notification><task-id>placeholder-notified</task-id><status>completed</status><summary>Agent finished</summary></task-notification>" } })}\n`);

        const stopped = stop(box);
        assert.strictEqual(stopped.status, 0, stopped.stderr);
        const pending = record(box);
        assert.strictEqual(pending.transportStatus, "incomplete");
        assert.strictEqual(pending.failureKind, "missing_final_text");
        assert.strictEqual(pending.collectedAt, null);
        assert.strictEqual(pending.outputFile, null);
        const decision = JSON.parse(stopped.stdout);
        assert.strictEqual(decision.decision, "block");
        assert.ok(decision.reason.includes(`Call Read with file_path=${workerTranscript}`), decision.reason);

        const read = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "Read", tool_input: { file_path: workerTranscript }, tool_response: { type: "text", text: fs.readFileSync(workerTranscript, "utf8") } });
        assert.strictEqual(read.status, 0, read.stderr);
        assert.strictEqual(record(box).collectionMethod, "output_file_read");
        assert.ok(record(box).collectedAt);
      }
    }
  }
});

const strandedHandbackFixture = path.join(repoRoot, "tests", "fixtures", "stranded-handback", "peer-wrapper-handback.jsonl");

function strandedPeerWorker(box, agentId, runtimeAsync) {
  const workerTranscript = handbackWorker(box, agentId, "transport", "codex:codex-rescue", runtimeAsync);
  fs.copyFileSync(strandedHandbackFixture, workerTranscript);
  return workerTranscript;
}

test("a pending second handback after a delivered report is not treated as delivered", (t) => {
  for (const runtimeAsync of [true, false]) {
    const box = sandbox(t);
    const workerTranscript = strandedPeerWorker(box, "pending-second-handback", runtimeAsync);
    const entries = fs.readFileSync(workerTranscript, "utf8").trimEnd().split("\n");
    fs.writeFileSync(workerTranscript, `${entries.slice(0, -1).join("\n")}\n`);
    assert.strictEqual(finalReportFromTranscript(workerTranscript), null);
    const stopped = handbackStop(box, "pending-second-handback", workerTranscript, "codex:codex-rescue");
    assert.strictEqual(stopped.status, 0, stopped.stderr);
    assert.strictEqual(JSON.parse(stopped.stdout).decision, "block");
    const pending = record(box);
    assert.strictEqual(pending.collectedAt ?? null, null);
    assert.strictEqual(pending.transportStatus, "running");
    assert.strictEqual(pending.retryCount, 1);
  }
});

test("a pending handback remains deliverable after an earlier refused handback", (t) => {
  const box = sandbox(t);
  const workerTranscript = strandedPeerWorker(box, "pending-after-refusal", false);
  const entries = fs.readFileSync(workerTranscript, "utf8").trimEnd().split("\n").slice(0, -1).map((line) => JSON.parse(line));
  entries[4].message.content[0].is_error = true;
  fs.writeFileSync(workerTranscript, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  assert.deepStrictEqual(finalReportFromTranscript(workerTranscript), { text: entries.at(-1).message.content[0].input.message, handback: true });
});

test("a real report stranded behind a delivered waiting handback is left for the orchestrator to Read", (t) => {
  const box = sandbox(t);
  const workerTranscript = strandedPeerWorker(box, "stranded-notified", true);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>stranded-notified</task-id>\n<status>completed</status>\n<summary>Agent finished</summary>\n</task-notification>` } })}\n`);
  const decision = JSON.parse(stop(box).stdout);
  const pending = record(box);
  assert.strictEqual(pending.transportStatus, "ready_uncollected");
  assert.strictEqual(pending.collectedAt ?? null, null);
  assert.match(fs.readFileSync(pending.outputFile, "utf8"), /state: done/);
  assert.doesNotMatch(fs.readFileSync(pending.outputFile, "utf8"), /^waiting on/);
  assert.strictEqual(pending.peerJobId, "0123456789abcdef0123456789abcdef");
  assert.strictEqual(decision.decision, "block");
  assert.ok(decision.reason.includes(`Call Read with file_path=${pending.outputFile}`), decision.reason);
  assert.ok(workerTranscript);
});

test("SubagentStop after a refused second handback recovers the real report without collecting it", (t) => {
  for (const runtimeAsync of [true, false]) {
    for (const lastMessage of ["", " \n\t ", null, "waiting on bgshell01", "await-output: pending", "an earlier report of yours was already delivered", "Here are the completed results."]) {
      const box = sandbox(t);
      const workerTranscript = strandedPeerWorker(box, "stranded-stopped", runtimeAsync);
      const stopped = handbackStop(box, "stranded-stopped", workerTranscript, "codex:codex-rescue", lastMessage);
      assert.strictEqual(stopped.stdout, "", stopped.stderr);
      const pending = record(box);
      assert.strictEqual(pending.collectedAt ?? null, null, String(runtimeAsync));
      assert.strictEqual(pending.transportStatus, "ready_uncollected", String(runtimeAsync));
      assert.match(fs.readFileSync(pending.outputFile, "utf8"), /state: done/);
      assert.strictEqual(pending.peerJobId, "0123456789abcdef0123456789abcdef");
    }
  }
});

test("a refused SubagentHandback call is not a delivered report", (t) => {
  const box = sandbox(t);
  const workerTranscript = handbackWorker(box, "handback-refused", "coverage");
  writeHandback(workerTranscript, "report\ndelivery: complete\ncoverage: complete", { is_error: true });
  const stopped = handbackStop(box, "handback-refused", workerTranscript);
  assert.strictEqual(JSON.parse(stopped.stdout).decision, "block");
  assert.strictEqual(record(box).transportStatus, "running");
  assert.strictEqual(record(box).retryCount, 1);
});

test("collection captures peer job footers and leaves absent or malformed footers null", (t) => {
  const cases = [
    {
      agentType: "codex:codex-rescue",
      taskId: "peer-job-last",
      content: `result\njob: ${"a".repeat(32)}\njob: ${"b".repeat(32)}`,
      peerJobId: "b".repeat(32),
      peerEngine: "codex"
    },
    {
      agentType: "grok:grok-rescue",
      taskId: "peer-job-absent",
      content: "result without a job footer",
      peerJobId: null,
      peerEngine: undefined
    },
    {
      agentType: "grok:grok-rescue",
      taskId: "peer-job-malformed",
      content: `result\njob: ${"A".repeat(32)}`,
      peerJobId: null,
      peerEngine: undefined
    }
  ];

  for (const testCase of cases) {
    const box = sandbox(t);
    const peerDispatch = dispatch(box, { subagent_type: testCase.agentType, prompt: "bounded peer brief" });
    const outputFile = path.join(box.root, `${testCase.taskId}.output`);
    fs.writeFileSync(outputFile, testCase.content);
    run(box, peerDispatch);
    run(box, {
      ...peerDispatch,
      hook_event_name: "PostToolUse",
      tool_response: { isAsync: true, status: "async_launched", agentId: testCase.taskId, outputFile }
    });
    updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, transportStatus: "ready_uncollected" }));
    run(box, {
      hook_event_name: "PostToolUse",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      tool_name: "Read",
      tool_input: { file_path: outputFile },
      tool_response: { status: "completed", content: testCase.content }
    });

    const collected = record(box);
    assert.strictEqual(collected.peerJobId, testCase.peerJobId);
    assert.strictEqual(collected.peerEngine, testCase.peerEngine);
    assert.strictEqual(collected.awaitingVerdict, true);
    assert.ok(collected.awaitingVerdictArmedAt);
  }
});

test("a Read collects terminal output and captures its peer job footer", (t) => {
  const box = sandbox(t);
  const firstJobId = "a".repeat(32);
  const peerJobId = "b".repeat(32);
  const harnessPath = path.join(box.root, "tasks", "peer-read.output");
  const transcriptPath = path.join(box.root, "subagents", "peer-read.jsonl");
  const output = `worker final message\njob: ${firstJobId}\nresumed-from: ${firstJobId}\njob: ${peerJobId}\ndelivery: foreground`;
  fs.mkdirSync(path.dirname(harnessPath), { recursive: true });
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: output }] } })}\n`, "utf8");
  fs.symlinkSync(transcriptPath, harnessPath);
  const peerDispatch = dispatch(box, { subagent_type: "codex:codex-rescue", prompt: "bounded peer brief" });
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: {
      isAsync: true,
      status: "async_launched",
      agentId: "peer-read",
      content: `task started\noutput_file: ${harnessPath}\n`
    }
  });
  assert.strictEqual(record(box).transcriptPath, harnessPath);
  assert.strictEqual(record(box).outputFile, null);
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, transportStatus: "ready_uncollected" }));

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  const instruction = JSON.parse(blocked.stdout).reason;
  const finalTextFile = path.join(box.state, "jobs", `${record(box).taskId}.final.txt`);
  assert.match(instruction, /Call Read with file_path=/);
  assert.ok(instruction.includes(`file_path=${finalTextFile}`));
  assert.ok(!instruction.includes(harnessPath));
  assert.strictEqual(record(box).outputFile, finalTextFile);
  assert.strictEqual(fs.readFileSync(finalTextFile, "utf8"), output);

  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: finalTextFile },
    tool_response: { type: "text", file: { filePath: finalTextFile, content: output } }
  });

  const collected = record(box);
  assert.strictEqual(collected.collectionMethod, "output_file_read");
  assert.ok(collected.collectedAt);
  assert.strictEqual(collected.transportStatus, "done");
  assert.strictEqual(collected.failureKind, null);
  assert.strictEqual(collected.deliveryMode, "harness_async");
  assert.strictEqual(collected.peerJobId, peerJobId);
  assert.deepStrictEqual(collected.peerJobIds, [firstJobId, peerJobId]);
  assert.strictEqual(collected.peerEngine, "codex");
});

test("a terminal cancelled runtimeAsync worker is demanded by Stop and collected by a Read", (t) => {
  const box = sandbox(t);
  const output = "worker final message before it was cancelled\n";
  run(box, dispatch(box));
  const outputFile = path.join(box.state, "jobs", `${record(box).taskId}.final.txt`);
  fs.writeFileSync(outputFile, output, "utf8");
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "terminal-cancelled" }
  });
  assert.strictEqual(record(box).runtimeAsync, true);
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({
    ...current,
    transportStatus: "cancelled",
    failureKind: "cancelled",
    outputFile
  }));

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  const blockedOutput = JSON.parse(blocked.stdout);
  assert.strictEqual(blockedOutput.decision, "block");
  assert.match(blockedOutput.reason, /Call Read with file_path=/);
  assert.match(blockedOutput.reason, new RegExp(outputFile));

  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: outputFile },
    tool_response: { type: "text", text: output }
  });

  const collected = record(box);
  assert.strictEqual(collected.collectionMethod, "output_file_read");
  assert.ok(collected.collectedAt);
  assert.strictEqual(collected.transportStatus, "done");
  assert.strictEqual(collected.failureKind, "cancelled");

  const cleared = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  const clearedOutput = JSON.parse(cleared.stdout);
  assert.strictEqual(clearedOutput.decision, undefined);
  assert.match(clearedOutput.hookSpecificOutput.additionalContext, /Acceptance remains unverified for 1 collected Fusion worker/);
  assert.doesNotMatch(clearedOutput.hookSpecificOutput.additionalContext, /Call Read with file_path=/);
});

test("a failed Read of a terminal runtimeAsync record's output file does not collect with a limit", (t) => {
  const box = sandbox(t);
  const outputFile = path.join(box.root, "tasks", "terminal-partial.output");
  const output = "worker final message\n";
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.writeFileSync(outputFile, output, "utf8");
  run(box, dispatch(box));
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "terminal-partial" }
  });
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({
    ...current,
    transportStatus: "failed",
    failureKind: "task_reaped",
    outputFile
  }));

  run(box, {
    hook_event_name: "PostToolUseFailure",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: outputFile, limit: 1 },
    tool_response: { is_error: true, content: "Read output exceeded the size limit" }
  });

  const untouched = record(box);
  assert.strictEqual(untouched.collectedAt, null);
  assert.strictEqual(untouched.collectionMethod, null);
  assert.strictEqual(untouched.transportStatus, "failed");
});

for (const scenario of ["failed", "is_error", "isError", "empty", "whitespace", "empty file", "unrelated", "other session"]) {
  test(`Read ${scenario} result preserves collection and a queued accepted verdict`, (t) => {
    const box = sandbox(t);
    run(box, dispatch(box));
    const taskId = record(box).taskId;
    const outputFile = path.join(box.state, "jobs", `${taskId}.final.txt`);
    fs.writeFileSync(outputFile, "worker final message\n", "utf8");
    recordWorkerAcceptance({ taskId, acceptance: "accepted", env: envFor(box), source: "main-loop" });
    const before = updateWorkerRecord(taskId, envFor(box), (current) => ({
      ...current,
      transportStatus: "ready_uncollected",
      agentId: "collection-worker",
      backgroundTaskId: "collection-worker",
      outputFile
    }));
    const text = scenario === "empty" ? "" : scenario === "whitespace" ? " \n\t " : "worker final message";
    const response = scenario === "empty file" ? { type: "text", file: { content: " \n\t " } } : { type: "text", text, ...(["is_error", "isError"].includes(scenario) ? { [scenario]: true } : {}) };
    const result = run(box, {
      hook_event_name: scenario === "failed" ? "PostToolUseFailure" : "PostToolUse",
      session_id: scenario === "other session" ? "session-other" : "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      tool_name: "Read",
      tool_input: { file_path: scenario === "unrelated" ? path.join(box.root, "unrelated.txt") : outputFile },
      tool_response: response
    });

    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(record(box), before);
    assert.strictEqual(record(box).acceptance, "unverified");
    assert.strictEqual(record(box).pendingVerdict.acceptance, "accepted");
  });
}

test("a Read of a terminal runtimeAsync record's transcript path collects with offset and limit", (t) => {
  const box = sandbox(t);
  const transcriptPath = path.join(box.root, "tasks", "terminal-transcript.jsonl");
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, "worker final message\n", "utf8");
  run(box, dispatch(box));
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({
    ...current,
    transportStatus: "ready_uncollected",
    outputFile: null,
    transcriptPath
  }));

  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: transcriptPath, offset: 1, limit: 1 },
    tool_response: { type: "text", text: "worker" }
  });

  const collected = record(box);
  assert.ok(collected.collectedAt);
  assert.strictEqual(collected.collectionMethod, "output_file_read");
  assert.strictEqual(collected.transportStatus, "done");
});

test("a Read of an unrelated file does not collect a terminal runtimeAsync record", (t) => {
  const box = sandbox(t);
  const outputFile = path.join(box.state, "jobs", "terminal-unrelated-target.final.txt");
  const unrelatedFile = path.join(box.root, "tasks", "terminal-unrelated-other.output");
  const output = "worker final message\n";
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.mkdirSync(path.dirname(unrelatedFile), { recursive: true });
  fs.writeFileSync(outputFile, output, "utf8");
  fs.writeFileSync(unrelatedFile, "some other file", "utf8");
  run(box, dispatch(box));
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "terminal-unrelated" }
  });
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({
    ...current,
    transportStatus: "cancelled",
    failureKind: "cancelled",
    outputFile
  }));

  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: unrelatedFile },
    tool_response: { type: "text", text: "some other file" }
  });

  const untouched = record(box);
  assert.strictEqual(untouched.collectedAt, null);
  assert.strictEqual(untouched.collectionMethod, null);
  assert.strictEqual(untouched.transportStatus, "cancelled");

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  const blockedOutput = JSON.parse(blocked.stdout);
  assert.strictEqual(blockedOutput.decision, "block");
  assert.match(blockedOutput.reason, /Call Read with file_path=/);
});

test("a ready_uncollected record still collects through a Read", (t) => {
  const box = sandbox(t);
  const outputFile = path.join(box.root, "tasks", "ready-uncollected-unchanged.output");
  const output = "worker final message\ndelivery: complete\nverification: passed\n";
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.writeFileSync(outputFile, output, "utf8");
  run(box, dispatch(box));
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({
    ...current,
    transportStatus: "ready_uncollected",
    outputFile
  }));

  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: outputFile },
    tool_response: { type: "text", text: output }
  });

  const collected = record(box);
  assert.strictEqual(collected.transportStatus, "done");
  assert.strictEqual(collected.collectionMethod, "output_file_read");
  assert.ok(collected.collectedAt);
});

test("a terminal record with collectedAt already set is not demanded again and a further Read leaves it unchanged", (t) => {
  const box = sandbox(t);
  const outputFile = path.join(box.root, "tasks", "terminal-already-collected.output");
  const output = "worker final message\n";
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.writeFileSync(outputFile, output, "utf8");
  run(box, dispatch(box));
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "already-collected" }
  });
  const already = updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({
    ...current,
    transportStatus: "failed",
    failureKind: "task_reaped",
    outputFile,
    collectionMethod: "reaped",
    collectedAt: "2026-07-19T00:00:01.000Z",
    finishedAt: "2026-07-19T00:00:01.000Z"
  }));

  const quiet = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  assert.strictEqual(quiet.stdout, "");

  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: outputFile },
    tool_response: { type: "text", text: output }
  });

  assert.deepStrictEqual(record(box), already);
});

test("an async SubagentStop captures a peer job footer", (t) => {
  const box = sandbox(t);
  const peerJobId = "c".repeat(32);
  const peerDispatch = dispatch(box, { subagent_type: "grok:grok-rescue", prompt: "bounded peer brief" });
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "peer-async-stop" }
  });
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "peer-async-stop",
    agent_type: "grok:grok-rescue",
    stop_hook_active: false,
    last_assistant_message: `worker final message\njob: ${peerJobId}\ndelivery: complete\nverification: passed`
  });

  const stopped = record(box);
  assert.strictEqual(stopped.runtimeAsync, true);
  assert.strictEqual(stopped.peerJobId, peerJobId);
  assert.strictEqual(stopped.peerEngine, "grok");
});

test("a later peer footer backfills job history without losing the collected job", (t) => {
  const box = sandbox(t);
  const firstJobId = "a".repeat(32);
  const resumedJobId = "b".repeat(32);
  const peerDispatch = dispatch(box, { subagent_type: "codex:codex-rescue", prompt: "bounded peer brief" });
  const outputFile = path.join(box.root, "peer-history-backfill.output");
  fs.writeFileSync(outputFile, `job: ${firstJobId}`);
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "peer-history-backfill", outputFile }
  });
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, transportStatus: "ready_uncollected" }));
  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: outputFile },
    tool_response: { type: "text", text: `job: ${firstJobId}` }
  });
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "peer-history-backfill",
    agent_type: "codex:codex-rescue",
    last_assistant_message: `job: ${resumedJobId}\nresumed-from: ${firstJobId}`
  });

  const collected = record(box);
  assert.strictEqual(collected.peerJobId, firstJobId);
  assert.deepStrictEqual(collected.peerJobIds, [firstJobId, resumedJobId]);
});

test("SubagentStop leaves a malformed peer footer null while arming its verdict", (t) => {
  const box = sandbox(t);
  const worker = createWorkerRecord({
    taskId: `fusion-${"d".repeat(24)}`,
    sessionId: "session-1",
    agentType: "grok:grok-review-runner",
    workspaceRoot: box.cwd
  }, envFor(box));
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId: "review-stop", transportStatus: "running" }));

  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "review-stop",
    agent_type: "grok:grok-review-runner",
    stop_hook_active: false,
    last_assistant_message: `summary\njob: ${"z".repeat(32)}\ndelivery: complete\nverification: passed`
  });

  const collected = record(box);
  assert.strictEqual(collected.collectionMethod, "subagent_stop");
  assert.strictEqual(collected.peerJobId, null);
  assert.strictEqual(collected.awaitingVerdict, true);
  assert.ok(collected.awaitingVerdictArmedAt);
});

test("explicit acceptance settlement clears verdict arming, including unverified", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: { status: "completed", agentId: "settle-unverified" }
  });
  const completed = record(box);
  assert.strictEqual(completed.awaitingVerdict, true);

  recordWorkerAcceptance({ taskId: completed.taskId, acceptance: "unverified", env: envFor(box), source: "main-loop" });
  const settled = record(box);
  assert.strictEqual(settled.acceptance, "unverified");
  assert.ok(settled.acceptanceRecordedAt);
  assert.strictEqual(settled.awaitingVerdict, false);
  assert.strictEqual(settled.awaitingVerdictArmedAt, null);

  const quiet = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  assert.strictEqual(quiet.stdout, "");
});

test("nested structured Agent responses retain their canonical usage", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: {
      toolUseResult: {
        status: "completed",
        agentId: "nested-1",
        totalTokens: 9,
        totalToolUseCount: 2,
        usage: { input_tokens: 4, cache_creation_input_tokens: 1, cache_read_input_tokens: 2, output_tokens: 2 }
      }
    }
  });
  const completed = record(box);
  assert.strictEqual(completed.usageSource, "tool-response");
  assert.strictEqual(completed.usage.totalTokens, 9);
  assert.strictEqual(completed.toolCalls, 2);
});

test("SubagentStop blocks one incomplete report and then records a verified transport result as unverified", async (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "agent-1",
    agent_type: "fusion:claude-worker"
  });
  const first = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_transcript_path: path.join(box.root, "subagents", "agent-agent-1.jsonl"),
    agent_id: "agent-1",
    agent_type: "fusion:claude-worker",
    stop_hook_active: false,
    last_assistant_message: "summary\ndelivery: complete\nverification: passed\nI will run tests next"
  });
  assert.strictEqual(JSON.parse(first.stdout).decision, "block");
  assert.strictEqual(record(box).retryCount, 1);

  const second = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_transcript_path: path.join(box.root, "subagents", "agent-agent-1.jsonl"),
    agent_id: "agent-1",
    agent_type: "fusion:claude-worker",
    stop_hook_active: true,
    last_assistant_message: "summary\ndelivery: complete\nverification: passed"
  });
  assert.strictEqual(second.stdout, "");
  const parent = { hook_event_name: "PostToolUse", session_id: "session-1", tool_name: "Read", tool_input: { file_path: box.transcript }, cwd: box.cwd };
  assert.doesNotMatch(run(box, { ...parent, agent_id: "agent-1", agent_type: "fusion:claude-worker" }).stdout, /Wave settled/);
  const pending = readWorkerSessionState(parent.session_id, envFor(box)).waveReview;
  assert.strictEqual(pending.pending, true);
  assert.strictEqual(pending.suggestedAt, undefined);
  const claims = await Promise.all([runWithClosedStdin(box, parent), runWithClosedStdin(box, parent)]);
  for (const claim of claims) assert.strictEqual(claim.status, 0, claim.stderr);
  const delivered = claims.filter((claim) => claim.stdout);
  assert.strictEqual(delivered.length, 1);
  assert.match(JSON.parse(delivered[0].stdout).hookSpecificOutput.additionalContext, WAVE_REVIEW_ADVISORY);
  assert.strictEqual(run(box, parent).stdout, "");
  assert.strictEqual(record(box).transportStatus, "done");
  assert.strictEqual(record(box).acceptance, "unverified");
  assert.strictEqual(record(box).collectionMethod, "subagent_stop");
  assert.ok(record(box).collectedAt);
  const collectedAt = record(box).collectedAt;
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_transcript_path: path.join(box.root, "subagents", "agent-agent-1.jsonl"),
    agent_id: "agent-1",
    agent_type: "fusion:claude-worker",
    stop_hook_active: true,
    last_assistant_message: "summary\ndelivery: complete\nverification: passed"
  });
  assert.strictEqual(record(box).collectionMethod, "subagent_stop");
  assert.strictEqual(record(box).collectedAt, collectedAt);
});

test("an acceptance brief uses the analysis completion contract", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box, {
    subagent_type: "fusion:trivial-worker",
    prompt: "fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: inspect one file\nscope: src/a.ts\nacceptance: identify the behavior\n"
  }));
  assert.strictEqual(record(box).completionContract, "coverage");
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "analysis-1",
    agent_type: "fusion:trivial-worker"
  });
  const stopped = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "analysis-1",
    agent_type: "fusion:trivial-worker",
    stop_hook_active: false,
    last_assistant_message: "analysis result\ndelivery: complete\ncoverage: complete"
  });
  assert.strictEqual(stopped.stdout, "");
  assert.strictEqual(record(box).transportStatus, "done");
});

test("completion markers accept decorated and reordered terminal blocks without dropping delivery", (t) => {
  const coveragePrompt = "fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: inspect one file\nscope: src/a.ts\nacceptance: identify the behavior\n";
  const cases = [
    ["fusion:claude-worker", brief(), "result\n`verification: passed (6 tests)`\n**delivery: complete**\n```\n", true],
    ["fusion:claude-worker", brief(), "result\ncoverage: complete\ndelivery: complete\nverification: passed", true],
    ["fusion:claude-worker", brief(), "result\n*verification: passed*\ncoverage: complete\n`delivery: complete`", true],
    ["fusion:trivial-worker", coveragePrompt, "result\n`coverage: complete`\n*delivery: complete*\n~~~  ", true],
    ["fusion:trivial-worker", coveragePrompt, "result\nverification: passed\ncoverage: complete\ndelivery: complete", true],
    ["fusion:claude-worker", brief(), "result\n```text\ndelivery: complete\nverification: passed\n```", false],
    ["fusion:trivial-worker", coveragePrompt, "result\n~~~\ncoverage: complete\ndelivery: complete\n~~~", false],
    ["fusion:claude-worker", brief(), "result\nverification: passed\ncoverage: complete\n```", false],
    ["fusion:trivial-worker", coveragePrompt, "result\ncoverage: complete", false]
  ];
  for (const [agentType, prompt, message, complete] of cases) {
    const box = sandbox(t);
    run(box, dispatch(box, { subagent_type: agentType, prompt }));
    run(box, {
      hook_event_name: "SubagentStart",
      session_id: "session-1",
      cwd: box.cwd,
      agent_id: "marker-worker",
      agent_type: agentType
    });
    const stopped = run(box, {
      hook_event_name: "SubagentStop",
      session_id: "session-1",
      cwd: box.cwd,
      agent_id: "marker-worker",
      agent_type: agentType,
      stop_hook_active: false,
      last_assistant_message: message
    });
    assert.strictEqual(JSON.parse(stopped.stdout || "{}").decision, complete ? undefined : "block", message);
    assert.strictEqual(record(box).retryCount, complete ? 0 : 1, message);
    if (complete) {
      assert.strictEqual(record(box).transportStatus, "done", message);
    }
  }
});

test("peer transport dispatches record the transport completion contract", (t) => {
  for (const agentType of ["codex:codex-rescue", "grok:grok-rescue"]) {
    const box = sandbox(t);
    const peerDispatch = dispatch(box, { subagent_type: agentType, prompt: "bounded peer brief" });
    run(box, peerDispatch);
    run(box, {
      ...peerDispatch,
      hook_event_name: "PostToolUse",
      tool_response: { isAsync: true, status: "async_launched", agentId: "transport-contract-" + agentType }
    });
    assert.strictEqual(record(box).completionContract, "transport");
  }
});

test("a codex peer relay footer completes without a retry and backfills its job id", (t) => {
  const box = sandbox(t);
  const peerJobId = "a".repeat(32);
  const peerDispatch = dispatch(box, { subagent_type: "codex:codex-rescue", prompt: "bounded peer brief" });
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "codex-transport-relay" }
  });

  const stopped = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "codex-transport-relay",
    agent_type: "codex:codex-rescue",
    stop_hook_active: false,
    last_assistant_message: ["```text", "companion result prose", "job: " + peerJobId, "delivery: foreground", "semantic: unverified", "state: done", "```", "relay commentary after the envelope"].join("\n")
  });

  assert.strictEqual(stopped.stdout, "");
  const completed = record(box);
  assert.strictEqual(completed.retryCount, 0);
  assert.strictEqual(completed.failureKind, null);
  assert.strictEqual(completed.peerJobId, peerJobId);
  assert.strictEqual(completed.transportStatus, "ready_uncollected");
});

test("a grok peer relay footer completes without a retry and captures its job id", (t) => {
  const box = sandbox(t);
  const peerJobId = "b".repeat(32);
  const peerDispatch = dispatch(box, { subagent_type: "grok:grok-rescue", prompt: "bounded peer brief" });
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "grok-transport-relay" }
  });

  const stopped = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "grok-transport-relay",
    agent_type: "grok:grok-rescue",
    stop_hook_active: false,
    last_assistant_message: ["companion result prose", "grok-session: grok-session-123", "job: " + peerJobId, "state: done"].join("\n")
  });

  assert.strictEqual(stopped.stdout, "");
  const completed = record(box);
  assert.strictEqual(completed.retryCount, 0);
  assert.strictEqual(completed.failureKind, null);
  assert.strictEqual(completed.peerJobId, peerJobId);
  assert.strictEqual(completed.transportStatus, "ready_uncollected");
});

test("an incomplete peer relay receives one transport retry before terminal delivery failure", (t) => {
  const box = sandbox(t);
  const peerDispatch = dispatch(box, { subagent_type: "codex:codex-rescue", prompt: "bounded peer brief" });
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "codex-incomplete-relay" }
  });
  const stopPayload = {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "codex-incomplete-relay",
    agent_type: "codex:codex-rescue",
    stop_hook_active: false,
    last_assistant_message: "companion result prose\nstate: done"
  };

  const retried = run(box, stopPayload);
  assert.strictEqual(retried.stdout.trim().split("\n").length, 1);
  const retryOutput = JSON.parse(retried.stdout);
  assert.strictEqual(retryOutput.decision, "block");
  assert.strictEqual(retryOutput.reason, tagMessage("worker-lifecycle.deliverable-retry-block", "The transport relay is incomplete. Return the companion output verbatim, including its `job:` and `state:` footer lines. This is the only retry."));
  assert.strictEqual(record(box).retryCount, 1);

  const exhausted = run(box, stopPayload);
  assert.strictEqual(exhausted.stdout, "");
  const incomplete = record(box);
  assert.strictEqual(incomplete.transportStatus, "incomplete");
  assert.strictEqual(incomplete.failureKind, "delivery");
  assert.strictEqual(incomplete.retryCount, 1);
});

test("a stale verification contract still accepts a codex peer relay footer", (t) => {
  const box = sandbox(t);
  const peerJobId = "c".repeat(32);
  const peerDispatch = dispatch(box, { subagent_type: "codex:codex-rescue", prompt: "bounded peer brief" });
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "codex-stale-contract" }
  });
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, completionContract: "verification" }));

  const stopped = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "codex-stale-contract",
    agent_type: "codex:codex-rescue",
    stop_hook_active: false,
    last_assistant_message: ["companion result prose", "job: " + peerJobId, "state: done"].join("\n")
  });

  assert.strictEqual(stopped.stdout, "");
  const completed = record(box);
  assert.strictEqual(completed.completionContract, "verification");
  assert.strictEqual(completed.retryCount, 0);
  assert.strictEqual(completed.peerJobId, peerJobId);
  assert.strictEqual(completed.transportStatus, "ready_uncollected");
});

test("a grok review runner raw JSON result completes without a transport retry", (t) => {
  const box = sandbox(t);
  const worker = createWorkerRecord({
    taskId: "fusion-" + "d".repeat(24),
    sessionId: "session-1",
    agentType: "grok:grok-review-runner",
    workspaceRoot: box.cwd
  }, envFor(box));
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId: "grok-review-json", transportStatus: "running" }));

  const stopped = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "grok-review-json",
    agent_type: "grok:grok-review-runner",
    stop_hook_active: false,
    last_assistant_message: "{\"review\":\"accepted\",\"findings\":[]}"
  });

  assert.strictEqual(stopped.stdout, "");
  const completed = record(box);
  assert.strictEqual(completed.retryCount, 0);
  assert.strictEqual(completed.failureKind, null);
  assert.strictEqual(completed.transportStatus, "done");
});

test("job collector completion requires a terminal marker and fails closed on the legacy unstructured marker", (t) => {
  const box = sandbox(t);
  const peerJobId = "a".repeat(32);
  run(box, dispatch(box, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("codex", peerJobId) }));
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-1",
    agent_type: "fusion:job-collector"
  });
  const incomplete = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-1",
    agent_type: "fusion:job-collector",
    stop_hook_active: false,
    last_assistant_message: "state: done\ncollector: state=done job=job-1\nextra narration"
  });
  assert.strictEqual(JSON.parse(incomplete.stdout).decision, "block");

  const stopped = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-1",
    agent_type: "fusion:job-collector",
    stop_hook_active: true,
    last_assistant_message: "state: done\ncollector: state=done job=job-1"
  });
  assert.strictEqual(stopped.stdout, "");
  assert.strictEqual(record(box).transportStatus, "incomplete");
  assert.strictEqual(record(box).failureKind, "collection_protocol");
  assert.strictEqual(record(box).collectionMethod, "subagent_stop");
  assert.strictEqual(record(box).peerJobId, undefined);
  assert.strictEqual(record(box).retryCount, 1);
});

test("job collector dispatch requires and persists one closed peer identity", (t) => {
  const box = sandbox(t);
  const invalid = run(box, dispatch(box, { subagent_type: "fusion:job-collector", prompt: `engine: codex\nengine: grok\njob: ${"a".repeat(32)}\n` }));
  assert.strictEqual(JSON.parse(invalid.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.strictEqual(readWorkerRecords(envFor(box)).length, 0);

  const peerJobId = "b".repeat(32);
  const valid = run(box, dispatch(box, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("codex", peerJobId) }));
  assert.strictEqual(JSON.parse(valid.stdout).hookSpecificOutput.permissionDecision, "allow");
  assert.strictEqual(record(box).expectedPeerEngine, "codex");
  assert.strictEqual(record(box).expectedPeerJobId, peerJobId);
});

test("a collector marker for a different peer identity fails closed", (t) => {
  const box = sandbox(t);
  const expectedJobId = "8".repeat(32);
  const reportedJobId = "9".repeat(32);
  run(box, dispatch(box, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("codex", expectedJobId) }));
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-mismatch",
    agent_type: "fusion:job-collector"
  });
  const retry = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-mismatch",
    agent_type: "fusion:job-collector",
    stop_hook_active: false,
    last_assistant_message: `result from another job\ncollector: state=done semantic=unverified engine=codex job=${reportedJobId} elapsed=2s`
  });
  assert.strictEqual(JSON.parse(retry.stdout).decision, "block");
  assert.match(JSON.parse(retry.stdout).reason, new RegExp(expectedJobId));
  assert.strictEqual(record(box).transportStatus, "running");
  assert.strictEqual(record(box).retryCount, 1);

  const exhausted = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-mismatch",
    agent_type: "fusion:job-collector",
    stop_hook_active: false,
    last_assistant_message: `result from another job again\ncollector: state=done semantic=unverified engine=codex job=${reportedJobId} elapsed=3s`
  });
  assert.strictEqual(exhausted.stdout, "");
  const collector = record(box);
  assert.strictEqual(collector.transportStatus, "incomplete");
  assert.strictEqual(collector.failureKind, "collection_protocol");
  assert.strictEqual(collector.expectedPeerEngine, "codex");
  assert.strictEqual(collector.expectedPeerJobId, expectedJobId);
  assert.strictEqual(collector.peerEngine, undefined);
  assert.strictEqual(collector.peerJobId, undefined);

  const blockedStop = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    last_assistant_message: "finished",
    background_tasks: []
  });
  assert.strictEqual(JSON.parse(blockedStop.stdout).decision, "block");
  assert.match(JSON.parse(blockedStop.stdout).reason, new RegExp(expectedJobId));

  const reportedStop = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    last_assistant_message: `Fusion collector ${collector.taskId} failed for ${expectedJobId}; the result remains uncollected. Use /codex:result ${expectedJobId}.`,
    background_tasks: []
  });
  assert.strictEqual(reportedStop.stdout, "");
  assert.ok(record(box).protocolReportedAt);
});

test("an async collector keeps its Read collection requirement", (t) => {
  const box = sandbox(t);
  const peerJobId = "b".repeat(32);
  const collectorDispatch = dispatch(box, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("codex", peerJobId) });
  run(box, collectorDispatch);
  run(box, {
    ...collectorDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "collector-async" }
  });
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-async",
    agent_type: "fusion:job-collector"
  });
  const finalMessage = `Codex transport completed.\ncollector: state=done semantic=unverified engine=codex job=${peerJobId} elapsed=3s`;
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-async",
    agent_type: "fusion:job-collector",
    stop_hook_active: false,
    last_assistant_message: finalMessage
  });

  const stopped = record(box);
  const finalTextFile = stopped.outputFile;
  assert.strictEqual(stopped.transportStatus, "ready_uncollected");
  assert.strictEqual(stopped.collectionMethod, null);
  assert.strictEqual(stopped.collectedAt, null);
  assert.ok(finalTextFile);

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  assert.strictEqual(JSON.parse(blocked.stdout).decision, "block");
  assert.match(JSON.parse(blocked.stdout).reason, /Call Read with file_path=/);
  assert.match(JSON.parse(blocked.stdout).reason, new RegExp(finalTextFile));

  run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: finalTextFile },
    tool_response: { type: "text", text: finalMessage }
  });
  const collected = record(box);
  assert.strictEqual(collected.transportStatus, "done");
  assert.strictEqual(collected.collectionMethod, "output_file_read");
  assert.ok(collected.collectedAt);
});

test("a structured Codex collection persists final text and remains gated until semantic judgment", (t) => {
  const box = sandbox(t);
  const peerJobId = "c".repeat(32);
  const codexState = path.join(box.root, "codex-state");
  const peerJobFile = path.join(codexState, "workspace", "jobs", `${peerJobId}.json`);
  fs.mkdirSync(path.dirname(peerJobFile), { recursive: true });
  fs.writeFileSync(peerJobFile, `${JSON.stringify({ id: peerJobId, status: "error", failureKind: "timeout" })}\n`, "utf8");
  run(box, dispatch(box, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("codex", peerJobId) }));
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-semantic",
    agent_type: "fusion:job-collector"
  });
  const finalMessage = `Codex transport completed, but the task still needs verification.\ncollector: state=done semantic=unverified engine=codex job=${peerJobId} elapsed=3s`;
  const stopped = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-semantic",
    agent_type: "fusion:job-collector",
    stop_hook_active: false,
    last_assistant_message: finalMessage
  }, { FUSION_CODEX_STATE: codexState });
  assert.strictEqual(stopped.stdout, "");
  const collector = record(box);
  assert.strictEqual(collector.transportStatus, "done");
  assert.strictEqual(collector.peerJobId, peerJobId);
  assert.strictEqual(collector.peerTransportStatus, "done");
  assert.strictEqual(collector.peerSemanticStatus, "unverified");
  assert.strictEqual(collector.peerFailureKind, "timeout");
  assert.strictEqual(collector.acceptanceRecordedAt, undefined);
  assert.strictEqual(fs.readFileSync(collector.outputFile, "utf8"), finalMessage);

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    last_assistant_message: "finished",
    background_tasks: []
  });
  assert.strictEqual(JSON.parse(blocked.stdout).decision, "block");
  assert.match(JSON.parse(blocked.stdout).reason, new RegExp(peerJobId));
  assert.match(JSON.parse(blocked.stdout).reason, /accepted\|rejected\|unverified/);

});

test("a structured Grok collection remains gated until the main loop records a semantic judgment", (t) => {
  const box = sandbox(t);
  const peerJobId = "8".repeat(32);
  run(box, dispatch(box, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("grok", peerJobId) }));
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-grok-semantic",
    agent_type: "fusion:job-collector"
  });
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-grok-semantic",
    agent_type: "fusion:job-collector",
    stop_hook_active: false,
    last_assistant_message: `Grok transport completed, but the task still needs verification.\ncollector: state=done semantic=unverified engine=grok job=${peerJobId} elapsed=3s`
  }, { GROK_COMPANION_DATA: path.join(box.root, "missing-grok-data") });
  const collector = record(box);
  assert.strictEqual(collector.peerFailureKind, null);

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    last_assistant_message: "finished",
    background_tasks: []
  });
  assert.strictEqual(JSON.parse(blocked.stdout).decision, "block");
  assert.match(JSON.parse(blocked.stdout).reason, new RegExp(collector.taskId));
  assert.ok(JSON.parse(blocked.stdout).reason.includes(`node "${statsScript}" --record ${collector.taskId}=accepted|rejected|unverified`));

  recordWorkerAcceptance({ taskId: collector.taskId, acceptance: "accepted", env: envFor(box), source: "main-loop" });
  const allowed = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    last_assistant_message: "reported accepted delivery",
    background_tasks: []
  });
  assert.strictEqual(allowed.stdout, "");
});

test("a Cursor collection reads companion state and accepts a verified semantic judgment", (t) => {
  const box = sandbox(t);
  const peerJobId = "9".repeat(32);
  const cursorData = path.join(box.root, "cursor-data");
  const jobFile = path.join(cursorData, "state", "workspace", "jobs", `${peerJobId}.json`);
  fs.mkdirSync(path.dirname(jobFile), { recursive: true });
  fs.writeFileSync(jobFile, JSON.stringify({ engine: "cursor", id: peerJobId, status: "done", failureKind: "timeout" }));
  run(box, dispatch(box, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("cursor", peerJobId) }));
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-cursor-semantic",
    agent_type: "fusion:job-collector"
  });
  const stopped = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-cursor-semantic",
    agent_type: "fusion:job-collector",
    stop_hook_active: false,
    last_assistant_message: `Cursor transport completed.\ncollector: state=done semantic=unverified engine=cursor job=${peerJobId} elapsed=3s`
  }, { CURSOR_COMPANION_DATA: cursorData });
  assert.strictEqual(stopped.status, 0, stopped.stderr);
  const collector = record(box);
  assert.strictEqual(collector.peerEngine, "cursor");
  assert.strictEqual(collector.peerJobId, peerJobId);
  assert.strictEqual(collector.peerFailureKind, "timeout");
  assert.strictEqual(collector.acceptanceRecordedAt, undefined);
  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    last_assistant_message: "finished",
    background_tasks: []
  });
  assert.strictEqual(JSON.parse(blocked.stdout).decision, "block");
  recordWorkerAcceptance({ taskId: collector.taskId, acceptance: "rejected", env: envFor(box), source: "main-loop", failureKind: "wrong_approach" });
  const allowed = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    last_assistant_message: "reported rejected delivery",
    background_tasks: []
  });
  assert.strictEqual(allowed.stdout, "");
});

test("an unrecognized collector engine requires manual resolution before Stop", (t) => {
  const box = sandbox(t);
  const peerJobId = "9".repeat(32);
  run(box, dispatch(box, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("codex", peerJobId) }));
  const collector = record(box);
  updateWorkerRecord(collector.taskId, envFor(box), (current) => ({
    ...current,
    transportStatus: "done",
    peerEngine: "unknown",
    peerJobId,
    peerTransportStatus: "done",
    peerSemanticStatus: "unverified"
  }));

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    last_assistant_message: "finished",
    background_tasks: []
  });
  const reason = JSON.parse(blocked.stdout).reason;
  assert.strictEqual(JSON.parse(blocked.stdout).decision, "block");
  assert.match(reason, new RegExp(collector.taskId));
  assert.match(reason, /collection for Fusion task .* needs manual resolution/);
  assert.doesNotMatch(reason, /\/fusion:stats --record/);
});

test("an authorized background worker cannot bypass an unjudged Codex collection", (t) => {
  const box = sandbox(t);
  const peerJobId = "7".repeat(32);
  const collectorDispatch = dispatch(box, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("codex", peerJobId) });
  collectorDispatch.tool_use_id = "tool-collector-gate";
  run(box, collectorDispatch);
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-gate",
    agent_type: "fusion:job-collector"
  });
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-gate",
    agent_type: "fusion:job-collector",
    stop_hook_active: false,
    last_assistant_message: `collected result\ncollector: state=done semantic=unverified engine=codex job=${peerJobId} elapsed=1s`
  });

  fs.writeFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "keep the independent worker running --background" } })}\n`, "utf8");
  const backgroundDispatch = dispatch(box, { run_in_background: true });
  backgroundDispatch.tool_use_id = "tool-authorized-background";
  run(box, backgroundDispatch);
  const backgroundRecord = readWorkerRecords(envFor(box)).find((candidate) => candidate.agentType === "fusion:claude-worker");
  assert.ok(backgroundRecord);

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    last_assistant_message: `Background task ${backgroundRecord.taskId} remains available.`,
    background_tasks: [{ id: "authorized-background", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
  });
  assert.strictEqual(JSON.parse(blocked.stdout).decision, "block");
  assert.match(JSON.parse(blocked.stdout).reason, new RegExp(peerJobId));
  assert.match(JSON.parse(blocked.stdout).reason, /semantic judgment/);
});

test("collector judgment gates release repeated blocks without aging an unrelated active worker", (t) => {
  const box = sandbox(t);
  const peerJobId = "6".repeat(32);
  const collectorDispatch = dispatch(box, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("codex", peerJobId) });
  collectorDispatch.tool_use_id = "tool-collector-independent";
  run(box, collectorDispatch);
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-independent",
    agent_type: "fusion:job-collector"
  });
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "collector-independent",
    agent_type: "fusion:job-collector",
    stop_hook_active: false,
    last_assistant_message: `collected result\ncollector: state=done semantic=unverified engine=codex job=${peerJobId} elapsed=1s`
  });

  const workerDispatch = dispatch(box);
  workerDispatch.tool_use_id = "tool-worker-independent";
  run(box, workerDispatch);
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "worker-independent",
    agent_type: "fusion:claude-worker"
  });
  const workerTaskId = readWorkerRecords(envFor(box)).find((candidate) => candidate.agentId === "worker-independent").taskId;

  for (let attempt = 0; attempt < 7; attempt += 1) {
    const blocked = run(box, {
      hook_event_name: "Stop",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      last_assistant_message: "finished",
      background_tasks: [{ id: "worker-independent", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
    });
    if (attempt < 2) {
      assert.strictEqual(JSON.parse(blocked.stdout).decision, "block");
    } else if (attempt === 2) {
      const released = JSON.parse(blocked.stdout);
      assert.match(released.systemMessage, /Stop gate released/);
      assert.strictEqual(released.decision, undefined);
      assert.strictEqual(released.hookSpecificOutput, undefined);
    } else {
      assert.strictEqual(blocked.stdout, "");
    }
  }
  const worker = readWorkerRecords(envFor(box)).find((candidate) => candidate.taskId === workerTaskId);
  assert.strictEqual(worker.stopBlockCount, 0);
  assert.notStrictEqual(worker.transportStatus, "cancel_requested");
  assert.strictEqual(worker.awaitingCollection, true);
  assert.ok(worker.awaitingCollectionArmedAt);
});

test("structured collector timeout, dead, and status error outcomes stay incomplete", (t) => {
  for (const [outcome, failureKind] of [["timeout", "collection_timeout"], ["dead", "collection_dead"], ["status-error", "collection_status_error"]]) {
    const box = sandbox(t);
    const peerJobId = outcome === "timeout" ? "d".repeat(32) : outcome === "dead" ? "e".repeat(32) : "f".repeat(32);
    run(box, dispatch(box, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("codex", peerJobId) }));
    run(box, {
      hook_event_name: "SubagentStart",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      agent_id: `collector-${outcome}`,
      agent_type: "fusion:job-collector"
    });
    run(box, {
      hook_event_name: "SubagentStop",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      agent_id: `collector-${outcome}`,
      agent_type: "fusion:job-collector",
      stop_hook_active: false,
      last_assistant_message: `state: running\ncollector: ${outcome} engine=codex job=${peerJobId} elapsed=540s`
    });
    assert.strictEqual(record(box).transportStatus, "incomplete");
    assert.strictEqual(record(box).failureKind, failureKind);
    const collector = record(box);
    assert.strictEqual(collector.peerJobId, peerJobId);

    const blocked = run(box, {
      hook_event_name: "Stop",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      last_assistant_message: "finished",
      background_tasks: []
    });
    assert.strictEqual(JSON.parse(blocked.stdout).decision, "block");
    assert.match(JSON.parse(blocked.stdout).reason, new RegExp(collector.taskId));
    assert.match(JSON.parse(blocked.stdout).reason, new RegExp(`/codex:result ${peerJobId}`));

    const reported = run(box, {
      hook_event_name: "Stop",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      last_assistant_message: `Fusion collector ${collector.taskId} failed for ${peerJobId}; the result remains uncollected. Use /codex:result ${peerJobId}.`,
      background_tasks: []
    });
    assert.strictEqual(reported.stdout, "");
    assert.ok(record(box).failureReportedAt);
  }
});

test("legacy collector failures without a peer job id can satisfy the Stop gate", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("codex", "a".repeat(32)) }));
  const collector = record(box);
  updateWorkerRecord(collector.taskId, envFor(box), (current) => {
    const { expectedPeerEngine, expectedPeerJobId, peerEngine, peerJobId, ...legacy } = current;
    return {
      ...legacy,
      transportStatus: "incomplete",
      failureKind: "collection_timeout",
      finishedAt: "2026-07-16T00:00:00.000Z",
    };
  });

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    last_assistant_message: "finished",
    background_tasks: [],
  });
  assert.strictEqual(JSON.parse(blocked.stdout).decision, "block");
  assert.match(JSON.parse(blocked.stdout).reason, /peer identity unavailable/);
  assert.doesNotMatch(JSON.parse(blocked.stdout).reason, /undefined/);

  const reported = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    last_assistant_message: `Fusion collector ${collector.taskId} remains uncollected; the legacy record has no peer job id.`,
    background_tasks: [],
  });
  assert.strictEqual(reported.stdout, "");
  assert.ok(record(box).failureReportedAt);
});

test("worker tool calls are denied after the wall clock budget and cancellation propagates to Stop", (t) => {
  const box = sandbox(t);
  const limits = { FUSION_WORKER_WALL_CLOCK_MS: "1", FUSION_WORKER_STALL_MS: "999999" };
  run(box, dispatch(box), limits);
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "budget-1",
    agent_type: "fusion:claude-worker"
  }, limits);
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, startedAt: new Date(Date.now() - 1_000).toISOString() }));
  const preTool = run(box, {
    hook_event_name: "PreToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "budget-1",
    agent_type: "fusion:claude-worker",
    tool_name: "Read",
    tool_input: { file_path: "x" }
  }, limits);
  assert.strictEqual(JSON.parse(preTool.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.strictEqual(record(box).failureKind, "timeout");
});

test("the parent Stop sweep requests cancellation for a worker that remains stalled", (t) => {
  const box = sandbox(t);
  const limits = { FUSION_WORKER_WALL_CLOCK_MS: "999999", FUSION_WORKER_STALL_MS: "60" };
  const workerDispatch = dispatch(box);
  run(box, workerDispatch, limits);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "parent-stop-stall" }
  }, limits);
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, inFlightSince: undefined, lastLivenessAt: new Date(Date.now() - 1_000).toISOString() }));

  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: "waiting",
    background_tasks: [{ id: "parent-stop-stall", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
  }, limits);

  assert.strictEqual(JSON.parse(stopped.stdout).decision, "block");
  assert.match(JSON.parse(stopped.stdout).reason, /TaskStop/);
  assert.strictEqual(record(box).transportStatus, "cancel_requested");
  assert.strictEqual(record(box).failureKind, "stall");
});

test("a token limit permits exactly one final deliverable Write", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "token-grace",
    agent_type: "fusion:claude-worker"
  });
  const taskId = record(box).taskId;
  updateWorkerRecord(taskId, envFor(box), (current) => ({
    ...current,
    usage: { inputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 192_000, totalTokens: 192_000, uncachedTokens: 192_000 }
  }));
  const write = {
    hook_event_name: "PreToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "token-grace",
    agent_type: "fusion:claude-worker",
    tool_name: "Write",
    tool_input: { file_path: path.join(box.cwd, "deliverable.md"), content: "deliverable" }
  };

  const firstWrite = JSON.parse(run(box, write).stdout).hookSpecificOutput;
  assert.strictEqual(firstWrite.permissionDecision, "allow");
  assert.strictEqual(firstWrite.additionalContext, tagMessage("worker-lifecycle.final-deliverable-allow", "Final deliverable write permitted; every further tool call will be denied."));
  const graceUsedAt = record(box).terminalWriteGraceUsedAt;
  assert.ok(graceUsedAt);

  const expectedReason = tagMessage("worker-lifecycle.worker-stop-deny", `Fusion worker ${taskId} must stop: output token budget reached (192000). Return a concise partial result now; do not retry or call more tools. If the deliverable file is not yet written, one final Write is permitted.`);
  const secondWrite = JSON.parse(run(box, write).stdout).hookSpecificOutput;
  assert.strictEqual(secondWrite.permissionDecision, "deny");
  assert.strictEqual(secondWrite.permissionDecisionReason, expectedReason);
  assert.strictEqual(record(box).terminalWriteGraceUsedAt, graceUsedAt);

  const bash = JSON.parse(run(box, { ...write, tool_name: "Bash", tool_input: { command: "true" } }).stdout).hookSpecificOutput;
  assert.strictEqual(bash.permissionDecision, "deny");
  assert.strictEqual(bash.permissionDecisionReason, expectedReason);
});

test("an explicitly authorized background worker still requires TaskStop after its budget expires", (t) => {
  const box = sandbox(t);
  const limits = { FUSION_WORKER_WALL_CLOCK_MS: "1", FUSION_WORKER_STALL_MS: "999999" };
  fs.writeFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "do it --background" } })}\n`, "utf8");
  run(box, dispatch(box, { run_in_background: true }), limits);
  run(box, {
    ...dispatch(box, { run_in_background: true }),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "authorized-budget" }
  }, limits);
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, startedAt: new Date(Date.now() - 1_000).toISOString() }));
  const stop = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: record(box).taskId,
    background_tasks: [{ id: "authorized-budget", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
  }, limits);
  const decision = JSON.parse(stop.stdout);
  assert.strictEqual(decision.decision, "block");
  assert.match(decision.reason, /TaskStop/);
  assert.strictEqual(record(box).transportStatus, "cancel_requested");
});

test("advisory in-flight stop rounds do not consume the cancellation budget for a harness-async worker", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "harness-async-1" }
  });
  const taskId = record(box).taskId;
  assert.notStrictEqual(record(box).userBackgroundAuthorized, true);

  for (let count = 0; count < 12; count += 1) {
    const stop = run(box, {
      hook_event_name: "Stop",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      stop_hook_active: false,
      last_assistant_message: `Fusion task ${taskId} is still in flight.`,
      background_tasks: [{ id: "harness-async-1", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
    });
    if (count === 0) {
      const output = JSON.parse(stop.stdout);
      assert.strictEqual(output.decision, undefined);
      assert.match(output.systemMessage, /still in flight/);
    } else {
      assert.strictEqual(stop.stdout, "");
    }
  }
  const worker = record(box);
  assert.strictEqual(worker.stopBlockCount, 0);
  assert.strictEqual(worker.transportStatus, "pending_async");
  assert.strictEqual(worker.awaitingCollection, true);

  updateWorkerRecord(taskId, envFor(box), (current) => ({
    ...current,
    startedAt: new Date(Date.now() - 2_000_000).toISOString(),
    limits: { ...current.limits, wallClockMs: 1000 }
  }));
  const expired = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: `Fusion task ${taskId} is still in flight.`,
    background_tasks: [{ id: "harness-async-1", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
  });
  const expiredOutput = JSON.parse(expired.stdout);
  assert.strictEqual(expiredOutput.decision, "block");
  assert.match(expiredOutput.reason, /TaskStop/);
  assert.strictEqual(record(box).transportStatus, "cancel_requested");
});

test("Stop does not launder a failed runtime task into success across two rounds", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  const taskId = record(box).taskId;
  updateWorkerRecord(taskId, envFor(box), (current) => ({
    ...current,
    transportStatus: "cancel_requested",
    failureKind: "timeout",
    cancelReason: "wall clock budget reached (1200000ms)"
  }));
  const backgroundTasks = [{ id: "terminal-fail-1", type: "subagent", status: "failed", agent_type: "fusion:claude-worker" }];

  const firstStop = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: "still working",
    background_tasks: backgroundTasks
  });
  assert.strictEqual(JSON.parse(firstStop.stdout).decision, "block");
  const afterFirstRound = record(box);
  assert.strictEqual(afterFirstRound.transportStatus, "ready_uncollected");
  assert.strictEqual(afterFirstRound.failureKind, "timeout");
  assert.strictEqual(afterFirstRound.recoveredFailureKind, undefined);

  const secondStop = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: "still working",
    background_tasks: backgroundTasks
  });
  assert.strictEqual(JSON.parse(secondStop.stdout).decision, "block");
  const afterSecondRound = record(box);
  assert.strictEqual(afterSecondRound.transportStatus, "ready_uncollected");
  assert.strictEqual(afterSecondRound.failureKind, "timeout");
  assert.strictEqual(afterSecondRound.recoveredFailureKind, undefined);
  assert.strictEqual(afterSecondRound.cancelReason, "wall clock budget reached (1200000ms)");
});

test("an explicitly authorized running worker is not cancelled by repeated Stop hooks and becomes owner-ended with its session", (t) => {
  const box = sandbox(t);
  fs.writeFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "do it --background" } })}\n`, "utf8");
  run(box, dispatch(box, { run_in_background: true }));
  run(box, {
    ...dispatch(box, { run_in_background: true }),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "manual-running" }
  });
  const taskId = record(box).taskId;

  for (let count = 0; count < 7; count += 1) {
    const stop = run(box, {
      hook_event_name: "Stop",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      stop_hook_active: false,
      last_assistant_message: `Background task ${taskId} is running as manual-running.`,
      background_tasks: [{ id: "manual-running", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
    });
    if (count === 0) {
      assert.strictEqual(JSON.parse(stop.stdout).decision, undefined);
      assert.match(JSON.parse(stop.stdout).systemMessage, /still in flight/);
    } else {
      assert.strictEqual(stop.stdout, "");
    }
  }
  const running = record(box);
  assert.strictEqual(running.transportStatus, "pending_async");
  assert.strictEqual(running.awaitingCollection, true);
  assert.ok(running.awaitingCollectionArmedAt);

  run(box, {
    hook_event_name: "SessionEnd",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript
  });
  assert.strictEqual(record(box).transportStatus, "owner_ended");
  assert.strictEqual(record(box).failureKind, "owner_lost");
});

for (const [event, status, failureKind, collectedFailureKind] of [
  ["SessionEnd", "owner_ended", "owner_lost", null],
  ["Stop", "failed", "owner_lost", null],
  ["SessionEnd", "owner_ended", "timeout", "timeout"]
]) {
  test(`a Read collects ${status} output with ${failureKind} and records ${collectedFailureKind ?? "no failure"}`, (t) => {
    const box = sandbox(t);
    const env = envFor(box);
    const workerDispatch = dispatch(box);
    const outputFile = path.join(box.root, "owner-ended.output");
    run(box, workerDispatch);
    run(box, {
      ...workerDispatch,
      hook_event_name: "PostToolUse",
      tool_response: { isAsync: true, status: "async_launched", outputFile }
    });
    const { taskId } = record(box);
    updateWorkerRecord(taskId, env, (current) => ({
      ...current,
      ...(event === "Stop" ? { stopBlockCount: 6 } : {}),
      ...(failureKind === "timeout" ? { failureKind } : {})
    }));
    const hook = { session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript };
    assert.strictEqual(run(box, { ...hook, hook_event_name: event }).status, 0);
    assert.strictEqual(record(box).transportStatus, status);
    assert.strictEqual(record(box).failureKind, failureKind);
    assert.strictEqual(record(box).collectedAt, null);

    const failureReportedAt = new Date().toISOString();
    updateWorkerRecord(taskId, env, (current) => ({ ...current, failureReportedAt }));
    const output = "worker final message\ndelivery: complete\nverification: passed";
    fs.writeFileSync(outputFile, output, "utf8");
    const read = run(box, {
      ...hook,
      hook_event_name: "PostToolUse",
      tool_name: "Read",
      tool_input: { file_path: outputFile },
      tool_response: { type: "text", text: output }
    });
    assert.strictEqual(read.status, 0);
    const collected = record(box);
    assert.strictEqual(collected.transportStatus, "done");
    assert.strictEqual(collected.collectionMethod, "output_file_read");
    assert.ok(collected.collectedAt);
    assert.strictEqual(collected.failureKind, collectedFailureKind);
    assert.strictEqual(collected.failureReportedAt, collectedFailureKind ? failureReportedAt : undefined);

    const settled = recordWorkerAcceptance({ taskId, acceptance: "accepted", env, source: "main-loop" });
    assert.strictEqual(settled.acceptance, "accepted");
    const stats = claudeWorkerStats({ all: true, env, cwd: box.cwd });
    assert.deepStrictEqual(stats.byTransportStatus, { done: 1 });
    assert.deepStrictEqual(stats.byAcceptance, { accepted: 1 });
    assert.deepStrictEqual(stats.byFailureKind, collectedFailureKind ? { [collectedFailureKind]: 1 } : {});
  });
}

test("a completed background worker is not timed out while awaiting verdict settlement", (t) => {
  const box = sandbox(t);
  const limits = { FUSION_WORKER_WALL_CLOCK_MS: "1", FUSION_WORKER_STALL_MS: "999999" };
  fs.writeFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "do it --background" } })}\n`, "utf8");
  run(box, dispatch(box, { run_in_background: true }), limits);
  run(box, {
    ...dispatch(box, { run_in_background: true }),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "completed-budget" }
  }, limits);
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "completed-budget",
    agent_type: "fusion:claude-worker"
  }, limits);
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({
    ...current,
    startedAt: new Date(Date.now() + 60_000).toISOString()
  }));
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "completed-budget",
    agent_type: "fusion:claude-worker",
    stop_hook_active: false,
    last_assistant_message: "summary\ndelivery: complete\nverification: passed"
  }, limits);
  const taskId = record(box).taskId;
  assert.strictEqual(record(box).transportStatus, "done");
  assert.strictEqual(record(box).collectionMethod, "subagent_stop");
  assert.strictEqual(record(box).awaitingVerdict, true);
  updateWorkerRecord(taskId, envFor(box), (current) => ({
    ...current,
    startedAt: new Date(Date.now() - 2_000).toISOString()
  }));

  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: `Background task ${taskId} completed as completed-budget.`,
    background_tasks: []
  }, limits);
  const worker = record(box);
  const stoppedOutput = JSON.parse(stopped.stdout);
  assert.strictEqual(stoppedOutput.decision, undefined);
  assert.match(stoppedOutput.hookSpecificOutput.additionalContext, /Acceptance remains unverified for 1 collected Fusion worker/);
  assert.doesNotMatch(stoppedOutput.hookSpecificOutput.additionalContext, /TaskStop/);
  assert.strictEqual(worker.transportStatus, "done");
  assert.notStrictEqual(worker.failureKind, "timeout");
  assert.notStrictEqual(worker.transportStatus, "cancel_requested");
});

test("an explicitly authorized completed worker is collected by SubagentStop before verdict settlement", (t) => {
  const box = sandbox(t);
  fs.writeFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "do it --background" } })}\n`, "utf8");
  run(box, dispatch(box, { run_in_background: true }));
  run(box, {
    ...dispatch(box, { run_in_background: true }),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "manual-ready" }
  });
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "manual-ready",
    agent_type: "fusion:claude-worker"
  });
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "manual-ready",
    agent_type: "fusion:claude-worker",
    stop_hook_active: false,
    last_assistant_message: "summary\ndelivery: complete\nverification: passed"
  });
  const stopped = record(box);
  const taskId = stopped.taskId;
  const finalTextFile = stopped.outputFile;
  assert.strictEqual(stopped.transportStatus, "done");
  assert.strictEqual(stopped.collectionMethod, "subagent_stop");
  assert.ok(stopped.collectedAt);
  assert.strictEqual(stopped.awaitingVerdict, true);
  assert.ok(fs.existsSync(finalTextFile));

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    last_assistant_message: `Background task ${taskId} completed as manual-ready.`,
    background_tasks: []
  });
  const blockedOutput = JSON.parse(blocked.stdout);
  assert.strictEqual(blockedOutput.decision, undefined);
  assert.match(blockedOutput.hookSpecificOutput.additionalContext, /Acceptance remains unverified for 1 collected Fusion worker/);
  assert.doesNotMatch(blockedOutput.hookSpecificOutput.additionalContext, /Call Read with file_path=/);

  recordWorkerAcceptance({ taskId, acceptance: "accepted", env: envFor(box), source: "main-loop" });

  const allowed = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  assert.strictEqual(allowed.stdout, "");
  assert.strictEqual(record(box).transportStatus, "done");
});

async function peerNotificationLaunch(box, agentType, agentId) {
  const env = envFor(box);
  const input = { ...dispatch(box, { subagent_type: agentType, prompt: "Return the probe marker." }), tool_use_id: `launch-${agentId}` };
  const pre = await handleLifecycleHook(input, env);
  assert.notStrictEqual(pre.decision, "deny", pre.reason);
  const workerTranscript = path.join(box.root, `agent-${agentId}.jsonl`);
  return {
    agentId,
    workerTranscript,
    async launch(fields = {}) {
      await handleLifecycleHook({ ...input, hook_event_name: "PostToolUse", tool_input: pre.updatedInput ?? input.tool_input, tool_response: { status: "async_launched", agentId, outputFile: workerTranscript, ...fields } }, env);
    },
    notify(report, { taskId = agentId, attachment = false, toolUseId = input.tool_use_id } = {}) {
      const content = `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<output-file>${workerTranscript}</output-file>\n<status>completed</status>\n<summary>Agent finished</summary>\n<result>${report}</result>\n</task-notification>`;
      const entry = attachment
        ? { type: "attachment", attachment: { type: "queued_command", commandMode: "task-notification", prompt: content } }
        : { type: "user", message: { content } };
      fs.appendFileSync(box.transcript, `${JSON.stringify(entry)}\n`);
    }
  };
}

async function acceptNotifiedPeer(box, peer, report) {
  const env = envFor(box);
  const find = () => readWorkerRecords(env).find((worker) => worker.agentId === peer.agentId);
  assert.strictEqual(recordWorkerAcceptance({ taskId: find().taskId, acceptance: "accepted", source: "main-loop", env }).queued, true);
  await handleLifecycleHook({ hook_event_name: "Stop", session_id: "session-1", transcript_path: box.transcript, cwd: box.cwd, background_tasks: [{ type: "subagent", id: peer.agentId, status: "completed" }] }, env);
  const collected = find();
  assert.strictEqual(collected.transportStatus, "done");
  assert.strictEqual(collected.collectionMethod, "task_notification");
  assert.ok(collected.collectedAt);
  assert.strictEqual(collected.pendingVerdict ?? null, null);
  assert.strictEqual(collected.acceptance, "accepted");
  assert.strictEqual(fs.readFileSync(collected.outputFile, "utf8"), report);
  return collected;
}

for (const agentType of PEER_RESCUE_AGENTS) {
  for (const shape of ["child transcript", "inline fenced result", "queued command attachment", "notification before launch response", "distinct background task ID", "dispatch tool use ID"]) {
    test(`peer notification for ${agentType} collects via ${shape}`, async (t) => {
      const box = sandbox(t);
      const peer = await peerNotificationLaunch(box, agentType, "probe");
      const job = "b".repeat(32);
      const report = ["```text", "Probe complete.", `job: ${job}`, "state: done", "```"].join("\n");
      if (shape !== "inline fenced result") {
        fs.writeFileSync(peer.workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: report }] } })}\n`);
      }
      if (shape === "notification before launch response") peer.notify(report);
      await peer.launch(shape === "distinct background task ID" ? { backgroundTaskId: "runtime-task" } : {});
      if (shape !== "notification before launch response") {
        const taskId = ["distinct background task ID", "dispatch tool use ID"].includes(shape) ? "runtime-task" : peer.agentId;
        peer.notify(report, { taskId, attachment: shape === "queued command attachment", toolUseId: shape === "distinct background task ID" ? "" : undefined });
      }
      const collected = await acceptNotifiedPeer(box, peer, report);
      assert.strictEqual(collected.peerJobId, job);
    });
  }
}

test("peer notification survives a sibling scan before SendMessage PostToolUse", async (t) => {
  const box = sandbox(t);
  const env = envFor(box);
  const [agentType, siblingType] = PEER_RESCUE_AGENTS;
  const sibling = await peerNotificationLaunch(box, siblingType, "sibling");
  await sibling.launch();
  const peer = await peerNotificationLaunch(box, agentType, "fast-peer");
  const stopInput = { hook_event_name: "Stop", session_id: "session-1", transcript_path: box.transcript, cwd: box.cwd, background_tasks: [] };
  const first = `first report\njob: ${"1".repeat(32)}\nstate: done`;
  await peer.launch();
  fs.writeFileSync(peer.workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: first }] } })}\n`);
  peer.notify(first);
  await acceptNotifiedPeer(box, peer, first);
  const message = { ...stopInput, tool_name: "SendMessage", tool_use_id: "resume", tool_input: { to: peer.agentId, message: "Continue." } };
  await handleLifecycleHook({ ...message, hook_event_name: "PreToolUse" }, env);
  const second = `second report\njob: ${"2".repeat(32)}\nstate: done`;
  fs.writeFileSync(peer.workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: second }] } })}\n`);
  peer.notify(second);
  await handleLifecycleHook(stopInput, env);
  await handleLifecycleHook({ ...message, hook_event_name: "PostToolUse", tool_response: { resumedAgentId: peer.agentId } }, env);
  await handleLifecycleHook(stopInput, env);
  const workers = readWorkerRecords(env);
  const resumed = workers.find((worker) => worker.agentId === peer.agentId);
  assert.strictEqual(resumed.collectionMethod, "task_notification");
  assert.strictEqual(resumed.continuations[0].acceptance, "accepted");
  assert.strictEqual(resumed.peerJobId, "2".repeat(32));
  assert.strictEqual(fs.readFileSync(resumed.outputFile, "utf8"), second);
  assert.strictEqual(workers.find((worker) => worker.agentId === sibling.agentId).collectedAt ?? null, null);
});

test("peer notification settles the prior queued verdict when both rounds arrive before SendMessage PostToolUse", async (t) => {
  const box = sandbox(t);
  const env = envFor(box);
  const [agentType] = PEER_RESCUE_AGENTS;
  const peer = await peerNotificationLaunch(box, agentType, "continued-probe");
  await peer.launch();
  const parent = { session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript };
  await handleLifecycleHook({ ...parent, hook_event_name: "Stop", background_tasks: [{ type: "subagent", id: peer.agentId, status: "completed" }] }, env);
  const first = record(box);
  assert.strictEqual(first.transportStatus, "ready_uncollected");
  assert.strictEqual(recordWorkerAcceptance({ taskId: first.taskId, acceptance: "accepted", source: "main-loop", env }).queued, true);
  peer.notify(`first report\njob: ${"1".repeat(32)}\nstate: done`);
  const message = { ...parent, tool_name: "SendMessage", tool_use_id: "resume", tool_input: { to: peer.agentId, message: "Continue." } };
  await handleLifecycleHook({ ...message, hook_event_name: "PreToolUse" }, env);
  const second = `next report\njob: ${"2".repeat(32)}\nstate: done`;
  peer.notify(second);
  await handleLifecycleHook({ ...message, hook_event_name: "PostToolUse", tool_response: { resumedAgentId: peer.agentId } }, env);
  await handleLifecycleHook({ ...parent, hook_event_name: "Stop", background_tasks: [] }, env);
  const collected = record(box);
  assert.strictEqual(collected.continuations[0]?.acceptance, "accepted");
  assert.strictEqual(collected.continuations[0].peerJobId, "1".repeat(32));
  assert.strictEqual(collected.peerJobId, "2".repeat(32));
  assert.strictEqual(collected.collectionMethod, "task_notification");
  assert.strictEqual(fs.readFileSync(collected.outputFile, "utf8"), second);
});

test("peer notification with the delivered report collects despite a stranded child handback", async (t) => {
  const box = sandbox(t);
  const [agentType] = PEER_RESCUE_AGENTS;
  const peer = await peerNotificationLaunch(box, agentType, "stranded-peer");
  fs.copyFileSync(strandedHandbackFixture, peer.workerTranscript);
  await peer.launch();
  const result = finalReportFromTranscript(peer.workerTranscript).text;
  peer.notify(result);
  await acceptNotifiedPeer(box, peer, result);
});

test("peer notification referring to a handback still requires the report text", async (t) => {
  const box = sandbox(t);
  const [agentType] = PEER_RESCUE_AGENTS;
  const peer = await peerNotificationLaunch(box, agentType, "missing-report");
  await peer.launch();
  peer.notify(`This agent's report was delivered to you as a message from "${peer.agentId}" (its SubagentHandback call).`);
  stop(box);
  assert.strictEqual(record(box).failureKind, "missing_final_text");
  assert.strictEqual(record(box).collectedAt, null);
});

test("peer notification beyond one scan window collects on the first Stop", async (t) => {
  const box = sandbox(t);
  const [agentType] = PEER_RESCUE_AGENTS;
  const peer = await peerNotificationLaunch(box, agentType, "long-session");
  await peer.launch();
  const report = "Probe complete.";
  fs.writeFileSync(peer.workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: report }] } })}\n`);
  fs.appendFileSync(box.transcript, (`{"type":"user","message":{"content":"${"x".repeat(64 * 1024)}"}}\n`).repeat(64));
  peer.notify(report);
  await acceptNotifiedPeer(box, peer, report);
});

test("Stop settles a delivered task notification once", (t) => {
  const box = sandbox(t);
  const workerTranscript = path.join(box.root, "notification-worker.output");
  const finalMessage = "bounded notification result\ndelivery: complete\nverification: passed";
  fs.writeFileSync(workerTranscript, [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool-1" }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }] }, toolUseResult: { content: "done" } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "bounded notification result" }, { type: "text", text: "delivery: complete\nverification: passed" }] } })
  ].join("\n") + "\n", "utf8");
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "notification-worker", outputFile: workerTranscript }
  });
  const before = record(box);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>${before.agentId}</task-id>\n<status>completed</status>\n</task-notification>` } })}\n`, "utf8");

  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: []
  });
  assert.strictEqual(stopped.status, 0);
  assert.match(JSON.parse(stopped.stdout).hookSpecificOutput.additionalContext, WAVE_REVIEW_ADVISORY);
  const collected = record(box);
  assert.strictEqual(collected.transportStatus, "done");
  assert.strictEqual(collected.collectionMethod, "task_notification");
  assert.ok(collected.collectedAt);
  assert.strictEqual(collected.failureKind, null);
  assert.strictEqual(collected.deliveryMode, null);
  assert.strictEqual(collected.awaitingVerdict, true);
  assert.strictEqual(collected.outputFile, path.join(box.state, "jobs", `${collected.taskId}.final.txt`));
  assert.notStrictEqual(collected.outputFile, workerTranscript);
  assert.strictEqual(fs.readFileSync(collected.outputFile, "utf8"), finalMessage);

  const scanState = readWorkerSessionState("session-1", envFor(box));
  assert.strictEqual(scanState.taskNotificationTranscriptPath, box.transcript);
  assert.strictEqual(scanState.taskNotificationScanOffset, fs.statSync(box.transcript).size);

  const repeated = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: []
  });
  assert.strictEqual(repeated.status, 0);
  assert.strictEqual(repeated.stdout, "");
  assert.deepStrictEqual(readWorkerSessionState("session-1", envFor(box)), scanState);

  const settled = recordWorkerAcceptance({ taskId: collected.taskId, acceptance: "accepted", env: envFor(box), source: "main-loop" });
  assert.strictEqual(settled.acceptance, "accepted");
});

test("a task notification output file stamps a null transcript path and writes final text", (t) => {
  const box = sandbox(t);
  const workerTranscript = path.join(box.root, "notification-output-file.jsonl");
  const finalMessage = "notification supplied transcript\ndelivery: complete\nverification: passed";
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", requestId: "turn-1", message: { content: [{ type: "text", text: finalMessage }] } })}\n`, "utf8");
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "notification-output-file" }
  });
  const launched = record(box);
  assert.strictEqual(launched.transcriptPath, null);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>${launched.agentId}</task-id>\n<status>completed</status>\n<output-file>${workerTranscript}</output-file>\n</task-notification>` } })}\n`, "utf8");

  run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: []
  });

  const collected = record(box);
  assert.strictEqual(collected.transcriptPath, workerTranscript);
  assert.strictEqual(collected.transportStatus, "done");
  assert.strictEqual(collected.collectionMethod, "task_notification");
  assert.strictEqual(collected.failureKind, null);
  assert.strictEqual(fs.readFileSync(collected.outputFile, "utf8"), finalMessage);
});

test("a completed task notification captures a Codex peer job footer", (t) => {
  const box = sandbox(t);
  const peerJobId = "f".repeat(32);
  const codexState = path.join(box.root, "codex-state");
  const peerJobFile = path.join(codexState, "workspace", "jobs", `${peerJobId}.json`);
  fs.mkdirSync(path.dirname(peerJobFile), { recursive: true });
  fs.writeFileSync(peerJobFile, `${JSON.stringify({ id: peerJobId, status: "error", failureKind: "network" })}\n`, "utf8");
  const workerTranscript = path.join(box.root, "notification-codex-rescue.output");
  const finalMessage = `completed rescue\ncodex-session: session-1\njob: ${peerJobId}\nsemantic: unverified\nstate: done`;
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: finalMessage }] } })}\n`, "utf8");
  const workerDispatch = dispatch(box, { subagent_type: "codex:codex-rescue", prompt: "bounded peer brief" });
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "notification-codex-rescue" }
  });
  const launched = record(box);
  assert.strictEqual(launched.transcriptPath, null);
  const before = record(box);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>${before.agentId}</task-id>\n<status>completed</status>\n<output-file>${workerTranscript}</output-file>\n</task-notification>` } })}\n`, "utf8");

  run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: []
  }, { FUSION_CODEX_STATE: codexState });

  const collected = record(box);
  assert.strictEqual(collected.transcriptPath, workerTranscript);
  assert.strictEqual(collected.transportStatus, "done");
  assert.strictEqual(collected.failureKind, null);
  assert.strictEqual(collected.peerJobId, peerJobId);
  assert.strictEqual(collected.peerEngine, "codex");
  assert.strictEqual(collected.peerFailureKind, "network");
  assert.strictEqual(collected.peerTransportStatus, undefined);
  assert.strictEqual(collected.peerSemanticStatus, undefined);
});

test("an incomplete peer notification captures its job footer from the bounded transcript tail", (t) => {
  const box = sandbox(t);
  const peerJobId = "d".repeat(32);
  const workerTranscript = path.join(box.root, "notification-peer-dangling.output");
  fs.writeFileSync(workerTranscript, [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `partial rescue\njob: ${peerJobId}` }, { type: "tool_use", id: "tool-1" }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }] }, toolUseResult: { content: "done" } })
  ].join("\n") + "\n", "utf8");
  const workerDispatch = dispatch(box, { subagent_type: "codex:codex-rescue", prompt: "bounded peer brief" });
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "notification-peer-dangling" }
  });
  const launched = record(box);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>${launched.agentId}</task-id>\n<status>completed</status>\n<output-file>${workerTranscript}</output-file>\n</task-notification>` } })}\n`, "utf8");

  run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: []
  });

  const incomplete = record(box);
  assert.strictEqual(incomplete.transportStatus, "incomplete");
  assert.strictEqual(incomplete.failureKind, "missing_final_text");
  assert.strictEqual(incomplete.peerJobId, peerJobId);
  assert.strictEqual(incomplete.peerEngine, "codex");
});

test("a completed task notification does not parse peer footers for fusion workers", (t) => {
  const box = sandbox(t);
  const workerTranscript = path.join(box.root, "notification-fast-worker.output");
  const finalMessage = `completed worker\ncodex-session: session-1\njob: ${"e".repeat(32)}\nsemantic: unverified\nstate: done`;
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: finalMessage }] } })}\n`, "utf8");
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "notification-fast-worker", outputFile: workerTranscript }
  });
  const before = record(box);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>${before.agentId}</task-id>\n<status>completed</status>\n</task-notification>` } })}\n`, "utf8");

  run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: []
  });

  const collected = record(box);
  assert.strictEqual(collected.peerJobId, undefined);
  assert.strictEqual(collected.peerEngine, undefined);
  assert.strictEqual(collected.peerTransportStatus, undefined);
  assert.strictEqual(collected.peerSemanticStatus, undefined);
});

test("a completion notification with a dangling tool result remains incomplete and uncollected", (t) => {
  const box = sandbox(t);
  const workerTranscript = path.join(box.root, "notification-dangling.output");
  fs.writeFileSync(workerTranscript, [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "working" }, { type: "tool_use", id: "tool-1" }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }] }, toolUseResult: { content: "done" } })
  ].join("\n") + "\n", "utf8");
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "notification-dangling", outputFile: workerTranscript }
  });
  const before = record(box);
  updateWorkerRecord(before.taskId, envFor(box), (current) => ({ ...current, turns: 5 }));
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>${before.agentId}</task-id>\n<status>completed</status>\n</task-notification>` } })}\n`, "utf8");

  run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: []
  });

  const incomplete = record(box);
  assert.strictEqual(incomplete.transportStatus, "incomplete");
  assert.strictEqual(incomplete.failureKind, "missing_final_text");
  assert.strictEqual(incomplete.turns, 5);
  assert.strictEqual(incomplete.collectionMethod, null);
  assert.strictEqual(incomplete.collectedAt, null);
  assert.strictEqual(incomplete.awaitingVerdict, false);
  assert.strictEqual(incomplete.outputFile, null);
  assert.strictEqual(fs.existsSync(path.join(box.state, "jobs", `${incomplete.taskId}.final.txt`)), false);
});

test("a no-text completion at the turn cap remains a turn limit", (t) => {
  const box = sandbox(t);
  const workerTranscript = path.join(box.root, "notification-turn-limit.output");
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool-1" }] } })}\n`, "utf8");
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "notification-turn-limit", outputFile: workerTranscript }
  });
  const launched = record(box);
  updateWorkerRecord(launched.taskId, envFor(box), (current) => ({ ...current, turns: 100 }));
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>${launched.agentId}</task-id>\n<status>completed</status>\n</task-notification>` } })}\n`, "utf8");

  run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: []
  });

  const incomplete = record(box);
  assert.strictEqual(incomplete.transportStatus, "incomplete");
  assert.strictEqual(incomplete.failureKind, "turn_limit");
  assert.strictEqual(incomplete.turns, 100);
});

test("PostToolUse emits turn wind-down context once at two turns below the cap", (t) => {
  const box = sandbox(t);
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "wind-down",
    agent_type: "fusion:claude-worker"
  });
  const workerTranscript = path.join(box.root, "agent-wind-down.jsonl");
  fs.writeFileSync(workerTranscript, Array.from({ length: 98 }, (_, index) => JSON.stringify({ type: "assistant", requestId: `turn-${index}`, message: { content: [{ type: "text", text: `turn ${index}` }] } })).join("\n") + "\n", "utf8");
  const payload = {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: workerTranscript,
    agent_id: "wind-down",
    agent_type: "fusion:claude-worker",
    tool_name: "Read"
  };

  const first = run(box, payload);
  const firstOutput = JSON.parse(first.stdout);
  assert.match(firstOutput.hookSpecificOutput.additionalContext, /stop making tool calls and write your final deliverable now/);
  assert.strictEqual(record(box).turns, 98);
  const notifiedAt = record(box).windDownContextSentAt;
  assert.ok(notifiedAt);

  const repeated = run(box, payload);
  assert.strictEqual(repeated.stdout, "");
  assert.strictEqual(record(box).windDownContextSentAt, notifiedAt);
});

test("PostToolUse emits token wind-down context once at 85 percent of the cap", (t) => {
  const box = sandbox(t);
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "token-wind-down",
    agent_type: "fusion:claude-worker"
  });
  const workerTranscript = path.join(box.root, "agent-token-wind-down.jsonl");
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", requestId: "token-before", message: { usage: { output_tokens: 163_199 } } })}\n`, "utf8");
  const payload = {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: workerTranscript,
    agent_id: "token-wind-down",
    agent_type: "fusion:claude-worker",
    tool_name: "Read"
  };

  const before = run(box, payload);
  assert.strictEqual(before.stdout, "");
  assert.strictEqual(record(box).tokenWindDownSentAt, undefined);

  fs.appendFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", requestId: "token-threshold", message: { usage: { output_tokens: 1 } } })}\n`, "utf8");
  const threshold = JSON.parse(run(box, payload).stdout).hookSpecificOutput;
  assert.strictEqual(threshold.additionalContext, tagMessage("worker-lifecycle.budget-wind-down", "Token budget wind-down: stop making tool calls and write your final deliverable now."));
  assert.strictEqual(record(box).usage.outputTokens, 163_200);
  const notifiedAt = record(box).tokenWindDownSentAt;
  assert.ok(notifiedAt);

  const repeated = run(box, payload);
  assert.strictEqual(repeated.stdout, "");
  assert.strictEqual(record(box).tokenWindDownSentAt, notifiedAt);
});

test("PostToolUse warns once when a deep reasoner reaches 85 percent of its uncached budget", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box, { subagent_type: "fusion:deep-reasoner", prompt: "fusion-brief: v1\ngoal: inspect one file\nscope: src/a.ts\nacceptance: identify the behavior\n" }));
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    agent_id: "uncached-wind-down",
    agent_type: "fusion:deep-reasoner"
  });
  const taskId = record(box).taskId;
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, usage: { ...current.usage, inputTokens: 815_989, outputTokens: 10, uncachedTokens: 815_999 } }));
  const payload = {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    agent_id: "uncached-wind-down",
    agent_type: "fusion:deep-reasoner",
    tool_name: "Read"
  };
  assert.strictEqual(run(box, payload).stdout, "");
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, usage: { ...current.usage, inputTokens: 815_990, uncachedTokens: 816_000 } }));
  const threshold = JSON.parse(run(box, payload).stdout).hookSpecificOutput;
  assert.strictEqual(threshold.additionalContext, tagMessage("worker-lifecycle.budget-wind-down", "Uncached token budget wind-down: stop making tool calls and write your final deliverable now."));
  const notifiedAt = record(box).uncachedWindDownSentAt;
  assert.ok(notifiedAt);
  assert.strictEqual(run(box, payload).stdout, "");
  assert.strictEqual(record(box).uncachedWindDownSentAt, notifiedAt);
});

test("PostToolUse sends one budget warning per call in output, uncached, turn order", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    agent_id: "combined-wind-down",
    agent_type: "fusion:claude-worker"
  });
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, turns: 98, usage: { ...current.usage, inputTokens: 652_800, outputTokens: 163_200, uncachedTokens: 816_000 } }));
  const payload = {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    agent_id: "combined-wind-down",
    agent_type: "fusion:claude-worker",
    tool_name: "Read"
  };
  for (const message of ["Token budget wind-down", "Uncached token budget wind-down", "Turn budget wind-down"]) {
    const output = JSON.parse(run(box, payload).stdout).hookSpecificOutput.additionalContext;
    assert.strictEqual(output, tagMessage("worker-lifecycle.budget-wind-down", `${message}: stop making tool calls and write your final deliverable now.`));
  }
  assert.strictEqual(run(box, payload).stdout, "");
  assert.ok(record(box).tokenWindDownSentAt);
  assert.ok(record(box).uncachedWindDownSentAt);
  assert.ok(record(box).windDownContextSentAt);
});

test("Stop keeps terminal collection demands blocking without adding settlement demands", (t) => {
  const box = sandbox(t);
  const collecting = createWorkerRecord({
    taskId: `fusion-${"1".repeat(24)}`,
    sessionId: "session-1",
    agentType: "codex:codex-rescue",
    workspaceRoot: box.cwd
  }, envFor(box));
  const outputFile = path.join(box.state, "jobs", `${collecting.taskId}.final.txt`);
  fs.writeFileSync(outputFile, "peer result\n", "utf8");
  updateWorkerRecord(collecting.taskId, envFor(box), (current) => ({ ...current, agentId: "collecting-peer", backgroundTaskId: "collecting-peer", transportStatus: "ready_uncollected", runtimeAsync: true, outputFile }));
  const settling = createWorkerRecord({
    taskId: `fusion-${"2".repeat(24)}`,
    sessionId: "session-1",
    agentType: "fusion:claude-worker",
    workspaceRoot: box.cwd
  }, envFor(box));
  const collectedAt = new Date().toISOString();
  updateWorkerRecord(settling.taskId, envFor(box), (current) => ({ ...current, transportStatus: "done", collectedAt, collectionMethod: WORKER_COLLECTION_METHODS.SUBAGENT_STOP, awaitingVerdict: true, awaitingVerdictArmedAt: collectedAt }));

  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    background_tasks: []
  });

  assert.strictEqual(stopped.stdout.trim().split("\n").length, 1);
  const decision = JSON.parse(stopped.stdout);
  assert.strictEqual(decision.decision, "block");
  assert.match(decision.reason, new RegExp(`Call Read with file_path=${outputFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.doesNotMatch(decision.reason, /no offset or limit/);
  assert.doesNotMatch(decision.reason, new RegExp(settling.taskId));
  assert.doesNotMatch(decision.reason, /\/fusion:stats --record/);
});

test("a recorded verdict clears terminal collection even when collectedAt is empty", (t) => {
  const box = sandbox(t);
  const worker = createWorkerRecord({
    taskId: `fusion-${"8".repeat(24)}`,
    sessionId: "session-1",
    agentType: "fusion:claude-worker",
    workspaceRoot: box.cwd
  }, envFor(box));
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({
    ...current,
    runtimeAsync: true,
    transportStatus: "done",
    awaitingCollection: true,
    collectedAt: null
  }));
  const pending = JSON.parse(stop(box).stdout);
  assert.strictEqual(pending.decision, "block");
  assert.match(pending.reason, /Collect terminal owned task/);

  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({
    ...current,
    acceptance: "accepted",
    acceptanceRecordedAt: new Date().toISOString(),
    awaitingVerdict: false
  }));
  const settled = stop(box);
  assert.strictEqual(settled.status, 0, settled.stderr);
  assert.strictEqual(settled.stdout, "");
  assert.strictEqual(record(box).collectedAt, null);
  assert.strictEqual(readWorkerSessionState("session-1", envFor(box)).stopGate, undefined);
});

test("Stop defers acceptance advice until collected workers have no in-flight sibling", (t) => {
  const box = sandbox(t);
  const first = createSettleOnlyRecord(box, `fusion-${"1".repeat(24)}`);
  const second = createSettleOnlyRecord(box, `fusion-${"2".repeat(24)}`);
  const active = createWorkerRecord({
    taskId: `fusion-${"3".repeat(24)}`,
    sessionId: "session-1",
    agentType: "fusion:claude-worker",
    workspaceRoot: box.cwd
  }, envFor(box));
  updateWorkerRecord(active.taskId, envFor(box), (current) => ({ ...current, agentId: "wave-active", backgroundTaskId: "wave-active", transportStatus: "pending_async" }));

  const emitted = stop(box);
  const advisory = JSON.parse(emitted.stdout).systemMessage;
  assert.strictEqual(JSON.parse(emitted.stdout).decision, undefined);
  assert.match(advisory, new RegExp(active.taskId));
  assert.doesNotMatch(advisory, /Acceptance remains unverified|\/fusion:stats --record/);
  assert.strictEqual(readWorkerSessionState("session-1", envFor(box)).settleOnlyAdvisorySignature, undefined);

  const repeated = stop(box);
  assert.strictEqual(repeated.status, 0);
  assert.strictEqual(repeated.stdout, "");
});

test("Stop blocks one batched settlement demand after the wave drains", (t) => {
  const box = sandbox(t);
  const first = createSettleOnlyRecord(box, `fusion-${"4".repeat(24)}`);
  const second = createSettleOnlyRecord(box, `fusion-${"5".repeat(24)}`);

  const blocked = stop(box);
  const output = JSON.parse(blocked.stdout);
  assert.strictEqual(output.decision, "block");
  assert.strictEqual((output.reason.match(/ --record /g) ?? []).length, 1);
  assert.ok(output.reason.includes(`node "${statsScript}" --record ${first.taskId}=accepted|rejected|unverified ${second.taskId}=accepted|rejected|unverified`));
});

test("a stale collected settlement blocks despite an in-flight sibling", (t) => {
  const box = sandbox(t);
  const settling = createSettleOnlyRecord(box, `fusion-${"6".repeat(24)}`);
  updateWorkerRecord(settling.taskId, envFor(box), (current) => ({ ...current, collectedAt: new Date(Date.now() - 2_000).toISOString() }));
  const active = createWorkerRecord({
    taskId: `fusion-${"7".repeat(24)}`,
    sessionId: "session-1",
    agentType: "fusion:claude-worker",
    workspaceRoot: box.cwd
  }, envFor(box));
  updateWorkerRecord(active.taskId, envFor(box), (current) => ({ ...current, agentId: "stale-wave-active", backgroundTaskId: "stale-wave-active", transportStatus: "pending_async" }));

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    background_tasks: [{ id: "stale-wave-active", type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
  }, { FUSION_SETTLE_DEMAND_STALE_MS: "1" });
  const output = JSON.parse(blocked.stdout);
  assert.strictEqual(output.decision, "block");
  assert.match(output.reason, new RegExp(settling.taskId));
});

test("Stop stays silent after a pending single-worker settlement lands", (t) => {
  const box = sandbox(t);
  const settled = createSettleOnlyRecord(box, `fusion-${"8".repeat(24)}`);
  stop(box);
  recordWorkerAcceptance({ taskId: settled.taskId, acceptance: "accepted", env: envFor(box), source: "main-loop" });
  const quiet = stop(box);
  assert.strictEqual(quiet.stdout, "");
});

test("a delivered completion notification prevents Stop from demanding TaskStop for an expired worker", (t) => {
  const box = sandbox(t);
  const workerTranscript = path.join(box.root, "notification-expired.output");
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "expired worker result" }] } })}\n`, "utf8");
  const limits = { FUSION_WORKER_WALL_CLOCK_MS: "1", FUSION_WORKER_STALL_MS: "999999" };
  const workerDispatch = dispatch(box);
  run(box, workerDispatch, limits);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "notification-expired", outputFile: workerTranscript }
  }, limits);
  const before = record(box);
  updateWorkerRecord(before.taskId, envFor(box, limits), (current) => ({ ...current, startedAt: new Date(Date.now() - 1_000).toISOString() }));
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>${before.agentId}</task-id>\n<status>completed</status>\n</task-notification>` } })}\n`, "utf8");

  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    background_tasks: []
  }, limits);
  assert.strictEqual(stopped.status, 0);
  assert.doesNotMatch(stopped.stdout, /TaskStop/);
  assert.strictEqual(record(box).transportStatus, "done");
  assert.notStrictEqual(record(box).transportStatus, "cancel_requested");
});

test("malformed parent transcript content does not transition a worker during Stop", (t) => {
  const box = sandbox(t);
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "notification-malformed" }
  });
  const before = record(box);
  fs.appendFileSync(box.transcript, "{not valid json}\n", "utf8");

  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: [{ id: before.agentId, type: "subagent", status: "running", agent_type: "fusion:claude-worker" }]
  });
  assert.strictEqual(stopped.status, 0);
  const unchanged = record(box);
  assert.strictEqual(unchanged.transportStatus, "pending_async");
  assert.strictEqual(unchanged.collectionMethod, null);
  assert.strictEqual(unchanged.collectedAt, null);
  assert.strictEqual(unchanged.failureKind, null);
  assert.strictEqual(readWorkerSessionState("session-1", envFor(box)).taskNotificationScanOffset, fs.statSync(box.transcript).size);
});

test("late SubagentStop payloads preserve an accepted collection", (t) => {
  for (const message of ["", "summary\ndelivery: complete\nverification: passed"]) {
    const box = sandbox(t);
    const settled = createAcceptedCollectedRecord(box, `fusion-${message ? "6".repeat(24) : "7".repeat(24)}`, `late-${message ? "full" : "empty"}`);

    const stopped = run(box, {
      hook_event_name: "SubagentStop",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,
      agent_id: settled.agentId,
      agent_type: "fusion:claude-worker",
      stop_hook_active: true,
      last_assistant_message: message
    });
    assert.strictEqual(stopped.stdout, "");
    assert.strictEqual(record(box).transportStatus, "done");
    assert.strictEqual(record(box).acceptance, "accepted");

    const following = stop(box);
    assert.strictEqual(following.stdout, "");
  }
});

test("Stop does not demote a settled record listed as a completed background task", (t) => {
  const box = sandbox(t);
  const settled = createAcceptedCollectedRecord(box, `fusion-${"8".repeat(24)}`, "settled-background");

  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    background_tasks: [{ id: settled.agentId, type: "subagent", status: "completed", agent_type: "fusion:claude-worker" }]
  });
  assert.strictEqual(stopped.stdout, "");
  assert.strictEqual(record(box).transportStatus, "done");
  assert.strictEqual(record(box).acceptance, "accepted");
});

test("a queued verdict settles at the notification-driven terminal transition", (t) => {
  const box = sandbox(t);
  const workerTranscript = path.join(box.root, "queued-notification.output");
  const finalMessage = "notification result\ndelivery: complete\nverification: passed";
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: finalMessage }] } })}\n`, "utf8");
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "queued-notification", outputFile: workerTranscript }
  });
  const queued = recordWorkerAcceptance({ taskId: record(box).taskId, acceptance: "accepted", env: envFor(box), source: "main-loop" });
  assert.strictEqual(queued.queued, true);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>queued-notification</task-id>\n<status>completed</status>\n</task-notification>` } })}\n`, "utf8");

  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: []
  });
  assert.match(JSON.parse(stopped.stdout).hookSpecificOutput.additionalContext, WAVE_REVIEW_ADVISORY);
  assert.doesNotMatch(stopped.stdout, /still in flight/);
  const settled = record(box);
  assert.strictEqual(settled.transportStatus, "done");
  assert.strictEqual(settled.acceptance, "accepted");
  assert.strictEqual(settled.awaitingVerdict, false);
  assert.strictEqual(settled.pendingVerdict, undefined);
});

test("a completion notification reconciled during Stop does not emit an in-flight advisory", (t) => {
  const box = sandbox(t);
  const workerTranscript = path.join(box.root, "stop-notification.output");
  const finalMessage = "notification result\ndelivery: complete\nverification: passed";
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: finalMessage }] } })}\n`, "utf8");
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "stop-notification", outputFile: workerTranscript }
  });
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "<task-notification>\n<task-id>stop-notification</task-id>\n<status>completed</status>\n</task-notification>" } })}\n`, "utf8");

  const stopped = stop(box);

  assert.strictEqual(stopped.status, 0);
  assert.doesNotMatch(stopped.stdout, /still in flight/);
  assert.strictEqual(record(box).transportStatus, "done");
  assert.strictEqual(record(box).collectionMethod, WORKER_COLLECTION_METHODS.TASK_NOTIFICATION);
});

test("in-flight advisory re-verification excludes a record collected after the initial scan", (t) => {
  const box = sandbox(t);
  const worker = createWorkerRecord({
    taskId: `fusion-${"b".repeat(24)}`,
    sessionId: "session-1",
    agentType: "fusion:claude-worker",
    workspaceRoot: box.cwd
  }, envFor(box));
  const candidate = updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId: "reverify-collected", backgroundTaskId: "reverify-collected", transportStatus: "pending_async" }));
  const collectedAt = new Date().toISOString();
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({
    ...current,
    transportStatus: "done",
    collectedAt,
    collectionMethod: WORKER_COLLECTION_METHODS.TASK_NOTIFICATION,
    acceptance: "accepted",
    acceptanceRecordedAt: collectedAt,
    awaitingVerdict: false
  }));

  assert.deepStrictEqual(reverifyInFlightRecords([candidate], [{ id: "reverify-collected", status: "running" }], envFor(box)), []);
});

test("cancellation demand re-verification excludes a record that turned done on disk", (t) => {
  const box = sandbox(t);
  const worker = createWorkerRecord({
    taskId: `fusion-${"d".repeat(24)}`,
    sessionId: "session-1",
    agentType: "fusion:claude-worker",
    workspaceRoot: box.cwd
  }, envFor(box));
  const candidate = updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId: "reverify-cancellation", backgroundTaskId: "reverify-cancellation", transportStatus: "cancel_requested", failureKind: "timeout" }));
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, transportStatus: "done", finishedAt: new Date().toISOString() }));

  assert.deepStrictEqual(reverifyCancellationRecords([candidate], envFor(box)), []);
});

test("queued accepted verdicts re-arm settlement after cancelled and incomplete hook transitions", (t) => {
  const cancelled = sandbox(t);
  run(cancelled, dispatch(cancelled));
  run(cancelled, {
    ...dispatch(cancelled),
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "queued-cancelled" }
  });
  recordWorkerAcceptance({ taskId: record(cancelled).taskId, acceptance: "accepted", env: envFor(cancelled), source: "main-loop" });
  run(cancelled, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: cancelled.cwd,
    transcript_path: cancelled.transcript,
    tool_name: "TaskStop",
    tool_input: { task_id: "queued-cancelled" },
    tool_response: { status: "cancelled" }
  });

  const cancelledRecord = record(cancelled);
  assert.strictEqual(cancelledRecord.transportStatus, "cancelled");
  assert.strictEqual(cancelledRecord.acceptance, "unverified");
  assert.strictEqual(cancelledRecord.awaitingVerdict, true);
  assert.strictEqual(cancelledRecord.pendingVerdict, undefined);
  assert.match(cancelledRecord.pendingVerdictError, /transport status is cancelled/);

  const incomplete = sandbox(t);
  run(incomplete, dispatch(incomplete));
  run(incomplete, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: incomplete.cwd,
    transcript_path: incomplete.transcript,
    agent_id: "queued-incomplete",
    agent_type: "fusion:claude-worker"
  });
  recordWorkerAcceptance({ taskId: record(incomplete).taskId, acceptance: "accepted", env: envFor(incomplete), source: "main-loop" });
  run(incomplete, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: incomplete.cwd,
    transcript_path: incomplete.transcript,
    agent_id: "queued-incomplete",
    agent_type: "fusion:claude-worker",
    stop_hook_active: true,
    last_assistant_message: "partial result"
  });

  const incompleteRecord = record(incomplete);
  assert.strictEqual(incompleteRecord.transportStatus, "incomplete");
  assert.strictEqual(incompleteRecord.acceptance, "unverified");
  assert.strictEqual(incompleteRecord.awaitingVerdict, true);
  assert.strictEqual(incompleteRecord.pendingVerdict, undefined);
  assert.match(incompleteRecord.pendingVerdictError, /transport status is incomplete/);
});

test("a queued rejected done transition records the linked engine verdict with a semantic failure kind", (t) => {
  const box = sandbox(t);
  const peerJobId = "d".repeat(32);
  seedCodexJobs(box, [peerJobId]);
  const argsFile = path.join(box.root, "codex-companion-args.json");
  const companion = writeCodexAcceptanceCompanion(box);
  const workerTranscript = path.join(box.root, "queued-peer-notification.output");
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "peer result\ndelivery: complete\nverification: passed" }] } })}\n`, "utf8");
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "queued-peer-notification", outputFile: workerTranscript }
  });
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, peerEngine: "codex", peerJobId, peerTransportStatus: "done" }));
  recordWorkerAcceptance({ taskId: record(box).taskId, acceptance: "rejected", env: envFor(box), source: "main-loop", reason: "The result did not meet the requested behavior.", failureKind: "wrong_approach" });
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "<task-notification>\n<task-id>queued-peer-notification</task-id>\n<status>completed</status>\n</task-notification>" } })}\n`, "utf8");

  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: []
  }, { FUSION_CODEX_COMPANION: companion, FUSION_TEST_CODEX_COMPANION_ARGS: argsFile });

  assert.doesNotMatch(JSON.parse(stopped.stdout || "{}").hookSpecificOutput?.additionalContext ?? "", WAVE_REVIEW_ADVISORY);
  const settled = record(box);
  assert.strictEqual(settled.transportStatus, "done");
  assert.strictEqual(settled.acceptance, "rejected");
  assert.strictEqual(settled.acceptanceFailureKind, "wrong_approach");
  assert.strictEqual(settled.engineSettlementError, undefined);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(argsFile, "utf8")), ["record-acceptance", "--job-id", peerJobId, "--acceptance", "rejected", "--source", "main-loop", "--reason", "The result did not meet the requested behavior.", "--failure-kind", "wrong_approach"]);
});

test("next queued verdict settles every unsettled peer job without resettling earlier continuations", (t) => {
  const box = sandbox(t);
  const earlierId = "a".repeat(32);
  const firstId = "b".repeat(32);
  const nextId = "c".repeat(32);
  seedCodexJobs(box, [earlierId, firstId, nextId]);
  const argsFile = path.join(box.root, "codex-companion-args.jsonl");
  const companion = path.join(box.root, "codex-companion-log.mjs");
  fs.writeFileSync(companion, 'import fs from "node:fs";\nfs.appendFileSync(process.env.FUSION_TEST_CODEX_COMPANION_ARGS, JSON.stringify(process.argv.slice(2)) + "\\n");\n');
  const taskId = `fusion-${"4".repeat(24)}`;
  const worker = createWorkerRecord({ taskId, sessionId: "session-1", agentType: "codex:codex-rescue", workspaceRoot: box.cwd }, envFor(box));
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({
    ...current,
    agentId: "unsettled-peer",
    backgroundTaskId: "unsettled-peer",
    transportStatus: "done",
    collectedAt: new Date().toISOString(),
    peerEngine: "codex",
    peerTransportStatus: "done",
    peerJobId: firstId,
    peerJobIds: [earlierId, firstId],
    continuations: [{ peerJobIds: [earlierId], acceptance: "accepted" }]
  }));
  const sent = run(box, { hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "unsettled-peer", message: "continue" }, tool_response: { success: true, resumedAgentId: "unsettled-peer" } });
  assert.strictEqual(sent.status, 0, sent.stderr);
  assert.deepStrictEqual(record(box).continuations.map((round) => round.peerJobIds), [[earlierId]]);
  assert.strictEqual(record(box).peerJobId, firstId);
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, peerJobId: nextId, peerJobIds: [earlierId, firstId, nextId] }));
  const queued = recordWorkerAcceptance({ taskId, acceptance: "rejected", env: envFor(box), source: "main-loop", reason: "missed the requirement", failureKind: "wrong_approach" });
  assert.strictEqual(queued.queued, true);
  const outputFile = path.join(box.root, "unsettled-peer.output");
  fs.writeFileSync(outputFile, `job: ${nextId}\nstate: done`);
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, outputFile, transportStatus: "ready_uncollected" }));
  const collected = run(box, {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    cwd: box.cwd,
    tool_name: "Read",
    tool_input: { file_path: outputFile },
    tool_response: { status: "completed", content: `job: ${nextId}\nstate: done` }
  }, { FUSION_CODEX_COMPANION: companion, FUSION_TEST_CODEX_COMPANION_ARGS: argsFile });
  assert.strictEqual(collected.status, 0, collected.stderr);
  assert.strictEqual(record(box).acceptance, "rejected");
  assert.strictEqual(record(box).engineSettlementError, undefined);
  const jobIds = fs.readFileSync(argsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)[2]);
  assert.deepStrictEqual(jobIds, [firstId, nextId]);
});

test("the peer wrapper SubagentStop matcher reaches job footer collection", (t) => {
  const box = sandbox(t);
  const peerJobId = "a".repeat(32);
  const hooks = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugins", "fusion", "hooks", "hooks.json"), "utf8")).hooks;
  assert.ok(hooks.SubagentStop.some((group) => group.matcher.includes("grok:grok-rescue")));
  const peerDispatch = dispatch(box, { subagent_type: "grok:grok-rescue", prompt: "bounded peer brief" });
  run(box, peerDispatch);
  run(box, {
    ...peerDispatch,
    hook_event_name: "PostToolUse",
    tool_response: { isAsync: true, status: "async_launched", agentId: "peer-wrapper-stop" }
  });
  run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "peer-wrapper-stop",
    agent_type: "grok:grok-rescue",
    stop_hook_active: false,
    last_assistant_message: `peer complete\njob: ${peerJobId}\ndelivery: complete\nverification: passed`
  });
  assert.strictEqual(record(box).peerJobId, peerJobId);
  assert.strictEqual(record(box).peerEngine, "grok");
});

test("hooks configuration wires lifecycle events through an executable shell command", () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugins", "fusion", "hooks", "hooks.json"), "utf8")).hooks;
  for (const event of ["PreToolUse", "PostToolUse", "PostToolUseFailure", "SubagentStart", "SubagentStop", "Stop", "SessionEnd"]) {
    const handlers = hooks[event].flatMap((group) => group.hooks).filter((hook) => hook.command?.includes("worker-lifecycle.mjs"));
    assert.ok(handlers.length > 0, event);
    assert.ok(handlers.every((handler) => handler.command === 'command -v node >/dev/null 2>&1 || exit 0; node "${CLAUDE_PLUGIN_ROOT}/scripts/worker-lifecycle.mjs"'));
  }
  const dispatchHandlers = hooks.PostToolUse.flatMap((group) => group.hooks.map((hook) => ({ matcher: group.matcher, command: hook.command }))).filter((hook) => hook.command?.includes("fusion-hook.mjs"));
  assert.deepStrictEqual(dispatchHandlers, [
    { matcher: "^(Agent|Task|Bash|SendMessage)$", command: 'command -v node >/dev/null 2>&1 || exit 0; node "${CLAUDE_PLUGIN_ROOT}/scripts/fusion-hook.mjs"' },
    { matcher: "^(Edit|Write|NotebookEdit|MultiEdit)$", command: 'command -v node >/dev/null 2>&1 || exit 0; node "${CLAUDE_PLUGIN_ROOT}/scripts/fusion-hook.mjs"' }
  ]);
});

test("cancellation demand predicate covers both disjuncts and terminal-ready exclusions", () => {
  const cases = [
    [{ transportStatus: "cancel_requested" }, true],
    [{ transportStatus: "pending_async", userBackgroundAuthorized: false, stopBlockCount: 6 }, true],
    [{ transportStatus: "pending_async", userBackgroundAuthorized: false, stopBlockCount: 5 }, false],
    [{ transportStatus: "pending_async", userBackgroundAuthorized: true, stopBlockCount: 6 }, false],
    [{ transportStatus: "ready_uncollected", userBackgroundAuthorized: false, stopBlockCount: 6 }, false],
    [{ transportStatus: "ready_background", userBackgroundAuthorized: false, stopBlockCount: 6 }, false]
  ];

  for (const [record, expected] of cases) {
    assert.strictEqual(needsCancellation(record), expected);
  }
});

test("runtime task absence uses runtime visibility or cancellation attempts", () => {
  const record = { backgroundTaskId: "runtime-task", cancelAttemptCount: 0 };

  assert.strictEqual(runtimeTaskMissing(record, true, [{ id: "runtime-task" }]), false);
  assert.strictEqual(runtimeTaskMissing(record, true, []), true);
  assert.strictEqual(runtimeTaskMissing({ cancelAttemptCount: 0 }, false, []), false);
  assert.strictEqual(runtimeTaskMissing({ cancelAttemptCount: 1 }, false, []), false);
  assert.strictEqual(runtimeTaskMissing({ cancelAttemptCount: 2 }, false, []), true);
});

test("settle-only predicate keeps only pending settlement records", () => {
  const records = [
    { taskId: "pending", completionContract: "worker", transportStatus: "done", collectedAt: "2026-07-28T00:00:00.000Z", awaitingVerdict: true },
    { taskId: "settled", completionContract: "worker", transportStatus: "done", collectedAt: "2026-07-28T00:00:00.000Z", awaitingVerdict: false }
  ];

  assert.deepStrictEqual(settleOnlyRecords(records), [records[0]]);
});

test("cancellation demand and re-verification agree for an uncollected failed record", (t) => {
  const box = sandbox(t);
  const worker = createWorkerRecord({
    taskId: `fusion-${"e".repeat(24)}`,
    sessionId: "session-1",
    agentType: "fusion:claude-worker",
    workspaceRoot: box.cwd
  }, envFor(box));
  const candidate = updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, transportStatus: "failed", stopBlockCount: 6 }));

  assert.strictEqual(needsCancellation(candidate), true);
  assert.deepStrictEqual(reverifyCancellationRecords([candidate], envFor(box)).map((record) => record.taskId), [candidate.taskId]);
});

test("peer wrapper launches are denied while the host runs its peer capacity", (t) => {
  const box = sandbox(t);
  const capacity = Math.max(2, Math.floor(os.totalmem() / (3 * 1024 ** 3)));
  for (let index = 0; index < capacity; index += 1) {
    createWorkerRecord({ taskId: `fusion-host-peer-${index}`, sessionId: `other-session-${index % 2}`, agentType: "codex:codex-rescue", workspaceRoot: box.workDir ?? box.root, limits: { stallMs: 600_000 } }, envFor(box));
  }
  const denied = JSON.parse(run(box, dispatch(box, { subagent_type: "grok:grok-rescue", prompt: "bounded peer brief" })).stdout).hookSpecificOutput;
  assert.strictEqual(denied.permissionDecision, "deny");
  assert.match(denied.permissionDecisionReason, /Host peer capacity reached/);
  assert.ok(denied.permissionDecisionReason.endsWith(messageTag("worker-lifecycle.host-capacity-deny")));
  updateWorkerRecord("fusion-host-peer-0", envFor(box), (record) => ({ ...record, transportStatus: "done" }));
  const allowed = run(box, dispatch(box, { subagent_type: "grok:grok-rescue", prompt: "bounded peer brief" })).stdout;
  assert.ok(!allowed || JSON.parse(allowed).hookSpecificOutput.permissionDecision !== "deny");
});

test("Read collects a wrapper API Error as infrastructure death at its last liveness", (t) => {
  const box = sandbox(t);
  const worker = createWorkerRecord({ taskId: `fusion-${"a".repeat(24)}`, sessionId: "session-1", agentType: "codex:codex-rescue", workspaceRoot: box.cwd, createdAt: "2026-11-17T14:49:00.000Z" }, envFor(box));
  const outputFile = path.join(box.root, "api-error.output");
  const message = "API Error: Can't reach the API server (ENOTFOUND)";
  fs.writeFileSync(outputFile, message);
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId: "api-error-worker", transportStatus: "ready_uncollected", runtimeAsync: true, outputFile, startedAt: "2026-11-17T14:49:00.000Z", lastLivenessAt: "2026-11-17T14:50:00.000Z", lastProgressAt: "2026-11-17T14:49:30.000Z" }));
  const result = run(box, {
    hook_event_name: "PostToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript,
    tool_name: "Read",
    tool_input: { file_path: outputFile },
    tool_response: { content: [{ type: "text", text: message }] }
  });
  assert.strictEqual(result.status, 0, result.stderr);
  const settled = record(box);
  assert.strictEqual(settled.transportStatus, "failed");
  assert.strictEqual(settled.failureKind, "delivery");
  assert.strictEqual(settled.infraFailure, true);
  assert.strictEqual(settled.acceptance, "rejected");
  assert.strictEqual(settled.collectionMethod, "output_file_read");
  assert.strictEqual(settled.finishedAt, "2026-11-17T14:50:00.000Z");
});

test("Stop discovers a wrapper API death without counting the delay before its sweep", (t) => {
  const box = sandbox(t);
  const worker = createWorkerRecord({ taskId: `fusion-${"b".repeat(24)}`, sessionId: "session-1", agentType: "grok:grok-rescue", workspaceRoot: box.cwd, createdAt: "2026-11-17T14:49:00.000Z" }, envFor(box));
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId: "late-sweep", transportStatus: "running", startedAt: "2026-11-17T14:49:00.000Z", lastLivenessAt: "2026-11-17T14:49:30.000Z", lastProgressAt: "2026-11-17T14:50:00.000Z" }));
  run(box, { hook_event_name: "Stop", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, background_tasks: [{ id: "late-sweep", type: "subagent", status: "failed", summary: "API Error: Can't reach the API server (ENOTFOUND)" }] });
  assert.strictEqual(record(box).finishedAt, "2026-11-17T14:50:00.000Z");
  assert.strictEqual(record(box).acceptance, "rejected");
});

test("wrapper API death finish times preserve terminal evidence and reject invalid liveness", (t) => {
  const box = sandbox(t);
  const now = "2026-11-18T00:39:00.000Z";
  const worker = { agentType: "codex:codex-rescue", transportStatus: "running", startedAt: "2026-11-17T14:49:00.000Z", lastLivenessAt: "invalid", lastProgressAt: "2026-11-19T00:00:00.000Z" };
  assert.strictEqual(settleWrapperApiDeath(worker, "API Error: ENOTFOUND", now, envFor(box)).finishedAt, now);
  assert.strictEqual(settleWrapperApiDeath({ ...worker, finishedAt: "2026-11-17T14:50:00.000Z" }, "API Error: ENOTFOUND", now, envFor(box)).finishedAt, "2026-11-17T14:50:00.000Z");
  assert.strictEqual(settleWrapperApiDeath({ ...worker, lastLivenessAt: "2026-11-17T14:50:00.000Z", lastActivityAt: now }, "API Error: ENOTFOUND", now, envFor(box)).finishedAt, "2026-11-17T14:50:00.000Z");
  assert.strictEqual(settleWrapperApiDeath(worker, "The report quotes this error:\nAPI Error: ENOTFOUND", now, envFor(box)), worker);
});

test("Codex dispatch records retain the effective quoted or relative cwd after prestaging", (t) => {
  for (const argument of ["--cwd 'work tree'", '--cwd="work tree"', ""]) {
    const box = sandbox(t);
    const payload = dispatch(box, { subagent_type: "codex:codex-rescue", prompt: `${argument} --write -- bounded package` });
    const worktree = path.join(box.cwd, "work tree");
    fs.mkdirSync(worktree);
    run(box, payload);
    run(box, { ...payload, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "cwd-wrapper" } });
    assert.strictEqual(record(box).companionCwd, argument ? worktree : box.cwd);
    assert.strictEqual(record(box).workspaceRoot, box.cwd);
  }
});

test("a resumed Codex wrapper reserves and retains its continuation cwd", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"c".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "cwd-continuation", "codex:codex-rescue");
  const message = "--cwd 'next worktree' -- bounded follow up";
  const input = { hook_event_name: "PreToolUse", session_id: "session-1", tool_use_id: "cwd-resume", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: { to: "cwd-continuation", message } };
  const pre = run(box, input);
  assert.strictEqual(pre.status, 0, pre.stderr);
  assert.strictEqual(pre.stdout, "");
  run(box, { ...input, hook_event_name: "PostToolUse", tool_response: { resumedAgentId: "cwd-continuation" } });
  assert.strictEqual(record(box).companionCwd, path.join(box.cwd, "next worktree"));
  const denied = run(box, { ...dispatch(box, { subagent_type: "codex:codex-rescue", prompt: message }), tool_use_id: "cwd-collision" });
  assert.strictEqual(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.match(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecisionReason, /isolated worktree/);
});

test("Codex write sizing warns from 3 KB while other briefs retain the 8 KiB threshold", (t) => {
  for (const [agentType, options, bytes, warning] of [
    ["codex:codex-rescue", "--write -- ", 2999, false],
    ["codex-rescue", "--write -- ", 3000, true],
    ["codex:codex-rescue", "--write -- sizing: large\n", 7000, true],
    ["codex:codex-rescue", "-- consult mentions --write\n", 7000, false],
    ["grok:grok-rescue", "--write -- ", 7000, false],
    ["grok:grok-rescue", "--write -- ", 8193, true]
  ]) {
    const box = sandbox(t);
    const prompt = options + "x".repeat(bytes - Buffer.byteLength(options));
    const result = run(box, dispatch(box, { subagent_type: agentType, prompt }));
    assert.strictEqual(result.status, 0, result.stderr);
    const output = result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
    assert.notStrictEqual(output?.permissionDecision, "deny");
    assert.strictEqual(/Sizing advisory/.test(output?.additionalContext ?? ""), warning, `${agentType} ${bytes}`);
    if (warning && agentType.startsWith("codex")) {
      assert.match(output.additionalContext, /20%.*24%.*59%.*3%/);
      assert.match(output.additionalContext, /Split this package into briefs under 3 KB/);
    }
  }
});

test("Codex writes at max effort get an effort advisory", (t) => {
  for (const [options, warning] of [["--write --effort max -- ", true], ["--write --effort=max -- ", true], ["--write --effort xhigh -- ", false], ["--effort max -- ", false]]) {
    const box = sandbox(t);
    const result = run(box, dispatch(box, { subagent_type: "codex:codex-rescue", prompt: `${options}small package` }));
    assert.strictEqual(result.status, 0, result.stderr);
    const output = result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
    assert.strictEqual(/Effort advisory: Codex writes at --effort max/.test(output?.additionalContext ?? ""), warning, options);
  }
});

test("peer rescue handbacks deny placeholders and allow completed reports", (t) => {
  const box = sandbox(t);
  for (const agent_type of ["codex:codex-rescue", "codex-rescue", "grok:grok-rescue", "grok-rescue", "cursor:cursor-rescue", "devin:devin-rescue"]) {
    for (const message of ["waiting on bg-123", "await-output: pending"]) {
      const result = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, agent_id: "peer", agent_type, tool_name: "SubagentHandback", tool_input: { message } });
      const decision = JSON.parse(result.stdout).hookSpecificOutput;
      assert.strictEqual(decision.permissionDecision, "deny", agent_type);
      assert.match(decision.permissionDecisionReason, /Keep running the await operation/);
    }
    assert.strictEqual(run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, agent_id: "peer", agent_type, tool_name: "SubagentHandback", tool_input: { message: `report\njob: ${"a".repeat(32)}\nstate: done` } }).stdout, "");
  }
  assert.strictEqual(run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, agent_id: "managed", agent_type: "grok:grok-review-runner", tool_name: "SubagentHandback", tool_input: { message: "await-output: pending" } }).stdout, "");
});

test("failed Claude usage notifications stop the next same-agent dispatch before launch", (t) => {
  const box = sandbox(t);
  const workerTranscript = handbackWorker(box, "quota-worker", "coverage", "fusion:deep-reasoner");
  const reset = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
  const message = `You've hit your Fable limit · resets ${reset}`;
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: message }] } })}\n`);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "<task-notification><task-id>quota-worker</task-id><status>failed</status><summary>task_failed</summary></task-notification>" } })}\n`);
  const denied = run(box, { ...dispatch(box, { subagent_type: "fusion:deep-reasoner" }), tool_use_id: "quota-retry" });
  assert.strictEqual(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.match(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecisionReason, /Fable usage limit until .*; rerun with model: opus to use Opus 5\.5 meanwhile/);
  const failed = record(box);
  assert.strictEqual(failed.failureKind, "quota");
  assert.strictEqual(failed.infraFailure, true);
  assert.strictEqual(failed.quotaModelFamily, "fable");
  assert.strictEqual(failed.quotaResetAt, reset);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "use fusion:deep-reasoner" } })}\n`);
  const bypassed = run(box, { ...dispatch(box, { subagent_type: "fusion:deep-reasoner" }), tool_use_id: "quota-user-retry" });
  assert.strictEqual(JSON.parse(bypassed.stdout).hookSpecificOutput.permissionDecision, "allow");
});

test("Claude quota notifications admit an explicit different model family for the same agent", (t) => {
  const box = sandbox(t);
  const workerTranscript = handbackWorker(box, "quota-worker", "coverage", "fusion:deep-reasoner");
  const reset = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `You've hit your Fable limit · resets ${reset}` }] } })}\n`);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "<task-notification><task-id>quota-worker</task-id><status>failed</status><summary>task_failed</summary></task-notification>" } })}\n`);
  for (const model of ["fable", "claude-fable-5-1"]) {
    const denied = run(box, { ...dispatch(box, { subagent_type: "deep-reasoner", model }), tool_use_id: `retry-${model}` });
    assert.strictEqual(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  }
  const fallback = run(box, { ...dispatch(box, { subagent_type: "deep-reasoner", model: "opus" }), tool_use_id: "quota-opus-retry" });
  const output = JSON.parse(fallback.stdout).hookSpecificOutput;
  assert.strictEqual(output.permissionDecision, "allow");
  assert.strictEqual(output.updatedInput.model, "opus");
  const workers = readWorkerRecords(envFor(box));
  assert.strictEqual(workers.length, 2);
  assert.strictEqual(workers.find((worker) => worker.dispatchToolUseId === "quota-opus-retry").requestedModel, "opus");
});

test("Claude usage reset parsing supports dates, clock times, and the one hour fallback", () => {
  const now = "2026-11-18T10:00:00.000Z";
  const worker = { agentType: "fusion:deep-reasoner", failureKind: "task_failed" };
  for (const [suffix, reset] of [
    [" · resets Nov 21", new Date(2026, 10, 21).toISOString()],
    [" · resets Jan 2", new Date(2027, 0, 2).toISOString()],
    [" · resets 3pm (Asia/Taipei)", "2026-11-19T07:00:00.000Z"],
    [" · resets 12:30pm (UTC)", "2026-11-18T12:30:00.000Z"],
    [" · resets Nov 21 at 12am (Asia/Taipei)", "2026-11-20T16:00:00.000Z"],
    [" · resets Nov 21, 2026 at 12:30pm (UTC)", "2026-11-21T12:30:00.000Z"],
    [" · resets Jan 2 at 1am (Asia/Taipei)", "2027-01-01T17:00:00.000Z"],
    [" · resets eventually", "2026-11-18T11:00:00.000Z"],
    ["", "2026-11-18T11:00:00.000Z"]
  ]) {
    const classified = withClaudeQuotaFailure(worker, `You've hit your Fable limit${suffix}`, now);
    assert.strictEqual(classified.failureKind, "quota");
    assert.strictEqual(classified.infraFailure, true);
    assert.strictEqual(classified.quotaModelFamily, "fable");
    assert.strictEqual(classified.quotaResetAt, reset);
  }
  assert.strictEqual(withClaudeQuotaFailure(worker, "ordinary task failure", now), worker);
  assert.strictEqual(withClaudeQuotaFailure(worker, "The report quotes this error: You've hit your limit", now), worker);
  assert.strictEqual(withClaudeQuotaFailure({ ...worker, startedAt: "2026-11-17T14:49:00.000Z", lastLivenessAt: "2026-11-17T14:50:00.000Z" }, "You've hit your Fable limit", now).quotaResetAt, "2026-11-17T15:50:00.000Z");
  assert.strictEqual(withClaudeQuotaFailure({ ...worker, startedAt: "2026-11-18T09:00:00.000Z", lastLivenessAt: "2026-11-18T10:00:00.000Z" }, "You've hit your Fable limit · resets Nov 21", "2026-11-22T00:00:00.000Z").quotaResetAt, new Date(2026, 10, 21).toISOString());
  const peer = { agentType: "codex:codex-rescue" };
  assert.strictEqual(withClaudeQuotaFailure(peer, "You've hit your limit", now), peer);
});

test("Claude quota records identify the limited family from the error or dispatched model", () => {
  const now = "2026-11-18T10:00:00.000Z";
  const worker = { agentType: "fusion:deep-reasoner" };
  assert.strictEqual(withClaudeQuotaFailure({ ...worker, resolvedModel: "claude-opus-5-5" }, "Usage limit reached", now).quotaModelFamily, "opus");
  assert.strictEqual(withClaudeQuotaFailure({ ...worker, requestedModel: "sonnet" }, "You've hit your limit", now).quotaModelFamily, "sonnet");
  assert.strictEqual(withClaudeQuotaFailure({ ...worker, requestedModel: "fable", resolvedModel: "claude-opus-5-5" }, "Usage limit exceeded", now).quotaModelFamily, "opus");
  assert.strictEqual(withClaudeQuotaFailure({ ...worker, resolvedModel: "claude-opus-5-5" }, "You've hit your Fable limit", now).quotaModelFamily, "fable");
  assert.strictEqual(withClaudeQuotaFailure(worker, "You've hit your limit", now).quotaModelFamily, null);
});

test("Claude quota detection accepts mid-line API errors only from harness fields", () => {
  const now = "2026-11-17T00:00:00.000Z";
  const worker = { agentType: "fusion:deep-reasoner" };
  const evidence = "Analysis: the fixture contains API error: You've hit your Fable limit · resets Nov 21 at 12am (Asia/Taipei)\ndelivery: complete\ncoverage: complete";
  assert.strictEqual(withClaudeQuotaFailure(worker, evidence, now), worker);
  const reported = { ...worker, finalText: evidence };
  assert.strictEqual(withClaudeQuotaFailure(reported, null, now), reported);
  const summary = "Agent \"X\" failed: Agent terminated early due to an API error: You've hit your Fable limit · resets Nov 21 at 12am (Asia/Taipei) (error type rate_limit, HTTP 429, ...)";
  for (const field of ["notificationSummary", "statusDetail"]) {
    const classified = withClaudeQuotaFailure({ ...worker, [field]: summary }, evidence, now);
    assert.strictEqual(classified.failureKind, "quota");
    assert.strictEqual(classified.quotaModelFamily, "fable");
    assert.strictEqual(classified.quotaResetAt, "2026-11-20T16:00:00.000Z");
  }
  for (const message of ["You've hit your Fable limit", "error: You've hit your Fable limit", "report\nYou've hit your Fable limit"]) {
    assert.strictEqual(withClaudeQuotaFailure(worker, message, now).failureKind, "quota");
    assert.strictEqual(withClaudeQuotaFailure({ ...worker, finalText: message }, null, now).failureKind, "quota");
  }
});

test("Claude dated quota resets retain recently elapsed times and roll across the year", (t) => {
  for (const [reference, resetText, expected] of [
    ["2026-11-21T00:00:01Z", "Nov 21 at 12am (UTC)", "2026-11-21T00:00:00.000Z"],
    ["2026-11-21T00:00:01Z", "Nov 21", new Date(2026, 10, 21).toISOString()],
    ["2026-11-28T00:00:00Z", "Nov 21 at 12am (UTC)", "2026-11-21T00:00:00.000Z"],
    ["2026-12-30T00:00:00Z", "Jan 2 at 12am (UTC)", "2027-01-02T00:00:00.000Z"],
    ["2026-12-30T00:00:00Z", "Jan 2", new Date(2027, 0, 2).toISOString()],
    ["2026-11-21T00:00:01Z", "12am (UTC)", "2026-11-22T00:00:00.000Z"]
  ]) {
    const box = sandbox(t);
    const worker = createWorkerRecord({ taskId: `fusion-${"e".repeat(24)}`, sessionId: "session-1", agentType: "fusion:deep-reasoner", workspaceRoot: box.cwd }, envFor(box));
    const failed = withClaudeQuotaFailure({ ...worker, transportStatus: "failed", finishedAt: reference }, `You've hit your Fable limit · resets ${resetText}`, reference);
    assert.strictEqual(failed.quotaResetAt, expected, resetText);
    updateWorkerRecord(worker.taskId, envFor(box), () => failed);
    const denied = engineInfraDenial("session-1", "fusion:deep-reasoner", "", envFor(box), Date.parse(reference), "", "fable");
    if (Date.parse(expected) <= Date.parse(reference)) assert.strictEqual(denied, null);
    else assert.match(denied, /usage limit until/);
  }
});

test("Claude quota resets choose the next occurrence of a repeated local time", () => {
  const worker = { agentType: "fusion:deep-reasoner" };
  for (const resetText of ["Nov 1, 2026 at 1:30am (America/New_York)", "Nov 1 at 1:30am (America/New_York)"]) {
    for (const [reference, expected] of [
      ["2026-11-01T05:00:00Z", "2026-11-01T05:30:00.000Z"],
      ["2026-11-01T05:30:00Z", "2026-11-01T06:30:00.000Z"],
      ["2026-11-01T05:45:00Z", "2026-11-01T06:30:00.000Z"],
      ["2026-11-01T06:30:00Z", "2026-11-01T06:30:00.000Z"],
      ["2026-11-01T06:45:00Z", "2026-11-01T06:30:00.000Z"]
    ]) {
      const classified = withClaudeQuotaFailure(worker, `You've hit your Fable limit · resets ${resetText}`, reference);
      assert.strictEqual(classified.quotaResetAt, expected, `${resetText}: ${reference}`);
    }
  }
});

test("Claude harness quota summaries preserve model family and dated reset times", (t) => {
  const now = "2026-11-17T10:00:00.000Z";
  for (const [phrase, modelFields, family, clock, reset] of [
    ["Fable", { resolvedModel: "claude-opus-5-5" }, "fable", "12am", "2026-11-20T16:00:00.000Z"],
    ["weekly", { resolvedModel: "claude-fable-5-2" }, "fable", "1am", "2026-11-20T17:00:00.000Z"],
    ["weekly", { requestedModel: "opus" }, "opus", "1am", "2026-11-20T17:00:00.000Z"]
  ]) {
    const box = sandbox(t);
    const summary = `Agent "Design self-hosted image registry" failed: Agent terminated early due to an API error: You've hit your ${phrase} limit · resets Nov 21 at ${clock} (Asia/Taipei) (error type rate_limit, HTTP 429, request id req_x, model sent to the API: claude-fable-5-2)`;
    const worker = createWorkerRecord({ taskId: `fusion-${"e".repeat(24)}`, sessionId: "session-1", agentType: "fusion:deep-reasoner", workspaceRoot: box.cwd }, envFor(box));
    const failed = withClaudeQuotaFailure({ ...worker, ...modelFields, transportStatus: "failed", finishedAt: now, notificationSummary: summary }, null, now);
    assert.strictEqual(failed.failureKind, "quota");
    assert.strictEqual(failed.quotaModelFamily, family);
    assert.strictEqual(failed.quotaResetAt, reset);
    assert.strictEqual(failed.quotaResetText, `Nov 21 at ${clock} (Asia/Taipei)`);
    updateWorkerRecord(worker.taskId, envFor(box), () => failed);
    assert.match(engineInfraDenial("session-1", "fusion:deep-reasoner", "", envFor(box), Date.parse(reset) - 1, "", family), /usage limit until/);
    assert.strictEqual(engineInfraDenial("session-1", "fusion:deep-reasoner", "", envFor(box), Date.parse(reset), "", family), null);
  }
  const worker = { agentType: "fusion:deep-reasoner" };
  for (const prose of ["the cache hit your limit check", "The report quotes this error: You've hit your limit", "We investigated why You've hit your Fable limit appears."]) {
    assert.strictEqual(withClaudeQuotaFailure(worker, prose, now), worker);
  }
});

test("failed Claude harness quota notifications block the next same-family dispatch", (t) => {
  const box = sandbox(t);
  const workerTranscript = handbackWorker(box, "harness-quota", "coverage", "fusion:deep-reasoner");
  fs.writeFileSync(workerTranscript, "");
  const resetDate = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Taipei", month: "short", day: "numeric" }).format(Date.now() + 3 * 24 * 60 * 60 * 1000);
  const summary = `Agent "Design self-hosted image registry" failed: Agent terminated early due to an API error: You've hit your Fable limit · resets ${resetDate} at 12am (Asia/Taipei) (error type rate_limit, HTTP 429, request id req_x, model sent to the API: claude-fable-5-2)`;
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification><task-id>harness-quota</task-id><status>failed</status><summary>${summary}</summary></task-notification>` } })}\n`);
  const denied = run(box, { ...dispatch(box, { subagent_type: "fusion:deep-reasoner", model: "fable" }), tool_use_id: "harness-quota-retry" });
  assert.strictEqual(denied.status, 0, denied.stderr);
  assert.strictEqual(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.strictEqual(record(box).failureKind, "quota");
  assert.strictEqual(record(box).quotaModelFamily, "fable");
  assert.ok(Date.parse(record(box).quotaResetAt) > Date.now());
});

function settleImplementationWave(box, agentTypes, extra = {}) {
  const waveEnv = { AGY_COMPANION_DATA: path.join(box.root, "agy-data"), ...extra };
  const agentIds = [];
  for (const [index, agentType] of agentTypes.entries()) {
    const agentId = `wave-worker-${index}`;
    const workerTranscript = path.join(box.root, `${agentId}.output`);
    const isFusion = agentType.startsWith("fusion:");
    const text = isFusion
      ? "implementation result\ndelivery: complete\nverification: passed"
      : `implementation result\njob: ${String(index + 1).repeat(32)}\nstate: done`;
    fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } })}\n`, "utf8");
    const workerDispatch = {
      ...dispatch(box, { subagent_type: agentType, prompt: isFusion ? brief() : "--write -- bounded implementation" }),
      tool_use_id: `wave-tool-${index}`
    };
    assert.strictEqual(run(box, workerDispatch, waveEnv).status, 0);
    assert.strictEqual(run(box, {
      ...workerDispatch,
      hook_event_name: "PostToolUse",
      tool_response: { isAsync: true, status: "async_launched", agentId, outputFile: workerTranscript }
    }, waveEnv).status, 0);
    agentIds.push(agentId);
  }
  for (const agentId of agentIds) {
    fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>${agentId}</task-id>\n<status>completed</status>\n</task-notification>` } })}\n`, "utf8");
  }
  const stopped = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: true,
    background_tasks: []
  }, waveEnv);
  assert.strictEqual(stopped.status, 0, stopped.stderr);
  return JSON.parse(stopped.stdout).hookSpecificOutput.additionalContext;
}

function seedUnhealthyCodex(box, finishedAt = new Date(Date.now() - 1_000).toISOString()) {
  const directory = path.join(envFor(box).FUSION_CODEX_STATE, "workspace", "jobs");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${"f".repeat(32)}.json`), JSON.stringify({
    id: "f".repeat(32),
    claudeSessionId: "session-1",
    status: "error",
    failureKind: "auth",
    finishedAt
  }));
}

test("wave review suggestions exclude implementing engines across collection and settlement", (t) => {
  const codexOnly = sandbox(t);
  assert.strictEqual(
    settleImplementationWave(codexOnly, ["codex:codex-rescue"]),
    "Wave settled. Dispatch one cross family read only review of this wave's changed files now, in the same message as your next work: agy:agy-rescue with header `agy-role: independence | read only | acceptance: findings cite file:line`, naming the changed files in the brief."
  );

  const withAgy = sandbox(t);
  assert.strictEqual(
    settleImplementationWave(withAgy, ["fusion:claude-worker", "agy:agy-rescue"]),
    "Wave settled. Dispatch one cross family read only review of this wave's changed files now, in the same message as your next work: codex:codex-rescue with header `lane: codex quick | read only | acceptance: findings cite file:line`, naming the changed files in the brief."
  );

  const agyWithUnhealthyCodex = sandbox(t);
  seedUnhealthyCodex(agyWithUnhealthyCodex);
  assert.strictEqual(
    settleImplementationWave(agyWithUnhealthyCodex, ["agy:agy-rescue"]),
    "Wave settled. Dispatch one cross family read only review of this wave's changed files now, in the same message as your next work: cursor:cursor-rescue with header `cursor-role: diversity | read only | acceptance: findings cite file:line`, naming the changed files in the brief."
  );

  const now = new Date().toISOString();
  const directCodex = sandbox(t);
  assert.strictEqual(
    claimSettlementWaveReview(envFor(directCodex, { AGY_COMPANION_DATA: path.join(directCodex.root, "agy-data") }), "session-1", now, [
      {
        taskId: `fusion-${"1".repeat(24)}`, sessionId: "session-1", agentType: "codex:codex-rescue",
        packageType: "implementation", transportStatus: "done", acceptance: "accepted", collectedAt: now
      }
    ]),
    "Wave settled. Dispatch one cross family read only review of this wave's changed files now, in the same message as your next work: agy:agy-rescue with header `agy-role: independence | read only | acceptance: findings cite file:line`, naming the changed files in the brief."
  );

  const directAgy = sandbox(t);
  assert.strictEqual(
    claimSettlementWaveReview(envFor(directAgy, { AGY_COMPANION_DATA: path.join(directAgy.root, "agy-data") }), "session-1", now, [
      {
        taskId: `fusion-${"2".repeat(24)}`, sessionId: "session-1", agentType: "agy:agy-rescue",
        packageType: "implementation", transportStatus: "done", acceptance: "accepted", collectedAt: now
      }
    ]),
    "Wave settled. Dispatch one cross family read only review of this wave's changed files now, in the same message as your next work: codex:codex-rescue with header `lane: codex quick | read only | acceptance: findings cite file:line`, naming the changed files in the brief."
  );

  const directBreadth = sandbox(t);
  seedUnhealthyCodex(directBreadth, new Date(Date.parse(now) - 1_000).toISOString());
  assert.strictEqual(
    claimSettlementWaveReview(envFor(directBreadth, { AGY_COMPANION_DATA: path.join(directBreadth.root, "agy-data") }), "session-1", now, [
      {
        taskId: `fusion-${"3".repeat(24)}`, sessionId: "session-1", agentType: "agy:agy-rescue",
        packageType: "implementation", transportStatus: "done", acceptance: "accepted", collectedAt: now
      }
    ]),
    "Wave settled. Dispatch one cross family read only review of this wave's changed files now, in the same message as your next work: cursor:cursor-rescue with header `cursor-role: diversity | read only | acceptance: findings cite file:line`, naming the changed files in the brief."
  );
});

test("pending wave review without pending task IDs excludes the settled implementer", (t) => {
  const box = sandbox(t);
  const env = envFor(box, { AGY_COMPANION_DATA: path.join(box.root, "agy-data") });
  const sessionId = "session-1";
  const now = new Date().toISOString();
  updateWorkerSessionState(sessionId, env, (current) => ({ ...current, waveReview: { pending: true } }));
  const settled = [{
    taskId: `fusion-${"1".repeat(24)}`, sessionId, agentType: "agy:agy-rescue",
    packageType: "implementation", transportStatus: "done", acceptance: "accepted", collectedAt: now
  }];
  assert.match(claimSettlementWaveReview(env, sessionId, now, settled), /codex:codex-rescue with header `lane: codex quick/);
});

test("wave review falls back to an unhealthy engine that did not implement the wave", (t) => {
  const box = sandbox(t);
  seedUnhealthyCodex(box);
  assert.match(
    settleImplementationWave(box, ["agy:agy-rescue", "cursor:cursor-rescue"]),
    /codex:codex-rescue with header `lane: codex quick/
  );
});

test("wave review excludes implementers from earlier settlements in the same wave", (t) => {
  const box = sandbox(t);
  const env = envFor(box, { AGY_COMPANION_DATA: path.join(box.root, "agy-data") });
  const now = Date.now();
  const timestamp = (secondsAgo) => new Date(now - secondsAgo * 1_000).toISOString();
  const records = [
    ["cursor:cursor-rescue", 90, 60],
    ["agy:agy-rescue", 40, 20],
    ["codex:codex-rescue", 30, 10]
  ].map(([agentType, started, finished], index) => {
    const taskId = `fusion-${String(index + 1).repeat(24)}`;
    createWorkerRecord({ taskId, sessionId: "session-1", agentType, workspaceRoot: box.cwd, packageType: "implementation", createdAt: timestamp(started) }, env);
    return updateWorkerRecord(taskId, env, (record) => ({
      ...record, transportStatus: "done", finishedAt: timestamp(finished), collectedAt: timestamp(finished), acceptance: "accepted"
    }));
  });
  assert.strictEqual(claimSettlementWaveReview(env, "session-1", timestamp(0), records), null);
  assert.match(
    claimSettlementWaveReview(env, "session-1", timestamp(0), records.slice(-1)),
    /cursor:cursor-rescue with header `cursor-role: diversity/
  );
});
