import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { ENGINES, PEER_JOB_FOOTER_AGENTS, isEngineId } from "./engines.mjs";
import { readJsonFile, withFileLock, writeFileAtomic } from "./storage.mjs";

const DATA_DIR_ENV = "FUSION_DATA_DIR";
const WORKER_STATE_ENV = "FUSION_WORKER_STATE_DIR";
const RETENTION_DAYS_ENV = "FUSION_WORKER_RETENTION_DAYS";
const DEFAULT_RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const RETENTION_STAMP = ".retention-sweep";
const RECORD_SIDECAR_SUFFIXES = ["final.txt", "brief.txt"];
export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const LOCK_TIMEOUT_ENV = "FUSION_LOCK_TIMEOUT_MS";
const TRANSCRIPT_CHUNK_BYTES = 1024 * 1024;
const TRANSCRIPT_REFRESH_BYTES = 8 * TRANSCRIPT_CHUNK_BYTES;
const TRANSCRIPT_CARRY_BYTES = 64 * 1024;
const TRANSCRIPT_HISTORY_ENTRIES = 64;
const TELEMETRY_TRANSCRIPT_MAX_BYTES = 50 * 1024 * 1024;
const TELEMETRY_TRANSCRIPT_CHUNK_BYTES = 64 * 1024;
const TELEMETRY_TRANSCRIPT_MAX_LINE_BYTES = 1024 * 1024;
const ROLLUP_COMPACTION_BYTES = 4 * 1024 * 1024;
const ROLLUP_DIMENSIONS = ["month", "agentType", "model", "transportStatus", "acceptance", "failureKind", "fallbackReason"];
const ROLLUP_SUM_FIELDS = ["wallClockMsSum", "outputTokensSum", "uncachedTokensSum", "cacheReadInputTokensSum"];
export const WORKER_TERMINAL_STATUSES = new Set(["done", "incomplete", "failed", "cancelled", "owner_ended"]);
const ACCEPTANCE_STATES = new Set(["accepted", "rejected", "unverified"]);
const SEMANTIC_FAILURE_KINDS = new Set(["intent_override", "scope_rewrite", "wrong_approach", "style_mismatch", "oversized"]);
export const WORKER_COLLECTION_METHODS = Object.freeze({
  SUBAGENT_STOP: "subagent_stop",
  TASK_NOTIFICATION: "task_notification",
  TASK_OUTPUT: "task_output",
  OUTPUT_FILE_READ: "output_file_read",
  AGENT_RESULT: "agent_result",
  TASK_STOP: "task_stop",
  TASK_REAPED: "task_reaped"
});
const COLLECTION_METHOD_VALUES = new Set(Object.values(WORKER_COLLECTION_METHODS));
const AGENT_TYPES = new Map([
  ["fusion:fast-worker", "fusion:fast-worker"],
  ["fast-worker", "fusion:fast-worker"],
  ["fusion:claude-worker", "fusion:claude-worker"],
  ["claude-worker", "fusion:claude-worker"],
  ["fusion:trivial-worker", "fusion:trivial-worker"],
  ["trivial-worker", "fusion:trivial-worker"],
  ["fusion:deep-reasoner", "fusion:deep-reasoner"],
  ["deep-reasoner", "fusion:deep-reasoner"],
  ["fusion:job-collector", "fusion:job-collector"],
  ["job-collector", "fusion:job-collector"]
]);
let cachedFusionCompanionVersion;

function resolvePluginRoot(env = process.env) {
  if (env.CLAUDE_PLUGIN_ROOT && env.CLAUDE_PLUGIN_ROOT.trim()) {
    return path.resolve(env.CLAUDE_PLUGIN_ROOT.trim());
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function resolveFusionCompanionVersion(env = process.env) {
  if (cachedFusionCompanionVersion !== undefined) {
    return cachedFusionCompanionVersion;
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(resolvePluginRoot(env), ".claude-plugin", "plugin.json"), "utf8"));
    cachedFusionCompanionVersion = typeof manifest?.version === "string" ? manifest.version : null;
  } catch {
    cachedFusionCompanionVersion = null;
  }
  return cachedFusionCompanionVersion;
}

export function resolveLockTimeoutMs(env = process.env) {
  const raw = env[LOCK_TIMEOUT_ENV];
  if (raw === undefined || raw === null || (typeof raw === "string" && !String(raw).trim())) {
    return DEFAULT_LOCK_TIMEOUT_MS;
  }
  const parsed = typeof raw === "number" ? raw : Number(String(raw).trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_LOCK_TIMEOUT_MS;
}

export function resolveFusionDataDir(env = process.env) {
  const override = env[DATA_DIR_ENV];
  if (override && String(override).trim()) {
    return path.resolve(String(override).trim());
  }
  return path.join(os.homedir(), ".claude", "plugins", "data", "fusion-claude-code-fusion");
}

function peerCapacityReservationsFile(env) {
  return path.join(resolveFusionDataDir(env), "peer-capacity-reservations.json");
}

export function readPeerCapacityReservations(env = process.env) {
  let text;
  try {
    text = fs.readFileSync(peerCapacityReservationsFile(env), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  try {
    const reservations = JSON.parse(text);
    return Array.isArray(reservations) ? reservations.filter((entry) => entry && typeof entry === "object") : [];
  } catch {
    return [];
  }
}

export function withPeerCapacityReservations(env, callback) {
  const file = peerCapacityReservationsFile(env);
  return withFileLock(file, () => {
    const reservations = readPeerCapacityReservations(env);
    const before = JSON.stringify(reservations);
    const result = callback(reservations);
    if (JSON.stringify(reservations) !== before) {
      writeFileAtomic(file, `${JSON.stringify(reservations)}\n`);
    }
    return result;
  });
}

export function resolveWorkerStateDir(env = process.env) {
  const override = env[WORKER_STATE_ENV];
  if (override && String(override).trim()) {
    return path.resolve(String(override).trim());
  }
  return path.join(resolveFusionDataDir(env), "workers");
}

export function resolveWorkerRetentionDays(env = process.env) {
  const parsed = Number.parseInt(String(env[RETENTION_DAYS_ENV]), 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_RETENTION_DAYS;
}

function readDirectorySafely(directory) {
  try {
    return fs.readdirSync(directory);
  } catch {
    return [];
  }
}

function removeSafely(file) {
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

function expiredBefore(file, cutoffMs) {
  try {
    return fs.statSync(file).mtimeMs < cutoffMs;
  } catch {
    return false;
  }
}

function retentionSweepIsRecent(stampFile, nowMs) {
  try {
    const sweptAt = Number(fs.readFileSync(stampFile, "utf8"));
    return Number.isFinite(sweptAt) && nowMs >= sweptAt && nowMs - sweptAt < RETENTION_SWEEP_INTERVAL_MS;
  } catch {
    return false;
  }
}

function rollupMonth(createdAt) {
  const timestamp = typeof createdAt === "string" ? Date.parse(createdAt) : NaN;
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString().slice(0, 7) : null;
}

export function workerElapsedMs(record) {
  const started = Date.parse(record.startedAt ?? "");
  const finished = Date.parse(record.finishedAt ?? "");
  if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) return null;
  const elapsed = finished - started;
  const rounds = Array.isArray(record.continuations) ? record.continuations : [];
  const continued = Date.parse(record.lastContinuedAt ?? "");
  if (rounds.length === 0 || rounds.length !== (record.continuationCount ?? rounds.length) || !Number.isFinite(continued) || continued > finished) return elapsed;
  let total = 0;
  let previousEnd = started;
  for (const round of rounds) {
    const start = Date.parse(round.startedAt ?? "");
    const end = Date.parse(round.finishedAt ?? "");
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < previousEnd || end < start || end > continued) return elapsed;
    total += end - start;
    previousEnd = end;
  }
  return total + finished - continued;
}

// rollup.jsonl schema v1: each line is an additive delta keyed by UTC createdAt
// month (YYYY-MM), agentType, model, transportStatus, acceptance, failureKind, fallbackReason.
// count and the four *Sum fields total records selected for removal in that sweep.
// Missing historical dimensions use null; unavailable measurements contribute 0.
function workerRollup(record) {
  return {
    schemaVersion: 1,
    month: rollupMonth(record.createdAt),
    agentType: record.agentType ?? null,
    model: record.resolvedModel ?? null,
    transportStatus: record.transportStatus ?? null,
    acceptance: record.acceptance ?? null,
    failureKind: record.failureKind ?? null,
    fallbackReason: record.fallbackReason ?? null,
    count: 1,
    wallClockMsSum: workerElapsedMs(record) ?? 0,
    outputTokensSum: integer(record.usage?.outputTokens),
    uncachedTokensSum: integer(record.usage?.uncachedTokens),
    cacheReadInputTokensSum: integer(record.usage?.cacheReadInputTokens)
  };
}

function appendWorkerRollups(root, records) {
  if (!records.length) {
    return;
  }
  const retired = new Set(readWorkerRollupRows(root).flatMap((row) => row.retirementIds ?? []));
  const rows = new Map();
  for (const { entry, record } of records) {
    if (retired.has(entry)) {
      continue;
    }
    const row = { ...workerRollup(record ?? {}), retirementIds: [entry] };
    const key = JSON.stringify([row.month, row.agentType, row.model, row.transportStatus, row.acceptance, row.failureKind, row.fallbackReason]);
    const current = rows.get(key);
    if (current) {
      current.retirementIds.push(entry);
      current.count += 1;
      current.wallClockMsSum += row.wallClockMsSum;
      current.outputTokensSum += row.outputTokensSum;
      current.uncachedTokensSum += row.uncachedTokensSum;
      current.cacheReadInputTokensSum += row.cacheReadInputTokensSum;
    } else {
      rows.set(key, row);
    }
  }
  if (rows.size === 0) {
    return;
  }
  ensurePrivateDirectory(root);
  const file = path.join(root, "rollup.jsonl");
  const descriptor = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_WRONLY, 0o600);
  try {
    fs.fchmodSync(descriptor, 0o600);
    fs.writeFileSync(descriptor, `${[...rows.values()].map((row) => JSON.stringify(row)).join("\n")}\n`);
  } finally {
    fs.closeSync(descriptor);
  }
}

function readWorkerRollupRows(root) {
  let content;
  try {
    content = fs.readFileSync(path.join(root, "rollup.jsonl"), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  return content.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function compactableWorkerRollupRow(row) {
  return row?.schemaVersion === 1
    && Number.isSafeInteger(row.count)
    && row.count >= 0
    && ROLLUP_DIMENSIONS.every((field) => row[field] == null || typeof row[field] === "string")
    && ROLLUP_SUM_FIELDS.every((field) => row[field] == null || Number.isSafeInteger(row[field]))
    && (row.retirementIds === undefined || Array.isArray(row.retirementIds));
}

function rollupSumValue(value) {
  return Number.isSafeInteger(value) ? value : 0;
}

function mergeWorkerRollupRows(rows) {
  const merged = new Map();
  const output = [];
  for (const row of rows) {
    if (!compactableWorkerRollupRow(row)) {
      output.push(row);
      continue;
    }
    const key = JSON.stringify(ROLLUP_DIMENSIONS.map((field) => row[field] ?? null));
    let state = merged.get(key);
    if (!state) {
      const compacted = {
        schemaVersion: 1,
        ...Object.fromEntries(ROLLUP_DIMENSIONS.map((field) => [field, row[field] ?? null])),
        count: row.count,
        ...Object.fromEntries(ROLLUP_SUM_FIELDS.map((field) => [field, rollupSumValue(row[field])]))
      };
      state = { row: compacted, retirementIds: new Set() };
      merged.set(key, state);
      output.push(compacted);
    } else {
      state.row.count += row.count;
      for (const field of ROLLUP_SUM_FIELDS) {
        state.row[field] += rollupSumValue(row[field]);
      }
    }
    if (Array.isArray(row.retirementIds)) {
      state.row.retirementIds ??= [];
      for (const id of row.retirementIds) {
        if (!state.retirementIds.has(id)) {
          state.retirementIds.add(id);
          state.row.retirementIds.push(id);
        }
      }
    }
  }
  return output;
}

function compactWorkerRollupFile(root) {
  const file = path.join(root, "rollup.jsonl");
  let size;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) {
      return false;
    }
    size = stat.size;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
  if (size <= ROLLUP_COMPACTION_BYTES) {
    return false;
  }
  const rows = mergeWorkerRollupRows(readWorkerRollupRows(root));
  const compacted = rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "";
  if (Buffer.byteLength(compacted, "utf8") >= size) {
    return false;
  }
  writeFileAtomic(file, compacted);
  return true;
}

export function compactWorkerRollups(env = process.env) {
  const root = resolveWorkerStateDir(env);
  try {
    const stat = fs.statSync(path.join(root, "rollup.jsonl"));
    if (!stat.isFile() || stat.size <= ROLLUP_COMPACTION_BYTES) {
      return false;
    }
  } catch (error) {
    if (error?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
  return withFileLock(path.join(root, RETENTION_STAMP), () => compactWorkerRollupFile(root));
}

export function readWorkerRollups(env = process.env) {
  return readWorkerRollupRows(resolveWorkerStateDir(env)).map(({ retirementIds: _retirementIds, ...row }) => row);
}

export function pruneExpiredWorkerRecords(env = process.env, nowMs = Date.now(), { force = false } = {}) {
  const retentionDays = resolveWorkerRetentionDays(env);
  const summary = { records: 0, sessions: 0 };
  if (retentionDays === 0) {
    return summary;
  }
  const root = resolveWorkerStateDir(env);
  const stampFile = path.join(root, RETENTION_STAMP);
  if (!force && retentionSweepIsRecent(stampFile, nowMs)) {
    return summary;
  }
  return withFileLock(stampFile, () => {
    if (!force && retentionSweepIsRecent(stampFile, nowMs)) {
      return summary;
    }
    const result = sweepExpiredWorkerRecords(env, nowMs, root);
    writeFileAtomic(stampFile, String(nowMs));
    return result;
  });
}

function sweepExpiredWorkerRecords(env, nowMs, root) {
  const summary = { records: 0, sessions: 0 };
  const cutoffMs = nowMs - resolveWorkerRetentionDays(env) * DAY_MS;
  const jobsDir = path.join(root, "jobs");
  const expired = [];
  for (const entry of readDirectorySafely(jobsDir)) {
    if (!entry.endsWith(".json")) {
      continue;
    }
    const file = path.join(jobsDir, entry);
    if (!expiredBefore(file, cutoffMs)) {
      continue;
    }
    const record = readWorkerRecordFile(file);
    if (record && !WORKER_TERMINAL_STATUSES.has(record.transportStatus)) {
      continue;
    }
    expired.push({ entry, file, record });
  }
  appendWorkerRollups(root, expired);
  for (const { entry, file } of expired) {
    const taskId = entry.slice(0, -".json".length);
    for (const suffix of RECORD_SIDECAR_SUFFIXES) {
      removeSafely(path.join(jobsDir, `${taskId}.${suffix}`));
    }
    if (removeSafely(file)) {
      summary.records += 1;
    }
  }
  const sessionsDir = path.join(root, "sessions");
  for (const entry of readDirectorySafely(sessionsDir)) {
    if (!entry.endsWith(".json")) {
      continue;
    }
    const file = path.join(sessionsDir, entry);
    if (expiredBefore(file, cutoffMs) && removeSafely(file)) {
      summary.sessions += 1;
    }
  }
  return summary;
}

export function canonicalWorkerAgentType(value) {
  return typeof value === "string" ? AGENT_TYPES.get(value) ?? null : null;
}

export function claudeModelFamily(value, env = {}) {
  const alias = typeof value === "string" ? /^(fable|opus|sonnet|haiku)(?:\[1m\])?$/i.exec(value.trim())?.[1] : null;
  if (alias) value = env[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`]?.trim() || value;
  return typeof value === "string" ? value.match(/\b(fable|opus|sonnet|haiku)\b/i)?.[1].toLowerCase() ?? null : null;
}

export function isFusionWorkerAgent(value) {
  return canonicalWorkerAgentType(value) != null;
}

export function reopenWorkerContinuation(record, at = new Date().toISOString(), notificationFloor = 0) {
  if (!WORKER_TERMINAL_STATUSES.has(record.transportStatus)) {
    return record;
  }
  const fusionWorker = isFusionWorkerAgent(record.agentType);
  const settled = record.acceptance === "accepted" || record.acceptance === "rejected";
  const previousIds = new Set((record.continuations ?? []).flatMap((round) => round.peerJobIds ?? []));
  const peerJobIds = [...new Set([...(record.peerJobIds ?? []), record.peerJobId].filter((id) => typeof id === "string" && !previousIds.has(id)))];
  const collectionMethod = record.collectionMethod ?? null;
  const continuation = settled ? {
    at,
    startedAt: record.lastContinuedAt ?? record.startedAt ?? null,
    finishedAt: record.finishedAt ?? null,
    peerJobId: record.peerJobId ?? null,
    peerJobIds,
    acceptance: record.acceptance,
    acceptanceReason: record.acceptanceReason ?? null,
    acceptanceFailureKind: record.acceptanceFailureKind ?? null,
    acceptanceSource: record.acceptanceSource ?? null,
    acceptanceRecordedAt: record.acceptanceRecordedAt ?? null,
    collectedAt: record.collectedAt ?? null,
    collectionMethod,
    transportStatus: record.transportStatus,
    failureKind: record.failureKind ?? null,
    peerFailureKind: record.peerFailureKind ?? null,
    infraFailure: record.infraFailure ?? null
  } : null;
  return {
    ...record,
    continuations: continuation ? [...(record.continuations ?? []), continuation] : record.continuations ?? [],
    continuationCount: (record.continuationCount ?? 0) + 1,
    lastContinuedAt: at,
    continuationNotificationFloor: notificationFloor,
    verificationCommand: null,
    transportStatus: "running",
    runtimeAsync: true,
    finishedAt: null,
    collectedAt: null,
    collectionMethod: null,
    awaitingBackgroundCommand: undefined,
    handbackReport: undefined,
    outputFile: null,
    transcriptPath: fusionWorker ? record.transcriptPath ?? null : null,
    transcriptOffset: fusionWorker ? record.transcriptOffset ?? 0 : 0,
    transcriptCarry: fusionWorker ? record.transcriptCarry ?? "" : "",
    transcriptSkippingLine: fusionWorker && record.transcriptSkippingLine === true,
    transcriptBacklogBytes: 0,
    peerJobId: settled ? null : record.peerJobId ?? null,
    acceptance: "unverified",
    acceptanceReason: null,
    acceptanceFailureKind: null,
    acceptanceSource: null,
    acceptanceRecordedAt: null,
    pendingVerdict: null,
    pendingVerdictError: null,
    awaitingCollection: false,
    awaitingCollectionArmedAt: null,
    awaitingVerdict: false,
    awaitingVerdictArmedAt: null,
    failureKind: null,
    peerFailureKind: null,
    infraFailure: null,
    deliveryMode: null,
    stopBlockCount: 0,
    cancelAttemptCount: 0,
    retryCount: 0,
    terminalWriteGraceUsedAt: null,
    cancelReason: null,
    cancelRequestedAt: null,
    windDownContextSentAt: null,
    tokenWindDownSentAt: null,
    uncachedWindDownSentAt: null,
    lastActivityAt: at,
    inFlightSince: at,
    budgetBaseline: {
      at,
      turns: record.turns ?? 0,
      outputTokens: record.usage?.outputTokens ?? 0,
      uncachedTokens: record.usage?.uncachedTokens ?? 0,
      toolCalls: record.toolCalls ?? 0,
      usage: Object.fromEntries(USAGE_KEYS.map((key) => [key, integer(record.usage?.[key])]))
    },
    ...(fusionWorker ? {
      transcriptRoundPrefix: { turns: 0, toolCalls: 0, usage: emptyWorkerUsage() },
      usageMessages: {},
      turnIds: [],
      toolUseIds: [],
      usageSource: null,
      toolCallsSource: null,
      usageAvailability: "unreported",
      lastLivenessAt: at
    } : {})
  };
}

export function workerRecordFile(taskId, env = process.env) {
  if (typeof taskId !== "string" || !/^[a-z0-9][a-z0-9-]{7,79}$/.test(taskId)) {
    throw new TypeError("Fusion worker task id is invalid.");
  }
  return path.join(resolveWorkerStateDir(env), "jobs", `${taskId}.json`);
}

function workerSessionStateFile(sessionId, env = process.env) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sessionId)) {
    throw new TypeError("Fusion worker session id is invalid.");
  }
  return path.join(resolveWorkerStateDir(env), "sessions", `${sessionId}.json`);
}

function ensurePrivateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(directory, 0o700);
  } catch {
    void 0;
  }
}

export function writePrivateText(file, text) {
  writeFileAtomic(file, text);
}

function writePrivateJson(file, value) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

function canonicalCollectionMethod(value) {
  return COLLECTION_METHOD_VALUES.has(value) ? value : null;
}

function workerOutputPaths(record) {
  return [record?.outputFile, record?.transcriptPath]
    .filter((value) => typeof value === "string" && value)
    .map((value) => path.resolve(value));
}

function compactWorkerRecord(record) {
  const compacted = { ...record };
  const excessTurns = Math.max(0, (record.turnIds?.length ?? 0) - TRANSCRIPT_HISTORY_ENTRIES);
  const excessTools = Math.max(0, (record.toolUseIds?.length ?? 0) - TRANSCRIPT_HISTORY_ENTRIES);
  const usageEntries = Object.entries(record.usageMessages ?? {});
  const excessUsage = usageEntries.slice(0, -TRANSCRIPT_HISTORY_ENTRIES);
  if (excessTurns || excessTools || excessUsage.length) {
    const prefix = record.transcriptRoundPrefix ?? {};
    const evictedUsage = transcriptUsageTotal(excessUsage);
    compacted.transcriptRoundPrefix = {
      turns: integer(prefix.turns) + excessTurns,
      toolCalls: integer(prefix.toolCalls) + excessTools,
      usage: Object.fromEntries(USAGE_KEYS.map((key) => [key, integer(prefix.usage?.[key]) + evictedUsage[key]]))
    };
  }
  if (Array.isArray(record.turnIds)) compacted.turnIds = record.turnIds.slice(-TRANSCRIPT_HISTORY_ENTRIES);
  if (Array.isArray(record.toolUseIds)) compacted.toolUseIds = record.toolUseIds.slice(-TRANSCRIPT_HISTORY_ENTRIES);
  if (record.usageMessages && typeof record.usageMessages === "object") {
    compacted.usageMessages = Object.fromEntries(Object.entries(record.usageMessages).slice(-TRANSCRIPT_HISTORY_ENTRIES));
  }
  if (typeof record.transcriptCarry === "string" && Buffer.byteLength(record.transcriptCarry) > TRANSCRIPT_CARRY_BYTES) {
    compacted.transcriptCarry = "";
    compacted.transcriptSkippingLine = true;
  }
  return compacted;
}

function buildWorkerOutputIndex(sessionId, env) {
  const index = {};
  for (const record of readSessionWorkerRecords(env, sessionId)) {
    for (const outputPath of workerOutputPaths(record)) {
      (index[outputPath] ??= []).push(record.taskId);
    }
  }
  updateWorkerSessionState(sessionId, env, (current) => current?.outputFiles && typeof current.outputFiles === "object"
    ? null : { ...(current ?? {}), outputFiles: index });
}

export function readWorkerOutputFileTaskIds(sessionId, outputPath, env = process.env) {
  let index = readWorkerSessionState(sessionId, env)?.outputFiles;
  if (!index || typeof index !== "object" || Array.isArray(index)) {
    buildWorkerOutputIndex(sessionId, env);
    index = readWorkerSessionState(sessionId, env)?.outputFiles;
  }
  return Array.isArray(index?.[path.resolve(outputPath)]) ? index[path.resolve(outputPath)] : [];
}

function readWorkerRecordFile(file) {
  try {
    const value = readJsonFile(file, null);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function readWorkerRecord(taskId, env = process.env) {
  return readWorkerRecordFile(workerRecordFile(taskId, env));
}

export function readWorkerSessionState(sessionId, env = process.env) {
  return readWorkerRecordFile(workerSessionStateFile(sessionId, env));
}

export function updateWorkerSessionState(sessionId, env, updater, lockOptions) {
  const file = workerSessionStateFile(sessionId, env);
  return withFileLock(file, () => {
    const current = readWorkerRecordFile(file);
    const next = updater(current);
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      return current;
    }
    writePrivateJson(file, next);
    return next;
  }, lockOptions);
}

function pendingEngineAcceptance(record) {
  return record?.engineAcceptanceDelivery?.entries?.some((entry) => entry.status === "pending" || entry.status === "failed") ?? false;
}

export function updateWorkerRecord(taskId, env, updater, lockOptions) {
  const file = workerRecordFile(taskId, env);
  return withFileLock(file, () => {
    const current = readWorkerRecordFile(file);
    const next = updater(current);
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      return current;
    }
    const updated = compactWorkerRecord({ ...next, updatedAt: new Date().toISOString() });
    writePrivateJson(file, updated);
    if (updated.sessionId && (pendingEngineAcceptance(current) || pendingEngineAcceptance(updated))) {
      updateWorkerSessionState(updated.sessionId, env, (state) => {
        if (!Array.isArray(state?.engineAcceptanceTaskIds)) return null;
        if (state.engineAcceptanceTaskIds.includes(taskId) === pendingEngineAcceptance(updated)) return null;
        const taskIds = state.engineAcceptanceTaskIds.filter((id) => id !== taskId);
        if (pendingEngineAcceptance(updated)) taskIds.push(taskId);
        return { ...(state ?? {}), engineAcceptanceTaskIds: taskIds };
      }, lockOptions);
    }
    if (updated.sessionId && (workerOutputPaths(current).join("\0") !== workerOutputPaths(updated).join("\0"))) {
      const sessionId = updated.sessionId;
      if (!readWorkerSessionState(sessionId, env)?.outputFiles) {
        buildWorkerOutputIndex(sessionId, env);
      } else {
        updateWorkerSessionState(sessionId, env, (state) => {
          const outputFiles = { ...state.outputFiles };
          for (const outputPath of workerOutputPaths(current)) {
            const taskIds = (outputFiles[outputPath] ?? []).filter((id) => id !== taskId);
            if (taskIds.length) outputFiles[outputPath] = taskIds;
            else delete outputFiles[outputPath];
          }
          for (const outputPath of workerOutputPaths(updated)) {
            outputFiles[outputPath] = [...new Set([...(outputFiles[outputPath] ?? []), taskId])];
          }
          return { ...state, outputFiles };
        });
      }
    }
    return updated;
  }, lockOptions);
}

export function markWorkerCollected(record, method, collectedAt = new Date().toISOString()) {
  const awaitingVerdict = record.acceptance === "unverified" && record.acceptanceRecordedAt == null && (record.awaitingVerdict === true || !record.collectedAt);
  const collectionMethod = canonicalCollectionMethod(record.collectionMethod) ?? canonicalCollectionMethod(method);
  if (!collectionMethod) {
    throw new TypeError("Fusion worker collection method is invalid.");
  }
  return {
    ...record,
    collectionMethod,
    collectedAt: record.collectedAt ?? collectedAt,
    awaitingCollection: false,
    awaitingCollectionArmedAt: null,
    ...(awaitingVerdict ? {
      awaitingVerdict: true,
      awaitingVerdictArmedAt: record.awaitingVerdictArmedAt ?? collectedAt
    } : {
      awaitingVerdict: false,
      awaitingVerdictArmedAt: null
    })
  };
}

export function createWorkerTaskId(sessionId, toolUseId) {
  const entropy = `${sessionId ?? "unknown"}\0${toolUseId ?? randomUUID()}\0${Date.now()}\0${randomUUID()}`;
  return `fusion-${createHash("sha256").update(entropy).digest("hex").slice(0, 24)}`;
}

export function createWorkerRecord(record, env = process.env) {
  const file = workerRecordFile(record.taskId, env);
  try {
    pruneExpiredWorkerRecords(env);
  } catch {
    void 0;
  }
  const sessionState = readWorkerSessionState(record.sessionId, env);
  if (sessionState && (!Array.isArray(sessionState.taskIds) || !Array.isArray(sessionState.engineAcceptanceTaskIds))) {
    readSessionWorkerRecords(env, record.sessionId);
  }
  if (sessionState && !sessionState.outputFiles) {
    buildWorkerOutputIndex(record.sessionId, env);
  }
  return withFileLock(file, () => {
    if (readWorkerRecordFile(file)) {
      throw new Error(`Fusion worker task ${record.taskId} already exists.`);
    }
    const now = new Date().toISOString();
    const value = {
      schemaVersion: 1,
      companionVersion: resolveFusionCompanionVersion(env),
      taskId: record.taskId,
      sessionId: record.sessionId,
      dispatchToolUseId: record.dispatchToolUseId ?? null,
      agentId: null,
      backgroundTaskId: null,
      agentType: canonicalWorkerAgentType(record.agentType) ?? record.agentType,
      lane: canonicalWorkerAgentType(record.agentType) ?? record.agentType,
      requestedModel: typeof record.requestedModel === "string" ? record.requestedModel : null,
      ...(record.mode ? { mode: record.mode, billingPool: record.billingPool ?? null } : {}),
      description: record.description ?? null,
      workspaceRoot: path.resolve(record.workspaceRoot),
      ...(record.companionCwd ? { companionCwd: record.companionCwd } : {}),
      expectedDelivery: record.expectedDelivery ?? "foreground",
      userBackgroundAuthorized: record.userBackgroundAuthorized === true,
      transportStatus: "dispatching",
      acceptance: "unverified",
      acceptanceFailureKind: record.acceptanceFailureKind ?? null,
      ...(PEER_JOB_FOOTER_AGENTS.has(record.agentType) ? { peerJobId: null, peerJobIds: [] } : {}),
      peerFailureKind: null,
      failureKind: null,
      deliveryMode: null,
      collectionMethod: null,
      collectedAt: null,
      awaitingCollection: false,
      awaitingCollectionArmedAt: null,
      awaitingVerdict: false,
      awaitingVerdictArmedAt: null,
      retryCount: 0,
      stopBlockCount: 0,
      turns: 0,
      toolCalls: 0,
      progressEvents: 0,
      usage: {
        inputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        uncachedTokens: 0
      },
      usageMessages: {},
      turnIds: [],
      toolUseIds: [],
      transcriptPath: null,
      outputFile: null,
      transcriptOffset: 0,
      transcriptCarry: "",
      transcriptSkippingLine: false,
      transcriptBacklogBytes: 0,
      usageAvailability: "unreported",
      parentTranscriptPath: record.parentTranscriptPath ?? null,
      parentTranscriptBytesAtDispatch: Number.isSafeInteger(record.parentTranscriptBytesAtDispatch) ? record.parentTranscriptBytesAtDispatch : null,
      parentContextTokensAtDispatch: Number.isSafeInteger(record.parentContextTokensAtDispatch) ? record.parentContextTokensAtDispatch : null,
      packageType: record.packageType ?? "consult",
      verificationCommand: record.verificationCommand ?? null,
      briefBytes: Number.isSafeInteger(record.briefBytes) ? record.briefBytes : null,
      briefFile: record.briefFile ?? null,
      fallbackReason: record.fallbackReason ?? null,
      completionContract: record.completionContract ?? "verification",
      ...(record.expectedPeerEngine && record.expectedPeerJobId ? { expectedPeerEngine: record.expectedPeerEngine, expectedPeerJobId: record.expectedPeerJobId } : {}),
      createdAt: record.createdAt ?? now,
      startedAt: null,
      lastActivityAt: null,
      lastProgressAt: null,
      lastLivenessAt: null,
      finishedAt: null,
      updatedAt: now,
      limits: record.limits ?? null
    };
    updateWorkerSessionState(record.sessionId, env, (current) => ({
      ...(current ?? {}),
      taskIds: [...new Set([...(Array.isArray(current?.taskIds) ? current.taskIds : []), record.taskId])],
      engineAcceptanceTaskIds: current?.engineAcceptanceTaskIds ?? [],
      outputFiles: current?.outputFiles ?? {}
    }));
    writePrivateJson(file, value);
    return value;
  });
}

export function readWorkerRecords(env = process.env, { strict = false, modifiedSinceMs = null, modifiedBeforeMs = null } = {}) {
  const directory = path.join(resolveWorkerStateDir(env), "jobs");
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (strict && error?.code !== "ENOENT") {
      throw error;
    }
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .flatMap((entry) => {
      const file = path.join(directory, entry.name);
      if (modifiedSinceMs != null || modifiedBeforeMs != null) {
        let mtimeMs;
        try {
          mtimeMs = fs.statSync(file).mtimeMs;
        } catch (error) {
          if (strict && error?.code !== "ENOENT") {
            throw error;
          }
          return [];
        }
        if ((modifiedSinceMs != null && mtimeMs < modifiedSinceMs) || (modifiedBeforeMs != null && mtimeMs > modifiedBeforeMs)) {
          return [];
        }
      }
      const record = readWorkerRecordFile(file);
      if (!record && strict) {
        throw new Error(`Fusion worker record ${entry.name} is unreadable.`);
      }
      return record ? [record] : [];
    });
}

export function readSessionWorkerRecords(env = process.env, sessionId, { strict = false } = {}) {
  const session = readWorkerSessionState(sessionId, env);
  const taskIds = session?.taskIds;
  if (!Array.isArray(taskIds)) {
    const records = readWorkerRecords(env, { strict }).filter((record) => record.sessionId === sessionId);
    updateWorkerSessionState(sessionId, env, (current) => ({
      ...(current ?? {}),
      taskIds: [...new Set([...(Array.isArray(current?.taskIds) ? current.taskIds : []), ...records.map((record) => record.taskId)])],
      ...(records.some(pendingEngineAcceptance) ? { engineAcceptanceTaskIds: current?.engineAcceptanceTaskIds ?? records.filter(pendingEngineAcceptance).map((record) => record.taskId) } : {})
    }));
    return records;
  }
  const records = [...new Set(taskIds)].flatMap((taskId) => {
    let file;
    try {
      file = workerRecordFile(taskId, env);
    } catch (error) {
      if (strict) {
        throw error;
      }
      return [];
    }
    const record = readWorkerRecordFile(file);
    if (record) {
      return record.sessionId === sessionId ? [record] : [];
    }
    if (strict) {
      try {
        fs.statSync(file);
      } catch (error) {
        if (error?.code === "ENOENT") {
          return [];
        }
        throw error;
      }
      throw new Error(`Fusion worker record ${path.basename(file)} is unreadable.`);
    }
    return [];
  });
  if (!Array.isArray(session.engineAcceptanceTaskIds) && records.some(pendingEngineAcceptance)) {
    updateWorkerSessionState(sessionId, env, (current) => Array.isArray(current?.engineAcceptanceTaskIds) ? null
      : { ...(current ?? {}), engineAcceptanceTaskIds: records.filter(pendingEngineAcceptance).map((record) => record.taskId) });
  }
  return records;
}

function integer(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function normalizedUsage(value) {
  const inputTokens = integer(value?.input_tokens ?? value?.inputTokens);
  const cacheCreationInputTokens = integer(value?.cache_creation_input_tokens ?? value?.cacheCreationInputTokens);
  const cacheReadInputTokens = integer(value?.cache_read_input_tokens ?? value?.cacheReadInputTokens);
  const outputTokens = integer(value?.output_tokens ?? value?.outputTokens);
  return {
    inputTokens,
    cacheCreationInputTokens,
    cacheReadInputTokens,
    outputTokens,
    totalTokens: inputTokens + cacheCreationInputTokens + cacheReadInputTokens + outputTokens,
    uncachedTokens: inputTokens + cacheCreationInputTokens + outputTokens
  };
}

function mergeTranscriptEntry(snapshot, entry) {
  const timestamp = typeof entry?.timestamp === "string" && Number.isFinite(Date.parse(entry.timestamp)) ? entry.timestamp : null;
  if (timestamp) {
    snapshot.lastActivityAt = timestamp;
  }
  if (entry?.type !== "assistant" || !entry.message || typeof entry.message !== "object") {
    return;
  }
  const messageId = String(entry.message.id ?? entry.requestId ?? entry.uuid ?? "").trim();
  if (messageId && entry.message.usage && typeof entry.message.usage === "object") {
    snapshot.usageMessages[messageId] = normalizedUsage(entry.message.usage);
  }
  const turnId = String(entry.requestId ?? entry.message.id ?? "").trim();
  if (turnId && !snapshot.turnIds.includes(turnId)) {
    snapshot.turnIds.push(turnId);
  }
  const content = Array.isArray(entry.message.content) ? entry.message.content : [];
  for (const block of content) {
    if (block?.type !== "tool_use") {
      continue;
    }
    const toolUseId = String(block.id ?? "").trim();
    if (toolUseId && !snapshot.toolUseIds.includes(toolUseId)) {
      snapshot.toolUseIds.push(toolUseId);
    }
  }
}

function transcriptChunk(file, offset, carry, skippingLine) {
  let descriptor;
  try {
    const stat = fs.statSync(file);
    const start = offset >= 0 && offset <= stat.size ? offset : 0;
    if (stat.size === start) {
      return { text: "", nextOffset: start, carry, skippingLine, partial: false, backlogBytes: 0 };
    }
    descriptor = fs.openSync(file, "r");
    const buffer = Buffer.allocUnsafe(Math.min(TRANSCRIPT_CHUNK_BYTES, stat.size - start));
    fs.readSync(descriptor, buffer, 0, buffer.length, start);
    let text = buffer.toString("utf8");
    let nextSkippingLine = skippingLine;
    let partial = false;
    if (nextSkippingLine) {
      const newline = text.indexOf("\n");
      if (newline === -1) {
        return { text: "", nextOffset: start + buffer.length, carry: "", skippingLine: true, partial: true, backlogBytes: stat.size - start - buffer.length };
      }
      text = text.slice(newline + 1);
      nextSkippingLine = false;
      partial = true;
    } else if (carry) {
      text = `${carry}${text}`;
    }
    const finalNewline = text.lastIndexOf("\n");
    if (finalNewline === -1) {
      if (Buffer.byteLength(text) > TRANSCRIPT_CARRY_BYTES) {
        return { text: "", nextOffset: start + buffer.length, carry: "", skippingLine: true, partial: true, backlogBytes: stat.size - start - buffer.length };
      }
      return { text: "", nextOffset: start + buffer.length, carry: text, skippingLine: nextSkippingLine, partial, backlogBytes: stat.size - start - buffer.length };
    }
    const nextCarry = text.slice(finalNewline + 1);
    if (Buffer.byteLength(nextCarry) > TRANSCRIPT_CARRY_BYTES) {
      return { text: text.slice(0, finalNewline), nextOffset: start + buffer.length, carry: "", skippingLine: true, partial: true, backlogBytes: stat.size - start - buffer.length };
    }
    return { text: text.slice(0, finalNewline), nextOffset: start + buffer.length, carry: nextCarry, skippingLine: nextSkippingLine, partial, backlogBytes: stat.size - start - buffer.length };
  } catch {
    return { text: "", nextOffset: offset, carry, skippingLine, partial: false, backlogBytes: 0 };
  } finally {
    if (descriptor != null) {
      fs.closeSync(descriptor);
    }
  }
}

function sameTranscriptFile(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || !left || !right) {
    return false;
  }
  try {
    return fs.realpathSync(left) === fs.realpathSync(right);
  } catch {
    return false;
  }
}

function transcriptUsageTotal(entries) {
  return entries.reduce((totals, [, usage]) => {
    for (const key of USAGE_KEYS) {
      totals[key] += integer(usage?.[key]);
    }
    return totals;
  }, emptyWorkerUsage());
}

export function refreshWorkerTranscript(record, transcriptPath) {
  const selectedPath = typeof transcriptPath === "string" && transcriptPath ? transcriptPath : record.transcriptPath;
  if (!selectedPath) {
    return record;
  }
  const sameTranscript = selectedPath === record.transcriptPath || sameTranscriptFile(selectedPath, record.transcriptPath);
  const roundBaseline = record.budgetBaseline;
  const roundPrefix = {
    turns: integer(record.transcriptRoundPrefix?.turns),
    toolCalls: integer(record.transcriptRoundPrefix?.toolCalls),
    usage: Object.fromEntries(USAGE_KEYS.map((key) => [key, integer(record.transcriptRoundPrefix?.usage?.[key])]))
  };
  const snapshot = {
    ...record,
    transcriptPath: selectedPath,
    transcriptOffset: sameTranscript ? integer(record.transcriptOffset) : 0,
    transcriptCarry: sameTranscript && typeof record.transcriptCarry === "string" ? record.transcriptCarry : "",
    transcriptSkippingLine: sameTranscript && record.transcriptSkippingLine === true,
    transcriptBacklogBytes: 0,
    usageAvailability: sameTranscript ? record.usageAvailability ?? "unreported" : "unreported",
    usageMessages: record.usageMessages && typeof record.usageMessages === "object" ? { ...record.usageMessages } : {},
    turnIds: Array.isArray(record.turnIds) ? [...record.turnIds] : [],
    toolUseIds: Array.isArray(record.toolUseIds) ? [...record.toolUseIds] : []
  };
  let refreshedBytes = 0;
  let partial = snapshot.usageAvailability === "partial";
  for (;;) {
    const previousOffset = snapshot.transcriptOffset;
    const chunk = transcriptChunk(selectedPath, snapshot.transcriptOffset, snapshot.transcriptCarry, snapshot.transcriptSkippingLine);
    for (const line of chunk.text.split("\n")) {
      if (!line.trim()) {
        continue;
      }
      try {
        mergeTranscriptEntry(snapshot, JSON.parse(line));
      } catch {
        partial = true;
      }
    }
    snapshot.transcriptOffset = chunk.nextOffset;
    snapshot.transcriptCarry = chunk.carry;
    snapshot.transcriptSkippingLine = chunk.skippingLine;
    snapshot.transcriptBacklogBytes = chunk.backlogBytes;
    partial ||= chunk.partial;
    refreshedBytes += Math.max(0, chunk.nextOffset - previousOffset);
    if (chunk.nextOffset === previousOffset || chunk.backlogBytes === 0 || refreshedBytes >= TRANSCRIPT_REFRESH_BYTES) {
      break;
    }
  }
  roundPrefix.turns += Math.max(0, snapshot.turnIds.length - TRANSCRIPT_HISTORY_ENTRIES);
  roundPrefix.toolCalls += Math.max(0, snapshot.toolUseIds.length - TRANSCRIPT_HISTORY_ENTRIES);
  snapshot.turnIds = snapshot.turnIds.slice(-TRANSCRIPT_HISTORY_ENTRIES);
  snapshot.toolUseIds = snapshot.toolUseIds.slice(-TRANSCRIPT_HISTORY_ENTRIES);
  const allUsageEntries = Object.entries(snapshot.usageMessages);
  const usageEntries = allUsageEntries.slice(-TRANSCRIPT_HISTORY_ENTRIES);
  const evictedUsage = transcriptUsageTotal(allUsageEntries.slice(0, -TRANSCRIPT_HISTORY_ENTRIES));
  for (const key of USAGE_KEYS) {
    roundPrefix.usage[key] += evictedUsage[key];
  }
  snapshot.transcriptRoundPrefix = roundPrefix;
  snapshot.usageMessages = Object.fromEntries(usageEntries);
  snapshot.turns = Math.max(integer(record.turns), integer(roundBaseline?.turns) + roundPrefix.turns + snapshot.turnIds.length);
  if (roundBaseline || record.toolCallsSource !== "tool-response") {
    snapshot.toolCalls = Math.max(integer(record.toolCalls), integer(roundBaseline?.toolCalls) + roundPrefix.toolCalls + snapshot.toolUseIds.length);
    snapshot.toolCallsSource = roundPrefix.toolCalls + snapshot.toolUseIds.length > 0 ? "agent-transcript" : record.toolCallsSource;
  }
  const transcriptUsage = transcriptUsageTotal(usageEntries);
  if (roundBaseline || record.usageSource !== "tool-response") {
    snapshot.usage = Object.fromEntries(USAGE_KEYS.map((key) => [key, Math.max(integer(record.usage?.[key]), integer(roundBaseline?.usage?.[key]) + roundPrefix.usage[key] + transcriptUsage[key])]));
    snapshot.usageSource = usageEntries.length > 0 || roundPrefix.usage.totalTokens > 0 ? "agent-transcript" : record.usageSource;
    snapshot.usageAvailability = partial || snapshot.transcriptBacklogBytes > 0 || snapshot.transcriptSkippingLine ? "partial" : usageEntries.length > 0 || roundPrefix.usage.totalTokens > 0 ? "available" : "unreported";
  }
  return snapshot;
}

const USAGE_KEYS = ["inputTokens", "cacheCreationInputTokens", "cacheReadInputTokens", "outputTokens", "totalTokens", "uncachedTokens"];

function emptyWorkerUsage() {
  return { inputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0, totalTokens: 0, uncachedTokens: 0 };
}

function hasZeroWorkerUsage(record) {
  return USAGE_KEYS.every((key) => {
    const value = record?.usage?.[key];
    return value == null || (Number.isSafeInteger(value) && value === 0);
  });
}

function transcriptMessageUsage(value) {
  if (value == null) {
    return emptyWorkerUsage();
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const fields = [
    value.input_tokens ?? value.inputTokens,
    value.cache_creation_input_tokens ?? value.cacheCreationInputTokens,
    value.cache_read_input_tokens ?? value.cacheReadInputTokens,
    value.output_tokens ?? value.outputTokens
  ];
  if (fields.some((field) => field != null && (!Number.isSafeInteger(field) || field < 0))) {
    return null;
  }
  const [inputTokens = 0, cacheCreationInputTokens = 0, cacheReadInputTokens = 0, outputTokens = 0] = fields;
  const totalTokens = inputTokens + cacheCreationInputTokens + cacheReadInputTokens + outputTokens;
  const uncachedTokens = inputTokens + cacheCreationInputTokens + outputTokens;
  return Number.isSafeInteger(totalTokens) && Number.isSafeInteger(uncachedTokens)
    ? { inputTokens, cacheCreationInputTokens, cacheReadInputTokens, outputTokens, totalTokens, uncachedTokens }
    : null;
}

function addWorkerUsage(totals, usage) {
  const next = {};
  for (const key of USAGE_KEYS) {
    const value = totals[key] + usage[key];
    if (!Number.isSafeInteger(value)) {
      return null;
    }
    next[key] = value;
  }
  return next;
}

function transcriptTelemetryLine(line, telemetry) {
  const entry = JSON.parse(line);
  if (entry?.type !== "assistant" || !entry.message || typeof entry.message !== "object") {
    return telemetry;
  }
  const usage = transcriptMessageUsage(entry.message.usage);
  if (!usage) {
    return null;
  }
  const nextUsage = addWorkerUsage(telemetry.usage, usage);
  if (!nextUsage) {
    return null;
  }
  const content = Array.isArray(entry.message.content) ? entry.message.content : [];
  const toolCalls = content.filter((block) => block?.type === "tool_use").length;
  if (!Number.isSafeInteger(telemetry.turns + 1) || !Number.isSafeInteger(telemetry.toolCalls + toolCalls)) {
    return null;
  }
  return { turns: telemetry.turns + 1, toolCalls: telemetry.toolCalls + toolCalls, usage: nextUsage };
}

function transcriptTelemetry(transcriptPath) {
  if (typeof transcriptPath !== "string" || !path.isAbsolute(transcriptPath)) {
    return null;
  }
  let descriptor;
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size > TELEMETRY_TRANSCRIPT_MAX_BYTES) {
      return null;
    }
    descriptor = fs.openSync(transcriptPath, "r");
    let offset = 0;
    let carry = "";
    let telemetry = { turns: 0, toolCalls: 0, usage: emptyWorkerUsage() };
    while (offset < stat.size) {
      const buffer = Buffer.allocUnsafe(Math.min(TELEMETRY_TRANSCRIPT_CHUNK_BYTES, stat.size - offset));
      const read = fs.readSync(descriptor, buffer, 0, buffer.length, offset);
      if (read === 0) {
        break;
      }
      offset += read;
      const text = `${carry}${buffer.subarray(0, read).toString("utf8")}`;
      const lines = text.split("\n");
      carry = lines.pop() ?? "";
      if (Buffer.byteLength(carry) > TELEMETRY_TRANSCRIPT_MAX_LINE_BYTES) {
        return null;
      }
      for (const line of lines) {
        if (!line.trim()) {
          continue;
        }
        telemetry = transcriptTelemetryLine(line, telemetry);
        if (!telemetry) {
          return null;
        }
      }
    }
    if (carry.trim()) {
      telemetry = transcriptTelemetryLine(carry, telemetry);
    }
    return telemetry;
  } catch {
    return null;
  } finally {
    if (descriptor != null) {
      fs.closeSync(descriptor);
    }
  }
}

export function backfillWorkerTranscriptTelemetry(record, transcriptPath) {
  if (!hasZeroWorkerUsage(record)) {
    return record;
  }
  const telemetry = transcriptTelemetry(transcriptPath);
  if (!telemetry) {
    return record;
  }
  return {
    ...record,
    turns: telemetry.turns,
    toolCalls: telemetry.toolCalls,
    toolCallsSource: "harness-task-transcript",
    usage: telemetry.usage,
    usageSource: "harness-task-transcript",
    usageAvailability: "available"
  };
}

function validatedAcceptanceFields(acceptance, source, reason, failureKind) {
  if (!ACCEPTANCE_STATES.has(acceptance)) {
    throw new TypeError("Fusion worker acceptance must be accepted, rejected, or unverified.");
  }
  if (typeof source !== "string" || !/^[a-z][a-z0-9._-]{0,31}$/.test(source)) {
    throw new TypeError("Fusion worker acceptance source is invalid.");
  }
  const safeReason = typeof reason === "string" && reason.trim()
    ? reason
        .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
        .replace(/sk-[A-Za-z0-9_-]{16,}/g, "[redacted]")
        .replace(/(?:ghp_|gho_|ghu_|ghs_|ghr_)[A-Za-z0-9]{20,}/g, "[redacted]")
        .replace(/xai-[A-Za-z0-9]{16,}/g, "[redacted]")
        .replace(/Bearer\s+\S{20,}/gi, "Bearer [redacted]")
        .trim()
        .slice(0, 240)
    : null;
  if (failureKind != null && !SEMANTIC_FAILURE_KINDS.has(failureKind)) {
    throw new TypeError("Fusion worker acceptance failure kind must be one of intent_override, scope_rewrite, wrong_approach, style_mismatch, oversized.");
  }
  if (failureKind != null && acceptance !== "rejected") {
    throw new TypeError("Fusion worker acceptance failure kind applies only to rejected acceptance.");
  }
  return { safeReason, safeFailureKind: failureKind ?? null };
}

export function hasUnverifiedCollectorIdentity(record) {
  const collector = canonicalWorkerAgentType(record.agentType) === "fusion:job-collector" || record.completionContract === "collector";
  const verifiedIdentity = isEngineId(record.peerEngine) && /^[a-f0-9]{32}$/.test(record.peerJobId ?? "") && Boolean(record.peerTransportStatus);
  return collector && !verifiedIdentity;
}

function workerAcceptanceGate(record, taskId, acceptance, acceptFailedTransport, engineLedgerWritten = false) {
  const collector = canonicalWorkerAgentType(record.agentType) === "fusion:job-collector" || record.completionContract === "collector";
  if (collector && !engineLedgerWritten && isEngineId(record.peerEngine) && ENGINES[record.peerEngine].acceptanceLedger && (acceptance === "accepted" || !hasUnverifiedCollectorIdentity(record))) {
    throw new Error(`Fusion collector task ${taskId} acceptance must be recorded through the ${ENGINES[record.peerEngine].displayName} acceptance ledger.`);
  }
  if (hasUnverifiedCollectorIdentity(record)) {
    if (acceptance === "accepted") {
      throw new Error(`Fusion collector task ${taskId} does not contain a verified peer collection identity.`);
    }
    return;
  }
  if (acceptance === "accepted" && record.transportStatus === "failed" && !acceptFailedTransport) {
    throw new Error(`Fusion worker task ${taskId} has transport status failed. Pass --accept-failed-transport to record accepted.`);
  }
}

function acceptanceRecordedAt(now) {
  return now instanceof Date ? now.toISOString() : typeof now === "string" && !Number.isNaN(Date.parse(now)) ? now : new Date().toISOString();
}

function settleWorkerAcceptance(record, { acceptance, source, reason, failureKind }, now) {
  const { pendingVerdict: _pendingVerdict, pendingVerdictError: _pendingVerdictError, ...settled } = record;
  return {
    ...settled,
    acceptance,
    acceptanceSource: source,
    acceptanceReason: reason,
    acceptanceFailureKind: failureKind,
    acceptanceRecordedAt: acceptanceRecordedAt(now),
    awaitingVerdict: false,
    awaitingVerdictArmedAt: null
  };
}

function workerAcceptanceResult(record, queued) {
  const result = { record, queued };
  for (const key of Object.keys(record)) {
    if (!Object.hasOwn(result, key)) {
      Object.defineProperty(result, key, { enumerable: false, get: () => record[key] });
    }
  }
  return result;
}

export function applyQueuedVerdict(record, now) {
  if (!record?.pendingVerdict || !WORKER_TERMINAL_STATUSES.has(record.transportStatus)) {
    return record;
  }
  const { acceptance, source, reason, failureKind, acceptFailedTransport = false } = record.pendingVerdict;
  if (acceptance === "accepted" && record.transportStatus !== "done") {
    const { pendingVerdict: _pendingVerdict, ...unsettled } = record;
    return {
      ...unsettled,
      awaitingVerdict: true,
      awaitingVerdictArmedAt: acceptanceRecordedAt(now),
      pendingVerdictError: `Queued accepted verdict was not applied because transport status is ${record.transportStatus}.`
    };
  }
  try {
    const { safeReason, safeFailureKind } = validatedAcceptanceFields(acceptance, source, reason, failureKind);
    workerAcceptanceGate(record, record.taskId, acceptance, acceptFailedTransport);
    return settleWorkerAcceptance(record, { acceptance, source, reason: safeReason, failureKind: safeFailureKind }, now);
  } catch (error) {
    return {
      ...record,
      pendingVerdictError: error instanceof Error ? error.message : String(error)
    };
  }
}

export function isPendingSettlement(record) {
  return record.completionContract !== "collector" && WORKER_TERMINAL_STATUSES.has(record.transportStatus) && Boolean(record.collectedAt) && record.awaitingVerdict === true;
}

export function isSettledWorker(record) {
  return record.acceptanceRecordedAt != null && record.awaitingVerdict !== true;
}

function updateWorkerAcceptance({ taskId, acceptance, env, source, safeReason, safeFailureKind, validateRecord, expectedRecord, acceptFailedTransport = false, queueIfNonTerminal = false, engineAcceptanceDelivery = null }) {
  let queued = false;
  const updated = updateWorkerRecord(taskId, env, (record) => {
    if (!record) {
      throw new Error(`Fusion worker task ${taskId} was not found.`);
    }
    if (expectedRecord && !isDeepStrictEqual(record, expectedRecord)) {
      throw new Error(`Fusion worker task ${taskId} changed before settlement.`);
    }
    if (!WORKER_TERMINAL_STATUSES.has(record.transportStatus)) {
      if (!queueIfNonTerminal) {
        throw new Error(`Fusion worker task ${taskId} is not terminal.`);
      }
      queued = true;
      const { pendingVerdictError: _pendingVerdictError, ...queuedRecord } = record;
      return {
        ...queuedRecord,
        pendingVerdict: {
          acceptance,
          source,
          reason: safeReason,
          failureKind: safeFailureKind,
          queuedAt: new Date().toISOString(),
          ...(acceptFailedTransport ? { acceptFailedTransport: true } : {})
        }
      };
    }
    validateRecord(record);
    const settled = settleWorkerAcceptance(record, { acceptance, source, reason: safeReason, failureKind: safeFailureKind });
    return { ...settled, ...(engineAcceptanceDelivery ? { engineAcceptanceDelivery: engineAcceptanceDelivery(settled) } : {}) };
  });
  return { record: updated, queued };
}

export function validateWorkerAcceptance({ record, taskId, acceptance, source = "main-loop", reason = null, failureKind = null, acceptFailedTransport = false, engineLedgerWritten = false }) {
  const { safeReason, safeFailureKind } = validatedAcceptanceFields(acceptance, source, reason, failureKind);
  if (!record) {
    throw new Error(`Fusion worker task ${taskId} was not found.`);
  }
  workerAcceptanceGate(record, taskId, acceptance, acceptFailedTransport, engineLedgerWritten);
  return { safeReason, safeFailureKind };
}

export function recordWorkerAcceptance({ taskId, acceptance, env = process.env, source = "main-loop", reason = null, failureKind = null, acceptFailedTransport = false, engineLedgerWritten = false, engineAcceptanceDelivery = null, expectedRecord = null }) {
  const { safeReason, safeFailureKind } = validatedAcceptanceFields(acceptance, source, reason, failureKind);
  const result = updateWorkerAcceptance({
    taskId,
    acceptance,
    env,
    source,
    safeReason,
    safeFailureKind,
    expectedRecord,
    acceptFailedTransport,
    queueIfNonTerminal: true,
    engineAcceptanceDelivery,
    validateRecord(record) {
      workerAcceptanceGate(record, taskId, acceptance, acceptFailedTransport, engineLedgerWritten);
    }
  });
  return workerAcceptanceResult(result.record, result.queued);
}
