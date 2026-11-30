import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  createWorkerRecord,
  readWorkerSessionState,
  readWorkerRecords,
  recordWorkerAcceptance,
  updateWorkerRecord,
  updateWorkerSessionState,
  WORKER_COLLECTION_METHODS,
} from "../plugins/fusion/scripts/lib/worker-state.mjs";
import { settleOnlyRecords } from "../plugins/fusion/scripts/lib/lifecycle/stop.mjs";
import { claimSettlementWaveReview } from "../plugins/fusion/scripts/lib/lifecycle/wave-review.mjs";
import {
  WAVE_REVIEW_ADVISORY,
  brief,
  collectorPrompt,
  createAcceptedCollectedRecord,
  dispatch,
  envFor,
  record,
  repoRoot,
  run,
  runWithClosedStdin,
  sandbox,
  seedCodexJobs,
  stop,
} from "./lib/fusion-worker-lifecycle-fixtures.mjs";

const statsScript = path.join(repoRoot, "plugins", "fusion", "scripts", "fusion-stats.mjs");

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

test("settle-only predicate keeps only pending settlement records", () => {
  const records = [
    { taskId: "pending", completionContract: "worker", transportStatus: "done", collectedAt: "2026-07-28T00:00:00.000Z", awaitingVerdict: true },
    { taskId: "settled", completionContract: "worker", transportStatus: "done", collectedAt: "2026-07-28T00:00:00.000Z", awaitingVerdict: false }
  ];

  assert.deepStrictEqual(settleOnlyRecords(records), [records[0]]);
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
