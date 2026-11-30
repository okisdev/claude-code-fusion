import fs from "node:fs";
import path from "node:path";
import { createJobState } from "./job-state.mjs";
import { withRecordLock } from "./record-lock.mjs";

export const OPENCODE_SESSION_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

const SWEEP_MARKER = ".opencode-run-sweep.json";
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const ROLLOUT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const TERMINAL_STATUSES = new Set(["done", "error", "cancelled"]);
const ROLLOUT_THREAD_ID_PATTERN = /-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:_[a-f0-9-]+)?\.jsonl(?:\.zst)?$/i;

const state = createJobState({
  engine: "opencode",
  engineName: "OpenCode",
  pidField: "opencodePid",
  dataDirEnv: "OPENCODE_COMPANION_DATA",
  lockTimeoutEnv: "OPENCODE_COMPANION_LOCK_TIMEOUT_MS",
  dataDirName: "opencode-claude-code-fusion",
  sweepMarker: SWEEP_MARKER,
  recordFields: (fields) => ({
    codexVersion: fields.codexVersion ?? null,
    codexBuildPath: fields.codexBuildPath ?? null,
    codexHome: fields.codexHome ?? null,
    sandbox: fields.sandbox ?? null,
    resolvedEffort: fields.resolvedEffort ?? null
  }),
  requiredRecordFields: ["codexVersion", "codexBuildPath", "resolvedEffort"],
  cancelledRecordFields: (existing, outcome) => ({ resolvedEffort: outcome.resolvedEffort ?? existing.resolvedEffort })
});

function realDirectory(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory();
}

function validThreadId(value) {
  return typeof value === "string" && OPENCODE_SESSION_ID_PATTERN.test(value) ? value.toLowerCase() : null;
}

function resumable(record) {
  return TERMINAL_STATUSES.has(record.status) && record.jobClass === "task" && record.failureKind !== "policy" && validThreadId(record.sessionId) !== null;
}

function protectedThreadIds(records, cutoff, now) {
  const ids = new Set();
  for (const record of records) {
    const active = record.status === "running" || record.status === "queued";
    const finished = Date.parse(record.finishedAt);
    const recent = TERMINAL_STATUSES.has(record.status) && finished >= cutoff && finished <= now;
    if (!active && !recent && !resumable(record)) continue;
    for (const value of [record.sessionId, record.request?.resumeSessionId]) {
      const id = validThreadId(value);
      if (id) ids.add(id);
    }
  }
  return ids;
}

function pruneRolloutDirectory(sessions, protectedIds, cutoff) {
  for (const year of fs.readdirSync(sessions, { withFileTypes: true })) {
    if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) continue;
    const yearDir = path.join(sessions, year.name);
    if (!realDirectory(yearDir)) continue;
    for (const month of fs.readdirSync(yearDir, { withFileTypes: true })) {
      if (!month.isDirectory() || !/^(?:0[1-9]|1[0-2])$/.test(month.name)) continue;
      const monthDir = path.join(yearDir, month.name);
      if (!realDirectory(monthDir)) continue;
      for (const day of fs.readdirSync(monthDir, { withFileTypes: true })) {
        if (!day.isDirectory() || !/^(?:0[1-9]|[12]\d|3[01])$/.test(day.name)) continue;
        const dayDir = path.join(monthDir, day.name);
        if (!realDirectory(dayDir)) continue;
        for (const entry of fs.readdirSync(dayDir, { withFileTypes: true })) {
          if (!entry.isFile() || !/^rollout-.+\.jsonl(?:\.zst)?$/.test(entry.name)) continue;
          const id = ROLLOUT_THREAD_ID_PATTERN.exec(entry.name)?.[1]?.toLowerCase();
          if (protectedIds.has(id)) continue;
          const file = path.join(dayDir, entry.name);
          const stats = fs.lstatSync(file, { throwIfNoEntry: false });
          if (stats?.isFile() && stats.mtimeMs < cutoff) fs.rmSync(file, { force: true });
        }
      }
    }
  }
}

function pruneCodexHome(dataDir, now) {
  const homeDir = path.join(dataDir, "codex-home");
  if (!realDirectory(homeDir)) return;
  const sessions = path.join(homeDir, "sessions");
  const marker = path.join(dataDir, SWEEP_MARKER);
  withRecordLock(marker, () => {
    const markerStats = fs.lstatSync(marker, { throwIfNoEntry: false });
    if (markerStats && !markerStats.isFile()) return;
    const last = markerStats ? state.readJobRecordFile(marker)?.sweptAt : null;
    if (Number.isFinite(last) && now - last < SWEEP_INTERVAL_MS) return;
    state.writePrivateStateFile(marker, `${JSON.stringify({ sweptAt: now })}\n`);
    const records = state.listAllJobRecords(dataDir).map(({ record }) => record);
    const cutoff = now - ROLLOUT_RETENTION_MS;
    if (realDirectory(sessions)) pruneRolloutDirectory(sessions, protectedThreadIds(records, cutoff, now), cutoff);
  });
}

export function sweepOpencodeRuns(dataDir, now = Date.now()) {
  if (!realDirectory(dataDir)) return;
  try { pruneCodexHome(dataDir, now); } catch {}
  state.pruneJobRecords(dataDir, now);
}
export default state;
