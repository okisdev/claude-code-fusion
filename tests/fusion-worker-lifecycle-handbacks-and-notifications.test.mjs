import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { writeCodexAcceptanceCompanion } from "./lib/fusion-stats-fixtures.mjs";
import { handleFusionHook } from "../plugins/fusion/scripts/fusion-hook.mjs";
import { PEER_RESCUE_AGENTS } from "../plugins/fusion/scripts/lib/engines.mjs";
import { finalReportFromTranscript, strandedHandbackFromTranscript } from "../plugins/fusion/scripts/lib/lifecycle/notifications.mjs";
import {
  readWorkerSessionState,
  recordWorkerAcceptance,
  refreshWorkerTranscript,
  updateWorkerRecord,
  WORKER_COLLECTION_METHODS,
} from "../plugins/fusion/scripts/lib/worker-state.mjs";
import { handleLifecycleHook } from "../plugins/fusion/scripts/worker-lifecycle.mjs";
import {
  WAVE_REVIEW_ADVISORY,
  acceptNotifiedPeer,
  dispatch,
  envFor,
  handbackStop,
  handbackWorker,
  peerNotificationLaunch,
  record,
  repoRoot,
  run,
  sandbox,
  seedCodexJobs,
  stop,
  writeHandback,
} from "./lib/fusion-worker-lifecycle-fixtures.mjs";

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

test("a completed foreground Agent result requires its coverage markers for acceptance", async (t) => {
  for (const complete of [true, false]) {
    const box = sandbox(t);
    const env = envFor(box);
    const launch = dispatch(box, { subagent_type: "fusion:deep-reasoner", prompt: "fusion-brief: v1\ngoal: inspect one file\nscope: src/a.ts\nacceptance: identify its behavior" });
    const pre = await handleLifecycleHook(launch, env);
    assert.notStrictEqual(pre.decision, "deny", pre.reason);
    await handleFusionHook({ ...launch, hook_event_name: "PostToolUse", tool_response: { status: "completed", content: [{ type: "text", text: complete ? "Findings\ndelivery: complete\ncoverage: complete" : "Partial findings" }] } }, env);
    const worker = record(box);
    assert.strictEqual(worker.collectionMethod, "agent_result");
    assert.strictEqual(worker.acceptance, complete ? "accepted" : "unverified");
    assert.strictEqual(worker.awaitingVerdict, !complete);
  }
});

test("coverage acceptance uses the edit count for the worker that delivered the report", async (t) => {
  for (const [agentType, start, tools, accepted] of [
    ["fusion:claude-worker", true, ["Read"], true],
    ["fusion:claude-worker", true, ["Edit", "Write", "NotebookEdit", "MultiEdit"], false],
    ["fusion:trivial-worker", true, ["MultiEdit"], false],
    ["fusion:trivial-worker", false, [], false],
    ["fusion:deep-reasoner", false, [], true]
  ]) {
    const box = sandbox(t);
    const env = envFor(box);
    const launch = dispatch(box, { subagent_type: agentType, prompt: "fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: inspect one file\nscope: src/a.ts\nacceptance: identify its behavior" });
    const dispatchResult = await handleLifecycleHook(launch, env);
    assert.notStrictEqual(dispatchResult.decision, "deny", dispatchResult.reason);
    const agent = { cwd: box.cwd, agent_type: agentType, agent_id: "coverage-worker", session_id: "session-1" };
    if (start) await handleFusionHook({ ...agent, hook_event_name: "SubagentStart" }, env);
    for (const tool_name of tools) {
      await handleFusionHook({ ...agent, hook_event_name: "PostToolUse", tool_name, tool_input: { file_path: path.join(box.cwd, "a") } }, env);
    }
    const report = "Findings\ndelivery: complete\ncoverage: complete";
    await handleFusionHook({ ...launch, hook_event_name: "PostToolUse", tool_response: { status: "completed", agentId: agent.agent_id, content: report } }, env);
    const worker = record(box);
    assert.strictEqual(worker.completionContract, "coverage");
    assert.strictEqual(worker.packageType, "consult");
    assert.strictEqual(worker.coverageEdits?.count, start ? tools.filter((name) => name !== "Read").length : undefined);
    assert.strictEqual(worker.acceptance, accepted ? "accepted" : "unverified", agentType);
    assert.strictEqual(worker.awaitingVerdict, !accepted);
  }
});

test("a complete coverage report after wind-down or a retry still needs a verdict", (t) => {
  for (const field of ["windDownContextSentAt", "tokenWindDownSentAt", "uncachedWindDownSentAt", "retryCount"]) {
    const box = sandbox(t);
    const agentType = "fusion:deep-reasoner";
    const transcript = handbackWorker(box, "partial", "coverage", agentType);
    updateWorkerRecord(record(box).taskId, envFor(box), (current) => ({ ...current, [field]: field === "retryCount" ? 1 : new Date().toISOString() }));
    handbackStop(box, "partial", transcript, agentType, "Partial findings\ndelivery: complete\ncoverage: complete");
    const worker = record(box);
    assert.strictEqual(worker.transportStatus, "done", field);
    assert.ok(worker.collectedAt, field);
    assert.strictEqual(worker.acceptance, "unverified", field);
    assert.strictEqual(worker.awaitingVerdict, true, field);
  }
});

test("a report delivered through SubagentHandback settles the worker at SubagentStop", async (t) => {
  const box = sandbox(t);
  const workerTranscript = handbackWorker(box, "handback-done", "coverage");
  await handleFusionHook({ hook_event_name: "SubagentStart", agent_type: "fusion:claude-worker", agent_id: "handback-done", session_id: "session-1" }, envFor(box));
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
  assert.strictEqual(settled.acceptance, "accepted");
  assert.strictEqual(settled.acceptanceReason, "contract complete");
  assert.strictEqual(stop(box).stdout, "");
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

test("a collected read-only peer settles at collection and a direct rejection overrides it", async (t) => {
  const box = sandbox(t);
  const jobId = "b".repeat(32);
  seedCodexJobs(box, [jobId]);
  const jobFile = path.join(envFor(box).FUSION_CODEX_STATE, "workspace", "jobs", `${jobId}.json`);
  const env = envFor(box, { FUSION_CODEX_COMPANION: writeCodexAcceptanceCompanion(box.root, jobFile) });
  const peer = await peerNotificationLaunch(box, "codex:codex-rescue", "consult");
  await peer.launch();
  peer.notify(`Probe complete.\njob: ${jobId}\nstate: done`);
  const firstStop = run(box, { hook_event_name: "Stop", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript }, env);
  assert.strictEqual(firstStop.status, 0, firstStop.stderr);
  assert.strictEqual(firstStop.stdout, "");
  const collected = record(box);
  assert.strictEqual(collected.packageType, "consult");
  assert.strictEqual(collected.acceptance, "accepted");
  assert.strictEqual(collected.acceptanceReason, "contract complete");
  assert.strictEqual(collected.awaitingVerdict, false);
  assert.strictEqual(collected.acceptanceRecordedAt, collected.collectedAt);
  assert.strictEqual(JSON.parse(fs.readFileSync(jobFile, "utf8")).semanticStatus, "accepted");
  const result = spawnSync(process.execPath, [path.join(repoRoot, "plugins/fusion/scripts/fusion-stats.mjs"), "--record", `${collected.taskId}=rejected`, "--reason", " Missing `test` coverage. "], { env, encoding: "utf8" });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(record(box).acceptanceReason, "Missing test coverage.");
  assert.strictEqual(stop(box).stdout, "");
  assert.strictEqual(record(box).acceptance, "rejected");
  assert.strictEqual(JSON.parse(fs.readFileSync(jobFile, "utf8")).semanticStatus, "rejected");
});

test("a typed successful report is required for read-only peer settlement", async (t) => {
  for (const [packageType, state, jobExists, expected] of [
    ["research", "done", true, "accepted"],
    ["research", "done", false, "unverified"],
    ["review", "error", true, "unverified"],
    ["consult", null, true, "unverified"],
    ["implementation", "done", true, "unverified"]
  ]) {
    const box = sandbox(t);
    if (jobExists) seedCodexJobs(box, ["b".repeat(32)]);
    const peer = await peerNotificationLaunch(box, "codex:codex-rescue", "report");
    await peer.launch();
    updateWorkerRecord(record(box).taskId, envFor(box), (worker) => ({ ...worker, packageType, mode: packageType === "implementation" ? "write" : "consult" }));
    peer.notify(`Findings\njob: ${"b".repeat(32)}${state ? "\nstate: " + state : ""}`);
    stop(box);
    const worker = record(box);
    assert.ok(worker.collectedAt);
    assert.strictEqual(worker.acceptance, expected);
    assert.strictEqual(worker.awaitingVerdict, expected === "unverified");
  }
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
