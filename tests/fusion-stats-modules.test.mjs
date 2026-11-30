import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildFusionStats, pruneOldObservationSidecars, renderFusionStats } from "../plugins/fusion/scripts/fusion-stats.mjs";
import { appendModelAuditObservations, appendTokenUsageObservation, compactTokenUsageObservations, loadModelAuditObservations, loadTokenUsageObservations } from "../plugins/fusion/scripts/lib/stats/evidence.mjs";
import { readWorkerRollups } from "../plugins/fusion/scripts/lib/worker-state.mjs";

test("fixture ledger keeps JSON and Markdown report bytes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-stats-modules-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, "codex-state");
  const jobs = path.join(state, "fixture", "jobs");
  fs.mkdirSync(jobs, { recursive: true });
  fs.writeFileSync(path.join(jobs, `${"a".repeat(32)}.json`), JSON.stringify({
    id: "a".repeat(32),
    workspaceRoot: "/fixture/workspace",
    status: "done",
    jobClass: "task",
    createdAt: "2026-08-01T00:00:00Z",
    startedAt: "2026-08-01T00:00:01Z",
    finishedAt: "2026-08-01T00:00:04Z",
    resolvedModel: "gpt-5",
    resolvedEffort: "high"
  }));
  const env = {
    HOME: path.join(dir, "home"),
    FUSION_DATA_DIR: path.join(dir, "fusion-data"),
    FUSION_WORKER_STATE_DIR: path.join(dir, "workers"),
    FUSION_INLINE_GUARD_AUDIT_DIR: path.join(dir, "audit"),
    FUSION_CODEX_STATE: state,
    FUSION_CODEX_STATE_DIR: path.join(dir, "codex-compat"),
    GROK_COMPANION_DATA: path.join(dir, "grok"),
    CURSOR_COMPANION_DATA: path.join(dir, "cursor"),
    CODEX_COMPANION_DATA: path.join(dir, "codex")
  };
  const report = buildFusionStats({ all: true, env, cwd: "/fixture/workspace" });
  assert.deepStrictEqual(report.verificationEvidence.recent, { days: 7, accepted: 0, evidenced: 0, rate: 0 });
  assert.deepStrictEqual(report.wrapperDelivery, []);
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  assert.equal(digest(JSON.stringify(report, null, 2) + "\n"), "ad5f416aba31908f9cae02510e3ede835c492626620cebebd9b9b87c4a9a4e6f");
  assert.equal(digest(renderFusionStats(report)), "0a2513a46b25edc3bf92197ccdcd1811a98760d985899bb8c83db31b3c8922f7");
});

test("evidence sidecars preserve live lock owners and release locks on merge errors", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-evidence-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const append of [
    (file) => appendModelAuditObservations(file, [{ jobId: "one", source: "argv", model: "a" }]),
    (file) => appendTokenUsageObservation(file, { jobId: "one", availability: "available" })
  ]) {
    const file = path.join(dir, "observations.jsonl");
    const lock = `${file}.lock`;
    fs.writeFileSync(lock, String(process.pid));
    const old = new Date(Date.now() - 31_000);
    fs.utimesSync(lock, old, old);
    assert.strictEqual(append(file), false);
    assert.strictEqual(fs.readFileSync(lock, "utf8"), String(process.pid));
    assert.strictEqual(fs.existsSync(file), false);
    fs.rmSync(lock);
  }
  const file = path.join(dir, "model-audit.jsonl");
  const failure = Object.assign(new Error("merge failed"), { code: "ETIMEDOUT" });
  assert.throws(() => appendModelAuditObservations(file, [{ jobId: "one", source: "argv" }], () => { throw failure; }), (error) => error === failure);
  assert.strictEqual(fs.existsSync(`${file}.lock`), false);
  assert.strictEqual(loadModelAuditObservations(file).size, 1);
});

test("failed evidence replacement preserves the sidecar and cleans temporary files", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-evidence-atomic-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "model-audit.jsonl");
  assert.strictEqual(appendModelAuditObservations(file, [{ jobId: "one", source: "argv", model: "original" }]), true);
  const original = fs.readFileSync(file, "utf8");
  const rename = t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("rename failed"), { code: "EIO" }); });
  try {
    assert.throws(() => appendModelAuditObservations(file, [{ jobId: "one", source: "rollout-turn-context", model: "replacement" }]), { code: "EIO" });
  } finally {
    rename.mock.restore();
  }
  assert.strictEqual(fs.readFileSync(file, "utf8"), original);
  assert.deepStrictEqual(fs.readdirSync(dir), ["model-audit.jsonl"]);
});

test("concurrent evidence writers preserve every job, model rank, and token deduplication", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-evidence-concurrent-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = `
    import assert from "node:assert/strict";
    import path from "node:path";
    import { appendModelAuditObservations, appendTokenUsageObservation } from ${JSON.stringify(new URL("../plugins/fusion/scripts/lib/stats/evidence.mjs", import.meta.url).href)};
    const [dir, worker] = process.argv.slice(1);
    const modelFile = path.join(dir, "model-audit.jsonl");
    const tokenFile = path.join(dir, "token-usage.jsonl");
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const retry = (operation) => {
      const deadline = performance.now() + 10_000;
      while (!operation()) {
        assert.ok(performance.now() < deadline, "evidence lock retry timed out");
        Atomics.wait(signal, 0, 0, 2);
      }
    };
    process.once("message", () => {
      for (let index = 0; index < 12; index += 1) {
        const jobId = worker + ":" + index;
        retry(() => appendModelAuditObservations(modelFile, [
          { jobId, source: "argv", model: jobId },
          { jobId: "shared", source: Number(worker) % 2 ? "argv" : "rollout-turn-context", model: Number(worker) % 2 ? "requested" : "resolved" }
        ], () => Atomics.wait(signal, 0, 0, 3)));
        retry(() => appendTokenUsageObservation(tokenFile, { jobId, availability: "available", observedAt: "2026-08-01T00:00:01.000Z" }));
        retry(() => appendTokenUsageObservation(tokenFile, { jobId: "shared", availability: Number(worker) % 2 ? "unavailable" : "available", observedAt: Number(worker) % 2 ? "2026-08-01T00:00:00.000Z" : "2026-08-01T00:00:01.000Z" }));
      }
      process.disconnect();
    });
    process.send("ready");
  `;
  const workers = Array.from({ length: 4 }, (_, index) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source, dir, String(index)], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const ready = once(child, "message");
    const closed = once(child, "close").then(([status]) => ({ status, stderr }));
    t.after(() => { if (child.exitCode === null) child.kill(); });
    return { child, ready, closed };
  });
  await Promise.all(workers.map(({ ready }) => ready));
  for (const { child } of workers) child.send("start");
  for (const result of await Promise.all(workers.map(({ closed }) => closed))) {
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stderr, "");
  }
  const modelFile = path.join(dir, "model-audit.jsonl");
  const tokenFile = path.join(dir, "token-usage.jsonl");
  const models = loadModelAuditObservations(modelFile);
  const tokens = loadTokenUsageObservations(tokenFile);
  assert.strictEqual(models.size, 49);
  assert.strictEqual(tokens.size, 49);
  assert.strictEqual(models.get("shared").model, "resolved");
  assert.strictEqual(tokens.get("shared").availability, "available");
  for (let worker = 0; worker < 4; worker += 1) {
    for (let index = 0; index < 12; index += 1) {
      const jobId = `${worker}:${index}`;
      assert.strictEqual(models.get(jobId).model, jobId);
      assert.strictEqual(tokens.get(jobId).availability, "available");
    }
  }
  const modelLines = fs.readFileSync(modelFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const tokenLines = fs.readFileSync(tokenFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.strictEqual(modelLines.length, 49);
  assert.strictEqual(tokenLines.filter((entry) => entry.jobId !== "shared").length, 48);
  assert.strictEqual(tokenLines.filter((entry) => entry.jobId === "shared" && entry.availability === "available").length, 1);
  assert.ok(tokenLines.filter((entry) => entry.jobId === "shared").length <= 2);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ["model-audit.jsonl", "token-usage.jsonl"]);
  for (const file of [modelFile, tokenFile]) assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
});

async function waitForFile(file, label) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (fs.existsSync(file)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function spawnModule(t, source, args) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  return { child, closed: once(child, "close").then(([status]) => ({ status, stderr })) };
}

async function assertModuleSucceeded(result) {
  const outcome = await result.closed;
  assert.strictEqual(outcome.status, 0, outcome.stderr);
  assert.strictEqual(outcome.stderr, "");
}

test("journal compaction preserves appends racing the file locks", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-journal-compaction-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workers = path.join(dir, "workers");
  fs.mkdirSync(path.join(workers, "jobs"), { recursive: true });
  const rollupFile = path.join(workers, "rollup.jsonl");
  const rollupBase = {
    schemaVersion: 1,
    month: "2026-07",
    agentType: "fusion:claude-worker",
    model: "opus",
    transportStatus: "done",
    acceptance: "accepted",
    failureKind: null,
    fallbackReason: null,
    count: 90,
    wallClockMsSum: 9000,
    outputTokensSum: 900,
    uncachedTokensSum: 1000,
    cacheReadInputTokensSum: 1100,
    retirementIds: [`fusion-${"a".repeat(24)}`]
  };
  fs.writeFileSync(rollupFile, `${JSON.stringify(rollupBase)}\n`);
  const padding = "x".repeat(1800);
  for (let index = 0; index < 2200; index += 1) {
    fs.appendFileSync(rollupFile, `${JSON.stringify({ ...rollupBase, count: 0, wallClockMsSum: 0, outputTokensSum: 0, uncachedTokensSum: 0, cacheReadInputTokensSum: 0, retirementIds: [], padding })}\n`);
  }
  assert.ok(fs.statSync(rollupFile).size > 4 * 1024 * 1024);
  const taskId = `fusion-${"b".repeat(24)}`;
  const jobFile = path.join(workers, "jobs", `${taskId}.json`);
  fs.writeFileSync(jobFile, JSON.stringify({ createdAt: "2026-07-12T00:00:00.000Z", transportStatus: "done" }));
  const expired = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000);
  fs.utimesSync(jobFile, expired, expired);

  const workerStateUrl = new URL("../plugins/fusion/scripts/lib/worker-state.mjs", import.meta.url).href;
  const rollupSignal = path.join(dir, "rollup-compacting");
  const rollupRelease = path.join(dir, "release-rollup");
  const rollupContention = path.join(dir, "rollup-contention");
  const rollupCompactor = spawnModule(t, `
    import fs from "node:fs";
    import path from "node:path";
    import { compactWorkerRollups } from ${JSON.stringify(workerStateUrl)};
    const [workers, signal, release] = process.argv.slice(1);
    const originalRename = fs.renameSync;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    fs.renameSync = (target, destination, ...args) => {
      if (destination === path.join(workers, "rollup.jsonl")) {
        fs.writeFileSync(signal, "");
        while (!fs.existsSync(release)) Atomics.wait(pause, 0, 0, 2);
      }
      return originalRename(target, destination, ...args);
    };
    compactWorkerRollups({ FUSION_WORKER_STATE_DIR: workers });
  `, [workers, rollupSignal, rollupRelease]);
  await waitForFile(rollupSignal, "rollup compaction");
  const rollupAppender = spawnModule(t, `
    import fs from "node:fs";
    import path from "node:path";
    import { pruneExpiredWorkerRecords } from ${JSON.stringify(workerStateUrl)};
    const [workers, contended] = process.argv.slice(1);
    const originalOpen = fs.openSync;
    fs.openSync = (target, ...args) => {
      try {
        return originalOpen(target, ...args);
      } catch (error) {
        if (target === path.join(workers, ".retention-sweep.lock") && error?.code === "EEXIST") {
          fs.writeFileSync(contended, "");
        }
        throw error;
      }
    };
    pruneExpiredWorkerRecords({ FUSION_WORKER_STATE_DIR: workers }, Date.now(), { force: true });
  `, [workers, rollupContention]);
  await waitForFile(rollupContention, "rollup append lock contention");
  fs.writeFileSync(rollupRelease, "");
  await assertModuleSucceeded(rollupCompactor);
  await assertModuleSucceeded(rollupAppender);
  assert.strictEqual(fs.existsSync(jobFile), false);
  assert.strictEqual(readWorkerRollups({ FUSION_WORKER_STATE_DIR: workers }).reduce((total, row) => total + row.count, 0), 91);

  const tokenFile = path.join(dir, "token-usage.jsonl");
  const latestUsage = {
    schemaVersion: 1,
    jobId: "baseline-token-job",
    availability: "available",
    tokenUsage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 30, reasoningOutputTokens: 5, totalTokens: 130 },
    observedAt: "2026-07-02T06:00:10.000Z"
  };
  fs.writeFileSync(tokenFile, `${JSON.stringify(latestUsage)}\n`);
  for (let index = 0; index < 2200; index += 1) {
    fs.appendFileSync(tokenFile, `${JSON.stringify({ ...latestUsage, availability: "unavailable", tokenUsage: null, observedAt: new Date(Date.parse("2026-07-02T05:00:00.000Z") + index).toISOString(), padding })}\n`);
  }
  assert.ok(fs.statSync(tokenFile).size > 4 * 1024 * 1024);
  const evidenceUrl = new URL("../plugins/fusion/scripts/lib/stats/evidence.mjs", import.meta.url).href;
  const tokenSignal = path.join(dir, "token-compacting");
  const tokenRelease = path.join(dir, "release-token");
  const tokenContention = path.join(dir, "token-contention");
  const tokenCompactor = spawnModule(t, `
    import fs from "node:fs";
    import { compactTokenUsageObservations } from ${JSON.stringify(evidenceUrl)};
    const [file, signal, release] = process.argv.slice(1);
    const originalRename = fs.renameSync;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    fs.renameSync = (target, destination, ...args) => {
      if (destination === file) {
        fs.writeFileSync(signal, "");
        while (!fs.existsSync(release)) Atomics.wait(pause, 0, 0, 2);
      }
      return originalRename(target, destination, ...args);
    };
    compactTokenUsageObservations(file);
  `, [tokenFile, tokenSignal, tokenRelease]);
  await waitForFile(tokenSignal, "token usage compaction");
  const tokenAppender = spawnModule(t, `
    import fs from "node:fs";
    import { appendTokenUsageObservation } from ${JSON.stringify(evidenceUrl)};
    const [file, contended] = process.argv.slice(1);
    const originalOpen = fs.openSync;
    fs.openSync = (target, ...args) => {
      try {
        return originalOpen(target, ...args);
      } catch (error) {
        if (target === file + ".lock" && error?.code === "EEXIST") {
          fs.writeFileSync(contended, "");
        }
        throw error;
      }
    };
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 5000;
    const observation = {
      schemaVersion: 1,
      jobId: "racing-token-job",
      availability: "available",
      tokenUsage: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 3, reasoningOutputTokens: 1, totalTokens: 13 },
      observedAt: "2026-07-03T00:00:00.000Z"
    };
    while (!appendTokenUsageObservation(file, observation)) {
      if (Date.now() >= deadline) throw new Error("timed out appending token usage");
      Atomics.wait(pause, 0, 0, 2);
    }
  `, [tokenFile, tokenContention]);
  await waitForFile(tokenContention, "token append lock contention");
  fs.writeFileSync(tokenRelease, "");
  await assertModuleSucceeded(tokenCompactor);
  await assertModuleSucceeded(tokenAppender);
  const tokens = loadTokenUsageObservations(tokenFile);
  assert.strictEqual(tokens.get("baseline-token-job")?.tokenUsage.totalTokens, 130);
  assert.strictEqual(tokens.get("racing-token-job")?.tokenUsage.totalTokens, 13);
});

function writeOversizedTokenJournal(file, jobIdForIndex) {
  const padding = "x".repeat(1800);
  const content = Array.from({ length: 2200 }, (_, index) => JSON.stringify({
    schemaVersion: 1,
    jobId: jobIdForIndex(index),
    availability: "available",
    tokenUsage: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 3, reasoningOutputTokens: 1, totalTokens: 13 },
    observedAt: new Date(Date.parse("2026-07-02T05:00:00.000Z") + index).toISOString(),
    padding
  })).join("\n") + "\n";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  assert.ok(fs.statSync(file).size > 4 * 1024 * 1024);
  return content;
}

test("token journal compaction leaves an unreadable oversized journal byte for byte unchanged", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-token-compaction-unreadable-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "token-usage.jsonl");
  writeOversizedTokenJournal(file, () => "same-token-job");
  const before = fs.readFileSync(file);
  const failure = Object.assign(new Error("read failed"), { code: "EIO" });
  const originalRead = fs.readFileSync;
  fs.readFileSync = (target, ...args) => {
    if (target === file) throw failure;
    return originalRead(target, ...args);
  };
  try {
    assert.throws(() => compactTokenUsageObservations(file), (error) => error === failure);
  } finally {
    fs.readFileSync = originalRead;
  }
  assert.strictEqual(fs.readFileSync(file).equals(before), true);
  assert.strictEqual(fs.existsSync(`${file}.lock`), false);
});

test("token journal compaction leaves an unshrinkable oversized journal in place", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-token-compaction-distinct-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "token-usage.jsonl");
  const content = writeOversizedTokenJournal(file, (index) => `distinct-token-job-${index}`);
  const before = fs.statSync(file);
  assert.strictEqual(compactTokenUsageObservations(file), false);
  const after = fs.statSync(file);
  assert.strictEqual(after.ino, before.ino);
  assert.strictEqual(after.mtimeMs, before.mtimeMs);
  assert.strictEqual(fs.readFileSync(file, "utf8"), content);
});

test("stats journal compaction waits for the daily observation prune gate", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-journal-compaction-gate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, "fusion-data");
  const file = path.join(dataDir, "observations", "workspace", "token-usage.jsonl");
  const content = writeOversizedTokenJournal(file, () => "gated-token-job");
  const env = {
    HOME: path.join(dir, "home"),
    FUSION_DATA_DIR: dataDir,
    FUSION_WORKER_STATE_DIR: path.join(dir, "workers")
  };
  const dayMs = 24 * 60 * 60 * 1000;
  assert.deepStrictEqual(pruneOldObservationSidecars(env, Date.now()), []);
  const compacted = fs.readFileSync(file, "utf8");
  assert.strictEqual(compacted.trim().split("\n").length, 1);
  assert.ok(compacted.includes("gated-token-job"));
  fs.writeFileSync(file, content);
  const stampedAt = fs.statSync(path.join(dataDir, ".observation-prune-stamp")).mtimeMs;
  assert.deepStrictEqual(pruneOldObservationSidecars(env, stampedAt + dayMs - 1), []);
  assert.strictEqual(fs.readFileSync(file, "utf8"), content);
  assert.deepStrictEqual(pruneOldObservationSidecars(env, stampedAt + dayMs), []);
  const compactedAgain = fs.readFileSync(file, "utf8");
  assert.strictEqual(compactedAgain.trim().split("\n").length, 1);
  assert.ok(compactedAgain.includes("gated-token-job"));
});
