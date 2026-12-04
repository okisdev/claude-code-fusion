import fs from "node:fs";
import path from "node:path";
import { PEER_JOB_FOOTER_AGENTS, PEER_RESCUE_AGENT_NAMES } from "../engines.mjs";
import { WORKER_TERMINAL_STATUSES, markWorkerCollected, readWorkerSessionState, refreshWorkerTranscript, updateWorkerSessionState, WORKER_COLLECTION_METHODS } from "../worker-state.mjs";
import { workerRoundUsage } from "./budget.mjs";
import { absoluteOutputFile, capturedPeerIdentity, collectedHarnessAsyncDelivery, infraFinishedAt, regularFileExists, settleQueuedVerdict, settleWrapperApiDeath, statusEvidence, withClaudeQuotaFailure, wrapperApiDeathEvidence, writeFinalTextArtifact } from "./collection.mjs";
import { sessionRecords, updateLifecycleWorkerRecord } from "./records.mjs";
import { TASK_NOTIFICATION_SCAN_MAX_BYTES, TASK_NOTIFICATION_SCAN_CHUNK_BYTES, TASK_NOTIFICATION_MAX_LINE_BYTES, TASK_NOTIFICATION_FINAL_SCAN_MAX_BYTES, SUBAGENT_HANDBACK_TOOL, HANDBACK_PLACEHOLDER_PATTERN, HANDBACK_ALREADY_DELIVERED_PATTERN, SUCCESSFUL_TASK_NOTIFICATION_STATUSES, CANCELLED_TASK_NOTIFICATION_STATUSES, FAILED_TASK_NOTIFICATION_STATUSES } from "./constants.mjs";

const TASK_NOTIFICATION_TAG_PATTERN = /<task-notification(?:\s[^>]*)?\s*>/i;

function taskNotificationTextParts(value) {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap(taskNotificationTextParts);
  }
  if (value && typeof value === "object" && value.type === "text" && typeof value.text === "string") {
    return [value.text];
  }
  return [];
}

function notificationField(block, names) {
  for (const name of names) {
    const match = new RegExp(`<${name}\\s*>\\s*([\\s\\S]*?)\\s*</${name}\\s*>`, "i").exec(block);
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  return null;
}

function taskNotificationsFromTranscriptLine(line) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return [];
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return [];
  }
  const texts = [];
  if (entry.type === "attachment" && entry.attachment?.type === "queued_command" && entry.attachment.commandMode === "task-notification") {
    texts.push(...taskNotificationTextParts(entry.attachment.prompt));
  } else if (!entry.type || entry.type === "user" || entry.type === "queue-operation") {
    texts.push(...taskNotificationTextParts(entry.message?.content), ...taskNotificationTextParts(entry.content));
  }
  const notifications = [];
  for (const text of texts) {
    const blocks = text.matchAll(new RegExp(`${TASK_NOTIFICATION_TAG_PATTERN.source}([\\s\\S]*?)<\\/task-notification\\s*>`, "gi"));
    for (const block of blocks) {
      const taskId = /<task-id\s*>\s*([^<\s]+)\s*<\/task-id\s*>/i.exec(block[1])?.[1] ?? null;
      const status = /<status\s*>\s*([^<]+?)\s*<\/status\s*>/i.exec(block[1])?.[1]?.trim().toLowerCase() ?? null;
      const outputFile = absoluteOutputFile(/<output-file\s*>\s*([^<]+?)\s*<\/output-file\s*>/i.exec(block[1])?.[1]?.trim());
      const notificationSummary = notificationField(block[1], ["notification-summary", "summary"]);
      const statusDetail = notificationField(block[1], ["status-detail", "status_detail", "detail"]);
      if (taskId && status && (SUCCESSFUL_TASK_NOTIFICATION_STATUSES.has(status) || CANCELLED_TASK_NOTIFICATION_STATUSES.has(status) || FAILED_TASK_NOTIFICATION_STATUSES.has(status))) {
        notifications.push({ taskId, toolUseId: notificationField(block[1], ["tool-use-id"]), status, result: notificationField(block[1], ["result"]), outputFile, notificationSummary, statusDetail });
      }
    }
  }
  return notifications;
}

function taskNotificationScanOffset(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parentTranscriptPathForTaskNotifications(records, input) {
  const configured = records.map((record) => record.parentTranscriptPath).find((transcriptPath) => typeof transcriptPath === "string" && path.isAbsolute(transcriptPath));
  if (configured) {
    return path.resolve(configured);
  }
  return typeof input.transcript_path === "string" && path.isAbsolute(input.transcript_path) ? path.resolve(input.transcript_path) : null;
}

function scanTaskNotifications(transcriptPath, requestedOffset, maxBytes = TASK_NOTIFICATION_SCAN_MAX_BYTES, accepts = () => true) {
  let descriptor;
  try {
    descriptor = fs.openSync(transcriptPath, "r");
    const size = fs.fstatSync(descriptor).size;
    const startOffset = Math.min(taskNotificationScanOffset(requestedOffset) ?? 0, size);
    const bytesToScan = Math.min(maxBytes, size - startOffset);
    const notifications = new Map();
    let cursor = startOffset;
    let safeOffset = startOffset;
    let pending = Buffer.alloc(0);
    let skippingLongLine = false;
    let remaining = bytesToScan;

    while (remaining > 0) {
      const chunk = Buffer.allocUnsafe(Math.min(TASK_NOTIFICATION_SCAN_CHUNK_BYTES, remaining));
      const bytesRead = fs.readSync(descriptor, chunk, 0, chunk.length, cursor);
      if (bytesRead === 0) {
        break;
      }
      const data = chunk.subarray(0, bytesRead);
      const chunkStart = cursor;
      let segmentStart = 0;
      while (segmentStart < data.length) {
        const lineEnd = data.indexOf(0x0a, segmentStart);
        const segmentEnd = lineEnd === -1 ? data.length : lineEnd;
        const segment = data.subarray(segmentStart, segmentEnd);
        if (!skippingLongLine) {
          if (pending.length + segment.length > TASK_NOTIFICATION_MAX_LINE_BYTES) {
            pending = Buffer.alloc(0);
            skippingLongLine = true;
          } else if (segment.length > 0) {
            pending = pending.length === 0 ? Buffer.from(segment) : Buffer.concat([pending, segment]);
          }
        }
        if (lineEnd === -1) {
          break;
        }
        if (!skippingLongLine && pending.length > 0) {
          for (const notification of taskNotificationsFromTranscriptLine(pending.toString("utf8").replace(/\r$/, ""))) {
            if (accepts(notification)) notifications.set(notification.taskId, { ...notification, byteOffset: chunkStart + lineEnd + 1 });
          }
        }
        pending = Buffer.alloc(0);
        skippingLongLine = false;
        safeOffset = chunkStart + lineEnd + 1;
        segmentStart = lineEnd + 1;
      }
      cursor += bytesRead;
      remaining -= bytesRead;
      if (skippingLongLine) {
        safeOffset = cursor;
      }
    }
    return { notifications, offset: safeOffset };
  } catch {
    return null;
  } finally {
    if (descriptor != null) {
      try {
        fs.closeSync(descriptor);
      } catch {
        void 0;
      }
    }
  }
}

function transcriptEntryContent(entry) {
  if (Array.isArray(entry?.message?.content)) {
    return entry.message.content;
  }
  return Array.isArray(entry?.content) ? entry.content : [];
}

function boundedTranscriptTail(transcriptPath) {
  if (typeof transcriptPath !== "string" || !path.isAbsolute(transcriptPath)) {
    return null;
  }
  let descriptor;
  try {
    descriptor = fs.openSync(transcriptPath, "r");
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size === 0) {
      return null;
    }
    const bytesToRead = Math.min(TASK_NOTIFICATION_FINAL_SCAN_MAX_BYTES, stat.size);
    const start = stat.size - bytesToRead;
    const buffer = Buffer.allocUnsafe(bytesToRead);
    const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, start);
    let text = buffer.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const firstNewline = text.indexOf("\n");
      text = firstNewline === -1 ? "" : text.slice(firstNewline + 1);
    }
    return text;
  } catch {
    return null;
  } finally {
    if (descriptor != null) {
      try {
        fs.closeSync(descriptor);
      } catch {
        void 0;
      }
    }
  }
}

function boundedTranscriptTailText(transcriptPath) {
  const text = boundedTranscriptTail(transcriptPath);
  if (text == null) {
    return null;
  }
  const parts = [];
  for (const line of text.split("\n")) {
    if (!line.trim() || Buffer.byteLength(line) > TASK_NOTIFICATION_MAX_LINE_BYTES) {
      continue;
    }
    try {
      for (const block of transcriptEntryContent(JSON.parse(line))) {
        if (block?.type === "text" && typeof block.text === "string") {
          parts.push(block.text);
        }
      }
    } catch {
      void 0;
    }
  }
  return parts.length > 0 ? parts.join("\n") : text;
}

function pendingBackgroundCommandFromTranscript(transcriptPath, awaitingBackgroundCommand = null, unreadableFallback = null) {
  const text = boundedTranscriptTail(transcriptPath);
  if (text == null) {
    return awaitingBackgroundCommand ?? unreadableFallback;
  }
  const lines = text.split("\n");
  const notified = new Set();
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.trim() || Buffer.byteLength(line) > TASK_NOTIFICATION_MAX_LINE_BYTES) {
      continue;
    }
    try {
      const entry = JSON.parse(line);
      if (entry?.type !== "user") {
        continue;
      }
      const result = entry.toolUseResult;
      const taskId = result?.backgroundTaskId;
      const moved = result?.timedOutAfterMs != null || result?.backgroundedToDeliverMessage === true || result?.backgroundedByTurnAbort === true || result?.backgroundedByUser === true;
      if (moved && typeof taskId === "string" && taskId) {
        return notified.has(taskId) ? null : taskId;
      }
      for (const notification of taskNotificationsFromTranscriptLine(line)) {
        notified.add(notification.taskId);
      }
    } catch {
      void 0;
    }
  }
  return awaitingBackgroundCommand && !notified.has(awaitingBackgroundCommand) ? awaitingBackgroundCommand : null;
}

function finalReportFromTranscript(transcriptPath) {
  const text = boundedTranscriptTail(transcriptPath);
  if (text == null) {
    return null;
  }
  const lines = text.split("\n");
  let toolResults = null;
  let pendingHandback = null;
  const alreadyDelivered = new Set();
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].replace(/\r$/, "");
    if (!line.trim() || Buffer.byteLength(line) > TASK_NOTIFICATION_MAX_LINE_BYTES) {
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = transcriptEntryContent(entry);
    if (entry?.type === "assistant") {
      const calls = content.filter((block) => block?.type === "tool_use");
      if (pendingHandback) {
        if (calls.some((call) => call.name === SUBAGENT_HANDBACK_TOOL && toolResults?.get(call.id) === false)) return null;
        continue;
      }
      if (calls.length > 0) {
        const [call] = calls;
        const handbackMessage = calls.length === 1 && call.name === SUBAGENT_HANDBACK_TOOL && typeof call.input?.message === "string" && call.input.message.trim().length > 0 ? call.input.message : null;
        if (handbackMessage && toolResults?.get(call.id) === false) {
          return { text: handbackMessage, handback: true };
        }
        if (handbackMessage && !toolResults?.has(call.id)) {
          pendingHandback = { text: handbackMessage, handback: true };
          continue;
        }
        return handbackMessage && alreadyDelivered.has(call.id) ? { text: handbackMessage, handback: false } : null;
      }
      if (toolResults) {
        return null;
      }
      const blocks = content.filter((block) => block?.type === "text" && typeof block.text === "string" && block.text.length > 0).map((block) => block.text);
      if (blocks.length > 0) {
        return { text: blocks.join("\n"), handback: false };
      }
    } else if (entry?.type === "user" && (entry.toolUseResult != null || content.some((block) => block?.type === "tool_result"))) {
      toolResults ??= new Map();
      for (const block of content) {
        if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
          toolResults.set(block.tool_use_id, block.is_error === true);
          if (block.is_error === true && HANDBACK_ALREADY_DELIVERED_PATTERN.test(taskNotificationTextParts(block.content).join("\n"))) {
            alreadyDelivered.add(block.tool_use_id);
          }
        }
      }
    } else if (pendingHandback && entry?.type === "user") {
      const texts = taskNotificationTextParts(entry.message?.content).concat(taskNotificationTextParts(entry.content));
      const continuedRun = texts.some((text) => TASK_NOTIFICATION_TAG_PATTERN.test(text) || /(?:^Stop hook feedback:|<system-reminder>\s*SubagentStop hook blocking error)/.test(text.trimStart()));
      if (texts.some((text) => text.trim()) && !continuedRun) {
        return pendingHandback;
      }
    }
  }
  return pendingHandback;
}

function strandedHandbackFromTranscript(transcriptPath) {
  const text = boundedTranscriptTail(transcriptPath);
  if (text == null) {
    return false;
  }
  const placeholders = new Set();
  let stranded = false;
  for (const line of text.split("\n")) {
    if (!line.trim() || Buffer.byteLength(line) > TASK_NOTIFICATION_MAX_LINE_BYTES) {
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    for (const block of transcriptEntryContent(entry)) {
      if (entry?.type === "assistant" && block?.type === "tool_use" && block.name === SUBAGENT_HANDBACK_TOOL && typeof block.input?.message === "string" && HANDBACK_PLACEHOLDER_PATTERN.test(block.input.message)) {
        placeholders.add(block.id);
      } else if (entry?.type === "user" && block?.type === "tool_result") {
        const refused = block.is_error === true;
        stranded ||= (placeholders.has(block.tool_use_id) && !refused) || (refused && HANDBACK_ALREADY_DELIVERED_PATTERN.test(taskNotificationTextParts(block.content).join("\n")));
        placeholders.delete(block.tool_use_id);
      }
    }
  }
  return stranded || placeholders.size > 0;
}

function finalAssistantTextFromTranscript(transcriptPath) {
  const text = finalReportFromTranscript(transcriptPath)?.text;
  return text && !HANDBACK_PLACEHOLDER_PATTERN.test(text) ? text : null;
}

function reportFromNotification(result) {
  if (!result || /^This agent's report was delivered to you as a message from /i.test(result)) return null;
  const content = result.replace(/^```[^\n]*\n|\n```$/g, "").trim();
  return content && !HANDBACK_PLACEHOLDER_PATTERN.test(content) ? result : null;
}

function taskNotificationTransition(record, notification, now, env) {
  if (notification.notificationSummary?.includes("waiting on its own background work") && record.transportStatus !== "ready_uncollected") {
    return record;
  }
  const { status } = notification;
  const refreshed = { ...refreshWorkerTranscript(record, record.transcriptPath), awaitingBackgroundCommand: undefined };
  const deliveredReport = PEER_RESCUE_AGENT_NAMES.has(refreshed.agentType) && SUCCESSFUL_TASK_NOTIFICATION_STATUSES.has(status)
    ? reportFromNotification(notification.result)
    : null;
  const finalText = deliveredReport ?? finalAssistantTextFromTranscript(refreshed.transcriptPath) ?? refreshed.handbackReport;
  const evidence = [finalText, statusEvidence(notification)].filter(Boolean).join("\n");
  const cancelled = CANCELLED_TASK_NOTIFICATION_STATUSES.has(status);
  const classified = cancelled ? refreshed : withClaudeQuotaFailure(refreshed, evidence, now);
  if (!cancelled && (classified !== refreshed || wrapperApiDeathEvidence(refreshed, evidence))) {
    return settleWrapperApiDeath(settleQueuedVerdict({
      ...markWorkerCollected(classified, WORKER_COLLECTION_METHODS.TASK_NOTIFICATION, now),
      transportStatus: "failed",
      finishedAt: infraFinishedAt(refreshed, now),
      lastActivityAt: now
    }, now, env), evidence, now, env);
  }
  if (SUCCESSFUL_TASK_NOTIFICATION_STATUSES.has(status)) {
    const peerIdentity = PEER_JOB_FOOTER_AGENTS.has(refreshed.agentType)
      ? capturedPeerIdentity(refreshed.agentType, finalText ?? boundedTranscriptTailText(refreshed.transcriptPath), refreshed.peerEngine, refreshed)
      : {};
    if (!finalText) {
      const turnLimited = refreshed.failureKind === "turn_limit" || workerRoundUsage(refreshed).turns >= (refreshed.limits?.maxTurns ?? Number.POSITIVE_INFINITY);
      return settleQueuedVerdict({
        ...refreshed,
        transportStatus: "incomplete",
        failureKind: turnLimited ? "turn_limit" : "missing_final_text",
        ...(turnLimited ? { limitKind: "turns", cancelReason: `turn budget reached (${refreshed.limits?.maxTurns ?? "unknown"})` } : {}),
        ...peerIdentity,
        finishedAt: refreshed.finishedAt ?? now,
        lastActivityAt: now
      }, now, env);
    }
    let finalTextFile = null;
    try {
      finalTextFile = writeFinalTextArtifact(refreshed, finalText, env);
    } catch {
      finalTextFile = null;
    }
    if (!finalTextFile) {
      return settleQueuedVerdict({
        ...refreshed,
        transportStatus: "incomplete",
        failureKind: "delivery",
        ...peerIdentity,
        finishedAt: refreshed.finishedAt ?? now,
        lastActivityAt: now
      }, now, env);
    }
    const harnessAsyncDelivery = collectedHarnessAsyncDelivery(refreshed, "done");
    if (!deliveredReport && strandedHandbackFromTranscript(refreshed.transcriptPath)) {
      return settleQueuedVerdict({
        ...refreshed,
        transportStatus: "ready_uncollected",
        failureKind: harnessAsyncDelivery ? null : refreshed.failureKind,
        ...(harnessAsyncDelivery ? { deliveryMode: "harness_async" } : {}),
        outputFile: finalTextFile,
        ...peerIdentity,
        finishedAt: refreshed.finishedAt ?? now,
        lastActivityAt: now
      }, now, env);
    }
    return settleQueuedVerdict({
      ...markWorkerCollected(refreshed, WORKER_COLLECTION_METHODS.TASK_NOTIFICATION, now),
      transportStatus: "done",
      failureKind: harnessAsyncDelivery ? null : refreshed.failureKind,
      ...(harnessAsyncDelivery ? { deliveryMode: "harness_async" } : {}),
      outputFile: finalTextFile,
      ...peerIdentity,
      finishedAt: refreshed.finishedAt ?? now,
      lastActivityAt: now
    }, now, env, finalText);
  }
  const fallbackFailureKind = cancelled ? "cancelled" : "task_failed";
  const terminal = {
    ...markWorkerCollected(refreshed, WORKER_COLLECTION_METHODS.TASK_NOTIFICATION, now),
    transportStatus: cancelled ? "cancelled" : "failed",
    failureKind: refreshed.failureKind && refreshed.failureKind !== "unexpected_async" ? refreshed.failureKind : fallbackFailureKind,
    finishedAt: refreshed.finishedAt ?? now,
    lastActivityAt: now
  };
  return cancelled ? settleQueuedVerdict(terminal, now, env) : settleWrapperApiDeath(terminal, statusEvidence(notification), now, env);
}

function reconcileTaskNotifications(input, env, finishingRound = null) {
  try {
    const candidates = (finishingRound ? [finishingRound] : sessionRecords(input.session_id, env)).filter((record) =>
      !WORKER_TERMINAL_STATUSES.has(record.transportStatus) && (record.agentId || record.backgroundTaskId || (record.runtimeAsync && record.dispatchToolUseId)) &&
      (finishingRound || !record.continuationRequestedAt));
    if (candidates.length === 0) {
      return;
    }
    const transcriptPath = parentTranscriptPathForTaskNotifications(candidates, input);
    if (!transcriptPath) {
      return;
    }
    const sessionState = readWorkerSessionState(input.session_id, env);
    const cursor = sessionState?.taskNotificationTranscriptPath === transcriptPath ? taskNotificationScanOffset(sessionState.taskNotificationScanOffset) : null;
    const offsets = new Map(candidates.map((record) => {
      const scannedRound = sessionState?.taskNotificationRounds?.[record.taskId] === (record.continuationCount ?? 0);
      const floor = record.continuationNotificationFloor ?? record.parentTranscriptBytesAtDispatch ?? 0;
      return [record.taskId, Math.max(floor, scannedRound ? cursor ?? 0 : 0)];
    }));
    const scanOffset = Math.min(...offsets.values());
    let maxBytes = input.hook_event_name === "Stop" ? Infinity : TASK_NOTIFICATION_SCAN_MAX_BYTES;
    if (finishingRound) maxBytes = Math.max(0, finishingRound.continuationRequestedTranscriptBytes - scanOffset);
    const byRuntimeId = new Map();
    const byToolUseId = new Map();
    for (const record of candidates) {
      if (record.agentId) byRuntimeId.set(record.agentId, record);
      if (record.backgroundTaskId) byRuntimeId.set(record.backgroundTaskId, record);
      if (record.dispatchToolUseId) byToolUseId.set(record.dispatchToolUseId, record);
    }
    const workerFor = ({ taskId, toolUseId }) => byRuntimeId.get(taskId) ?? byToolUseId.get(toolUseId);
    const scanned = scanTaskNotifications(transcriptPath, scanOffset, maxBytes, workerFor);
    if (!scanned) {
      return;
    }
    const now = new Date().toISOString();
    for (const notification of scanned.notifications.values()) {
      const record = workerFor(notification);
      if (notification.byteOffset <= offsets.get(record.taskId)) continue;
      updateLifecycleWorkerRecord(record.taskId, env, (current) => {
        if (!current || current.sessionId !== input.session_id || WORKER_TERMINAL_STATUSES.has(current.transportStatus)) return null;
        if (current.continuationCount !== record.continuationCount || current.continuationRequestedAt !== record.continuationRequestedAt) return null;
        const sameRuntime = [current.backgroundTaskId, current.agentId].includes(notification.taskId);
        const sameDispatch = notification.toolUseId && current.dispatchToolUseId === notification.toolUseId;
        if (!sameRuntime && !sameDispatch) return null;
        if (notification.notificationSummary?.includes("waiting on its own background work") && current.transportStatus !== "ready_uncollected") return null;
        return taskNotificationTransition({
          ...current,
          ...(notification.outputFile && !regularFileExists(current.transcriptPath) ? { transcriptPath: notification.outputFile } : {}),
          ...(notification.notificationSummary ? { notificationSummary: notification.notificationSummary } : {}),
          ...(notification.statusDetail ? { statusDetail: notification.statusDetail } : {})
        }, notification, now, env);
      });
    }
    if (finishingRound) return;
    updateWorkerSessionState(input.session_id, env, (current) => ({
      ...(current ?? {}),
      taskNotificationTranscriptPath: transcriptPath,
      taskNotificationRounds: Object.fromEntries(candidates.map((record) => [record.taskId, record.continuationCount ?? 0])),
      taskNotificationScanOffset: scanned.offset
    }));
  } catch {
    void 0;
  }
}


export { taskNotificationTextParts, notificationField, taskNotificationsFromTranscriptLine, taskNotificationScanOffset, parentTranscriptPathForTaskNotifications, scanTaskNotifications, transcriptEntryContent, boundedTranscriptTailText, pendingBackgroundCommandFromTranscript, finalReportFromTranscript, strandedHandbackFromTranscript, finalAssistantTextFromTranscript, taskNotificationTransition, reconcileTaskNotifications };
