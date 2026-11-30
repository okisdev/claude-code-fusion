import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildAgyChildEnv, compareAgyVersion, probeAgyVersion, resolveAgyBin } from "./agy-exec.mjs";
import { browserBlockerDir, prepareGeminiDirectory } from "./agy-home.mjs";
import { getProcessIdentity, processIdentityMatches } from "./process-identity.mjs";
import { withRecordLock } from "./record-lock.mjs";
import { ensurePrivateDataDir, writePrivateStateFile } from "./state.mjs";
import { spawnSyncGroup } from "./sync-process-group.mjs";

const worker = fileURLToPath(import.meta.url);
const windows = new Map([["gemini-5h", 300], ["gemini-weekly", 10080]]);
const cacheMs = 60_000;

function readObservation(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, "quota.json"), "utf8"));
  } catch {
    return null;
  }
}

function quotaReport(observation, refreshing = false) {
  const { observedAt, buckets } = observation ?? {};
  const observed = Date.parse(observedAt);
  const pools = [];
  for (const [pool, windowMinutes] of windows) {
    const bucket = buckets?.[pool];
    const remaining = bucket?.remaining;
    const reset = Date.parse(bucket?.reset);
    if (!Number.isFinite(observed) || !Number.isFinite(remaining) || remaining < 0 || remaining > 1 || !(reset > Date.now())) continue;
    const usedPercent = (1 - remaining) * 100;
    const elapsed = 1 - (reset - observed) / (windowMinutes * 60_000);
    pools.push({ pool, costClass: "included", usedPercent, windowMinutes, resetsAt: new Date(reset).toISOString(),
      pacing: elapsed > 0 && elapsed < 1 ? usedPercent / (100 * elapsed) : null });
  }
  return { engine: "agy", available: pools.length > 0, observedAt: Number.isFinite(observed) ? new Date(observed).toISOString() : new Date().toISOString(),
    pools, note: pools.length ? null : refreshing ? "Refreshing Antigravity quota." : "Gemini quota windows are unavailable.",
    ...(refreshing ? { refreshing: true } : {}) };
}

function fetchBuckets(dataDir, bin) {
  const { buildPath, version } = probeAgyVersion(bin);
  if (compareAgyVersion(version, "1.5.20") < 0) return {};
  const { geminiDir } = prepareGeminiDirectory({ dataDir });
  const env = buildAgyChildEnv();
  env.PATH = [browserBlockerDir(geminiDir), env.PATH].filter(Boolean).join(path.delimiter);
  const result = spawnSyncGroup(buildPath, ["--print", "/quota", "--output-format", "json", "--print-timeout", "15s", "--sandbox",
    "--gemini_dir", geminiDir, "--app_data_dir", "agy", "--log-file", "/dev/null"], {
    cwd: dataDir, env, stdio: ["ignore", "pipe", "ignore"], timeout: 20_000, maxBuffer: 64 * 1024
  });
  if (result.status !== 0 || result.error) return {};
  const report = JSON.parse(result.stdout);
  if (report?.status !== "SUCCESS" || report.command?.name !== "usage" || report.num_turns !== 0) return {};
  const group = report.command.data?.groups?.find((entry) => entry?.name?.toLowerCase() === "gemini models");
  const buckets = {};
  for (const bucket of group?.buckets ?? []) {
    if (!windows.has(bucket?.id) || !Number.isFinite(bucket.remaining_fraction) || bucket.remaining_fraction < 0 || bucket.remaining_fraction > 1) continue;
    const reset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
    if (Number.isFinite(reset)) buckets[bucket.id] = { remaining: bucket.remaining_fraction, reset: new Date(reset).toISOString() };
  }
  return buckets;
}

function readLease(lease) {
  try {
    return JSON.parse(fs.readFileSync(lease, "utf8"));
  } catch {
    return null;
  }
}

function isFresh(observation) {
  const age = Date.now() - Date.parse(observation?.observedAt);
  return age >= 0 && age < cacheMs;
}

function refresh(dataDir, bin, owner) {
  const lease = path.join(dataDir, "quota.refreshing");
  const ownsLease = () => {
    const record = readLease(lease);
    return record?.owner === owner && record?.pid === process.pid;
  };
  if (!withRecordLock(lease, ownsLease)) return;
  let buckets = {};
  try { buckets = fetchBuckets(dataDir, bin); } catch {}
  withRecordLock(lease, () => {
    if (!ownsLease()) return;
    try {
      writePrivateStateFile(path.join(dataDir, "quota.json"), JSON.stringify({ observedAt: new Date().toISOString(), buckets }));
    } finally {
      fs.rmSync(lease, { force: true });
    }
  });
}

export async function readAgyQuota({ env, dataDir }) {
  if (!env.AGY_BIN && !fs.existsSync(path.join(dataDir, "gemini")) && !fs.existsSync(path.join(env.HOME || os.homedir(), ".gemini"))) return null;
  const cached = readObservation(dataDir);
  if (isFresh(cached)) return quotaReport(cached);
  const age = Date.now() - Date.parse(cached?.observedAt);
  const previous = age >= 0 && age < 5 * 60_000 ? cached : null;
  ensurePrivateDataDir(dataDir);
  const lease = path.join(dataDir, "quota.refreshing");
  const owner = randomUUID();
  const { observation, child } = withRecordLock(lease, () => {
    const observation = readObservation(dataDir);
    if (isFresh(observation)) return { observation };
    const stat = fs.lstatSync(lease, { throwIfNoEntry: false });
    if (stat) {
      const record = readLease(lease);
      const active = record?.pidIdentity
        ? processIdentityMatches(record.pid, record.pidIdentity)
        : Date.now() - stat.mtimeMs < 90_000;
      if (active) return {};
    }
    const child = spawn(process.execPath, [worker, dataDir, resolveAgyBin(env), owner], { env: buildAgyChildEnv({ env }), detached: true, stdio: "ignore" });
    child.unref();
    if (child.pid) {
      writePrivateStateFile(lease, JSON.stringify({ owner, pid: child.pid, pidIdentity: getProcessIdentity(child.pid) }));
    }
    return { child };
  });
  if (observation) return quotaReport(observation);
  if (!child) return quotaReport(previous, true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(quotaReport(previous, true)), previous ? 0 : 550);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(quotaReport(readObservation(dataDir)));
    });
    child.once("error", () => {
      clearTimeout(timer);
      resolve(quotaReport(null));
    });
  });
}

if (process.argv[1] === worker) refresh(...process.argv.slice(2));
