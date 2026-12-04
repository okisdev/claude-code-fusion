#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PEER_JOB_FOOTER_AGENTS, PEER_RESCUE_AGENT_NAMES } from "./lib/engines.mjs";
import { tagMessage } from "./lib/user-messages.mjs";
import { collectHookResult, renderHookResult } from "./lib/lifecycle/output.mjs";

const FUSION_WORKER_AGENT = /^(?:fusion:)?(?:claude-worker|trivial-worker|deep-reasoner|job-collector)$/;
const HANDLERS = {
  PreToolUse: ["tools", "handlePreToolUse"],
  PostToolUse: ["tools", "handlePostToolUse"],
  PostToolUseFailure: ["tools", "handlePostToolUse"],
  SubagentStart: ["subagents", "handleSubagentStart"],
  SubagentStop: ["subagents", "handleSubagentStop"],
  Stop: ["stop", "handleStop"],
  SessionEnd: ["session", "handleSessionEnd"]
};

function handlesLifecycleHook(input) {
  if (!input) return false;
  const worker = FUSION_WORKER_AGENT.test(input.agent_type);
  const peer = PEER_JOB_FOOTER_AGENTS.has(input.agent_type);
  const launch = ["Agent", "Task"].includes(input.tool_name);
  const agentType = input.tool_input?.subagent_type;
  const managedLaunch = FUSION_WORKER_AGENT.test(agentType) || PEER_RESCUE_AGENT_NAMES.has(agentType);
  const message = input.tool_name === "SendMessage" && typeof input.tool_input?.to === "string";
  const taskControl = input.tool_name === "TaskStop";
  switch (input.hook_event_name) {
    case "PreToolUse":
      if (launch) return managedLaunch || (agentType === "Explore" && !Object.hasOwn(input.tool_input, "model"));
      return worker || (input.tool_name === "SubagentHandback" && PEER_RESCUE_AGENT_NAMES.has(input.agent_type)) || message || (!input.agent_id && taskControl && typeof input.tool_input?.task_id === "string");
    case "PostToolUse":
    case "PostToolUseFailure":
      if (message || (launch && input.hook_event_name === "PostToolUseFailure")) return true;
      if (!input.agent_id && launch) return managedLaunch;
      return worker || peer || (!input.agent_id && (taskControl || input.tool_name === "Read"));
    case "SubagentStart":
      return worker;
    case "SubagentStop":
      return worker || peer;
    case "Stop":
    case "SessionEnd":
      return true;
    default:
      return false;
  }
}

function readHookInput() {
  try {
    const raw = fs.readFileSync(0, "utf8").trim();
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function logLifecycleError(input, env, error) {
  try {
    const { resolveFusionDataDir } = await import("./lib/worker-state.mjs");
    const dir = resolveFusionDataDir(env);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entry = {
      at: new Date().toISOString(), event: input.hook_event_name, tool: input.tool_name ?? null,
      message: error?.message ?? String(error), stack: error?.stack ?? null
    };
    fs.appendFileSync(path.join(dir, "worker-lifecycle-errors.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {}
}

async function handleLifecycleHook(input, env = process.env) {
  if (!handlesLifecycleHook(input)) return {};
  let result = {};
  try {
    const [module, name] = HANDLERS[input.hook_event_name];
    const handlers = await import(`./lib/lifecycle/${module}.mjs`);
    result = collectHookResult(() => handlers[name](input, env, input.hook_event_name === "PostToolUseFailure"));
  } catch (error) {
    await logLifecycleError(input, env, error);
    if (input.hook_event_name === "PreToolUse") {
      if (["Agent", "Task", "SendMessage"].includes(input.tool_name)) {
        result = { decision: "deny", reason: tagMessage("worker-lifecycle.state-unavailable", "Fusion lifecycle state is unavailable. Retry after restoring private worker state access.") };
      } else {
        result = { additionalContext: tagMessage("worker-lifecycle.state-unavailable", "Fusion lifecycle state is unavailable. Continuing without lifecycle checks for this tool call.") };
      }
    } else if (["Stop", "SubagentStop"].includes(input.hook_event_name) && !input.stop_hook_active) {
      result = { decision: "block", reason: tagMessage("worker-lifecycle.state-unavailable", "Fusion lifecycle state is unavailable. Restore private worker state access before ending this task.") };
    }
  }
  if (input.session_id && ["SubagentStop", "Stop"].includes(input.hook_event_name)) {
    try {
      const { retryWorkerEngineAcceptances } = await import("./lib/engine-acceptance.mjs");
      retryWorkerEngineAcceptances({ env, sessionId: input.session_id });
    } catch {
      void 0;
    }
  }
  return result;
}

async function main() {
  const input = readHookInput();
  const stdout = renderHookResult(await handleLifecycleHook(input), input?.hook_event_name);
  if (stdout) process.stdout.write(stdout);
}

function isMain() {
  return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMain()) {
  await main();
}

export { handleLifecycleHook, handlesLifecycleHook };
