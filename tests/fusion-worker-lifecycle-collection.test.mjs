import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { claudeWorkerStats, fusionRepositoryKey } from "../plugins/fusion/scripts/fusion-stats.mjs";
import { tagMessage } from "../plugins/fusion/scripts/lib/user-messages.mjs";
import { settleWrapperApiDeath } from "../plugins/fusion/scripts/lib/lifecycle/collection.mjs";
import {
  createWorkerRecord,
  recordWorkerAcceptance,
  updateWorkerRecord,
  WORKER_COLLECTION_METHODS,
} from "../plugins/fusion/scripts/lib/worker-state.mjs";
import {
  WAVE_REVIEW_ADVISORY,
  brief,
  collectorPrompt,
  dispatch,
  envFor,
  record,
  repoRoot,
  run,
  runWithClosedStdin,
  sandbox,
  script,
  stop,
} from "./lib/fusion-worker-lifecycle-fixtures.mjs";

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
  assert.match(inFlightOutput.systemMessage, /Collection is armed/);
  assert.strictEqual(inFlightOutput.hookSpecificOutput, undefined);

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
  assert.strictEqual(fs.readFileSync(launched.briefFile, "utf8"), "--model gpt-6.2-sol --effort high -- redispatch this exact wrapper brief");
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
  const firstOutput = JSON.parse(firstStop.stdout);
  assert.strictEqual(firstOutput.decision, undefined);
  assert.match(firstOutput.systemMessage, /Collection is armed/);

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
  const jobId = "e".repeat(32);
  const jobs = path.join(envFor(box).GROK_COMPANION_DATA, "state", "workspace", "jobs");
  fs.mkdirSync(jobs, { recursive: true });
  fs.writeFileSync(path.join(jobs, jobId + ".json"), JSON.stringify({ id: jobId, status: "done", mode: "review" }));
  updateWorkerRecord(worker.taskId, envFor(box), (current) => ({ ...current, agentId: "grok-review-json", transportStatus: "running", peerEngine: "grok", peerJobId: jobId }));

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
  assert.strictEqual(completed.acceptanceReason, "contract complete");
  assert.strictEqual(completed.acceptance, "accepted");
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
