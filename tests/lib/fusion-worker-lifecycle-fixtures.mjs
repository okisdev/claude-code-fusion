import assert from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  createWorkerRecord,
  readWorkerRecords,
  recordWorkerAcceptance,
  updateWorkerRecord,
  WORKER_COLLECTION_METHODS,
} from "../../plugins/fusion/scripts/lib/worker-state.mjs";
import { workerLimits } from "../../plugins/fusion/scripts/lib/lifecycle/budget.mjs";
import { handleLifecycleHook } from "../../plugins/fusion/scripts/worker-lifecycle.mjs";

export const repoRoot = path.join(import.meta.dirname, "..", "..");
export const script = path.join(repoRoot, "plugins", "fusion", "scripts", "worker-lifecycle.mjs");
export const WAVE_REVIEW_ADVISORY = /^Wave settled\. Dispatch one cross family read only review/;

export function sandbox(t) {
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

export function envFor(box, extra = {}) {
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
    FUSION_GROK_COMPANION: path.join(import.meta.dirname, "..", "fixtures", "healthy-grok-companion.mjs"),
    ...extra,
  };
}

export function routingFixture(box) {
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

export function run(box, payload, extra = {}) {
  return spawnSync(process.execPath, [script], { input: JSON.stringify(payload), encoding: "utf8", env: envFor(box, extra), timeout: 30_000, killSignal: "SIGKILL" });
}

export async function runWithClosedStdin(box, payload, extra = {}) {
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

export function seedCodexJobs(box, ids) {
  const directory = path.join(envFor(box).FUSION_CODEX_STATE, "workspace", "jobs");
  fs.mkdirSync(directory, { recursive: true });
  for (const id of ids) fs.writeFileSync(path.join(directory, `${id}.json`), JSON.stringify({ id, workspaceRoot: box.cwd, status: "done", mode: "consult", jobClass: "task", claudeSessionId: "session-1", cwd: box.cwd, threadId: `thread-${id}` }));
}

export function brief() {
  return "fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: implement one fix\nscope: src/a.ts\nverification: node --test\n";
}

export function collectorPrompt(engine, jobId) {
  return `engine: ${engine}\njob: ${jobId}\n`;
}

export function dispatch(box, overrides = {}) {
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

export function record(box) {
  const records = readWorkerRecords(envFor(box));
  assert.strictEqual(records.length, 1);
  return records[0];
}

export function createAcceptedCollectedRecord(box, taskId, agentId, agentType = "fusion:claude-worker") {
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

export function stop(box) {
  return run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    stop_hook_active: false,
    background_tasks: []
  });
}

export function handbackWorker(box, agentId, completionContract, agentType = "fusion:claude-worker", runtimeAsync = true) {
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

export function writeHandback(workerTranscript, message, result = {}) {
  fs.writeFileSync(workerTranscript, [
    { type: "assistant", message: { content: [{ type: "thinking", thinking: "report" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "handback-1", name: "SubagentHandback", input: { message } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "handback-1", content: [{ type: "text", text: "{\"success\":true}" }], ...result }] } },
    { type: "attachment", attachment: { type: "hook_success", hookEvent: "PostToolUse" } }
  ].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
}

export function handbackStop(box, agentId, workerTranscript, agentType = "fusion:claude-worker", lastAssistantMessage = "") {
  return run(box, { hook_event_name: "SubagentStop", session_id: "session-1", cwd: box.cwd, transcript_path: box.transcript, agent_transcript_path: workerTranscript, agent_id: agentId, agent_type: agentType, stop_hook_active: false, last_assistant_message: lastAssistantMessage });
}

export async function peerNotificationLaunch(box, agentType, agentId) {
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

export async function acceptNotifiedPeer(box, peer, report) {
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
