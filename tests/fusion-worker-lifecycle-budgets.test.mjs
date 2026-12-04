import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { tagMessage } from "../plugins/fusion/scripts/lib/user-messages.mjs";
import {
  createWorkerRecord,
  readWorkerSessionState,
  readWorkerRecords,
  recordWorkerAcceptance,
  updateWorkerRecord,
  WORKER_COLLECTION_METHODS,
} from "../plugins/fusion/scripts/lib/worker-state.mjs";
import {
  needsCancellation,
  reverifyCancellationRecords,
  reverifyInFlightRecords,
  runtimeTaskMissing,
} from "../plugins/fusion/scripts/lib/lifecycle/stop.mjs";
import { workerBudgetFailure, workerLimits } from "../plugins/fusion/scripts/lib/lifecycle/budget.mjs";
import { brief, dispatch, envFor, record, run, runWithClosedStdin, sandbox, stop } from "./lib/fusion-worker-lifecycle-fixtures.mjs";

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
});

test("concurrent Stop calls emit one in-flight notice for the session", async (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  const payload = { hook_event_name: "Stop", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript };
  const results = await Promise.all(Array.from({ length: 4 }, () => runWithClosedStdin(box, payload)));
  for (const result of results) assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(results.map(({ stdout }) => stdout).filter(Boolean).map((output) => JSON.parse(output).systemMessage), [
    tagMessage("worker-lifecycle.in-flight-context", `Fusion task ${record(box).taskId} is still in flight. Collection is armed and will be required after terminal notification.`)
  ]);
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

  run(box, {
    hook_event_name: "SessionEnd",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript
  });
  assert.strictEqual(record(box).transportStatus, "owner_ended");
  assert.strictEqual(record(box).failureKind, "owner_lost");
});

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
