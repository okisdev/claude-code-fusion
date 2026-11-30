import fs from "node:fs";
import path from "node:path";
import { createJobState } from "./job-state.mjs";
import { withRecordLock } from "./record-lock.mjs";

export const AGY_SESSION_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

const SWEEP_MARKER = ".agy-run-sweep.json";
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const GEMINI_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const jobState = createJobState({
  engine: "agy",
  engineName: "Antigravity",
  pidField: "agyPid",
  dataDirEnv: "AGY_COMPANION_DATA",
  lockTimeoutEnv: "AGY_COMPANION_LOCK_TIMEOUT_MS",
  dataDirName: "agy-claude-code-fusion",
  sweepMarker: SWEEP_MARKER,
  recordFields: (fields) => ({
    billingPool: "subscription",
    resolvedEffort: fields.resolvedEffort ?? null,
    stopReason: fields.stopReason ?? null,
    agentVersion: fields.agentVersion ?? null,
    permissionsAllowed: fields.permissionsAllowed ?? 0,
    permissionsRejected: fields.permissionsRejected ?? 0,
    toolCalls: fields.toolCalls ?? 0
  }),
  requiredRecordFields: ["stopReason", "permissionsAllowed", "permissionsRejected"],
  migrate(record) {
    if (record?.engine !== "agy" || !Object.hasOwn(record, "configDir")) return record;
    const { configDir, ...job } = record;
    return job;
  },
  cancelledRecordFields: (existing, success, terminalAttribution) => ({
    resolvedEffort: terminalAttribution.resolvedEffort ?? success.resolvedEffort ?? existing.resolvedEffort ?? null,
    stopReason: success.stopReason ?? existing.stopReason ?? null,
    permissionsAllowed: success.permissionsAllowed ?? existing.permissionsAllowed ?? 0,
    permissionsRejected: success.permissionsRejected ?? existing.permissionsRejected ?? 0
  })
});

export function runConfigDir(dataDir, jobId) {
  return path.join(dataDir, "runs", jobId, "config");
}

function newestFileMtime(directory) {
  let newest = -Infinity;
  for (const name of fs.readdirSync(directory)) {
    const entry = path.join(directory, name);
    const stats = fs.lstatSync(entry, { throwIfNoEntry: false });
    if (stats?.isFile()) newest = Math.max(newest, stats.mtimeMs);
    if (stats?.isDirectory()) newest = Math.max(newest, newestFileMtime(entry));
  }
  return newest;
}

function pruneGeminiSessions(dataDir, now) {
  const geminiDir = path.join(dataDir, "gemini");
  const agyDir = path.join(geminiDir, "agy");
  if (![dataDir, geminiDir, agyDir].every((dir) => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())) return;
  const marker = path.join(dataDir, SWEEP_MARKER);
  withRecordLock(marker, () => {
    const markerStats = fs.lstatSync(marker, { throwIfNoEntry: false });
    if (markerStats && !markerStats.isFile()) return;
    const last = markerStats ? jobState.readJobRecordFile(marker)?.sweptAt : null;
    if (Number.isFinite(last) && now - last < SWEEP_INTERVAL_MS) return;

    const cutoff = now - GEMINI_RETENTION_MS;
    const sessionIds = new Set();
    for (const { record } of jobState.listAllJobRecords(dataDir)) {
      const finished = Date.parse(record.finishedAt);
      const active = record.status === "running" || record.status === "queued";
      if ((active || (finished >= cutoff && finished <= now)) && typeof record.sessionId === "string" && record.sessionId) sessionIds.add(record.sessionId);
      const resumeSessionId = record.request?.resumeSessionId;
      if (active && typeof resumeSessionId === "string" && resumeSessionId) sessionIds.add(resumeSessionId);
    }
    const protectedIds = [...sessionIds];
    for (const name of ["conversations", "brain"]) {
      const directory = path.join(agyDir, name);
      if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const entry of fs.readdirSync(directory)) {
        if (protectedIds.some((sessionId) => entry.includes(sessionId))) continue;
        const target = path.join(directory, entry);
        const stats = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!stats || stats.isSymbolicLink()) continue;
        const newest = stats.isDirectory() ? newestFileMtime(target) : -Infinity;
        if ((newest === -Infinity ? stats.mtimeMs : newest) < cutoff) {
          fs.rmSync(target, { recursive: stats.isDirectory(), force: true });
        }
      }
    }
    jobState.writePrivateStateFile(marker, `${JSON.stringify({ sweptAt: now })}\n`);
  });
}

export function sweepAgyRuns(dataDir, now = Date.now()) {
  try { pruneGeminiSessions(dataDir, now); } catch {}
  jobState.pruneJobRecords(dataDir, now);
}

export default jobState;
