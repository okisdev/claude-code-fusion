import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { PEER_RESCUE_AGENTS } from "../plugins/fusion/scripts/lib/engines.mjs";
import {
  finalReportFromTranscript,
  pendingBackgroundCommandFromTranscript,
} from "../plugins/fusion/scripts/lib/lifecycle/notifications.mjs";
import { settleReapedWorker, settleWrapperApiDeath } from "../plugins/fusion/scripts/lib/lifecycle/collection.mjs";
import {
  createWorkerRecord,
  readPeerCapacityReservations,
  readWorkerSessionState,
  readWorkerRecords,
  recordWorkerAcceptance,
  refreshWorkerTranscript,
  reopenWorkerContinuation,
  updateWorkerRecord,
  WORKER_COLLECTION_METHODS,
} from "../plugins/fusion/scripts/lib/worker-state.mjs";
import { workerBudgetFailure, workerLimits } from "../plugins/fusion/scripts/lib/lifecycle/budget.mjs";
import { handleLifecycleHook } from "../plugins/fusion/scripts/worker-lifecycle.mjs";
import {
  acceptNotifiedPeer,
  collectorPrompt,
  createAcceptedCollectedRecord,
  dispatch,
  envFor,
  handbackStop,
  handbackWorker,
  peerNotificationLaunch,
  record,
  routingFixture,
  run,
  sandbox,
  seedCodexJobs,
  stop,
  writeHandback,
} from "./lib/fusion-worker-lifecycle-fixtures.mjs";


function stagedMessage(box) {
  const worker = record(box);
  const { token } = worker.pendingPeerMessages[0].stagedRequest;
  const engine = worker.agentType.split(":")[0];
  return fs.readFileSync(path.join(box.root, `${engine}-companion-input-${token}`, "request"), "utf8");
}

function assertFreshStart(box, result, request) {
  assert.strictEqual(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout).hookSpecificOutput;
  assert.strictEqual(output.permissionDecision, "allow");
  assert.strictEqual(output.updatedInput, undefined);
  assert.match(output.additionalContext, /started fresh/);
  assert.strictEqual(stagedMessage(box), request);
}

function seedEngineJob(box, engine, jobId, fields = {}) {
  const stateRoot = engine === "codex"
    ? envFor(box).FUSION_CODEX_STATE
    : path.join(box.root, ".claude", "plugins", "data", `${engine}-claude-code-fusion`, "state");
  const directory = path.join(stateRoot, "workspace", "jobs");
  fs.mkdirSync(directory, { recursive: true });
  const session = engine === "codex" ? { threadId: `thread-${jobId}` } : { sessionId: `session-${jobId}` };
  fs.writeFileSync(path.join(directory, `${jobId}.json`), JSON.stringify({ id: jobId, status: "done", mode: "consult", jobClass: "task", claudeSessionId: "session-1", cwd: box.cwd, ...session, ...fields }));
}

function settledPeerWorker(box, taskId, agentId, agentType, jobId) {
  createAcceptedCollectedRecord(box, taskId, agentId, agentType);
  const engine = agentType.split(":")[0];
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, peerEngine: engine, peerJobId: jobId, peerJobIds: [jobId], finishedAt: "2026-09-27T00:00:00.000Z" }));
}

test("SendMessage fills peer options while preserving other fields and leaves a running wrapper open", (t) => {
  const box = sandbox(t);
  const routing = routingFixture(box);
  const runningJobId = "d".repeat(32);
  seedCodexJobs(box, [runningJobId]);
  const worker = createWorkerRecord({ taskId: `fusion-${"1".repeat(24)}`, sessionId: "session-1", agentType: "codex:codex-rescue", workspaceRoot: box.cwd }, envFor(box));
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId: "running-peer", backgroundTaskId: "running-peer", transportStatus: "running", peerEngine: "codex", peerJobId: runningJobId, peerJobIds: [runningJobId] }));
  const toolInput = { to: "running-peer", message: `--cwd ${box.cwd} -- lane: codex quick\ngoal: continue`, summary: "follow up", priority: "normal" };
  const result = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput }, routing);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(JSON.parse(result.stdout).hookSpecificOutput.updatedInput, undefined);
  assert.strictEqual(stagedMessage(box), `--model gpt-6-sol --effort high --resume thread-${runningJobId} --cwd ${box.cwd} -- lane: codex quick\ngoal: continue`);
  assert.strictEqual(record(box).transportStatus, "running");
  assert.strictEqual(record(box).continuations, undefined);
  assert.strictEqual(record(box).continuationRequestedStatus, "running");
  assert.strictEqual(record(box).continuationRequestedTranscriptBytes, 0);
  assert.ok(record(box).continuationRequestedAt);
  assert.strictEqual(run(box, { hook_event_name: "PreToolUse", session_id: "other-session", cwd: box.cwd, tool_name: "SendMessage", tool_input: toolInput }, routing).stdout, "");
  assert.strictEqual(record(box).continuationRequestedStatus, "running");
});


test("SendMessage continuation injects the agy peer session resume options before the separator", (t) => {
  const box = sandbox(t);
  const jobId = "e".repeat(32);
  seedEngineJob(box, "agy", jobId, { sessionId: "agy-session-1", mode: "write" });
  settledPeerWorker(box, `fusion-${"3".repeat(24)}`, "agy-peer", "agy:agy-rescue", jobId);
  const result = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "agy-peer", message: "finish the edit" } });
  assert.strictEqual(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout).hookSpecificOutput;
  assert.strictEqual(output.permissionDecision, "allow");
  assert.strictEqual(stagedMessage(box), `--resume agy-session-1 --cwd ${box.cwd} --write -- finish the edit`);
});

test("SendMessage continuation injects the codex peer thread resume options before the separator", (t) => {
  const box = sandbox(t);
  const jobId = "5".repeat(32);
  seedEngineJob(box, "codex", jobId, { threadId: "codex-thread-9", mode: "write" });
  settledPeerWorker(box, `fusion-${"6".repeat(24)}`, "codex-peer", "codex:codex-rescue", jobId);
  const result = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "codex-peer", message: "finish the edit" } });
  assert.strictEqual(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout).hookSpecificOutput;
  assert.strictEqual(output.permissionDecision, "allow");
  assert.strictEqual(stagedMessage(box), `--resume codex-thread-9 --cwd ${box.cwd} --write -- finish the edit`);
});

test("SendMessage continuation after a jobless round resumes the newest job-bearing round", (t) => {
  const box = sandbox(t);
  const firstJobId = "1".repeat(32);
  const secondJobId = "2".repeat(32);
  seedCodexJobs(box, [firstJobId, secondJobId]);
  const taskId = `fusion-${"4".repeat(24)}`;
  settledPeerWorker(box, taskId, "jobless-round-peer", "codex:codex-rescue", firstJobId);
  updateWorkerRecord(taskId, envFor(box), (current) => ({
    ...current,
    peerJobId: null,
    peerJobIds: [firstJobId, secondJobId],
    continuations: [
      { peerJobId: firstJobId },
      { peerJobId: secondJobId },
      { peerJobId: null }
    ]
  }));
  const result = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "jobless-round-peer", message: "finish the edit" } });
  assert.strictEqual(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout).hookSpecificOutput;
  assert.strictEqual(output.permissionDecision, "allow");
  assert.strictEqual(stagedMessage(box), `--resume thread-${secondJobId} --cwd ${box.cwd} -- finish the edit`);
});

test("SendMessage continuation uses a sole valid peer job fallback", (t) => {
  const box = sandbox(t);
  const jobId = "c".repeat(32);
  seedCodexJobs(box, [jobId]);
  const taskId = `fusion-${"c".repeat(24)}`;
  settledPeerWorker(box, taskId, "single-fallback-peer", "codex:codex-rescue", jobId);
  updateWorkerRecord(taskId, envFor(box), (current) => ({
    ...current,
    peerJobId: null,
    peerJobIds: ["not-a-peer-job", jobId],
    continuations: [{ peerJobId: null }]
  }));
  const result = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "single-fallback-peer", message: "finish the edit" } });
  assert.strictEqual(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout).hookSpecificOutput;
  assert.strictEqual(output.permissionDecision, "allow");
  assert.strictEqual(stagedMessage(box), `--resume thread-${jobId} --cwd ${box.cwd} -- finish the edit`);
});

test("SendMessage continuation starts fresh for an ambiguous peer job fallback", (t) => {
  const box = sandbox(t);
  const firstJobId = "3".repeat(32);
  const secondJobId = "4".repeat(32);
  seedCodexJobs(box, [firstJobId, secondJobId]);
  const taskId = `fusion-${"d".repeat(24)}`;
  settledPeerWorker(box, taskId, "ambiguous-fallback-peer", "codex:codex-rescue", firstJobId);
  updateWorkerRecord(taskId, envFor(box), (current) => ({
    ...current,
    peerJobId: null,
    peerJobIds: [firstJobId, secondJobId],
    continuations: [{ peerJobId: null }]
  }));
  const result = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "ambiguous-fallback-peer", message: "finish the edit" } });
  assert.strictEqual(result.status, 0, result.stderr);
  assertFreshStart(box, result, "--fresh -- finish the edit");
});

test("SendMessage continuation leaves explicit --fresh and --resume options untouched", (t) => {
  const jobId = "7".repeat(32);
  for (const [index, message] of ["--fresh -- start over", "--resume custom-session -- continue elsewhere", "--resume-last -- continue last"].entries()) {
    const box = sandbox(t);
    seedEngineJob(box, "codex", jobId, { threadId: "codex-thread-7" });
    settledPeerWorker(box, `fusion-${"8".repeat(24)}`, "explicit-peer", "codex:codex-rescue", jobId);
    const result = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_use_id: `explicit-${index}`, tool_name: "SendMessage", tool_input: { to: "explicit-peer", message } });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, "", `expected no rewrite for ${message}`);
  }
});

test("SendMessage continuation without a resumable peer session stages the previous options and the new brief", (t) => {
  const box = sandbox(t);
  const jobId = "9".repeat(32);
  seedEngineJob(box, "agy", jobId, { sessionId: "", threadId: "" });
  settledPeerWorker(box, `fusion-${"a".repeat(24)}`, "lost-peer", "agy:agy-rescue", jobId);
  const briefFile = path.join(box.root, "original-brief");
  fs.writeFileSync(briefFile, "--resume stale --model sample --effort high --write -- original brief");
  updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, briefFile }));
  const result = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "lost-peer", message: "finish the edit" } });
  assert.strictEqual(result.status, 0, result.stderr);
  assertFreshStart(box, result, "--model sample --effort high --write --fresh -- finish the edit");
  const changed = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "lost-peer", message: "--cwd elsewhere -- finish the edit" } });
  assert.strictEqual(changed.status, 0, changed.stderr);
  const rejection = JSON.parse(changed.stdout).hookSpecificOutput;
  assert.strictEqual(rejection.permissionDecision, "deny");
  assert.match(rejection.permissionDecisionReason, /different --cwd/);
});

test("fresh starts recover write mode and the actual cwd before staging the follow up", (t) => {
  for (const source of ["worker", "job mode", "job request"]) {
    const box = sandbox(t);
    const jobId = "b".repeat(32);
    const taskId = `fusion-${"c".repeat(24)}`;
    const jobCwd = path.join(box.cwd, "previous-job");
    fs.mkdirSync(jobCwd);
    seedEngineJob(box, "codex", jobId, {
      threadId: null, cwd: jobCwd, mode: source === "job mode" ? "write" : "consult",
      request: { write: source === "job request" }
    });
    settledPeerWorker(box, taskId, "lost-peer", "codex:codex-rescue", jobId);
    const briefFile = path.join(box.root, "old-brief");
    fs.writeFileSync(briefFile, "--cwd stale --model sample -- original brief");
    updateWorkerRecord(taskId, envFor(box), (current) => ({
      ...current, briefFile, ...(source === "worker" ? { mode: "write", companionCwd: box.cwd } : {})
    }));
    const input = { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "lost-peer", message: "finish the edit" } };
    const result = run(box, input);
    const expectedCwd = source === "worker" ? box.cwd : jobCwd;
    assertFreshStart(box, result, `--model sample --write --fresh${source === "worker" ? "" : ` --cwd ${jobCwd}`} -- finish the edit`);
    assert.strictEqual(record(box).pendingPeerMessages[0].stagedRequest.mode, "write");
    assert.strictEqual(readPeerCapacityReservations(envFor(box))[0].companionCwd, expectedCwd);
  }
});

test("SendMessage reopens a settled peer round and notification collects the next job", (t) => {
  const box = sandbox(t);
  const routing = routingFixture(box);
  const firstJobId = "a".repeat(32);
  const nextJobId = "b".repeat(32);
  seedCodexJobs(box, [firstJobId]);
  const taskId = `fusion-${"2".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "continued-peer", "codex:codex-rescue");
  updateWorkerRecord(taskId, envFor(box), (current) => ({ ...current, peerEngine: "codex", peerJobId: firstJobId, peerJobIds: [firstJobId], finishedAt: "2026-09-27T00:00:00.000Z", acceptanceReason: "first round passed", failureKind: "timeout" }));
  const settled = record(box);
  const message = "lane: codex quick\ngoal: continue";
  const sent = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "continued-peer", message } }, routing);
  assert.strictEqual(stagedMessage(box), `--model gpt-6-sol --effort high --resume thread-${firstJobId} --cwd ${box.cwd} -- ${message}`);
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

  seedCodexJobs(box, [nextJobId]);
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
  assert.strictEqual(collected.acceptance, "accepted");
  assert.strictEqual(collected.acceptanceReason, "contract complete");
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
  seedCodexJobs(box, [firstJobId]);
  const toolInput = { to: "uncollected-peer", message: "lane: codex quick\ngoal: continue" };
  const pre = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: toolInput }, routingFixture(box));
  assert.strictEqual(stagedMessage(box), `--model gpt-6-sol --effort high --resume thread-${firstJobId} --cwd ${box.cwd} -- ${toolInput.message}`);
  assert.strictEqual(record(box).transportStatus, "done");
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
  seedCodexJobs(box, ["1".repeat(32)]);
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
  seedCodexJobs(box, ["1".repeat(32)]);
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

test("a resumed Codex wrapper reserves and retains its continuation cwd", (t) => {
  const box = sandbox(t);
  const taskId = `fusion-${"c".repeat(24)}`;
  createAcceptedCollectedRecord(box, taskId, "cwd-continuation", "codex:codex-rescue");
  const message = "--fresh --cwd 'next worktree' --write -- bounded follow up";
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

test("SendMessage continuation omits empty additionalContext", (t) => {
  const box = sandbox(t);
  const jobId = "4".repeat(32);
  seedEngineJob(box, "codex", jobId);
  settledPeerWorker(box, `fusion-${"4".repeat(24)}`, "empty-context-peer", "codex:codex-rescue", jobId);
  const result = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "empty-context-peer", message: "finish the edit" } });
  assert.strictEqual(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout).hookSpecificOutput;
  assert.strictEqual(output.permissionDecision, "allow");
  assert.strictEqual(Object.hasOwn(output, "additionalContext"), false);
});

test("SendMessage reconciles peer notifications and starts fresh for terminal wrappers without peer jobs", (t) => {
  const box = sandbox(t);
  const jobId = "6".repeat(32);
  seedEngineJob(box, "codex", jobId);
  const agentId = "async-notified-peer";
  const workerTranscript = path.join(box.root, `${agentId}.jsonl`);
  const report = `async report\njob: ${jobId}\nstate: done`;
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: report }] } })}\n`);
  const worker = createWorkerRecord({ taskId: `fusion-${"7".repeat(24)}`, sessionId: "session-1", agentType: "codex:codex-rescue", workspaceRoot: box.cwd, parentTranscriptPath: box.transcript }, envFor(box));
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId, backgroundTaskId: agentId, runtimeAsync: true, transportStatus: "running", transcriptPath: workerTranscript }));
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification>\n<task-id>${agentId}</task-id>\n<status>completed</status>\n<output-file>${workerTranscript}</output-file>\n<result>${report}</result>\n</task-notification>` } })}\n`);
  const result = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: { to: agentId, message: "finish the edit" } });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(stagedMessage(box), `--resume thread-${jobId} --cwd ${box.cwd} -- finish the edit`);
  assert.strictEqual(record(box).peerJobId, jobId);

  const bare = sandbox(t);
  createAcceptedCollectedRecord(bare, `fusion-${"8".repeat(24)}`, "jobless-peer", "codex:codex-rescue");
  const denied = run(bare, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: bare.cwd, tool_name: "SendMessage", tool_input: { to: "jobless-peer", message: "finish the edit" } });
  assertFreshStart(bare, denied, "--fresh -- finish the edit");
});

test("SendMessage continuation rejects an ambiguous footer fallback and validates the target job", (t) => {
  const box = sandbox(t);
  const latestJobId = "9".repeat(32);
  const previousJobId = "0".repeat(32);
  seedEngineJob(box, "codex", latestJobId);
  seedEngineJob(box, "codex", previousJobId);
  createAcceptedCollectedRecord(box, `fusion-${"9".repeat(24)}`, "ordered-peer", "codex:codex-rescue");
  updateWorkerRecord(`fusion-${"9".repeat(24)}`, envFor(box), (current) => ({ ...current, peerEngine: "codex", peerJobId: null, peerJobIds: [latestJobId, previousJobId] }));
  const ambiguous = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "ordered-peer", message: "continue" } });
  assertFreshStart(box, ambiguous, "--fresh -- continue");

  const continuedBox = sandbox(t);
  seedEngineJob(continuedBox, "codex", latestJobId);
  createAcceptedCollectedRecord(continuedBox, `fusion-${"a".repeat(24)}`, "round-target-peer", "codex:codex-rescue");
  updateWorkerRecord(`fusion-${"a".repeat(24)}`, envFor(continuedBox), (current) => ({ ...current, peerEngine: "codex", peerJobId: null, peerJobIds: null, continuations: [{ peerJobId: latestJobId }] }));
  const round = run(continuedBox, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: continuedBox.cwd, tool_name: "SendMessage", tool_input: { to: "round-target-peer", message: "continue" } });
  assert.match(stagedMessage(continuedBox), new RegExp(`^--resume thread-${latestJobId} `));

  for (const fields of [
    { status: "running" },
    { jobClass: "review" },
    { mode: "review" },
    { failureKind: "policy" },
    { claudeSessionId: "another-session" }
  ]) {
    const invalidBox = sandbox(t);
    seedEngineJob(invalidBox, "codex", latestJobId, fields);
    settledPeerWorker(invalidBox, `fusion-${"b".repeat(24)}`, "invalid-job-peer", "codex:codex-rescue", latestJobId);
    const denied = run(invalidBox, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: invalidBox.cwd, tool_name: "SendMessage", tool_input: { to: "invalid-job-peer", message: "continue" } });
    assertFreshStart(invalidBox, denied, "--fresh -- continue");
  }
});

test("SendMessage continuation denies a follow up cwd outside the resumed job", (t) => {
  const box = sandbox(t);
  const jobId = "c".repeat(32);
  const jobCwd = path.join(box.cwd, "job worktree");
  fs.mkdirSync(jobCwd);
  fs.mkdirSync(path.join(box.cwd, "other"));
  seedEngineJob(box, "codex", jobId, { cwd: jobCwd });
  settledPeerWorker(box, `fusion-${"c".repeat(24)}`, "mismatched-cwd-peer", "codex:codex-rescue", jobId);
  const denied = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "mismatched-cwd-peer", message: "--cwd other -- finish the edit" } });
  const output = JSON.parse(denied.stdout).hookSpecificOutput;
  assert.strictEqual(output.permissionDecision, "deny");
  assert.ok(output.permissionDecisionReason.startsWith("This follow up names a different --cwd than the session it continues; pass --fresh or drop --cwd."));
  const same = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "mismatched-cwd-peer", message: "--cwd 'job worktree' -- finish the edit" } });
  assert.strictEqual(JSON.parse(same.stdout).hookSpecificOutput.permissionDecision, "allow");
});

test("SendMessage continuation capacity uses the injected cwd through release", (t) => {
  const box = sandbox(t);
  const jobId = "d".repeat(32);
  const jobCwd = fs.realpathSync(fs.mkdirSync(path.join(box.cwd, "injected worktree"), { recursive: true }) ?? path.join(box.cwd, "injected worktree"));
  seedEngineJob(box, "codex", jobId, { cwd: jobCwd });
  settledPeerWorker(box, `fusion-${"d".repeat(24)}`, "capacity-peer", "codex:codex-rescue", jobId);
  const input = { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, tool_name: "SendMessage", tool_input: { to: "capacity-peer", message: "continue" } };
  const pre = run(box, input);
  assert.strictEqual(pre.status, 0, pre.stderr);
  assert.strictEqual(JSON.parse(pre.stdout).hookSpecificOutput.updatedInput, undefined);
  const [reservation] = readPeerCapacityReservations(envFor(box));
  assert.strictEqual(reservation.companionCwd, jobCwd);
  assert.strictEqual(reservation.key, JSON.stringify(["session-1", "SendMessage:capacity-peer"]));
  const post = run(box, { ...input, hook_event_name: "PostToolUse", tool_response: { resumedAgentId: "capacity-peer" } });
  assert.strictEqual(post.status, 0, post.stderr);
  assert.deepStrictEqual(readPeerCapacityReservations(envFor(box)), []);
  assert.strictEqual(record(box).companionCwd, jobCwd);
});

test("SendMessage continuation denies cwd values raw options cannot quote", (t) => {
  for (const name of [`both'"quotes`, "trailing\\"]) {
    const box = sandbox(t);
    const jobId = "e".repeat(32);
    seedEngineJob(box, "codex", jobId, { cwd: path.join(box.cwd, name) });
    settledPeerWorker(box, `fusion-${"e".repeat(24)}`, "unquotable-cwd-peer", "codex:codex-rescue", jobId);
    const denied = run(box, { hook_event_name: "PreToolUse", session_id: "session-1", cwd: box.cwd, tool_name: "SendMessage", tool_input: { to: "unquotable-cwd-peer", message: "continue" } });
    const output = JSON.parse(denied.stdout).hookSpecificOutput;
    assert.strictEqual(output.permissionDecision, "deny", name);
    assert.match(output.permissionDecisionReason, /restate the full brief with its leading options, or pass --fresh/);
  }
});
