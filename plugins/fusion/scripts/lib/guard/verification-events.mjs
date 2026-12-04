import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { claimSettlementWaveReview } from "../lifecycle/wave-review.mjs";
import { acceptVerifiedWorker } from "../stats/settlement.mjs";
import { messageCode, tagMessage } from "../user-messages.mjs";
import { appendToolResponseText, commandSegments, stripLeadingAssignments, stripOutputRedirections, isVerificationCommand, verificationCommand, verificationResult, verificationResponseFailed } from "../verification-command.mjs";
import { isPendingSettlement, readSessionWorkerRecords, readWorkerRecord } from "../worker-state.mjs";
import { recordAuditEvent } from "./audit.mjs";
import { BASH_TOOL, MAIN_LANE, NO_OP_BASH_COMMANDS, NO_OP_HEARTBEAT_DENY_MESSAGE_SLUG, NO_OP_HEARTBEAT_REASON } from "./constants.mjs";
import { inFlightWorkerTaskSignature, totalDispatches } from "./dispatch.mjs";
import { resolveReplayBudgetTokens } from "./replay.mjs";
import { normalizeState, readState, resetWriteWindow, withStateLock, writeState } from "./state.mjs";
import { extractBashCommand } from "./verification.mjs";
import { denyOutput, postToolAdvisoryOutput } from "./write.mjs";

const SETTLE_COMMAND_PATTERN = /(?:^|[\s/'"])fusion-stats\.mjs(?=[\s'"]|$)/;
const SETTLE_RECORD_PATTERN = /(?:^|\s)--record(?=[=\s]|$)/;
const ACCEPTED_TASK_ID_PATTERN = /(?:^|[\s'"])(fusion-[0-9a-f]{24})=accepted(?::accept-failed-transport)?(?=[\s'";|&)]|$)/g;
const SETTLED_ACCEPTANCE_PATTERN = /\bRecorded accepted\b|"acceptance"\s*:\s*"accepted"/;
const LITERAL_CD = /^cd\s+(?:--\s+)?(?:'([^']+)'|"([^"\\$`]+)"|((?:\\.|[^\s"'\\;&|$`~*?\[\]{}<>()#!])+))$/;

function verificationSteps(command, required = false) {
  const segments = commandSegments(command);
  const steps = [];
  let directory = null;
  let directoryKnown = true;
  for (const [index, segment] of segments.entries()) {
    const { command, separator, pipefail } = segment;
    if (!command) return null;
    if (/^cd(?:\s|$)/.test(command)) {
      const cd = command.match(LITERAL_CD);
      if (!cd || directory !== null || steps.length || !directoryKnown || separator === "||" || segments[index + 1]?.separator !== "&&") return null;
      directory = cd[1] ?? cd[2] ?? cd[3].replace(/\\(.)/g, "$1");
      if (directory === "-") return null;
      continue;
    }
    if (/^(?:pushd|popd)(?:\s|$)/.test(command)) return null;
    if (directory !== null && separator !== "&&" && separator !== "|") directoryKnown = false;
    if (!steps.length && /^set\s+-[eux]*o\s+pipefail$/.test(command) && [";", "\n", "\r", "&&"].includes(segments[index + 1]?.separator)) continue;
    if (separator === "|") {
      if (!steps.length) return null;
      steps.at(-1).stages.push(command);
    } else {
      if (required && (!directoryKnown || (steps.length && separator !== "&&"))) return null;
      steps.push({ stages: [command], separator, pipefail, conditional: segment.conditional, directoryKnown });
    }
  }
  return steps.length ? { steps, directory } : null;
}

function normalizedStage(command) {
  return stripLeadingAssignments(stripOutputRedirections(command)).replace(/\s+/g, " ");
}

function matchesRunnerCommand(actual, expected) {
  if (actual === expected) return true;
  const prefix = actual + " -- ";
  if (!/^(?:npm|pnpm|yarn|bun) (?:run )?test$/.test(actual) || !expected.startsWith(prefix)) return false;
  return expected.slice(prefix.length).split(" ").every((arg) => /^[\w./*-]+\.[a-z0-9]+$/i.test(arg) && !arg.startsWith("-"));
}

function matchesVerificationSteps(executed, required) {
  const lastIndependentStep = executed.findLastIndex(({ separator }) => separator !== "&&");
  let matched = 0;
  for (const [index, step] of executed.entries()) {
    const { stages, pipefail, conditional } = step;
    const observable = !conditional && index >= lastIndependentStep && (stages.length === 1 || pipefail);
    if (!step.directoryKnown || !observable) continue;
    const expected = required[matched].stages;
    if (stages.length < expected.length || stages.slice(expected.length).some((stage) => !/^(?:tail|head|grep|rg)(?:\s|$)/.test(stage))) continue;
    if (!matchesRunnerCommand(normalizedStage(stages[0]), normalizedStage(expected[0]))) continue;
    if (!expected.slice(1).every((stage, index) => normalizedStage(stages[index + 1]) === normalizedStage(stage))) continue;
    matched += 1;
    if (matched === required.length) return true;
  }
  return false;
}

function bashVerificationStart(input, file, now) {
  const id = input.tool_use_id;
  if (typeof id !== "string" || !id) return null;
  const key = createHash("sha256").update(file).update("\0").update(id).digest("hex");
  const startFile = path.join(path.dirname(file), `.bash-${key}.json`);
  try {
    return withStateLock(startFile, () => {
      const start = readState(startFile);
      if (input.hook_event_name === "PreToolUse") {
        if (!start) writeState(startFile, { at: now });
      } else if (start) {
        fs.unlinkSync(startFile);
        return Date.parse(start.at);
      }
      return null;
    });
  } catch {
    return null;
  }
}

function settleVerifiedPackages(env, { sessionId, command, cwd, startedAt, now, writeHookText }) {
  if (!Number.isFinite(startedAt) || typeof cwd !== "string" || !path.isAbsolute(cwd)) return;
  const executed = verificationSteps(command);
  if (!executed) return;
  const directory = fs.realpathSync(path.resolve(cwd, executed.directory ?? "."));
  const deadline = Date.now() + 2000;
  const settled = [];
  const pendingDelivery = [];
  for (const record of readSessionWorkerRecords(env, sessionId)) {
    if (!isPendingSettlement(record) || record.packageType !== "implementation" || record.transportStatus !== "done") continue;
    if (record.peerFailureKind || record.peerReportComplete === false) continue;
    if (record.peerTransportStatus && !["done", "completed"].includes(record.peerTransportStatus)) continue;
    if (!(Date.parse(record.collectedAt) < startedAt && Date.parse(record.finishedAt) < startedAt)) continue;
    if (!isVerificationCommand(record.verificationCommand, env)) continue;
    const required = verificationSteps(record.verificationCommand, true);
    if (!required || !matchesVerificationSteps(executed.steps, required.steps)) continue;
    try {
      if (directory !== fs.realpathSync(record.companionCwd ?? record.workspaceRoot)) continue;
      if (required.directory && directory !== fs.realpathSync(path.resolve(cwd, required.directory))) continue;
      const worker = acceptVerifiedWorker(record, env, deadline);
      if (worker?.acceptance !== "accepted") continue;
      settled.push(worker);
      if (["pending", "failed"].includes(worker.engineAcceptanceDelivery?.status)) pendingDelivery.push(worker.taskId);
    } catch {
      continue;
    }
  }
  if (settled.length === 0) return;
  try {
    suggestSettledWaveReview(env, { sessionId, now, writeHookText }, settled);
  } catch {}
  const script = fileURLToPath(new URL("../../fusion-stats.mjs", import.meta.url));
  const settledIds = settled.map((record) => record.taskId);
  const pairs = settledIds.map((id) => `${id}=rejected`).join(" ");
  const delivery = pendingDelivery.length ? ` Peer acceptance delivery is pending for ${pendingDelivery.join(", ")}.` : "";
  writeHookText(JSON.stringify(postToolAdvisoryOutput(`Verification passed. Automatically accepted ${settledIds.join(", ")}.${delivery} To override, run: node "${script}" --record ${pairs} --reason "explain the rejection"`)));
}

function settledAcceptedImplementationRecords(command, toolResponse, env) {
  if (!SETTLE_COMMAND_PATTERN.test(command) || !SETTLE_RECORD_PATTERN.test(command) || verificationResponseFailed(toolResponse ?? {})) {
    return [];
  }
  const parts = [];
  appendToolResponseText(toolResponse, parts);
  if (!SETTLED_ACCEPTANCE_PATTERN.test(parts.join("\n"))) {
    return [];
  }
  return Array.from(command.matchAll(ACCEPTED_TASK_ID_PATTERN), ([, taskId]) => readWorkerRecord(taskId, env))
    .filter((record) => record?.packageType === "implementation");
}

function suggestSettledWaveReview(env, { sessionId, now, writeHookText }, settled) {
  const context = claimSettlementWaveReview(env, sessionId, now, settled);
  if (context) {
    writeHookText(JSON.stringify(postToolAdvisoryOutput(context)));
  }
}

function handleBash(input, env, { sessionId, toolName, file, now, writeHookText }) {
  if (toolName === BASH_TOOL) {
    const command = extractBashCommand(input.tool_input);
    const verification = verificationCommand(command, env);
    const foregroundVerification = !input.tool_input?.run_in_background && verification.recognized;
    const startedAt = foregroundVerification && ["PreToolUse", "PostToolUse", "PostToolUseFailure"].includes(input.hook_event_name)
      ? bashVerificationStart(input, file, now) : null;
    if (input.hook_event_name === "PostToolUse") {
      const toolResponse = input.tool_response;
      if (command === null) {
        return;
      }
      const settled = settledAcceptedImplementationRecords(command, toolResponse, env);
      if (settled.length > 0) {
        suggestSettledWaveReview(env, { sessionId, now, writeHookText }, settled);
      }
      if (!foregroundVerification) return;
      const result = verificationResult(verification, toolResponse);
      if (result?.needsPipefail) {
        writeHookText(JSON.stringify(postToolAdvisoryOutput("Use `set -o pipefail;` before piped verification so the shell reports runner failures.")));
      }
      const evidence = result?.evidence;
      if (!evidence) {
        return;
      }
      const window = withStateLock(file, () => {
        const state = normalizeState(readState(file), now);
        const writeCount = state.writesSinceDispatch;
        const replayTokens = state.writeReplayTokens;
        const dispatchCount = totalDispatches(state.dispatches);
        resetWriteWindow(state);
        writeState(file, state);
        return { writeCount, replayTokens, dispatchCount };
      });
      recordAuditEvent(
        {
          at: now,
          session: sessionId,
          event: "verification",
          lane: MAIN_LANE,
          tool: BASH_TOOL,
          writeCount: window.writeCount,
          replayTokens: window.replayTokens,
          dispatchCount: window.dispatchCount,
          budget: resolveReplayBudgetTokens(env),
          evidence
        },
        env
      );
      try {
        settleVerifiedPackages(env, { sessionId, command, cwd: input.cwd, startedAt, now, writeHookText });
      } catch {}
      return;
    }
    if (input.hook_event_name && input.hook_event_name !== "PreToolUse") {
      return;
    }
    if (command === null || !NO_OP_BASH_COMMANDS.has(command)) {
      return;
    }
    const inFlightSignature = sessionId ? inFlightWorkerTaskSignature(sessionId, env) : null;
    if (!inFlightSignature) {
      return;
    }
    const budget = resolveReplayBudgetTokens(env);
    let writeCount = 0;
    let replayTokens = 0;
    let dispatchCount = 0;
    try {
      const snapshot = withStateLock(file, () => normalizeState(readState(file), now));
      writeCount = snapshot.writesSinceDispatch;
      replayTokens = snapshot.writeReplayTokens;
      dispatchCount = totalDispatches(snapshot.dispatches);
    } catch {
      void 0;
    }
    recordAuditEvent(
      {
        at: now,
        session: sessionId,
        event: "deny",
        lane: MAIN_LANE,
        tool: BASH_TOOL,
        writeCount,
        replayTokens,
        dispatchCount,
        budget,
        mode: "enforce",
        messageCode: messageCode(NO_OP_HEARTBEAT_DENY_MESSAGE_SLUG)
      },
      env
    );
    writeHookText(`${JSON.stringify(denyOutput(tagMessage(NO_OP_HEARTBEAT_DENY_MESSAGE_SLUG, NO_OP_HEARTBEAT_REASON)))}\n`);
    return;
  }
}

export { handleBash };
