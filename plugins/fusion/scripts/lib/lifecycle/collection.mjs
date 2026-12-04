import { PEER_RESCUE_AGENT_NAMES } from "../engines.mjs";
import fs from "node:fs";
import path from "node:path";
import { deliverWorkerEngineAcceptance, prepareEngineAcceptanceDelivery } from "../engine-acceptance.mjs";
import { PEER_JOB_FOOTER_AGENTS, PEER_MANAGED_AGENTS, engineForAgentType, isEngineId } from "../engines.mjs";
import { terminalMetadata } from "../../job-collect.mjs";
import { readEngineJobRecord } from "../engine-job-state.mjs";
import { applyQueuedVerdict, backfillWorkerTranscriptTelemetry, canonicalWorkerAgentType, claudeModelFamily, isFusionWorkerAgent, isSettledWorker, readSessionWorkerRecords, settleWorkerAcceptance, WORKER_TERMINAL_STATUSES, markWorkerCollected, WORKER_COLLECTION_METHODS, workerRecordFile, writePrivateText } from "../worker-state.mjs";
import { WRITE_TOOLS } from "../guard/constants.mjs";
import { findSessionWorkerRecord, updateLifecycleWorkerRecord } from "./records.mjs";
import { FINAL_TEXT_MAX_BYTES, FINAL_TEXT_HEAD_BYTES, FINAL_TEXT_TAIL_BYTES, COLLECTOR_END_MARKER, COLLECTOR_TERMINAL_MARKER, COLLECTOR_OUTCOME_MARKER, TERMINAL_RUNTIME_TASK_STATUSES, ENGINE_JOB_ID_PATTERN, WRAPPER_API_DEATH_PATTERN, WRAPPER_API_DEATH_REASON } from "./constants.mjs";

function completedReport(record, message) {
  const normalized = message.trimEnd();
  if (record.completionContract === "collector" || canonicalWorkerAgentType(record.agentType) === "fusion:job-collector") {
    return COLLECTOR_END_MARKER.test(normalized);
  }
  if (record.completionContract === "transport" || PEER_JOB_FOOTER_AGENTS.has(record.agentType)) {
    return PEER_MANAGED_AGENTS.has(record.agentType) || peerJobIdFromCollectedResult(normalized) != null;
  }
  const lines = normalized.split(/\r?\n/);
  while (lines.length > 0 && /^(?:\s*|\s*(?:`{3,}|~{3,})\s*)$/.test(lines.at(-1))) {
    lines.pop();
  }
  if (lines.filter((line) => /^\s*(?:`{3,}|~{3,})/.test(line)).length % 2 !== 0) {
    return false;
  }
  const markers = new Set();
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim().replace(/^\*+|\*+$/g, "").replace(/^`+|`+$/g, "").trim();
    if (/^delivery:[ \t]*complete$/i.test(line)) {
      markers.add("delivery");
    } else if (/^verification:[ \t]*passed(?:[ \t]+.*)?$/i.test(line)) {
      markers.add("verification");
    } else if (/^coverage:[ \t]*complete$/i.test(line)) {
      markers.add("coverage");
    } else {
      break;
    }
  }
  return markers.has("delivery") && markers.has(record.completionContract === "coverage" || canonicalWorkerAgentType(record.agentType) === "fusion:deep-reasoner" ? "coverage" : "verification");
}

function structuredCollectorReport(message) {
  const line = String(message ?? "").trimEnd().split(/\r?\n/).at(-1) ?? "";
  const terminal = line.match(COLLECTOR_TERMINAL_MARKER);
  if (terminal) {
    return {
      kind: "terminal",
      peerTransportStatus: terminal[1].toLowerCase(),
      peerSemanticStatus: terminal[2].toLowerCase(),
      peerEngine: terminal[3].toLowerCase(),
      peerJobId: terminal[4],
      elapsedSeconds: Number.parseInt(terminal[5], 10)
    };
  }
  const outcome = line.match(COLLECTOR_OUTCOME_MARKER);
  if (outcome) {
    return {
      kind: "outcome",
      collectionOutcome: outcome[1].toLowerCase().replace("-", "_"),
      peerEngine: outcome[2].toLowerCase(),
      peerJobId: outcome[3],
      elapsedSeconds: Number.parseInt(outcome[4], 10)
    };
  }
  return null;
}

function retryInstruction(record) {
  if (record.completionContract === "collector" || canonicalWorkerAgentType(record.agentType) === "fusion:job-collector") {
    return "Return the exact collector command output, including its terminal `collector:` marker. This is the only retry.";
  }
  if (record.completionContract === "transport" || PEER_JOB_FOOTER_AGENTS.has(record.agentType)) {
    return "The transport relay is incomplete. Return the companion output verbatim, including its `job:` and `state:` footer lines. This is the only retry.";
  }
  if (record.completionContract === "coverage" || canonicalWorkerAgentType(record.agentType) === "fusion:deep-reasoner") {
    return "The task is not deliverable yet. Complete the requested coverage check and return the actual result. End with `delivery: complete` plus `coverage: complete`. This is the only retry.";
  }
  return "The task is not deliverable yet. Complete the requested verification and return the actual result. End with `delivery: complete` plus `verification: passed`. This is the only retry.";
}

function noTaskFoundError(input, failed) {
  const response = input.tool_response;
  const isError = failed || response?.is_error === true || response?.isError === true || response?.status === "error" || typeof response?.error === "string";
  if (!isError) {
    return false;
  }
  const text = [input.error, response].flatMap((value) => {
    if (typeof value === "string") {
      return [value];
    }
    if (!value) {
      return [];
    }
    try {
      return [JSON.stringify(value)];
    } catch {
      return [];
    }
  }).join("\n");
  return /No task found/i.test(text);
}

function collectedTranscriptPaths(input, record) {
  const response = input.tool_response && typeof input.tool_response === "object" ? input.tool_response : {};
  const nested = response.toolUseResult && typeof response.toolUseResult === "object" ? response.toolUseResult : {};
  const runtimeId = typeof record.backgroundTaskId === "string" && record.backgroundTaskId
    ? record.backgroundTaskId
    : typeof record.agentId === "string" && record.agentId
      ? record.agentId
      : null;
  const direct = [
    input.agent_transcript_path,
    input.output_file,
    response.agentTranscriptPath,
    response.agent_transcript_path,
    response.transcriptPath,
    response.transcript_path,
    response.outputFile,
    nested.agentTranscriptPath,
    nested.agent_transcript_path,
    nested.transcriptPath,
    nested.transcript_path,
    nested.outputFile,
    record.transcriptPath
  ];
  const parents = [input.transcript_path, record.parentTranscriptPath]
    .filter((value) => typeof value === "string" && path.isAbsolute(value));
  if (runtimeId) {
    const safeRuntimeId = path.basename(runtimeId);
    for (const parent of parents) {
      direct.push(path.join(path.dirname(parent), "subagents", `agent-${safeRuntimeId}.jsonl`));
      direct.push(path.join(path.dirname(parent), "subagents", `${safeRuntimeId}.jsonl`));
      const sessionDirectory = path.join(path.dirname(parent), path.basename(parent, path.extname(parent)));
      direct.push(path.join(sessionDirectory, "subagents", `agent-${safeRuntimeId}.jsonl`));
      direct.push(path.join(sessionDirectory, "subagents", `${safeRuntimeId}.jsonl`));
    }
  }
  return [...new Set(direct.filter((value) => typeof value === "string" && path.isAbsolute(value) && path.extname(value) === ".jsonl").map((value) => path.resolve(value)))];
}

function collectedHarnessAsyncDelivery(record, transportStatus) {
  return record.runtimeAsync === true && record.failureKind === "unexpected_async" && transportStatus === "done";
}

function resultTextParts(value) {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap(resultTextParts);
  }
  if (!value || typeof value !== "object") {
    return [];
  }
  return ["text", "content", "output", "result", "toolUseResult", "file"].flatMap((key) => resultTextParts(value[key]));
}

function toolResultText(input) {
  return resultTextParts(input.tool_response).join("\n") || null;
}

function absoluteOutputFile(value) {
  return typeof value === "string" && path.isAbsolute(value) ? path.resolve(value) : null;
}

function regularFileExists(file) {
  try {
    return typeof file === "string" && fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function durableSubagentTranscript(record) {
  const transcriptPath = typeof record.transcriptPath === "string" && path.isAbsolute(record.transcriptPath) ? path.resolve(record.transcriptPath) : null;
  const parentTranscriptPath = typeof record.parentTranscriptPath === "string" && path.isAbsolute(record.parentTranscriptPath) ? path.resolve(record.parentTranscriptPath) : null;
  const agentId = typeof record.agentId === "string" && record.agentId ? path.basename(record.agentId) : null;
  if (!transcriptPath || !parentTranscriptPath || !agentId || path.basename(path.dirname(transcriptPath)) !== "tasks") {
    return transcriptPath;
  }
  const durablePath = path.join(path.dirname(parentTranscriptPath), "subagents", `agent-${agentId}.jsonl`);
  return regularFileExists(durablePath) ? durablePath : transcriptPath;
}

function withDurableCancellationTranscript(record) {
  if (record.transportStatus !== "cancelled") {
    return record;
  }
  const transcriptPath = durableSubagentTranscript(record);
  return transcriptPath && transcriptPath !== record.transcriptPath ? { ...record, transcriptPath } : record;
}

function collectionPeerJob(record, env) {
  if (!isEngineId(record.peerEngine) || !ENGINE_JOB_ID_PATTERN.test(record.peerJobId ?? "")) return null;
  try {
    return readEngineJobRecord(record.peerEngine, record.peerJobId, env);
  } catch {
    return undefined;
  }
}

function outputFileFromLaunchResponse(response, nested) {
  const direct = [response.outputFile, response.output_file, nested.outputFile, nested.output_file].map(absoluteOutputFile).find(Boolean);
  if (direct) {
    return direct;
  }
  for (const value of [response, nested]) {
    const text = toolResultText({ tool_response: value });
    for (const line of String(text ?? "").split(/\r?\n/)) {
      const match = line.match(/^\s*output_file:\s*(.+?)\s*$/i);
      const outputFile = absoluteOutputFile(match?.[1]);
      if (outputFile) {
        return outputFile;
      }
    }
  }
  return null;
}

function finalTextArtifactPath(record, env) {
  return path.join(path.dirname(workerRecordFile(record.taskId, env)), `${record.taskId}.final.txt`);
}

function boundedFinalText(message) {
  const text = Buffer.from(message, "utf8");
  if (text.length <= FINAL_TEXT_MAX_BYTES) {
    return text;
  }
  const omitted = text.length - FINAL_TEXT_HEAD_BYTES - FINAL_TEXT_TAIL_BYTES;
  return Buffer.concat([
    text.subarray(0, FINAL_TEXT_HEAD_BYTES),
    Buffer.from(`\n[fusion: truncated ${omitted} bytes]\n`, "utf8"),
    text.subarray(text.length - FINAL_TEXT_TAIL_BYTES)
  ]);
}

function writeFinalTextArtifact(record, message, env) {
  const file = finalTextArtifactPath(record, env);
  writePrivateText(file, boundedFinalText(message));
  return file;
}

function peerJobIdsFromCollectedResult(text) {
  if (text?.trimStart().startsWith("{")) {
    try {
      const result = JSON.parse(text);
      const peerJobId = ENGINE_JOB_ID_PATTERN.test(result.jobId ?? "") ? result.jobId : null;
      const complete = peerJobId
        ? result.status === "done" && result.semanticStatus !== "rejected" && !result.failureKind && result.valid !== false
        : Array.isArray(result.findings) && (typeof result.review === "string" || typeof result.verdict === "string") && !result.status && !result.failureKind;
      return { peerJobId, peerJobIds: peerJobId ? [peerJobId] : [], complete };
    } catch {}
  }
  let peerJobId = null;
  const peerJobIds = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const match = line.match(/^(job|resumed-from): ([0-9a-f]{32})$/);
    if (match) {
      if (!peerJobIds.includes(match[2])) {
        peerJobIds.push(match[2]);
      }
      if (match[1] === "job") {
        peerJobId = match[2];
      }
    }
  }
  const footer = peerJobId ? terminalMetadata(text.trimEnd().replace(/\n`{3,}$/, "")) : null;
  return { peerJobId, peerJobIds, complete: ["done", "completed"].includes(footer?.state) && footer.semantic !== "rejected" };
}

function peerJobIdFromCollectedResult(text) {
  return peerJobIdsFromCollectedResult(text).peerJobId;
}

function mergedPeerJobIds(record, ids) {
  return [...new Set([...(Array.isArray(record.peerJobIds) ? record.peerJobIds : []), record.peerJobId, ...ids].filter((id) => typeof id === "string" && ENGINE_JOB_ID_PATTERN.test(id)))];
}

function capturedPeerIdentity(agentType, text, peerEngine, record) {
  const { peerJobId, peerJobIds, complete } = peerJobIdsFromCollectedResult(text);
  const derivedPeerEngine = engineForAgentType(agentType);
  return peerJobIds.length > 0 || (complete && PEER_MANAGED_AGENTS.has(agentType))
    ? {
        ...(peerJobId ? { peerJobId } : {}),
        peerReportComplete: complete,
        peerJobIds: mergedPeerJobIds(record, peerJobIds),
        ...(peerEngine == null && derivedPeerEngine ? { peerEngine: derivedPeerEngine } : {})
      }
    : {};
}

function backfillCollectedTelemetry(record, input) {
  if (record.completionContract === "coverage") record = acceptCoverageReport(record, toolResultText(input));
  for (const transcriptPath of collectedTranscriptPaths(input, record)) {
    const backfilled = backfillWorkerTranscriptTelemetry(record, transcriptPath);
    if (backfilled !== record) {
      return backfilled;
    }
  }
  return record;
}

const READ_ONLY_MODES = new Set(["consult", "review", "research", "read-only"]);

const CONTRACT_ACCEPTANCE = { acceptance: "accepted", source: "collector", reason: "contract complete", failureKind: null };

function canAcceptContract(record) {
  return record.transportStatus === "done" && Boolean(record.collectedAt) && record.acceptance === "unverified"
    && !record.acceptanceRecordedAt && !record.pendingVerdict && !record.pendingVerdictError && !record.failureKind && !record.peerFailureKind
    && !record.windDownContextSentAt && !record.tokenWindDownSentAt && !record.uncachedWindDownSentAt && record.retryCount === 0
    && record.packageType !== "implementation" && record.mode !== "write";
}

function trackCoverageEdits(input, env) {
  const start = input.hook_event_name === "SubagentStart";
  if (!start && !WRITE_TOOLS.has(input.tool_name)) return;
  const worker = findSessionWorkerRecord((record) => record.agentId === input.agent_id && record.completionContract === "coverage", input.session_id, env);
  if (!worker) return;
  updateLifecycleWorkerRecord(worker.taskId, env, (current) => {
    if (current?.agentId !== input.agent_id || WORKER_TERMINAL_STATUSES.has(current.transportStatus)) return null;
    const count = current.coverageEdits?.agentId === input.agent_id ? current.coverageEdits.count : null;
    if (start && count != null) return null;
    return { ...current, coverageEdits: { agentId: input.agent_id, count: start ? 0 : (count ?? 0) + 1 } };
  });
}

function acceptCoverageReport(record, report) {
  if (!canAcceptContract(record) || record.completionContract !== "coverage" || !isFusionWorkerAgent(record.agentType)) return record;
  if (canonicalWorkerAgentType(record.agentType) !== "fusion:deep-reasoner" && (record.coverageEdits?.count !== 0 || record.coverageEdits.agentId !== record.agentId)) return record;
  return record.collectionMethod === WORKER_COLLECTION_METHODS.SUBAGENT_STOP || completedReport(record, report ?? record.handbackReport ?? "")
    ? settleWorkerAcceptance(record, CONTRACT_ACCEPTANCE, record.collectedAt) : record;
}

function collectAgentCoverage(input, env) {
  if (!input.tool_use_id || !isFusionWorkerAgent(input.tool_input?.subagent_type)) return;
  const response = input.tool_response;
  if (![response?.status, response?.toolUseResult?.status].includes("completed") || response?.is_error || response?.isError) return;
  const report = toolResultText(input);
  if (!report || !completedReport({ completionContract: "coverage" }, report)) return;
  const worker = readSessionWorkerRecords(env, input.session_id).find((record) => record.dispatchToolUseId === input.tool_use_id);
  if (worker?.completionContract !== "coverage" || worker.collectionMethod !== WORKER_COLLECTION_METHODS.AGENT_RESULT || !canAcceptContract(worker)) return;
  updateLifecycleWorkerRecord(worker.taskId, env, (current) => current?.collectionMethod === WORKER_COLLECTION_METHODS.AGENT_RESULT && !current.continuationCount
    ? acceptCoverageReport(current, report) : null);
}

function collectedPeerContractComplete(record, job) {
  if (!canAcceptContract(record)) return false;
  const collector = record.completionContract === "collector";
  if (collector) {
    if (!["done", "completed"].includes(record.peerTransportStatus) || record.peerSemanticStatus === "rejected") return false;
  } else if (!PEER_JOB_FOOTER_AGENTS.has(record.agentType) || !record.peerReportComplete) {
    return false;
  }
  if (!job || job.status !== "done" || (job.transportStatus && job.transportStatus !== "done") || job.mode === "write" || job.request?.write || job.semanticStatus === "rejected") return false;
  return READ_ONLY_MODES.has(job.mode ?? (collector ? null : record.mode ?? record.packageType));
}

function settleQueuedVerdict(record, now, env, report) {
  const job = collectionPeerJob(record, env);
  const peerFailureKind = typeof job?.failureKind === "string" ? job.failureKind.trim() : null;
  const prepared = withDurableCancellationTranscript(!record.peerFailureKind && peerFailureKind ? { ...record, peerFailureKind } : record);
  const pendingVerdict = prepared.pendingVerdict;
  const automatic = collectedPeerContractComplete(prepared, job);
  if (!pendingVerdict && !automatic) return acceptCoverageReport(prepared, report);
  const settled = automatic ? settleWorkerAcceptance(prepared, CONTRACT_ACCEPTANCE, now) : applyQueuedVerdict(prepared, now);
  if (settled.pendingVerdict || settled.acceptanceRecordedAt == null) {
    return settled;
  }
  const previousJobIds = new Set((Array.isArray(settled.continuations) ? settled.continuations : []).flatMap((round) => Array.isArray(round.peerJobIds) ? round.peerJobIds : []));
  const reportedJobs = automatic ? [settled.peerJobId] : [...(settled.peerJobIds ?? []), settled.peerJobId];
  const peerJobIds = [...new Set(reportedJobs.filter((id) => typeof id === "string" && ENGINE_JOB_ID_PATTERN.test(id) && !previousJobIds.has(id)))];
  const peerEngine = isEngineId(settled.peerEngine) ? settled.peerEngine : null;
  if (peerJobIds.length === 0 || !peerEngine) {
    return settled;
  }
  const queued = prepareEngineAcceptanceDelivery(settled, { jobs: peerJobIds.map((jobId) => ({ engine: peerEngine, jobId })), acceptFailedTransport: pendingVerdict?.acceptFailedTransport === true });
  queueMicrotask(() => {
    try {
      deliverWorkerEngineAcceptance({ taskId: queued.taskId, env });
    } catch {
      void 0;
    }
  });
  return queued;
}

function wrapperApiDeathEvidence(record, evidence) {
  const texts = [evidence, record.notificationSummary, record.statusDetail, record.finalText].filter((value) => typeof value === "string");
  const finalText = texts.join("\n");
  return PEER_RESCUE_AGENT_NAMES.has(record.agentType)
    && !record.peerJobId
    && !/^job: [0-9a-f]{32}\r?$/m.test(finalText)
    && texts.some((text) => WRAPPER_API_DEATH_PATTERN.test(text));
}

function infraFinishedAt(record, now) {
  const end = Date.parse(now);
  const finished = Date.parse(record.finishedAt ?? "");
  if (Number.isFinite(finished) && finished <= end) return record.finishedAt;
  const start = Date.parse(record.lastContinuedAt ?? record.startedAt ?? record.createdAt ?? "");
  const timestamps = [record.lastLivenessAt, record.lastProgressAt]
    .map((value) => Date.parse(value ?? ""))
    .filter((value) => Number.isFinite(value) && value <= end && (!Number.isFinite(start) || value >= start));
  const activity = Date.parse(record.lastActivityAt ?? "");
  if (timestamps.length === 0 && Number.isFinite(activity) && activity <= end && (!Number.isFinite(start) || activity >= start)) timestamps.push(activity);
  return timestamps.length > 0 ? new Date(Math.max(...timestamps)).toISOString() : now;
}

function withClaudeQuotaFailure(record, evidence, now) {
  const agentType = canonicalWorkerAgentType(record.agentType);
  if (!isFusionWorkerAgent(agentType) || agentType === "fusion:job-collector") return record;
  const harnessText = [record.notificationSummary, record.statusDetail].filter((value) => typeof value === "string").join("\n").replace(/\bAPI error:\s*/gi, "\n");
  const text = [evidence, record.finalText, harnessText].filter((value) => typeof value === "string").join("\n");
  const limit = text.match(/(?:^|\n)\s*(?:error:\s*)?(?:you(?:'|’)ve hit (?:your|the) [^\n·]*?\blimit\b|(?:usage|quota) limit (?:reached|exceeded)|(?:reached|exceeded) (?:your|the) usage limit|out of extra usage)/i);
  if (!limit) return record;
  const reference = Date.parse(infraFinishedAt(record, now));
  const resetText = text.match(/\bresets?\s+([^\n·]+?)(?=\s+\(error\b|[\n·]|$)/i)?.[1]?.trim() ?? null;
  let reset = NaN;
  if (resetText) {
    const date = resetText.match(/^([A-Za-z]{3,9}\s+\d{1,2})(?:,?\s+(\d{4}))?$/);
    if (date) {
      const year = new Date(reference).getFullYear();
      reset = Date.parse(`${date[1]} ${date[2] ?? year}`);
      if (!date[2] && reset < reference - 7 * 24 * 60 * 60 * 1000) reset = Date.parse(`${date[1]} ${year + 1}`);
    } else if (/^\d{4}-\d{2}-\d{2}/.test(resetText)) {
      reset = Date.parse(resetText);
    } else {
      const time = resetText.match(/^(?:([A-Za-z]{3,9}\s+\d{1,2})(?:,?\s+(\d{4}))?\s+at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?$/i);
      if (time && Number(time[3]) >= 1 && Number(time[3]) <= 12 && Number(time[4] ?? 0) < 60) {
        try {
          const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: time[6], year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
          const parts = (at) => Object.fromEntries(formatter.formatToParts(at).map((part) => [part.type, part.value]));
          const wallTime = (at) => {
            const observed = parts(at);
            return Date.UTC(Number(observed.year), Number(observed.month) - 1, Number(observed.day), Number(observed.hour), Number(observed.minute), Number(observed.second));
          };
          const day = parts(reference);
          const calendar = time[1] ? new Date(`${time[1]} ${time[2] ?? day.year} 00:00:00 GMT`) : new Date(Date.UTC(Number(day.year), Number(day.month) - 1, Number(day.day)));
          const hour = Number(time[3]) % 12 + (time[5].toLowerCase() === "pm" ? 12 : 0);
          let target = Date.UTC(calendar.getUTCFullYear(), calendar.getUTCMonth(), calendar.getUTCDate(), hour, Number(time[4] ?? 0));
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const candidates = [-24, 0, 24].map((hours) => {
              let candidate = target + hours * 60 * 60 * 1000;
              for (let index = 0; index < 3; index += 1) candidate += target - wallTime(candidate);
              return candidate;
            });
            const matching = candidates.filter((at) => wallTime(at) === target).sort((left, right) => left - right);
            reset = matching.find((at) => at > reference) ?? matching.at(-1) ?? candidates[1];
            if (time[2] || (time[1] ? reset >= reference - 7 * 24 * 60 * 60 * 1000 : reset > reference)) break;
            target = time[1] ? Date.UTC(calendar.getUTCFullYear() + 1, calendar.getUTCMonth(), calendar.getUTCDate(), hour, Number(time[4] ?? 0)) : target + 24 * 60 * 60 * 1000;
          }
        } catch {
          reset = NaN;
        }
      }
    }
  }
  return {
    ...record,
    failureKind: "quota",
    infraFailure: true,
    quotaModelFamily: claudeModelFamily(limit[0]) ?? claudeModelFamily(record.resolvedModel) ?? claudeModelFamily(record.requestedModel) ?? claudeModelFamily(record.quotaModelFamily),
    quotaResetAt: new Date(Number.isFinite(reset) ? reset : reference + 60 * 60 * 1000).toISOString(),
    quotaResetText: Number.isFinite(reset) ? resetText : null
  };
}

function settleWrapperApiDeath(record, evidence, now, env) {
  if (!wrapperApiDeathEvidence(record, evidence)) {
    return record;
  }
  return settleQueuedVerdict({
    ...record,
    transportStatus: "failed",
    awaitingBackgroundCommand: undefined,
    failureKind: "delivery",
    infraFailure: true,
    pendingVerdict: {
      acceptance: "rejected",
      source: "lifecycle",
      reason: WRAPPER_API_DEATH_REASON,
      failureKind: null,
      queuedAt: now
    },
    finishedAt: infraFinishedAt(record, now),
    lastActivityAt: now
  }, now, env);
}

function isAutoSettledWrapperApiDeath(record) {
  return record?.acceptance === "rejected" && record.acceptanceSource === "lifecycle" && record.acceptanceReason === WRAPPER_API_DEATH_REASON;
}

function statusEvidence(value) {
  if (!value || typeof value !== "object") {
    return "";
  }
  return [value.notificationSummary, value.notification_summary, value.summary, value.statusDetail, value.status_detail, value.detail, value.error]
    .filter((part) => typeof part === "string")
    .join("\n");
}

function settleReapedWorker(current, now, env) {
  return settleQueuedVerdict({
    ...markWorkerCollected(current, WORKER_COLLECTION_METHODS.TASK_REAPED, now),
    transportStatus: "failed",
    awaitingBackgroundCommand: undefined,
    failureKind: "task_reaped",
    finishedAt: now,
    lastActivityAt: now
  }, now, env);
}

function settleReapedIfActive(taskId, now, env, extraGuard) {
  let settled = false;
  updateLifecycleWorkerRecord(taskId, env, (current) => {
    if (!current || WORKER_TERMINAL_STATUSES.has(current.transportStatus) || !extraGuard(current)) {
      return null;
    }
    settled = true;
    return settleReapedWorker(current, now, env);
  });
  return settled;
}

function runtimeTaskIsTerminal(task) {
  return typeof task?.status === "string" && TERMINAL_RUNTIME_TASK_STATUSES.has(task.status.trim().toLowerCase());
}

function terminalTransportObserved(record, task) {
  return WORKER_TERMINAL_STATUSES.has(record.transportStatus)
    || ["ready_uncollected", "ready_background"].includes(record.transportStatus)
    || (!record.awaitingBackgroundCommand && runtimeTaskIsTerminal(task));
}

function terminalCollectionPending(record) {
  return !isSettledWorker(record) && (["ready_uncollected", "ready_background"].includes(record.transportStatus)
    || (record.runtimeAsync === true && WORKER_TERMINAL_STATUSES.has(record.transportStatus) && !record.collectedAt && !isAutoSettledWrapperApiDeath(record)));
}

function terminalCollectedRecord(record) {
  return Boolean(record) && WORKER_TERMINAL_STATUSES.has(record.transportStatus) && Boolean(record.collectedAt) && (isSettledWorker(record) || record.awaitingVerdict === true || record.acceptance === "unverified");
}

function peerIdentityBackfill(record, identity, env) {
  const additions = Object.fromEntries(Object.entries(identity).filter(([key, value]) => key !== "peerJobIds" && key !== "peerReportComplete" && value != null && record[key] == null));
  if (identity.peerReportComplete && !record.peerReportComplete && (!record.peerJobId || record.peerJobId === identity.peerJobId)) additions.peerReportComplete = true;
  if (identity.peerJobIds?.length > 0) {
    const peerJobIds = mergedPeerJobIds(record, identity.peerJobIds);
    if (peerJobIds.some((id, index) => id !== record.peerJobIds?.[index]) || peerJobIds.length !== record.peerJobIds?.length) {
      additions.peerJobIds = peerJobIds;
    }
  }
  if (Object.keys(additions).length === 0) {
    return null;
  }
  return settleQueuedVerdict({ ...record, ...additions }, new Date().toISOString(), env);
}


export { trackCoverageEdits, collectAgentCoverage, completedReport, structuredCollectorReport, retryInstruction, noTaskFoundError, collectedTranscriptPaths, collectedHarnessAsyncDelivery, resultTextParts, toolResultText, absoluteOutputFile, regularFileExists, durableSubagentTranscript, withDurableCancellationTranscript, outputFileFromLaunchResponse, finalTextArtifactPath, boundedFinalText, writeFinalTextArtifact, peerJobIdsFromCollectedResult, peerJobIdFromCollectedResult, mergedPeerJobIds, capturedPeerIdentity, backfillCollectedTelemetry, settleQueuedVerdict, infraFinishedAt, withClaudeQuotaFailure, wrapperApiDeathEvidence, settleWrapperApiDeath, isAutoSettledWrapperApiDeath, statusEvidence, settleReapedWorker, settleReapedIfActive, runtimeTaskIsTerminal, terminalTransportObserved, terminalCollectionPending, terminalCollectedRecord, peerIdentityBackfill };
