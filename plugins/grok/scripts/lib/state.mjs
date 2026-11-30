import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createJobState } from "./job-state.mjs";
import { withRecordLock } from "./record-lock.mjs";

function canonicalPath(file) {
  try {
    return fs.realpathSync.native(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return canonicalPath(path.resolve(path.dirname(file), fs.readlinkSync(file)));
    }
    return path.join(canonicalPath(path.dirname(file)), path.basename(file));
  }
}

export function profileHome(dataDir, profileKey) {
  return typeof profileKey === "string" && /^[a-f0-9]{16}$/.test(profileKey)
    ? path.join(dataDir, "homes", profileKey) : null;
}

export function grokPaths(env = process.env) {
  const userHome = canonicalPath(path.resolve(env.GROK_HOME?.trim() || path.join(env.HOME?.trim() || os.homedir(), ".grok")));
  const auth = canonicalPath(path.resolve(env.GROK_AUTH_PATH?.trim() || path.join(userHome, "auth.json")));
  const profileKey = createHash("sha256").update(JSON.stringify([userHome, auth])).digest("hex").slice(0, 16);
  return { userHome, auth, profileKey, home: profileHome(resolveDataDir(env), profileKey) };
}

const LEASE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MONITOR_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const STATE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const UNIFIED_LOG_MAX_BYTES = 32 * 1024 * 1024;
const UNIFIED_LOG_TAIL_BYTES = 8 * 1024 * 1024;
const TERMINAL_STATUSES = new Set(["done", "error", "cancelled"]);
const JOB_STATUSES = new Set([...TERMINAL_STATUSES, "running", "queued"]);
const GROK_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const jobState = createJobState({
  engine: "grok",
  engineName: "Grok",
  pidField: "grokPid",
  dataDirEnv: "GROK_COMPANION_DATA",
  lockTimeoutEnv: "GROK_COMPANION_LOCK_TIMEOUT_MS",
  dataDirName: "grok-claude-code-fusion",
  sweepMarker: ".grok-state-sweep.json",
  recordFields: (fields) => ({
    profileKey: fields.profileKey ?? grokPaths().profileKey,
    resolvedEffort: null,
    modelUsage: null,
    modelUsageIsIncomplete: null
  }),
  requiredRecordFields: [],
  cancelledRecordFields: (existing, success, terminalAttribution) => ({
    resolvedModel: terminalAttribution.resolvedModel ?? success.resolvedModel ?? existing.resolvedModel ?? existing.request?.model ?? null,
    resolvedEffort: terminalAttribution.resolvedEffort ?? success.resolvedEffort ?? existing.resolvedEffort ?? existing.request?.effort ?? null,
    numTurns: success.numTurns ?? existing.numTurns ?? null,
    totalCostUsd: success.totalCostUsd ?? existing.totalCostUsd ?? null,
    totalCostUsdTicks: success.totalCostUsdTicks ?? existing.totalCostUsdTicks ?? null,
    costIsPartial: success.costIsPartial ?? existing.costIsPartial ?? null,
    modelUsage: success.modelUsage ?? existing.modelUsage ?? null,
    modelUsageIsIncomplete: success.modelUsageIsIncomplete ?? existing.modelUsageIsIncomplete ?? null
  }),
  migrate: migrateJobRecord,
  validateRecord: validJobRecord,
  normalizeRecord: withStructuredStatuses,
  maintainTerminalRecord: (file) => maintainGrokState(path.resolve(path.dirname(file), "../../.."))
});

export const {
  SESSION_ID_ENV,
  DEFAULT_LOCK_TIMEOUT_MS,
  resolveLockTimeoutMs,
  resolveDataDir,
  workspaceSlug,
  workspaceStateDir,
  jobsDir,
  briefsDir,
  jobFilePath,
  jobLogPath,
  briefPath,
  resumeSessionLeasePath,
  generateJobId,
  nowIso,
  createJobRecord,
  writePrivateStateFile,
  hardenPrivateStateFile,
  createJobRecordFile,
  writeJobRecordFile,
  markManagedDeliveryCollectedFile,
  markDeliveryCollectedFile,
  readJobRecordFile,
  claimResumeSessionLease,
  updateJobRecordFile,
  launchRunningJobProcess,
  updateJobRecordFileWithCurrent,
  finishSuccessfulJobRecordFile,
  listJobRecords,
  listAllJobRecords,
  findJobRecordById,
  writeBrief,
  writePrivateDataFile,
  appendJobLog,
  readLogTail
} = jobState;

export function quotaCooldownPath(dataDir) {
  return path.join(dataDir, "quota-cooldown.json");
}

export function readQuotaCooldown(dataDir) {
  const file = quotaCooldownPath(dataDir);
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && Number.isFinite(Date.parse(value.setAt)) &&
      Number.isFinite(Date.parse(value.expiresAt)) &&
      typeof value.jobId === "string" && typeof value.message === "string"
      ? value : null;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

export function writeQuotaCooldown(dataDir, value) {
  writePrivateStateFile(quotaCooldownPath(dataDir), `${JSON.stringify(value, null, 2)}\n`);
}

export function clearQuotaCooldown(dataDir) {
  try {
    fs.unlinkSync(quotaCooldownPath(dataDir));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function withStructuredStatuses(record) {
  const transportStatus = record.status;
  const semanticStatus = record.semanticStatus;
  const deliveryStatus = record.deliveryCollectedAt ? "collected"
    : record.delivery === "foreground" && TERMINAL_STATUSES.has(record.status) ? "delivered" : "pending";
  const resultPayload = record.resultPayload && typeof record.resultPayload === "object" && !Array.isArray(record.resultPayload)
    ? {
        ...record.resultPayload,
        transportStatus,
        semanticStatus,
        delivery: record.delivery,
        deliveryStatus
      }
    : record.resultPayload;
  return {
    ...record,
    resultPayload,
    transportStatus,
    semanticStatus,
    deliveryStatus
  };
}

const JOB_RECORD_FIELDS = ["jobClass", "delivery", "semanticStatus", "request", "pidIdentity",
  "grokPidIdentity", "grokVersion", "deliveryStatus", "transportStatus", "resultPayload", "cleanupRequired"];

function validJobRecord(record) {
  return Boolean(record && typeof record === "object" && !Array.isArray(record)
    && record.schemaVersion === 1 && record.engine === "grok"
    && typeof record.id === "string" && JOB_STATUSES.has(record.status)
    && JOB_RECORD_FIELDS.every((field) => Object.hasOwn(record, field)));
}

export function migrateJobRecord(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)
      || raw.engine != null && raw.engine !== "grok"
      || raw.schemaVersion != null && raw.schemaVersion !== 1 || !JOB_STATUSES.has(raw.status)) return raw;
  if (raw.schemaVersion === 1 && raw.engine === "grok"
      && JOB_RECORD_FIELDS.every((field) => Object.hasOwn(raw, field))) return raw;
  if (typeof raw.id !== "string" || !raw.id || typeof raw.mode !== "string"
      || typeof raw.cwd !== "string" || typeof raw.createdAt !== "string"
      || typeof raw.background !== "boolean" || !Object.hasOwn(raw, "request")) return raw;
  return withStructuredStatuses({
    ...raw,
    schemaVersion: 1,
    engine: "grok",
    companionVersion: raw.companionVersion ?? null,
    grokVersion: typeof raw.grokVersion === "string" && raw.grokVersion.trim() ? raw.grokVersion.trim() : null,
    jobClass: raw.jobClass ?? "unknown",
    delivery: raw.delivery ?? (raw.background ? "manual" : "foreground"),
    deliveryCollectedAt: raw.deliveryCollectedAt ?? null,
    claudeSessionId: raw.claudeSessionId ?? null,
    finishedAt: raw.finishedAt ?? null,
    exitCode: raw.exitCode ?? null,
    sessionId: raw.sessionId ?? null,
    resultText: raw.resultText ?? null,
    resolvedModel: raw.resolvedModel ?? null,
    resolvedEffort: raw.resolvedEffort ?? null,
    role: raw.role ?? null,
    usage: raw.usage ?? null,
    modelUsage: raw.modelUsage ?? null,
    usageIsIncomplete: raw.usageIsIncomplete ?? null,
    modelUsageIsIncomplete: raw.modelUsageIsIncomplete ?? null,
    errorMessage: raw.errorMessage ?? null,
    errorTail: raw.errorTail ?? null,
    failureKind: raw.failureKind ?? null,
    semanticStatus: raw.semanticStatus ?? "unverified",
    semanticFailureKind: raw.semanticFailureKind ?? null,
    semanticFailureMessage: raw.semanticFailureMessage ?? null,
    pidIdentity: raw.pidIdentity ?? null,
    grokPidIdentity: raw.grokPidIdentity ?? null,
    cleanupRequired: raw.cleanupRequired ?? false,
    resultPayload: raw.resultPayload ?? null,
    cancelRequestedAt: raw.cancelRequestedAt ?? null
  });
}

export function ensurePrivateDataDir(dataDir) {
  jobState.ensurePrivateDataDir(dataDir);
  maintainGrokState(dataDir);
  return dataDir;
}

function maintainGrokState(dataDir) {
  try {
    sweepGrokState(dataDir);
  } catch {}
}

function regularFileOlderThan(file, ageMs, now) {
  const stats = fs.lstatSync(file, { throwIfNoEntry: false });
  return Boolean(stats?.isFile() && now - stats.mtimeMs >= ageMs);
}

function realDirectory(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory();
}

function newestFileMtime(directory) {
  let newest = -Infinity;
  for (const name of fs.readdirSync(directory)) {
    const entry = path.join(directory, name);
    const stats = fs.lstatSync(entry, { throwIfNoEntry: false });
    if (!stats || stats.isSymbolicLink()) continue;
    if (stats.isFile()) newest = Math.max(newest, stats.mtimeMs);
    else if (stats.isDirectory()) newest = Math.max(newest, newestFileMtime(entry));
  }
  return newest;
}

function sessionId(value) {
  return typeof value === "string" && GROK_SESSION_ID_PATTERN.test(value.trim()) ? value.trim().toLowerCase() : null;
}

function memoryKey(record, id) {
  return [record.cwd, record.profileKey, id].join("\0");
}

function memoryModesBySession(records) {
  const modes = new Map();
  for (const record of records) {
    const id = sessionId(record.sessionId);
    if (!TERMINAL_STATUSES.has(record.status) || record.jobClass !== "task" || typeof record.profileKey !== "string" || !id) continue;
    const key = memoryKey(record, id);
    const values = modes.get(key) ?? new Set();
    values.add(record.request?.memory === true);
    modes.set(key, values);
  }
  return modes;
}

function resumableRecord(record, memoryModes) {
  const id = sessionId(record.sessionId);
  return TERMINAL_STATUSES.has(record.status) && record.jobClass === "task" && typeof record.profileKey === "string" && id !== null &&
    ["consult", "write"].includes(record.mode) && record.request?.sandboxProfile === "strict" && memoryModes.get(memoryKey(record, id))?.size === 1;
}

function protectedSessions(records, cutoff, now) {
  const memoryModes = memoryModesBySession(records);
  const ids = new Set();
  for (const record of records) {
    if (typeof record.profileKey !== "string") continue;
    const active = record.status === "running" || record.status === "queued";
    const finished = Date.parse(record.finishedAt);
    const recent = TERMINAL_STATUSES.has(record.status) && finished >= cutoff && finished <= now;
    if (!active && !recent && !resumableRecord(record, memoryModes)) continue;
    for (const value of [record.sessionId, record.request?.resumeSessionId]) {
      const id = sessionId(value);
      if (id) ids.add(`${record.profileKey}\0${id}`);
    }
  }
  return ids;
}

function sessionWorkspace(directory, name) {
  try {
    if (path.isAbsolute(decodeURIComponent(name))) return true;
  } catch {}
  return fs.lstatSync(path.join(directory, ".cwd"), { throwIfNoEntry: false })?.isFile();
}

function pruneSessions(directory, profileKey, protectedIds, cutoff, allowWorkspaces) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const target = path.join(directory, entry.name);
    const stats = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stats?.isDirectory()) continue;
    const id = sessionId(entry.name);
    if (!id) {
      if (allowWorkspaces && sessionWorkspace(target, entry.name)) pruneSessions(target, profileKey, protectedIds, cutoff, false);
      continue;
    }
    if (protectedIds.has(`${profileKey}\0${id}`)) continue;
    const newest = newestFileMtime(target);
    if ((newest === -Infinity ? stats.mtimeMs : newest) < cutoff) fs.rmSync(target, { recursive: true, force: true });
  }
}

function fsyncDirectory(directory) {
  let descriptor;
  try {
    descriptor = fs.openSync(directory, "r");
    fs.fsyncSync(descriptor);
  } catch {
    return;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function truncateUnifiedLog(home) {
  const logs = path.join(home, "logs");
  if (!realDirectory(logs)) return;
  const file = path.join(logs, "unified.jsonl");
  const stats = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stats?.isFile() || stats.nlink !== 1 || stats.size <= UNIFIED_LOG_MAX_BYTES) return;
  const temp = path.join(logs, `unified.jsonl.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let descriptor;
  let tempDescriptor;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile() || opened.dev !== stats.dev || opened.ino !== stats.ino || opened.nlink !== 1 || opened.size <= UNIFIED_LOG_MAX_BYTES) return;
    const tail = Buffer.alloc(UNIFIED_LOG_TAIL_BYTES);
    let read = 0;
    while (read < tail.length) {
      const count = fs.readSync(descriptor, tail, read, tail.length - read, opened.size - tail.length + read);
      if (count <= 0) break;
      read += count;
    }
    if (read !== tail.length || fs.fstatSync(descriptor).size !== opened.size) return;
    tempDescriptor = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    let written = 0;
    while (written < tail.length) {
      const count = fs.writeSync(tempDescriptor, tail, written, tail.length - written, written);
      if (count <= 0) throw new Error(`Could not truncate ${file}.`);
      written += count;
    }
    fs.chmodSync(temp, 0o600);
    fs.fsyncSync(tempDescriptor);
    fs.closeSync(tempDescriptor);
    tempDescriptor = undefined;
    if (fs.fstatSync(descriptor).size !== opened.size) return;
    fs.renameSync(temp, file);
    fsyncDirectory(logs);
  } finally {
    if (tempDescriptor !== undefined) {
      try {
        fs.closeSync(tempDescriptor);
      } catch {}
    }
    if (descriptor !== undefined) fs.closeSync(descriptor);
    try {
      fs.rmSync(temp, { force: true });
    } catch {}
  }
}

function pruneGrokHomes(dataDir, records, now) {
  const homes = path.join(dataDir, "homes");
  if (!realDirectory(homes)) return;
  const cutoff = now - SESSION_RETENTION_MS;
  const protectedIds = protectedSessions(records, cutoff, now);
  const activeProfiles = new Set();
  for (const record of records) {
    if ((record.status === "running" || record.status === "queued") && typeof record.profileKey === "string") activeProfiles.add(record.profileKey);
  }
  for (const entry of fs.readdirSync(homes, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const home = profileHome(dataDir, entry.name);
    if (!home || !realDirectory(home)) continue;
    const sessions = path.join(home, "sessions");
    try { if (realDirectory(sessions)) pruneSessions(sessions, entry.name, protectedIds, cutoff, true); } catch {}
    if (!activeProfiles.has(entry.name)) {
      try { truncateUnifiedLog(home); } catch {}
    }
  }
}

function sweepGrokState(dataDir, now = Date.now()) {
  if (!realDirectory(dataDir)) return false;
  const stamp = path.join(dataDir, ".grok-state-sweep.json");
  return withRecordLock(stamp, () => {
    const stampStats = fs.lstatSync(stamp, { throwIfNoEntry: false });
    if (stampStats && !stampStats.isFile()) return false;
    const last = stampStats ? readJobRecordFile(stamp)?.sweptAt : null;
    if (Number.isFinite(last) && now - last < STATE_SWEEP_INTERVAL_MS) return false;
    const stateRoot = path.join(dataDir, "state");
    if (fs.lstatSync(stateRoot, { throwIfNoEntry: false })?.isDirectory()) {
      for (const workspace of fs.readdirSync(stateRoot, { withFileTypes: true })) {
        if (!workspace.isDirectory()) continue;
        const workspaceDir = path.join(stateRoot, workspace.name);
        const leasesDir = path.join(workspaceDir, "session-leases");
        if (fs.lstatSync(leasesDir, { throwIfNoEntry: false })?.isDirectory()) {
          for (const entry of fs.readdirSync(leasesDir, { withFileTypes: true })) {
            if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
            const file = path.join(leasesDir, entry.name);
            if (!regularFileOlderThan(file, LEASE_RETENTION_MS, now)) continue;
            withRecordLock(file, () => {
              if (!regularFileOlderThan(file, LEASE_RETENTION_MS, now)) return;
              const lease = readJobRecordFile(file);
              if (lease?.version !== 1 || typeof lease.sessionId !== "string" || typeof lease.ownerJobId !== "string" || typeof lease.claimedAt !== "string") return;
              if (`${createHash("sha256").update(lease.sessionId).digest("hex")}.json` !== entry.name) return;
              if (!/^[A-Za-z0-9_-]+$/.test(lease.ownerJobId)) return;
              const ownerFile = path.join(workspaceDir, "jobs", `${lease.ownerJobId}.json`);
              const owner = readJobRecordFile(ownerFile);
              if (owner?.id === lease.ownerJobId && jobState.resumeOwnerMayStillRun(owner, now)) return;
              if (!owner && jobState.resumeOwnerMayStillRun({ pid: lease.ownerPid, pidIdentity: lease.ownerPidIdentity }, now)) return;
              fs.unlinkSync(file);
            });
          }
        }
        for (const entry of fs.readdirSync(workspaceDir, { withFileTypes: true })) {
          if (!entry.isFile() || !/^jobs-monitor-announced(?:\..*)?\.json$/.test(entry.name)) continue;
          const file = path.join(workspaceDir, entry.name);
          if (regularFileOlderThan(file, MONITOR_RETENTION_MS, now)) fs.unlinkSync(file);
        }
      }
    }
    try { pruneGrokHomes(dataDir, jobState.listAllJobRecords(dataDir).map(({ record }) => record), now); } catch {}
    try { jobState.pruneJobRecords(dataDir, now); } catch {}
    writePrivateStateFile(stamp, `${JSON.stringify({ sweptAt: now })}\n`);
    return true;
  });
}
