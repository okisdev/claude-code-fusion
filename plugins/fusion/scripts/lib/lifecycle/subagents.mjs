import fs from "node:fs";
import path from "node:path";
import { engineForAgentType, PEER_MANAGED_AGENT_NAMES, PEER_RESCUE_AGENT_NAMES, PEER_JOB_FOOTER_AGENTS } from "../engines.mjs";
import { tagMessage } from "../user-messages.mjs";
import { canonicalWorkerAgentType, isFusionWorkerAgent, WORKER_TERMINAL_STATUSES, markWorkerCollected, readSessionWorkerRecords, withPeerCapacityReservations, WORKER_COLLECTION_METHODS } from "../worker-state.mjs";
import { workerBudgetFailure } from "./budget.mjs";
import { capturedPeerIdentity, completedReport, finalTextArtifactPath, infraFinishedAt, mergedPeerJobIds, peerIdentityBackfill, retryInstruction, settleQueuedVerdict, settleWrapperApiDeath, statusEvidence, structuredCollectorReport, terminalCollectedRecord, withClaudeQuotaFailure, wrapperApiDeathEvidence, writeFinalTextArtifact } from "./collection.mjs";
import { blockStop, hookOutput, writeOutput } from "./output.mjs";
import { finalReportFromTranscript, pendingBackgroundCommandFromTranscript, strandedHandbackFromTranscript } from "./notifications.mjs";
import { latestUserText, stagePeerTransport } from "./dispatch.mjs";
import { agentTranscriptPath, promptHash, reopenRequestedContinuation, matchDispatch, recordForAgent, refreshRecord, updateLifecycleWorkerRecord } from "./records.mjs";
import { EXECUTION_AGENTS, HANDBACK_ALREADY_DELIVERED_PATTERN, HANDBACK_PLACEHOLDER_PATTERN } from "./constants.mjs";

function peerStartContext(input, env) {
  if (!input.agent_id) return null;
  const delivery = withPeerCapacityReservations(env, (reservations) => {
    const engine = engineForAgentType(input.agent_type);
    const workers = readSessionWorkerRecords(env, input.session_id, { strict: true })
      .filter((entry) => PEER_RESCUE_AGENT_NAMES.has(entry.agentType) && engineForAgentType(entry.agentType) === engine);
    const launches = reservations.filter((entry) => entry.sessionId === input.session_id && !entry.taskId && engineForAgentType(entry.agentType) === engine);
    let worker = workers.find((entry) => entry.agentId === input.agent_id);
    if (!worker) {
      if (launches.some((entry) => entry.agentId === input.agent_id)) return null;
      const pending = [...launches, ...workers].filter((entry) => !entry.agentId && !WORKER_TERMINAL_STATUSES.has(entry.transportStatus));
      const launch = matchDispatch(input, pending);
      if (!launch || !(launch.stagedRequest || launch.optionPrefix || launch.pendingPeerLaunch)) return null;
      if (!launch.taskId) {
        const { stagedRequest, optionPrefix } = launch;
        Object.assign(launch, { agentId: input.agent_id, stagedRequest: undefined, optionPrefix: undefined, worktree: undefined });
        return { stagedRequest, optionPrefix };
      }
      worker = launch;
    }
    let selected;
    updateLifecycleWorkerRecord(worker.taskId, env, (current) => {
      if (!current || (current.agentId && current.agentId !== input.agent_id)) return null;
      const pending = current.pendingPeerMessages ?? [];
      if (!pending.length && !current.pendingPeerLaunch && current.agentId) return null;
      const message = latestUserText(agentTranscriptPath(input));
      const hash = message === null ? null : promptHash(message);
      if (pending.length) {
        selected = hash ? pending.findLast((entry) => entry.promptHash === hash) : pending.length === 1 ? pending[0] : null;
        if (!selected) return null;
        const remaining = pending.filter((entry) => entry !== selected);
        const isolated = reservations.find((entry) => entry.worktree && entry.taskId === current.taskId && (entry.toolUseId ?? selected.promptHash) === selected.toolUseId);
        if (isolated) Object.assign(isolated, { agentId: input.agent_id, worktree: undefined });
        return {
          ...reopenRequestedContinuation(current), agentId: input.agent_id,
          ...(isolated ? { companionCwd: isolated.companionCwd, workspaceSlot: isolated.workspaceSlot } : {}),
          pendingPeerMessages: remaining.length ? remaining : undefined,
          companionOptions: selected.companionOptions, pendingPeerLaunch: undefined
        };
      }
      const launch = current.pendingPeerLaunch;
      if (launch) {
        if (current.transportStatus !== "pending_async" || (hash && hash !== current.promptHash) || !matchDispatch(input, [current])) return null;
        selected = { ...launch, briefFile: current.briefFile };
      } else if (!current.agentId && !WORKER_TERMINAL_STATUSES.has(current.transportStatus)) {
        selected = { stagedRequest: current.stagedRequest, optionPrefix: current.optionPrefix };
      } else {
        return null;
      }
      return { ...current, agentId: input.agent_id, stagedRequest: undefined, optionPrefix: undefined, pendingPeerLaunch: undefined };
    });
    return selected;
  });
  let staged = delivery?.stagedRequest;
  if (delivery?.mode && delivery.briefFile) {
    try {
      const request = fs.readFileSync(delivery.briefFile, "utf8");
      staged = stagePeerTransport(input, env, input.agent_type, request, { mode: delivery.mode, ...(delivery.operation ? { operation: delivery.operation } : {}) });
    } catch {}
  }
  if (staged) return `fusion-staged-token: ${staged.token}\nmode: ${staged.mode}${staged.operation ? "\noperation: review" : ""}`;
  return delivery?.optionPrefix ? `Fusion companion option prefix (prepend these exact bytes in the transport file): ${JSON.stringify(delivery.optionPrefix)}` : null;
}

function handleSubagentStart(input, env) {
  if (!isFusionWorkerAgent(input.agent_type)) {
    return;
  }
  const pending = recordForAgent(input, env);
  if (!pending) {
    return;
  }
  const now = new Date().toISOString();
  let started = false;
  const record = updateLifecycleWorkerRecord(pending.taskId, env, (current) => {
    if (!current || WORKER_TERMINAL_STATUSES.has(current.transportStatus)) {
      return null;
    }
    started = true;
    return {
      ...current,
      agentId: input.agent_id,
      transportStatus: "running",
      startedAt: current.startedAt ?? now,
      lastActivityAt: now,
      lastProgressAt: now
    };
  });
  if (!started) {
    return;
  }
  const limits = record.limits;
  const handback = "These lines end the report itself: when the harness delivers your report through a SubagentHandback call, they are the last lines of that call's message.";
  const verdictEnvelope = "Keep the final message to a compact verdict envelope that states changed file paths without diffs, the verification command with pass and fail counts, any environment findings, and the path of a file holding the full report when one is written. Write long unified diffs, full test logs, and long quoted file contents to that file instead of inlining them.";
  const delivery = record.completionContract === "collector"
    ? "Return the collector command output exactly, including its terminal `collector:` marker."
    : record.completionContract === "coverage"
      ? `End the completed analysis with separate lines \`delivery: complete\` and \`coverage: complete\`. ${handback} ${verdictEnvelope}`
      : `End a successful execution report with separate lines \`delivery: complete\` and \`verification: passed\`. ${handback} ${verdictEnvelope}`;
  const artifactFirst = EXECUTION_AGENTS.has(canonicalWorkerAgentType(record.agentType))
    ? " Write your deliverable artifact to a file early, before deep work, and keep updating it; your final message names its path, and a budget death must still leave a readable artifact."
    : "";
  writeOutput(hookOutput("SubagentStart", tagMessage("worker-lifecycle.subagent-start-context", `Fusion task id: ${record.taskId}. Work only from the supplied isolated brief. Do not request or reconstruct the parent transcript. Budgets: ${limits.wallClockMs}ms wall clock, ${limits.stallMs}ms without successful tool activity, ${limits.maxTurns} turns, ${limits.maxOutputTokens} output tokens, ${limits.maxUncachedTokens} uncached tokens. Retry at most once. At 85 percent of the output or uncached token budget, stop making tool calls and write the final deliverable; after the token limit, exactly one final Write of the deliverable is permitted.${artifactFirst} ${delivery}`)));
}

function handleSubagentStop(input, env) {
  if (!isFusionWorkerAgent(input.agent_type) && !PEER_JOB_FOOTER_AGENTS.has(input.agent_type)) {
    return;
  }
  const record = recordForAgent(input, env);
  if (!record) {
    return;
  }
  let refreshed = refreshRecord(record, input, env);
  const unclaimed = (current) => Boolean(current?.pendingPeerLaunch || current?.pendingPeerMessages?.length);
  if (unclaimed(refreshed)) {
    refreshed = updateLifecycleWorkerRecord(refreshed.taskId, env, (current) => unclaimed(current) ? { ...current, pendingPeerLaunch: undefined, pendingPeerMessages: undefined, requestedModel: null, billingPool: null } : null) ?? refreshed;
  }
  const lastMessage = typeof input.last_assistant_message === "string" && input.last_assistant_message.trim() ? input.last_assistant_message : "";
  const recoverHandback = !lastMessage || HANDBACK_PLACEHOLDER_PATTERN.test(lastMessage) || HANDBACK_ALREADY_DELIVERED_PATTERN.test(lastMessage) || !completedReport(refreshed, lastMessage) || refreshed.transcriptOffset !== record.transcriptOffset;
  const transcriptReport = recoverHandback ? finalReportFromTranscript(refreshed.transcriptPath) : null;
  const report = recoverHandback && !transcriptReport && refreshed.handbackReport ? { text: refreshed.handbackReport, handback: true } : transcriptReport;
  const handedBack = report?.handback === true;
  const stranded = recoverHandback && !handedBack && strandedHandbackFromTranscript(refreshed.transcriptPath);
  const message = handedBack || (stranded && report?.text) ? report.text : [lastMessage, report?.text].find((text) => typeof text === "string" && text.trim() && !HANDBACK_PLACEHOLDER_PATTERN.test(text)) ?? "";
  const at = new Date().toISOString();
  const classified = withClaudeQuotaFailure(refreshed, message, at);
  if (classified !== refreshed && !WORKER_TERMINAL_STATUSES.has(refreshed.transportStatus)) {
    updateLifecycleWorkerRecord(refreshed.taskId, env, (current) => current && !WORKER_TERMINAL_STATUSES.has(current.transportStatus)
      ? settleQueuedVerdict({ ...markWorkerCollected(withClaudeQuotaFailure(current, message, at), WORKER_COLLECTION_METHODS.SUBAGENT_STOP, at), transportStatus: "failed", finishedAt: infraFinishedAt(current, at), lastActivityAt: at }, at, env)
      : null);
    return;
  }
  if (!WORKER_TERMINAL_STATUSES.has(refreshed.transportStatus)) {
    const backgroundCommand = (!PEER_MANAGED_AGENT_NAMES.has(refreshed.agentType) && completedReport(refreshed, message)) ? null : pendingBackgroundCommandFromTranscript(refreshed.transcriptPath, refreshed.awaitingBackgroundCommand, (message || lastMessage).trim().match(/(?:^|\n)waiting on ([\w-]+)$/)?.[1]);
    if (backgroundCommand) {
      const now = new Date().toISOString();
      refreshed = updateLifecycleWorkerRecord(refreshed.taskId, env, (current) => current && !WORKER_TERMINAL_STATUSES.has(current.transportStatus) ? {
        ...current,
        awaitingBackgroundCommand: backgroundCommand,
        inFlightSince: undefined,
        lastActivityAt: now,
        lastLivenessAt: current.awaitingBackgroundCommand === backgroundCommand ? current.lastLivenessAt : now
      } : null);
      if (!refreshed || WORKER_TERMINAL_STATUSES.has(refreshed.transportStatus) || !workerBudgetFailure(refreshed)) {
        return;
      }
    }
  }
  const footerMissing = PEER_RESCUE_AGENT_NAMES.has(refreshed.agentType) && !message.split(/\r?\n/).filter((line) => line.trim()).slice(-15).some((line) => /^\s*state:\s*\S+/i.test(line));
  if (footerMissing) {
    updateLifecycleWorkerRecord(refreshed.taskId, env, (current) => current ? { ...current, relayFooterMissing: true } : null);
  }
  if (terminalCollectedRecord(refreshed)) {
    const peerIdentity = PEER_JOB_FOOTER_AGENTS.has(refreshed.agentType) ? capturedPeerIdentity(refreshed.agentType, message, refreshed.peerEngine, refreshed) : {};
    updateLifecycleWorkerRecord(refreshed.taskId, env, (current) => current && terminalCollectedRecord(current) ? peerIdentityBackfill(current, peerIdentity, env) : null);
    return;
  }
  const failure = workerBudgetFailure(refreshed);
  if (refreshed.awaitingBackgroundCommand) {
    refreshed = updateLifecycleWorkerRecord(refreshed.taskId, env, (current) => current ? { ...current, awaitingBackgroundCommand: undefined } : null);
  }
  let finalTextFile = (isFusionWorkerAgent(refreshed.agentType) || stranded) && message.length > 0 ? finalTextArtifactPath(refreshed, env) : null;
  if (finalTextFile) {
    try {
      finalTextFile = writeFinalTextArtifact(refreshed, message, env);
      updateLifecycleWorkerRecord(refreshed.taskId, env, (current) => ({ ...(current ?? refreshed), outputFile: finalTextFile }));
    } catch {
      finalTextFile = null;
    }
  }
  if (wrapperApiDeathEvidence(refreshed, [message, statusEvidence(input)].join("\n"))) {
    const now = new Date().toISOString();
    updateLifecycleWorkerRecord(refreshed.taskId, env, (current) => current && !WORKER_TERMINAL_STATUSES.has(current.transportStatus)
      ? settleWrapperApiDeath(current, [message, statusEvidence(input)].join("\n"), now, env)
      : null);
    return;
  }
  const complete = completedReport(refreshed, message);
  const collectorContract = refreshed.completionContract === "collector" || canonicalWorkerAgentType(refreshed.agentType) === "fusion:job-collector";
  const collectorReport = collectorContract ? structuredCollectorReport(message) : null;
  const collectorIdentityMismatch = collectorContract && collectorReport && (collectorReport.peerEngine !== refreshed.expectedPeerEngine || collectorReport.peerJobId !== refreshed.expectedPeerJobId);
  const trustedCollectorReport = collectorIdentityMismatch ? null : collectorReport;
  const collectorProtocolFailure = (collectorContract && complete && !collectorReport) || collectorIdentityMismatch;
  if (collectorProtocolFailure && !failure && !handedBack && (refreshed.retryCount ?? 0) < 1 && !input.stop_hook_active) {
    updateLifecycleWorkerRecord(refreshed.taskId, env, (current) => ({ ...current, retryCount: (current.retryCount ?? 0) + 1 }));
    const expected = refreshed.expectedPeerEngine && refreshed.expectedPeerJobId
      ? ` Repeat collection for exactly engine=${refreshed.expectedPeerEngine} job=${refreshed.expectedPeerJobId}.`
      : "";
    writeOutput(blockStop(tagMessage("worker-lifecycle.collector-marker-block", `The collector returned an invalid or mismatched terminal marker.${expected} Return the exact collector command output with its terminal marker. This is the only retry.`)));
    return;
  }
  if (!complete && !failure && !handedBack && (refreshed.retryCount ?? 0) < 1 && !input.stop_hook_active) {
    updateLifecycleWorkerRecord(refreshed.taskId, env, (current) => ({ ...current, retryCount: (current.retryCount ?? 0) + 1 }));
    writeOutput(blockStop(tagMessage("worker-lifecycle.deliverable-retry-block", retryInstruction(refreshed))));
    return;
  }
  const now = new Date().toISOString();
  updateLifecycleWorkerRecord(refreshed.taskId, env, (current) => {
    if (!current) {
      return null;
    }
    const worker = current;
    const peerIdentity = PEER_JOB_FOOTER_AGENTS.has(worker.agentType) ? capturedPeerIdentity(worker.agentType, message, worker.peerEngine, worker) : {};
    if (terminalCollectedRecord(worker)) {
      return peerIdentityBackfill(worker, peerIdentity, env);
    }
    const runtimeAsync = worker.runtimeAsync === true;
    const successfulCompletion = complete && !failure && trustedCollectorReport?.kind !== "outcome" && !collectorProtocolFailure;
    const subagentStopCollected = (successfulCompletion || handedBack) && finalTextFile != null && !collectorContract;
    const peerHandbackPending = handedBack && !complete && !isFusionWorkerAgent(worker.agentType);
    const strandedUncollected = stranded && successfulCompletion && finalTextFile != null && !collectorContract;
    return settleQueuedVerdict({
      ...((runtimeAsync && !subagentStopCollected) || peerHandbackPending || strandedUncollected ? worker : markWorkerCollected(worker, WORKER_COLLECTION_METHODS.SUBAGENT_STOP, now)),
      transportStatus: complete && (trustedCollectorReport?.kind === "outcome" || collectorProtocolFailure) ? "incomplete" : complete ? (runtimeAsync && !subagentStopCollected) || strandedUncollected ? "ready_uncollected" : "done" : failure ? "failed" : "incomplete",
      failureKind: failure?.failureKind ?? (trustedCollectorReport?.kind === "outcome" ? `collection_${trustedCollectorReport.collectionOutcome}` : collectorProtocolFailure ? "collection_protocol" : complete ? null : "delivery"),
      ...(failure ? { limitKind: failure.limitKind, cancelReason: failure.reason } : {}),
      inFlightSince: undefined,
      ...(successfulCompletion && worker.failureKind && worker.failureKind !== "unexpected_async" ? { recoveredFailureKind: worker.failureKind } : {}),
      ...(complete && !failure && !collectorProtocolFailure && runtimeAsync && worker.failureKind === "unexpected_async" ? { deliveryMode: "harness_async" } : {}),
      ...(finalTextFile ? { outputFile: finalTextFile } : {}),
      ...peerIdentity,
      ...(trustedCollectorReport?.peerEngine ? { peerEngine: trustedCollectorReport.peerEngine } : {}),
      ...(trustedCollectorReport?.peerJobId ? { peerJobId: trustedCollectorReport.peerJobId, peerJobIds: mergedPeerJobIds(worker, [...(peerIdentity.peerJobIds ?? []), trustedCollectorReport.peerJobId]) } : {}),
      ...(trustedCollectorReport?.peerTransportStatus ? { peerTransportStatus: trustedCollectorReport.peerTransportStatus } : {}),
      ...(trustedCollectorReport?.peerSemanticStatus ? { peerSemanticStatus: trustedCollectorReport.peerSemanticStatus } : {}),
      ...(trustedCollectorReport?.collectionOutcome ? { collectionOutcome: trustedCollectorReport.collectionOutcome } : {}),
      ...(Number.isSafeInteger(trustedCollectorReport?.elapsedSeconds) ? { collectionElapsedSeconds: trustedCollectorReport.elapsedSeconds } : {}),
      finishedAt: now,
      lastActivityAt: now
    }, now, env);
  });
}


export { peerStartContext, handleSubagentStart, handleSubagentStop };
