import assert from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { messageTag, tagMessage } from "../../plugins/fusion/scripts/lib/user-messages.mjs";
import { buildSessionReport } from "../../plugins/fusion/scripts/lib/stats/reports.mjs";
import { ENGINES } from "../../plugins/fusion/scripts/lib/engines.mjs";
import { createWorkerRecord, updateWorkerRecord } from "../../plugins/fusion/scripts/lib/worker-state.mjs";
import { handleLifecycleHook } from "../../plugins/fusion/scripts/worker-lifecycle.mjs";

export const repoRoot = path.join(import.meta.dirname, "..", "..");
export const script = path.join(repoRoot, "plugins", "fusion", "scripts", "inline-delegation-guard.mjs");
let toolUseSequence = 0;

export function makeSandbox(t, contextTokens) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "inline-guard-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (contextTokens) {
    fs.writeFileSync(path.join(root, "transcript.jsonl"), JSON.stringify({ type: "assistant", message: { id: "msg_initial", usage: { input_tokens: contextTokens } } }) + "\n");
  }
  const stateDir = path.join(root, "state");
  const auditDir = path.join(root, "audit");
  const dataDir = path.join(root, "data");
  const workDir = path.join(root, "work");
  const clockFile = path.join(root, "clock.mjs");
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    clockFile,
    "const NativeDate = Date; const now = NativeDate.parse(process.env.FUSION_TEST_NOW); globalThis.Date = class extends NativeDate { constructor(...args) { super(...(args.length === 0 ? [now] : args)); } static now() { return now; } };\n",
    "utf8"
  );
  return { root, stateDir, auditDir, dataDir, workDir, clockFile };
}

export function envFor(sandbox, extra = {}) {
  const env = {
    ...process.env,
    FUSION_INLINE_GUARD_STATE: sandbox.stateDir,
    FUSION_INLINE_GUARD_AUDIT_DIR: sandbox.auditDir,
    FUSION_DATA_DIR: sandbox.dataDir,
    FUSION_MODEL_ROUTING: path.join(sandbox.root, "missing-model-routing.json"),
    ...extra
  };
  if (extra.FUSION_TEST_NOW) {
    env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(sandbox.clockFile).href}`.trim();
  }
  return env;
}

export function runRaw(sandbox, payload, extraEnv = {}) {
  if (!extraEnv.FUSION_TEST_NOW && payload?.hook_event_name === "PreToolUse" && ["Edit", "Write", "NotebookEdit", "MultiEdit"].includes(payload.tool_name) && (!path.isAbsolute(payload.tool_input?.file_path ?? "") || payload.tool_input.file_path.startsWith(`${sandbox.workDir}/`))) {
    sandbox.writeTurnAt = Math.max(Date.now(), (sandbox.writeTurnAt ?? 0) + 2000);
    extraEnv = { ...extraEnv, FUSION_TEST_NOW: new Date(sandbox.writeTurnAt).toISOString() };
  }
  return spawnSync(process.execPath, [script], {
    input: payload === undefined ? "" : JSON.stringify(payload),
    env: envFor(sandbox, extraEnv),
    encoding: "utf8"
  });
}

export function run(sandbox, payload, extraEnv = {}) {
  if (payload?.hook_event_name === "PostToolUse" && (payload.tool_name === "Agent" || payload.tool_name === "Task")) {
    const launch = runRaw(sandbox, { ...payload, hook_event_name: "PreToolUse" }, extraEnv);
    if (launch.status !== 0 || launch.stdout || launch.stderr) {
      return launch;
    }
  }
  return runRaw(sandbox, payload, extraEnv);
}

export async function runAsyncRaw(sandbox, payload, extraEnv = {}) {
  const child = spawn(process.execPath, [script], {
    env: envFor(sandbox, extraEnv),
    stdio: ["pipe", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  child.stdin.end(JSON.stringify(payload));
  const [status] = await once(child, "close");
  return { status, stdout, stderr };
}

export async function runAsync(sandbox, payload, extraEnv = {}) {
  if (payload?.hook_event_name === "PostToolUse" && (payload.tool_name === "Agent" || payload.tool_name === "Task")) {
    const launch = await runAsyncRaw(sandbox, { ...payload, hook_event_name: "PreToolUse" }, extraEnv);
    if (launch.status !== 0 || launch.stdout || launch.stderr) {
      return launch;
    }
  }
  return runAsyncRaw(sandbox, payload, extraEnv);
}

export function writePayload(sandbox, { sessionId = "session-1", toolName = "Edit", filePath, cwd, agentId, toolInput = {} } = {}) {
  const targetPath = filePath ?? path.join(sandbox.workDir, "file.txt");
  const payload = {
    hook_event_name: "PreToolUse",
    session_id: sessionId,
    transcript_path: path.join(sandbox.root, "transcript.jsonl"),
    cwd: cwd ?? sandbox.workDir,
    tool_name: toolName,
    tool_input: { file_path: targetPath, ...toolInput }
  };
  if (agentId) {
    payload.agent_id = agentId;
    payload.agent_type = "Explore";
  }
  return payload;
}

export function dispatchPayload(sandbox, { sessionId = "session-1", toolName = "Agent", subagentType = "Explore", description = "do the thing", agentId } = {}) {
  const payload = {
    hook_event_name: "PostToolUse",
    session_id: sessionId,
    transcript_path: path.join(sandbox.root, "transcript.jsonl"),
    cwd: sandbox.workDir,
    tool_name: toolName,
    tool_use_id: `tool-use-${++toolUseSequence}`,
    tool_input: { description, prompt: "do the thing" }
  };
  if (subagentType) {
    payload.tool_input.subagent_type = subagentType;
  }
  if (agentId) {
    payload.agent_id = agentId;
    payload.agent_type = "Explore";
  }
  return payload;
}

export function writeDispatchTranscript(sandbox, groups) {
  fs.writeFileSync(path.join(sandbox.root, "transcript.jsonl"), `${groups.map(({ messageId, payloads }) => JSON.stringify({
    type: "assistant",
    message: { id: messageId, content: payloads.map((payload) => ({ type: "tool_use", id: payload.tool_use_id })) }
  })).join("\n")}\n`, "utf8");
}

export function writeRoutingFixture(sandbox) {
  const file = path.join(sandbox.root, "model-routing.json");
  const models = ["quick-choice", "volume-choice", "flagship-choice"].map((id) => ({ id, lane: "codex", intelligence: 5, taste: 4, cost: 3 }));
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    updatedAt: "2026-07-04T00:00:00.000Z",
    costProfile: "",
    models,
    defaults: { codex: { quick: { model: "quick-choice", effort: "high" }, volume: { model: "volume-choice", effort: "low" }, flagship: { model: "flagship-choice", effort: "max" } } }
  }), "utf8");
  return file;
}

export function verificationPayload(sandbox, { sessionId = "session-1", command = "node --test", toolResponse = {} } = {}) {
  return {
    hook_event_name: "PostToolUse",
    session_id: sessionId,
    transcript_path: path.join(sandbox.root, "transcript.jsonl"),
    cwd: sandbox.workDir,
    tool_name: "Bash",
    tool_input: { command },
    tool_response: toolResponse
  };
}

export function testSummary({ tests = 1074, pass = 1073, fail = 0, skipped = 1, failureLine = "" } = {}) {
  return [failureLine, `ℹ tests ${tests}`, `ℹ pass ${pass}`, `ℹ fail ${fail}`, `ℹ skipped ${skipped}`].filter(Boolean).join("\n");
}

export function stateFileFor(sandbox, sessionId) {
  return path.join(sandbox.stateDir, `${sessionId}.json`);
}

export function readState(sandbox, sessionId) {
  return JSON.parse(fs.readFileSync(stateFileFor(sandbox, sessionId), "utf8"));
}

export function readPayload(sandbox, toolName = "Read", agentId) {
  return {
    hook_event_name: "PreToolUse",
    session_id: "session-1",
    transcript_path: path.join(sandbox.root, "transcript.jsonl"),
    cwd: sandbox.workDir,
    tool_name: toolName,
    tool_input: { file_path: path.join(sandbox.workDir, "file.txt") },
    ...(agentId ? { agent_id: agentId } : {})
  };
}

export function auditFiles(sandbox) {
  if (!fs.existsSync(sandbox.auditDir)) {
    return [];
  }
  return fs.readdirSync(sandbox.auditDir).filter((entry) => /^events-\d{4}-\d{2}-\d{2}(?:\.\d+)?\.jsonl$/.test(entry)).sort().map((entry) => path.join(sandbox.auditDir, entry));
}

export function readAuditLines(sandbox) {
  return auditFiles(sandbox).flatMap((file) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean));
}

export function readAuditRecords(sandbox) {
  const records = [];
  for (const line of readAuditLines(sandbox)) {
    try {
      records.push(JSON.parse(line));
    } catch {
      void 0;
    }
  }
  return records;
}

export function assertSingleReplay(sandbox, tool, kind) {
  const { turn } = readState(sandbox, "session-1");
  const records = readAuditRecords(sandbox);
  assert.deepStrictEqual(records, [{ schemaVersion: 1, at: records[0]?.at, session: "session-1", event: "replay", lane: "main", tool, turn: turn.key, kind, tokens: 20_000, measured: false }]);
}

export function assertMessageTagged(text, slug) {
  const tag = messageTag(slug);
  assert.ok(text.endsWith(tag), `${text} should end with ${tag}`);
  assert.deepStrictEqual(text.match(/\[fusion:\d{4}\]/g), [tag]);
}

export function advisoryContext(result, slug) {
  const output = JSON.parse(result.stdout);
  assert.deepStrictEqual(Object.keys(output), ["hookSpecificOutput"]);
  assert.deepStrictEqual(Object.keys(output.hookSpecificOutput).sort(), ["additionalContext", "hookEventName"]);
  assert.strictEqual(output.hookSpecificOutput.hookEventName, "PreToolUse");
  assertMessageTagged(output.hookSpecificOutput.additionalContext, slug);
  return output.hookSpecificOutput.additionalContext;
}

export function reviewWaveWorkerEnv(sandbox, extra = {}) {
  return {
    FUSION_WORKER_STATE_DIR: path.join(sandbox.root, "workers"),
    ...Object.fromEntries(Object.values(ENGINES).map((engine) => [engine.dataEnv, path.join(sandbox.root, `${engine.id}-data`)])),
    ...extra
  };
}

export function createSettledWorker(sandbox, taskId, { packageType = "implementation", agentType = "fusion:claude-worker" } = {}) {
  const env = { ...process.env, ...reviewWaveWorkerEnv(sandbox) };
  createWorkerRecord({ taskId, sessionId: "session-1", agentType, workspaceRoot: sandbox.workDir, packageType, limits: {} }, env);
  return updateWorkerRecord(taskId, env, (record) => ({ ...record, transportStatus: "done", finishedAt: record.createdAt ?? null }));
}

export function settlementPayload(sandbox, taskId, { verdict = "accepted", toolResponse, toolUseId = `settle-${taskId}` } = {}) {
  return {
    ...verificationPayload(sandbox, {
      command: `node fusion-stats.mjs --record ${taskId}=${verdict}`,
      toolResponse: toolResponse ?? { stdout: `Recorded ${verdict} for Fusion worker task ${taskId}.\n` }
    }),
    tool_use_id: toolUseId
  };
}

export function verificationWorker(sandbox, env, index, { sessionId = "session-1", ...fields } = {}) {
  const taskId = `fusion-${index.toString(16).padStart(24, "0")}`;
  createWorkerRecord({ taskId, sessionId, agentType: "fusion:claude-worker", workspaceRoot: sandbox.workDir, packageType: "implementation" }, env);
  return updateWorkerRecord(taskId, env, (record) => ({
    ...record, transportStatus: "done", finishedAt: "2026-07-21T00:00:00Z", collectedAt: "2026-07-21T00:00:00Z", awaitingVerdict: true, verificationCommand: "node --test", ...fields
  }));
}

export function runStartedVerification(sandbox, payload, env) {
  const bash = { tool_use_id: `verify-${++toolUseSequence}`, ...payload };
  const pre = run(sandbox, { ...bash, hook_event_name: "PreToolUse" }, env);
  assert.strictEqual(pre.status, 0, pre.stderr);
  return run(sandbox, bash, env);
}

export const NO_OP_HEARTBEAT_REASON = tagMessage(
  "inline-guard.no-op-heartbeat-deny",
  "Fusion tasks are in flight for this session, so emit a text-only heartbeat instead of this no-op Bash command."
);

export function workerStateEnv(sandbox) {
  const workerStateDir = path.join(sandbox.root, "workers");
  return { FUSION_WORKER_STATE_DIR: workerStateDir };
}

export function seedInFlightWorker(
  sandbox,
  {
    sessionId = "session-1",
    taskId = "fusion-abcdef0123456789abcdef01",
    backgroundTaskId = taskId,
    agentId,
    transportStatus = "pending_async",
    outputFile,
    transcriptPath
  } = {}
) {
  const jobsDir = path.join(sandbox.root, "workers", "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobsDir, `${taskId}.json`),
    JSON.stringify({
      schemaVersion: 1,
      taskId,
      sessionId,
      backgroundTaskId,
      ...(agentId ? { agentId } : {}),
      transportStatus,
      ...(outputFile ? { outputFile } : {}),
      ...(transcriptPath ? { transcriptPath } : {}),
      acceptance: "unverified"
    }),
    "utf8"
  );
}

export function bashPayload(sandbox, { sessionId = "session-1", command = "true", agentId } = {}) {
  const payload = {
    hook_event_name: "PreToolUse",
    session_id: sessionId,
    transcript_path: path.join(sandbox.root, "transcript.jsonl"),
    cwd: sandbox.workDir,
    tool_name: "Bash",
    tool_input: { command }
  };
  if (agentId) {
    payload.agent_id = agentId;
    payload.agent_type = "Explore";
  }
  return payload;
}

export function taskControlPayload(sandbox, { sessionId = "session-1", toolName = "TaskStop", taskId } = {}) {
  return {
    hook_event_name: "PreToolUse",
    session_id: sessionId,
    transcript_path: path.join(sandbox.root, "transcript.jsonl"),
    cwd: sandbox.workDir,
    tool_name: toolName,
    tool_input: { task_id: taskId }
  };
}

export function stopReplaySession(t) {
  const sandbox = makeSandbox(t);
  const input = readPayload(sandbox);
  const env = envFor(sandbox, reviewWaveWorkerEnv(sandbox));
  const append = (id, tokens, content, timestamp) => fs.appendFileSync(input.transcript_path, JSON.stringify({
    type: "assistant", timestamp, message: { id, usage: { input_tokens: tokens }, content }
  }) + "\n");
  const stop = () => handleLifecycleHook({ ...input, hook_event_name: "Stop" }, env);
  const state = () => readState(sandbox, input.session_id);
  const events = () => readAuditRecords(sandbox).filter((event) => event.event === "replay");
  const replay = () => buildSessionReport({ env, sessionId: input.session_id }).mainLoopReplay;
  return { sandbox, input, append, stop, state, events, replay };
}
