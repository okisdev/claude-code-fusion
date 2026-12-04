import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readTranscript } from "../guard/transcript.mjs";
import { canonicalWorkerAgentType, isFusionWorkerAgent, WORKER_TERMINAL_STATUSES, readSessionWorkerRecords, refreshWorkerTranscript, reopenWorkerContinuation, updateWorkerRecord } from "../worker-state.mjs";
import { discardPeerTransport, externalUserText } from "./dispatch.mjs";
import { observeTerminalTokenUsage } from "./usage.mjs";
import { queueCollectionWaveReview } from "./wave-review.mjs";

function updateLifecycleWorkerRecord(taskId, env, updater) {
  let collected = false;
  let unusedToken;
  const updated = updateWorkerRecord(taskId, env, (current) => {
    let next = updater(current);
    const record = next ?? current;
    if ((record?.stagedRequest || record?.optionPrefix) && (record.agentId || WORKER_TERMINAL_STATUSES.has(record.transportStatus))) {
      unusedToken = record.stagedRequest?.token;
      next = { ...record, stagedRequest: undefined, optionPrefix: undefined };
    }
    if (record?.pendingPeerLaunch && (record.transportStatus !== "pending_async" || record.pendingPeerMessages?.length)) {
      next = { ...(next ?? record), pendingPeerLaunch: undefined };
    }
    collected = next?.packageType === "implementation" && Boolean(next.collectedAt) &&
      WORKER_TERMINAL_STATUSES.has(next.transportStatus) &&
      (next.collectedAt !== current?.collectedAt || !WORKER_TERMINAL_STATUSES.has(current?.transportStatus));
    if (current?.failureKind === "owner_lost" &&
      (current.transportStatus === "owner_ended" || current.transportStatus === "failed") &&
      next?.transportStatus === "done" && next.collectedAt && !current.collectedAt &&
      (next.failureKind === "owner_lost" || next.failureKind == null)) {
      return {
        ...next,
        failureKind: null,
        failureReportedAt: undefined,
        ...(next.recoveredFailureKind === "owner_lost" ? { recoveredFailureKind: undefined } : {})
      };
    }
    return next;
  });
  if (unusedToken) discardPeerTransport({ session_id: updated.sessionId }, env, updated.agentType, unusedToken);
  observeTerminalTokenUsage(updated, env);
  if (collected) {
    try {
      queueCollectionWaveReview(env, updated);
    } catch {}
  }
  return updated;
}

function promptHash(prompt) {
  return createHash("sha256").update(prompt).digest("hex");
}

function firstPromptHash(fd, size) {
  const buffer = Buffer.allocUnsafe(Math.min(size, 64 * 1024));
  const decoder = new TextDecoder();
  let tail = "";
  for (let offset = 0; offset < size;) {
    const bytes = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!bytes) break;
    offset += bytes;
    const lines = (tail + decoder.decode(buffer.subarray(0, bytes), { stream: offset < size })).split("\n");
    tail = offset < size ? lines.pop() : "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const prompt = externalUserText(JSON.parse(line));
      if (prompt !== null) return promptHash(prompt);
    }
  }
  return null;
}

function agentTranscriptPath(input) {
  const { agent_id: agentId, session_id: sessionId, transcript_path: parent } = input;
  const safeComponent = (id) => typeof id === "string" && /^[\w-]+$/.test(id);
  const parentPath = typeof parent === "string" && path.isAbsolute(parent) ? parent : null;
  const agentFile = `agent-${agentId}.jsonl`;
  const paths = [input.agent_transcript_path, parentPath];
  const supplied = paths.find((file) => typeof file === "string" && path.isAbsolute(file) && path.basename(file) === agentFile);
  return supplied ?? (parentPath && safeComponent(sessionId) && safeComponent(agentId)
    ? path.join(path.dirname(parentPath), sessionId, "subagents", agentFile) : null);
}

function matchDispatch(input, candidates) {
  if (!candidates.length) return null;
  const transcript = agentTranscriptPath(input);
  if (transcript) {
    try {
      const { toolUseId } = JSON.parse(fs.readFileSync(transcript.slice(0, -".jsonl".length) + ".meta.json", "utf8"));
      if (typeof toolUseId === "string" && toolUseId) return candidates.find((entry) => (entry.toolUseId ?? entry.dispatchToolUseId) === toolUseId) ?? null;
    } catch {}
  }
  const hash = readTranscript(transcript, firstPromptHash);
  if (!hash) return candidates.length === 1 ? candidates[0] : null;
  const matching = candidates.filter((entry) => entry.promptHash === hash);
  return matching.length === 1 ? matching[0] : null;
}

function attributedTaskId(input, env, records = readSessionWorkerRecords(env, input.session_id, { strict: true })) {
  const agentType = canonicalWorkerAgentType(input.agent_type);
  if (!agentType) return null;
  const pending = records.filter((record) => !record.agentId && canonicalWorkerAgentType(record.agentType) === agentType && !WORKER_TERMINAL_STATUSES.has(record.transportStatus));
  return matchDispatch(input, pending)?.taskId ?? null;
}

function recordForAgent(input, env) {
  if (typeof input.agent_id !== "string" || !input.agent_id) return null;
  const records = readSessionWorkerRecords(env, input.session_id, { strict: true });
  let record = findSessionWorkerRecord((candidate) => candidate.agentId === input.agent_id, input.session_id, env, records);
  if (!record) {
    const taskId = attributedTaskId(input, env, records);
    if (taskId) {
      record = updateLifecycleWorkerRecord(taskId, env, (current) => current && !current.agentId && !WORKER_TERMINAL_STATUSES.has(current.transportStatus)
        ? { ...current, agentId: input.agent_id } : null);
      if (record?.agentId !== input.agent_id) return null;
    }
  }
  if (!record || !isFusionWorkerAgent(input.agent_type) || !continuationRequestIsNewer(record) || !WORKER_TERMINAL_STATUSES.has(record.transportStatus)) return record;
  return updateLifecycleWorkerRecord(record.taskId, env, (current) => current?.agentId === input.agent_id ? reopenRequestedContinuation(current) : null);
}

function reopenRequestedContinuation(record) {
  if (!WORKER_TERMINAL_STATUSES.has(record.transportStatus) || !continuationRequestIsNewer(record)) return record;
  const at = new Date(Math.max(Date.now(), Date.parse(record.continuationRequestedAt))).toISOString();
  return reopenWorkerContinuation(record, at, record.continuationRequestedTranscriptBytes);
}

function continuationRequestIsNewer(record) {
  const requestedAt = Date.parse(record.continuationRequestedAt ?? "");
  const finishedAt = Date.parse(record.finishedAt ?? "");
  const lastContinuedAt = Date.parse(record.lastContinuedAt ?? "");
  return Number.isFinite(requestedAt) && (!Number.isFinite(lastContinuedAt) || lastContinuedAt < requestedAt) && (!Number.isFinite(finishedAt) || requestedAt > finishedAt);
}

function parentTranscriptByteSize(transcriptPath) {
  try {
    return typeof transcriptPath === "string" && path.isAbsolute(transcriptPath) ? fs.statSync(transcriptPath).size : 0;
  } catch {
    return 0;
  }
}

function clearContinuationRequest(record) {
  const { continuationRequestedAt, continuationRequestedTranscriptBytes, continuationRequestedStatus, ...rest } = record;
  return rest;
}

function sendMessageResumed(response, recordedStatus) {
  if (typeof response === "string") {
    try {
      response = JSON.parse(response);
    } catch {
      response = null;
    }
  }
  if (response && typeof response === "object") {
    if (response.is_error || response.isError || response.success === false) return false;
    if (typeof response.resumedAgentId === "string" && response.resumedAgentId) {
      return true;
    }
    if (typeof response.message === "string") {
      if (/^(?:Resuming agent|Resumed agent)/.test(response.message)) {
        return true;
      }
      if (response.message.startsWith("Message queued")) {
        return false;
      }
    }
  }
  return WORKER_TERMINAL_STATUSES.has(recordedStatus) || recordedStatus === "ready_uncollected";
}

function findSessionWorkerRecord(predicate, sessionId, env, records = readSessionWorkerRecords(env, sessionId, { strict: true })) {
  const matches = records.filter(predicate);
  matches.sort((left, right) => Date.parse(right.updatedAt ?? right.createdAt ?? "") - Date.parse(left.updatedAt ?? left.createdAt ?? ""));
  return matches[0] ?? null;
}

function isAttributedTranscriptPath(candidate, record) {
  return typeof candidate === "string" && path.isAbsolute(candidate) && candidate !== record.parentTranscriptPath && (!record.agentId || path.basename(candidate).includes(record.agentId));
}

function refreshRecord(record, input, env) {
  const candidates = [input.agent_transcript_path, input.transcript_path, record.transcriptPath];
  const transcriptPath = candidates.find((candidate) => isAttributedTranscriptPath(candidate, record)) ?? null;
  if (!transcriptPath) {
    return record;
  }
  return updateLifecycleWorkerRecord(record.taskId, env, (current) => refreshWorkerTranscript(current ?? record, transcriptPath));
}

function activeSessionRecords(sessionId, env) {
  return readSessionWorkerRecords(env, sessionId, { strict: true }).filter((record) => !WORKER_TERMINAL_STATUSES.has(record.transportStatus));
}

function sessionRecords(sessionId, env) {
  return readSessionWorkerRecords(env, sessionId, { strict: true });
}


export { updateLifecycleWorkerRecord, promptHash, agentTranscriptPath, matchDispatch, reopenRequestedContinuation, recordForAgent, continuationRequestIsNewer, parentTranscriptByteSize, clearContinuationRequest, sendMessageResumed, findSessionWorkerRecord, attributedTaskId, isAttributedTranscriptPath, refreshRecord, activeSessionRecords, sessionRecords };
