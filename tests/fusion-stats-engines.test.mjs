import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import childProcess, { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FILE_ENGINE_DESCRIPTORS,
  STATS_PROVIDER_REGISTRY,
  WORKSPACE_ENGINE_DESCRIPTORS,
  buildAuditReport,
  main as runStats,
  appendModelAuditObservations,
  buildFleetUsageStats,
  clusterDispatchBursts,
  buildFusionStats,
  buildSessionReport,
  buildTraceReport,
  claudeWorkerStats,
  codexStats,
  fileBasedEngineStats,
  findDeadWorkspaces,
  fusionRepositoryKey,
  isStrictDirectReportOrMaintenanceArguments,
  newestEngineCompanion,
  normalizeCollectionMethod,
  normalizeCodexTokenUsage,
  pruneDeadWorkspaces,
  pruneOldObservationSidecars,
  resolveCodexJobEffort,
  resolveCodexJobModel,
  resolveGitRepositoryCommonDir,
  renderAuditReport,
  renderFusionStats,
  renderPruneReport,
  renderSessionReport,
  workspaceRootsShareRepository
} from "../plugins/fusion/scripts/fusion-stats.mjs";
import { handleInlineDelegationHook, resolveStateDir as guardResolveStateDir, stateFile as guardStateFile } from "../plugins/fusion/scripts/inline-delegation-guard.mjs";
import { createRawArgsTransport } from "../plugins/fusion/scripts/lib/raw-args-transport.mjs";
import { MESSAGE_REGISTRY, messageCode } from "../plugins/fusion/scripts/lib/user-messages.mjs";
import { applyQueuedVerdict, createWorkerRecord, pruneExpiredWorkerRecords, readWorkerRecord, recordWorkerAcceptance, reopenWorkerContinuation, updateWorkerRecord, workerElapsedMs, workerRecordFile } from "../plugins/fusion/scripts/lib/worker-state.mjs";
import { isStrictDirectRecordArguments, parseRecordArguments, validateArgumentShape } from "../plugins/fusion/scripts/lib/stats/arguments.mjs";
import { acceptVerifiedWorker } from "../plugins/fusion/scripts/lib/stats/settlement.mjs";
import { settlementCommand } from "../plugins/fusion/scripts/lib/lifecycle/stop.mjs";
import { handleLifecycleHook } from "../plugins/fusion/scripts/worker-lifecycle.mjs";
import { readStatsAuditEvents } from "../plugins/fusion/scripts/lib/stats/fleet.mjs";
import { gitIsolation } from "./lib/git-fixture.mjs";
import { createJobRecord as createGrokJobRecord } from "../plugins/grok/scripts/lib/state.mjs";
import { SCRIPT, sandbox, runGit, slugCounter, writeCodexJob, writeModelRouting, grokWorkspaceSlug, writeGrokJob, writeCursorJob, runtimeEnv, run, runDirect, writeCodexAcceptanceCompanion, writeSelectiveCodexAcceptanceCompanion, writeGrokAcceptanceCompanion, writeCursorAcceptanceCompanion, writeCacheCompanion, createSiblingWorktree, writeGuardState, sessionRunEnv, writeTraceFixture, writeModelAudit, writeTerminalLedger, writeTokenUsage, createTerminalWorker, verifyCollectedWorkers, writeGuardAuditEvents, replayAuditEvent } from "./lib/fusion-stats-fixtures.mjs";

test("acceptance companion resolvers use the newest cache entry and ignore invalid overrides", (t) => {
  const dir = sandbox(t);
  const home = path.join(dir, "home");
  const older = new Date("2026-07-01T00:00:00.000Z");
  const newer = new Date("2026-07-02T00:00:00.000Z");
  const olderGrok = writeCacheCompanion(home, "grok", "older", older);
  const newerGrok = writeCacheCompanion(home, "grok", "newer", newer);
  const olderCodex = writeCacheCompanion(home, "codex", "older", older);
  const newerCodex = writeCacheCompanion(home, "codex", "newer", newer);
  const grokDirectory = path.join(dir, "grok-override");
  const codexDirectory = path.join(dir, "codex-override");
  fs.mkdirSync(grokDirectory);
  fs.mkdirSync(codexDirectory);

  assert.strictEqual(newestEngineCompanion("grok", { HOME: home }), newerGrok);
  assert.strictEqual(newestEngineCompanion("codex", { HOME: home }), newerCodex);
  assert.notStrictEqual(olderGrok, newerGrok);
  assert.notStrictEqual(olderCodex, newerCodex);
  assert.strictEqual(newestEngineCompanion("grok", { HOME: home, FUSION_GROK_COMPANION: "grok-companion.mjs" }), newerGrok);
  assert.strictEqual(newestEngineCompanion("grok", { HOME: home, FUSION_GROK_COMPANION: grokDirectory }), newerGrok);
  assert.strictEqual(newestEngineCompanion("codex", { HOME: home, FUSION_CODEX_COMPANION: "codex-companion.mjs" }), newerCodex);
  assert.strictEqual(newestEngineCompanion("codex", { HOME: home, FUSION_CODEX_COMPANION: codexDirectory }), newerCodex);
});

test("reports every engine unavailable when none has data", (t) => {
  const dir = sandbox(t);
  const result = run({ cwd: dir, codexState: path.join(dir, "missing") });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /## Grok\n\nUnavailable:/);
  assert.match(result.stdout, /## Codex\n\nUnavailable:/);
  assert.match(result.stdout, /## Cursor\n\nUnavailable: cursor plugin job state not found/);
});

test("aggregates codex job state scoped to the workspace", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  writeCodexJob(stateRoot, dir, "task-a", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-02T06:00:00.000Z",
    startedAt: "2026-07-02T06:00:00.000Z",
    finishedAt: "2026-07-02T06:00:10.000Z"
  });
  writeCodexJob(stateRoot, "/somewhere/else", "task-b", { status: "error", jobClass: "task", createdAt: "2026-07-02T05:00:00.000Z" });

  const scoped = run({ cwd: dir, codexState: stateRoot }, ["--json"]);
  assert.strictEqual(scoped.status, 0, scoped.stderr);
  const scopedData = JSON.parse(scoped.stdout).codex;
  assert.strictEqual(scopedData.totalJobs, 1);
  assert.strictEqual(scopedData.byStatus.done, 1);
  assert.strictEqual(scopedData.meanWallClockSeconds, 10);

  const all = run({ cwd: dir, codexState: stateRoot }, ["--all", "--json"]);
  const allData = JSON.parse(all.stdout).codex;
  assert.strictEqual(allData.totalJobs, 2);
  assert.strictEqual(allData.byStatus.error, 1);
});

test("aggregates the canonical Codex lifecycle and direct token usage", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  writeCodexJob(stateRoot, dir, "task-direct", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-02T06:00:00.000Z",
    startedAt: "2026-07-02T06:00:01.000Z",
    finishedAt: "2026-07-02T06:00:06.000Z",
    request: { model: "gpt-5.4", effort: "high" },
    tokenUsageAvailability: "available",
    tokenUsage: { inputTokens: 120, cachedInputTokens: 40, outputTokens: 30, reasoningOutputTokens: 12, totalTokens: 150 }
  });
  writeCodexJob(stateRoot, dir, "task-error", {
    status: "error",
    jobClass: "task",
    createdAt: "2026-07-02T06:01:00.000Z",
    startedAt: "2026-07-02T06:01:00.000Z",
    finishedAt: "2026-07-02T06:01:03.000Z",
    timeoutMs: 3000,
    failureKind: "timeout",
    tokenUsageAvailability: "unavailable"
  });

  const result = run({ cwd: dir, codexState: stateRoot }, ["--json"]);
  assert.strictEqual(result.status, 0, result.stderr);
  const stats = JSON.parse(result.stdout).codex;
  assert.deepStrictEqual(stats.byTransportStatus, { done: 1, error: 1 });
  assert.strictEqual(stats.meanWallClockSeconds, 4);
  assert.deepStrictEqual(stats.byModel, { "gpt-5.4@high": 1, unknown: 1 });
  assert.strictEqual(stats.tokenUsage.availability, "partial");
  assert.strictEqual(stats.tokenUsage.jobsWithUsage, 1);
  assert.strictEqual(stats.tokenUsage.jobsWithoutUsage, 1);
  assert.deepStrictEqual(stats.tokenUsage.totals, { inputTokens: 120, cachedInputTokens: 40, outputTokens: 30, reasoningOutputTokens: 12, totalTokens: 150 });
  assert.deepStrictEqual(stats.last7DaysBySku, [
    { sku: "gpt-5.4@high", jobs: 1, outputTokens: 30, outputTokenOverflow: false, timeouts: 0, salvagedTimeouts: 0, nearCap: 0, timeoutShare: 0, nearCapShare: 0 },
    { sku: "unknown@unavailable", jobs: 1, outputTokens: 0, outputTokenOverflow: false, timeouts: 1, salvagedTimeouts: 0, nearCap: 1, timeoutShare: 1, nearCapShare: 1 }
  ]);
});

test("Codex stats fail closed when exact token aggregation exceeds the safe integer range", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const perJobTokens = 2 ** 52;
  for (const id of ["overflow-a", "overflow-b"]) {
    writeCodexJob(stateRoot, dir, id, {
      status: "done",
      jobClass: "task",
      createdAt: "2026-07-02T06:00:00.000Z",
      tokenUsageAvailability: "available",
      tokenUsage: {
        inputTokens: perJobTokens,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: perJobTokens
      }
    });
  }

  const stats = codexStats({ all: true, env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion-data") }, cwd: dir });
  assert.strictEqual(stats.tokenUsage.availability, "overflow");
  assert.strictEqual(stats.tokenUsage.jobsWithUsage, 2);
  assert.strictEqual(stats.tokenUsage.jobsWithoutUsage, 0);
  assert.strictEqual(stats.tokenUsage.aggregationOverflow, true);
  assert.strictEqual(stats.tokenUsage.totals, null);
  const rendered = renderFusionStats({ scope: "all", codex: stats });
  assert.match(rendered, /Exact token usage coverage, terminal transport jobs only: overflow/);
  assert.doesNotMatch(rendered, /Observed tokens:/);
});

test("Codex reports lane signal drift only for SKUs that cross an advisory threshold", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const fusionData = path.join(dir, "fusion");
  const routing = path.join(dir, "model-routing.json");
  writeModelRouting(routing, ["gpt-drift", "gpt-healthy", "gpt-trailing"]);
  const today = Date.now();
  for (let index = 0; index < 10; index += 1) {
    const rejected = index >= 6;
    writeCodexJob(stateRoot, dir, `drift-${index}`, {
      status: rejected ? "error" : "done",
      jobClass: "task",
      acceptance: rejected ? "rejected" : "accepted",
      ...(rejected ? { acceptanceSource: "main-loop" } : {}),
      failureKind: index >= 6 && index < 9 ? "timeout" : undefined,
      createdAt: new Date(today - 60_000 * (120 - index)).toISOString(),
      request: { model: "gpt-drift", effort: "xhigh" }
    });
    writeCodexJob(stateRoot, dir, `healthy-${index}`, {
      status: "done",
      jobClass: "task",
      acceptance: "accepted",
      createdAt: new Date(today - 60_000 * (100 - index)).toISOString(),
      request: { model: "gpt-healthy", effort: "high" }
    });
  }
  for (let index = 0; index < 31; index += 1) {
    const rejected = index < 10;
    writeCodexJob(stateRoot, dir, `trailing-${index}`, {
      status: rejected ? "error" : "done",
      jobClass: "task",
      acceptance: rejected ? "rejected" : "accepted",
      createdAt: new Date(today - 60_000 * (80 - index)).toISOString(),
      request: { model: "gpt-trailing", effort: "medium" }
    });
  }

  const stats = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: fusionData, FUSION_MODEL_ROUTING: routing }, cwd: dir });
  assert.deepStrictEqual(stats.laneSignalDrift, [{ sku: "gpt-drift@xhigh", acceptanceRate: 0.6, timeoutShare: 0.3 }]);
  const rendered = renderFusionStats({ scope: dir, codex: stats });
  assert.match(rendered, /## Lane signal drift\n- gpt-drift@xhigh: judged acceptance 60\.0%, timeout share 30\.0%; re-score via \/fusion:config/);
  assert.doesNotMatch(rendered, /gpt-healthy@high: judged acceptance/);
  assert.doesNotMatch(rendered, /gpt-trailing@medium: judged acceptance/);

  const healthyRoot = path.join(dir, "healthy-only");
  for (let index = 0; index < 10; index += 1) {
    writeCodexJob(healthyRoot, dir, `only-healthy-${index}`, {
      status: "done",
      jobClass: "task",
      acceptance: "accepted",
      createdAt: new Date(today - 60_000 * (40 - index)).toISOString(),
      request: { model: "gpt-healthy", effort: "high" }
    });
  }
  const healthyStats = codexStats({ env: { FUSION_CODEX_STATE: healthyRoot, FUSION_DATA_DIR: fusionData, FUSION_MODEL_ROUTING: routing }, cwd: dir });
  assert.strictEqual(healthyStats.laneSignalDrift, undefined);
  assert.doesNotMatch(renderFusionStats({ scope: dir, codex: healthyStats }), /## Lane signal drift/);
});

test("lane signal drift excludes old and retired SKUs while retaining configured defaults", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const routing = path.join(dir, "model-routing.json");
  writeModelRouting(routing, ["gpt-active", "gpt-old", "gpt-future"], {
    codex: { quick: { model: "gpt-active", effort: "xhigh" } }
  });
  for (let index = 0; index < 10; index += 1) {
    for (const [model, ageDays] of [["gpt-active", 1], ["gpt-old", 31], ["gpt-future", -1], ["gpt-retired", 1]]) {
      writeCodexJob(stateRoot, dir, `${model}-${index}`, {
        status: "error",
        jobClass: "task",
        acceptance: "rejected",
        acceptanceSource: "main-loop",
        failureKind: "timeout",
        createdAt: new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000 + index * 1000).toISOString(),
        request: { model, effort: "xhigh" }
      });
    }
  }
  const env = { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion"), FUSION_MODEL_ROUTING: routing };
  assert.deepStrictEqual(codexStats({ env, cwd: dir }).laneSignalDrift, [{ sku: "gpt-active@xhigh", acceptanceRate: 0, timeoutShare: 1 }]);
  writeModelRouting(routing, ["gpt-old"]);
  assert.strictEqual(codexStats({ env, cwd: dir }).laneSignalDrift, undefined);
});

test("Codex renders per-SKU trends from the seven days ending at the newest record", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const fusionData = path.join(dir, "fusion");
  const usage = (outputTokens) => ({ inputTokens: 10, cachedInputTokens: 0, outputTokens, reasoningOutputTokens: 0, totalTokens: 10 + outputTokens });
  writeCodexJob(stateRoot, dir, "outside-window", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-12T00:00:00.000Z",
    request: { model: "gpt-old", effort: "low" },
    tokenUsageAvailability: "available",
    tokenUsage: usage(99)
  });
  writeCodexJob(stateRoot, dir, "recent-high", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-13T00:00:00.000Z",
    request: { model: "gpt-trend", effort: "high" },
    tokenUsageAvailability: "available",
    tokenUsage: usage(7)
  });
  writeCodexJob(stateRoot, dir, "recent-xhigh", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-19T00:00:00.000Z",
    startedAt: "2026-07-19T00:00:00.000Z",
    finishedAt: "2026-07-19T00:00:40.000Z",
    timeoutMs: 60000,
    request: { model: "gpt-trend", effort: "xhigh" },
    tokenUsageAvailability: "available",
    tokenUsage: usage(11)
  });
  writeCodexJob(stateRoot, dir, "recent-timeout", {
    status: "error",
    jobClass: "task",
    semanticStatus: "rejected",
    failureKind: "timeout",
    createdAt: "2026-07-20T00:00:00.000Z",
    request: { model: "gpt-trend", effort: "xhigh" },
    tokenUsageAvailability: "available",
    tokenUsage: usage(13)
  });
  writeCodexJob(stateRoot, dir, "recent-salvaged-timeout", {
    status: "error",
    jobClass: "task",
    semanticStatus: "accepted",
    failureKind: "timeout",
    createdAt: "2026-07-20T01:00:00.000Z",
    request: { model: "gpt-trend", effort: "xhigh" },
    tokenUsageAvailability: "available",
    tokenUsage: usage(5)
  });

  const stats = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: fusionData }, cwd: dir });
  assert.deepStrictEqual(stats.last7DaysBySku, [
    { sku: "gpt-trend@xhigh", jobs: 3, outputTokens: 29, outputTokenOverflow: false, timeouts: 2, salvagedTimeouts: 1, nearCap: 3, timeoutShare: 2 / 3, nearCapShare: 1 }
  ]);
  const rendered = renderFusionStats({ scope: dir, codex: stats });
  assert.match(rendered, /By SKU, last 7 days:\nSKU \| jobs \| output tokens \| timeout share \| near-cap share \| salvaged\ngpt-trend@xhigh \| 3 \| 29 \| 66\.7% \| 100\.0% \| 1\/2/);
  assert.doesNotMatch(rendered, /gpt-old@low \|/);
});

test("counts canonical running records without repairing or signalling them", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const staleFile = writeCodexJob(stateRoot, dir, "stale-running", {
    schemaVersion: 1,
    engine: "codex",
    status: "running",
    phase: "executing",
    pid: null,
    codexPid: null,
    createdAt: "2026-07-02T06:00:00.000Z",
    startedAt: "2026-07-02T06:00:00.000Z",
    finishedAt: null
  });
  const liveFile = writeCodexJob(stateRoot, dir, "live-running", {
    schemaVersion: 1,
    engine: "codex",
    status: "running",
    phase: "executing",
    pid: process.pid,
    codexPid: null,
    createdAt: "2026-07-02T06:00:00.000Z",
    startedAt: "2026-07-02T06:00:00.000Z",
    finishedAt: null
  });
  const timeoutFile = writeCodexJob(stateRoot, dir, "expired-running", {
    schemaVersion: 1,
    engine: "codex",
    status: "running",
    phase: "executing",
    pid: process.pid,
    codexPid: null,
    createdAt: "2026-07-02T06:00:00.000Z",
    startedAt: "2026-07-02T06:00:00.000Z",
    deadlineAt: "2026-07-02T06:01:00.000Z",
    finishedAt: null
  });
  const cancelledFile = writeCodexJob(stateRoot, dir, "cancel-requested", {
    schemaVersion: 1,
    engine: "codex",
    status: "running",
    phase: "cancelling",
    pid: process.pid,
    codexPid: null,
    createdAt: "2026-07-02T06:00:00.000Z",
    startedAt: "2026-07-02T06:00:00.000Z",
    deadlineAt: "2026-07-02T06:01:00.000Z",
    cancelRequestedAt: "2026-07-02T06:00:30.000Z",
    finishedAt: null
  });

  const files = [staleFile, liveFile, timeoutFile, cancelledFile];
  const before = files.map((file) => fs.readFileSync(file, "utf8"));
  const stats = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion-data") }, cwd: dir });
  assert.deepStrictEqual(stats.byTransportStatus, { running: 4 });
  assert.strictEqual(stats.pendingTransportJobs, 4);
  assert.deepStrictEqual(files.map((file) => fs.readFileSync(file, "utf8")), before);
});

test("scopes Codex jobs by Git repository identity across sibling worktrees", (t) => {
  const dir = sandbox(t);
  const { main, sibling } = createSiblingWorktree(dir);
  const unrelated = path.join(dir, "unrelated");
  fs.mkdirSync(unrelated, { recursive: true });
  const initialized = runGit(dir, ["init", "-q"], { cwd: unrelated, encoding: "utf8" });
  assert.strictEqual(initialized.status, 0, initialized.stderr);
  const stateRoot = path.join(dir, "state");
  writeCodexJob(stateRoot, sibling, "sibling-task", { status: "done", jobClass: "task", createdAt: "2026-07-02T06:00:00.000Z" });
  writeCodexJob(stateRoot, unrelated, "unrelated-task", { status: "done", jobClass: "task", createdAt: "2026-07-02T06:01:00.000Z" });

  assert.strictEqual(resolveGitRepositoryCommonDir(main), resolveGitRepositoryCommonDir(sibling));
  assert.strictEqual(workspaceRootsShareRepository(main, sibling), true);
  assert.strictEqual(workspaceRootsShareRepository(main, unrelated), false);

  const result = run({ cwd: main, codexState: stateRoot }, ["--json"]);
  assert.strictEqual(result.status, 0, result.stderr);
  const stats = JSON.parse(result.stdout).codex;
  assert.strictEqual(stats.totalJobs, 1);
  assert.deepStrictEqual(stats.byTransportStatus, { done: 1 });
});

test("survives a malformed codex job file", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const jobsDir = path.join(stateRoot, "ws-broken", "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(path.join(jobsDir, "broken.json"), "{ not json");
  fs.writeFileSync(
    path.join(jobsDir, "task-ok.json"),
    JSON.stringify({ id: "task-ok", workspaceRoot: dir, status: "done", jobClass: "review", createdAt: "2026-07-02T06:00:00.000Z" })
  );

  const result = run({ cwd: dir, codexState: stateRoot }, ["--json"]);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(JSON.parse(result.stdout).codex.totalJobs, 1);
});

test("Aggregates available Grok companion stats into the merged output", (t) => {
  const dir = sandbox(t);
  const dataDir = path.join(dir, "grok-data");
  const companion = path.join(path.dirname(SCRIPT), "..", "..", "grok", "scripts", "grok-companion.mjs");
  writeGrokJob(dataDir, dir, "grok-a", {
    status: "done",
    mode: "consult",
    createdAt: "2026-07-04T00:00:00.000Z",
    finishedAt: "2026-07-04T00:00:05.000Z"
  });
  writeGrokJob(dataDir, dir, "grok-b", {
    status: "error",
    mode: "write",
    failureKind: "quota",
    createdAt: "2026-07-04T00:01:00.000Z",
    finishedAt: "2026-07-04T00:01:03.000Z"
  });

  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing-codex") },
    ["--json"],
    { FUSION_GROK_COMPANION: companion, GROK_COMPANION_DATA: dataDir }
  );
  assert.strictEqual(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.strictEqual(data.grok.available, true);
  assert.strictEqual(data.grok.totalJobs, 2);
  assert.deepStrictEqual(data.grok.byStatus, { done: 1, error: 1 });
  assert.deepStrictEqual(data.grok.byMode, { consult: 1, write: 1 });
  assert.deepStrictEqual(data.grok.byFailureKind, { quota: 1 });
});

test("Grok job records contribute resolved and unknown models without a companion", (t) => {
  const dir = sandbox(t);
  const dataDir = path.join(dir, "grok-data");
  writeGrokJob(dataDir, dir, "grok-resolved-model", {
    status: "done",
    mode: "consult",
    role: "large-context",
    resolvedModel: "grok-4.1",
    resolvedEffort: "high",
    usage: {
      inputTokens: 50,
      cacheReadInputTokens: 20,
      outputTokens: 10,
      reasoningTokens: 4,
      totalTokens: 80
    }
  });
  writeGrokJob(dataDir, dir, "grok-unknown-model", {
    status: "done",
    mode: "consult",
    role: "burst",
    resolvedModel: null,
    resolvedEffort: null
  });

  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing-codex") },
    ["--json"],
    { FUSION_GROK_COMPANION: "/nonexistent/grok-companion.mjs", GROK_COMPANION_DATA: dataDir }
  );
  assert.strictEqual(result.status, 0, result.stderr);
  const stats = JSON.parse(result.stdout).grok;
  assert.strictEqual(stats.available, true);
  assert.deepStrictEqual(stats.byModel, { "grok-4.1@high": 1, unknown: 1 });
  assert.deepStrictEqual(stats.byEffort, { high: 1, unavailable: 1 });
  assert.deepStrictEqual(stats.tokenUsage, {
    availability: "partial",
    scope: "terminal jobs only",
    jobsWithUsage: 1,
    jobsWithIncompleteUsage: 0,
    jobsWithoutUsage: 1,
    jobsWithUnreportedUsage: 1,
    totals: {
      inputTokens: 70,
      cachedInputTokens: 20,
      outputTokens: 10,
      reasoningOutputTokens: 4,
      totalTokens: 80
    }
  });
});

test("file-based engine stats use the descriptor registry", () => {
  assert.deepStrictEqual(Object.keys(FILE_ENGINE_DESCRIPTORS), ["grok", "codex", "cursor", "devin", "agy", "opencode"]);
  assert.strictEqual(FILE_ENGINE_DESCRIPTORS.codex.stateEnvVar, "FUSION_CODEX_STATE");
  assert.strictEqual(FILE_ENGINE_DESCRIPTORS.codex.defaultStateRoot({}), path.join(os.homedir(), ".claude", "plugins", "data", "codex-claude-code-fusion", "state"));
  assert.strictEqual(FILE_ENGINE_DESCRIPTORS.codex.defaultStateRoot({ CODEX_COMPANION_DATA: "/adapter-data" }), "/adapter-data/state");
  assert.strictEqual(typeof fileBasedEngineStats, "function");
});

test("OpenCode stats sum complete recorded usage and exclude incomplete and pending jobs", (t) => {
  const dir = sandbox(t);
  const dataDir = path.join(dir, "opencode-data");
  const jobs = path.join(dataDir, "state", grokWorkspaceSlug(dir), "jobs");
  fs.mkdirSync(jobs, { recursive: true });
  const usage = { inputTokens: 73677, cachedInputTokens: 58112, outputTokens: 1621, reasoningOutputTokens: 492, totalTokens: 75298 };
  for (const [id, fields] of Object.entries({
    bulk: { status: "done", role: "bulk", usage, usageIsIncomplete: false },
    "blind-check": { status: "done", role: "blind-check", usage: { inputTokens: 18, cachedInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 0, totalTokens: 20 }, usageIsIncomplete: false },
    cancelled: { status: "cancelled", usage, usageIsIncomplete: true },
    malformed: { status: "done", usage: { ...usage, totalTokens: 1 } },
    unreported: { status: "error", usage: null, usageIsIncomplete: true },
    running: { status: "running", usage, usageIsIncomplete: false }
  })) {
    fs.writeFileSync(path.join(jobs, `${id}.json`), JSON.stringify({ id, engine: "opencode", cwd: dir, ...fields }));
  }

  const result = run({ cwd: dir, codexState: path.join(dir, "missing-codex") }, ["--json"], { OPENCODE_COMPANION_DATA: dataDir });
  assert.strictEqual(result.status, 0, result.stderr);
  const stats = JSON.parse(result.stdout).opencode;
  assert.strictEqual(stats.totalJobs, 6);
  assert.deepStrictEqual(stats.tokenUsage, {
    availability: "partial", scope: "terminal jobs only", jobsWithUsage: 2,
    jobsWithIncompleteUsage: 2, jobsWithoutUsage: 3, jobsWithUnreportedUsage: 1,
    totals: { inputTokens: 73695, cachedInputTokens: 58112, outputTokens: 1623, reasoningOutputTokens: 492, totalTokens: 75318 }
  });
});

test("Cursor stats report models, billing pools, and exact token coverage", (t) => {
  const dir = sandbox(t);
  const dataDir = path.join(dir, "cursor-data");
  writeCursorJob(dataDir, dir, "cursor-done", {
    status: "done", mode: "consult", role: "diversity", resolvedModel: "muse-spark-1.3-xhigh",
    claudeSessionId: "cursor-session", createdAt: "2026-10-13T00:00:00.000Z",
    requestedEffort: "xhigh", effortApplied: true, billingPool: "api",
    usage: { inputTokens: 12, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2 }
  });
  writeCursorJob(dataDir, dir, "cursor-quota", {
    status: "error", mode: "write", resolvedModel: "composer-2.5", requestedEffort: "high",
    effortApplied: false, billingPool: "api", failureKind: "quota",
    usage: { inputTokens: 4, outputTokens: 1 }
  });
  writeCursorJob(dataDir, dir, "cursor-unreported", {
    status: "done", mode: "consult", resolvedModel: "composer-2.5-fast", effortApplied: false
  });
  const result = run({ cwd: dir, codexState: path.join(dir, "missing-codex") }, ["--json"], { CURSOR_COMPANION_DATA: dataDir });
  assert.strictEqual(result.status, 0, result.stderr);
  const stats = JSON.parse(result.stdout).cursor;
  assert.strictEqual(stats.available, true);
  assert.strictEqual(stats.totalJobs, 3);
  assert.deepStrictEqual(stats.byKind, { diversity: 1, write: 1, consult: 1 });
  assert.deepStrictEqual(stats.byModel, { "muse-spark-1.3-xhigh@xhigh (api)": 1, "composer-2.5 (api)": 1, "composer-2.5-fast": 1 });
  assert.deepStrictEqual(stats.byFailureKind, { quota: 1 });
  assert.deepStrictEqual(stats.tokenUsage, {
    availability: "partial", scope: "terminal jobs only", jobsWithUsage: 1,
    jobsWithIncompleteUsage: 1, jobsWithoutUsage: 2, jobsWithUnreportedUsage: 1,
    totals: { inputTokens: 12, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2, totalTokens: 22 }
  });
  assert.match(renderFusionStats(JSON.parse(result.stdout)), /## Cursor[\s\S]*- muse-spark-1\.3-xhigh@xhigh \(api\): 1/);
  assert.match(renderFusionStats(JSON.parse(result.stdout)), /Observed tokens: 22 total, 12 input, 3 cache read, 2 cache write, 5 output/);
  const session = run({ cwd: dir, codexState: path.join(dir, "missing-codex") }, ["--session", "cursor-session", "--json"], { CURSOR_COMPANION_DATA: dataDir });
  assert.strictEqual(session.status, 0, session.stderr);
  assert.deepStrictEqual(JSON.parse(session.stdout).engines.cursor.byStatus, { done: 1 });
  const trace = run({ cwd: dir, codexState: path.join(dir, "missing-codex") }, ["--trace", "--session", "cursor-session", "--json"], { CURSOR_COMPANION_DATA: dataDir });
  assert.strictEqual(trace.status, 0, trace.stderr);
  assert.deepStrictEqual(JSON.parse(trace.stdout).timeline.filter((entry) => entry.engine === "cursor").map((entry) => [entry.model, entry.effort, entry.join]), [["muse-spark-1.3-xhigh", "xhigh", "exact"]]);
  const unsettled = run({ cwd: dir, codexState: path.join(dir, "missing-codex") }, ["--unsettled", "--all", "--json"], { CURSOR_COMPANION_DATA: dataDir });
  assert.strictEqual(unsettled.status, 0, unsettled.stderr);
  assert.deepStrictEqual(JSON.parse(unsettled.stdout).unsettled.filter((entry) => entry.engine === "cursor").map((entry) => entry.id).sort(), ["cursor-done", "cursor-quota", "cursor-unreported"]);
});

test("Devin stats retain billing pools, usage, sessions, and unsettled jobs without a routing seat", (t) => {
  const dir = sandbox(t);
  const dataDir = path.join(dir, "devin-data");
  const state = path.join(dataDir, "state", grokWorkspaceSlug(dir), "jobs");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "devin-done.json"), JSON.stringify({
    id: "devin-done", engine: "devin", cwd: dir, status: "done", role: "diversity",
    resolvedModel: "muse-wonder", requestedEffort: "xhigh", effortApplied: true,
    claudeSessionId: "devin-session", createdAt: "2026-10-13T00:00:00.000Z", billingPool: "api",
    usage: { inputTokens: 13, outputTokens: 3, cachedReadTokens: 2, totalTokens: 16 }
  }));
  const options = { DEVIN_COMPANION_DATA: dataDir };
  const base = { cwd: dir, codexState: path.join(dir, "missing-codex") };
  const result = run(base, ["--json"], options);
  assert.strictEqual(result.status, 0, result.stderr);
  const stats = JSON.parse(result.stdout).devin;
  assert.strictEqual(stats.available, true);
  assert.strictEqual(stats.totalJobs, 1);
  assert.deepStrictEqual(stats.byModel, { "muse-wonder@xhigh (api)": 1 });
  assert.strictEqual(stats.tokenUsage.totals.totalTokens, 16);
  assert.strictEqual(stats.tokenUsage.totals.inputTokens, 11);
  assert.strictEqual(stats.tokenUsage.totals.cacheReadTokens, 2);
  assert.match(renderFusionStats(JSON.parse(result.stdout)), /## Devin[\s\S]*muse-wonder@xhigh \(api\): 1/);
  const session = run(base, ["--session", "devin-session", "--json"], options);
  assert.deepStrictEqual(JSON.parse(session.stdout).engines.devin.byStatus, { done: 1 });
  const unsettled = run(base, ["--unsettled", "--all", "--json"], options);
  assert.deepStrictEqual(JSON.parse(unsettled.stdout).unsettled.filter((entry) => entry.engine === "devin").map((entry) => entry.id), ["devin-done"]);
});

test("Devin usage without reported cache reads stays incomplete", () => {
  const usage = FILE_ENGINE_DESCRIPTORS.devin.resolveTokenUsage;
  assert.deepStrictEqual(usage({ usage: { inputTokens: 13, outputTokens: 3, totalTokens: 16 } }), { availability: "partial", usage: null });
  assert.deepStrictEqual(usage({ usage: { inputTokens: 13, outputTokens: 3, cachedReadTokens: 14, totalTokens: 16 } }), { availability: "partial", usage: null });
});

test("Codex token normalization rejects inconsistent counters", () => {
  assert.strictEqual(normalizeCodexTokenUsage({ inputTokens: 10, cachedInputTokens: 11, outputTokens: 2, reasoningOutputTokens: 0, totalTokens: 12 }), null);
  assert.strictEqual(normalizeCodexTokenUsage({ inputTokens: 10, cachedInputTokens: 2, outputTokens: 2, reasoningOutputTokens: 3, totalTokens: 12 }), null);
  assert.strictEqual(normalizeCodexTokenUsage({ inputTokens: 10, cachedInputTokens: 2, outputTokens: 2, reasoningOutputTokens: 1, totalTokens: 13 }), null);
});

test("codexStats matches fileBasedEngineStats with the codex descriptor", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  writeCodexJob(stateRoot, dir, "via-wrapper", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-02T06:00:00.000Z",
    startedAt: "2026-07-02T06:00:00.000Z",
    finishedAt: "2026-07-02T06:00:05.000Z"
  });
  const env = { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion-data") };
  const viaCodex = codexStats({ env, cwd: dir });
  const viaDescriptor = fileBasedEngineStats(FILE_ENGINE_DESCRIPTORS.codex, { env, cwd: dir });
  assert.deepStrictEqual(viaCodex, viaDescriptor);
});

test("report sections follow the stats provider registry order", (t) => {
  const dir = sandbox(t);
  const saved = STATS_PROVIDER_REGISTRY.slice();
  t.after(() => {
    STATS_PROVIDER_REGISTRY.length = 0;
    STATS_PROVIDER_REGISTRY.push(...saved);
  });
  STATS_PROVIDER_REGISTRY.length = 0;
  STATS_PROVIDER_REGISTRY.push({
    id: "stub",
    displayName: "StubEngine",
    collect: () => ({ available: false, reason: "stub unavailable" })
  });
  const report = buildFusionStats({ cwd: dir, env: runtimeEnv({ cwd: dir, codexState: path.join(dir, "missing-codex") }) });
  const text = renderFusionStats(report);
  assert.match(text, /## StubEngine\n\nUnavailable: stub unavailable/);
  assert.doesNotMatch(text, /## Grok/);
});

test("codex byModel includes effort from request fields first then sidecar in JSON and rendered output", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const fusionData = path.join(dir, "fusion-data");

  writeCodexJob(stateRoot, dir, "from-request", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-02T06:00:00.000Z",
    request: { model: "request-model", effort: "high" }
  });
  writeCodexJob(stateRoot, dir, "from-sidecar", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-02T06:01:00.000Z"
  });
  writeCodexJob(stateRoot, dir, "unknown-job", {
    status: "error",
    jobClass: "task",
    createdAt: "2026-07-02T06:02:00.000Z"
  });
  writeCodexJob(stateRoot, dir, "request-over-sidecar", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-02T06:03:00.000Z",
    request: { model: "wins-from-request" }
  });

  writeModelAudit(fusionData, dir, [
    { jobId: "from-request", engine: "codex", model: "should-lose", effort: "low", source: "argv", observedAt: "2026-07-02T06:00:30.000Z" },
    { jobId: "from-sidecar", engine: "codex", model: "sidecar-model", effort: "low", source: "argv", observedAt: "2026-07-02T06:01:30.000Z" },
    { jobId: "request-over-sidecar", engine: "codex", model: "should-lose", effort: "xhigh", source: "argv", observedAt: "2026-07-02T06:03:30.000Z" }
  ]);

  const result = run({ cwd: dir, codexState: stateRoot }, ["--json"], { FUSION_DATA_DIR: fusionData });
  assert.strictEqual(result.status, 0, result.stderr);
  const codex = JSON.parse(result.stdout).codex;
  assert.strictEqual(codex.totalJobs, 4);
  assert.deepStrictEqual(codex.byModel, {
    "request-model@high": 1,
    "sidecar-model@low": 1,
    unknown: 1,
    "wins-from-request@xhigh": 1
  });

  const viaApi = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: fusionData }, cwd: dir });
  assert.deepStrictEqual(viaApi.byModel, codex.byModel);

  const rendered = run({ cwd: dir, codexState: stateRoot }, [], { FUSION_DATA_DIR: fusionData });
  assert.strictEqual(rendered.status, 0, rendered.stderr);
  assert.match(rendered.stdout, /By model:\n- request-model@high: 1/);
  assert.match(rendered.stdout, /- sidecar-model@low: 1/);
  assert.match(rendered.stdout, /- wins-from-request@xhigh: 1/);
});

test("codex stats dedupe mirrored job ids and prefer the terminal workspace copy", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const worktreeRoot = path.join(dir, ".claude", "worktrees", "agent-test");
  fs.mkdirSync(worktreeRoot, { recursive: true });
  writeCodexJob(stateRoot, dir, "mirrored-job", {
    status: "running",
    jobClass: "task",
    createdAt: "2026-07-02T06:00:00.000Z",
    updatedAt: "2026-07-02T06:00:05.000Z",
    request: { model: "stale-model", effort: "low" }
  });
  writeCodexJob(stateRoot, worktreeRoot, "mirrored-job", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-02T06:00:00.000Z",
    finishedAt: "2026-07-02T06:01:00.000Z",
    request: { model: "terminal-model", effort: "high" }
  });

  const result = run({ cwd: dir, codexState: stateRoot }, ["--json"]);
  assert.strictEqual(result.status, 0, result.stderr);
  const codex = JSON.parse(result.stdout).codex;
  assert.strictEqual(codex.totalJobs, 1);
  assert.deepStrictEqual(codex.byStatus, { done: 1 });
  assert.deepStrictEqual(codex.byModel, { "terminal-model@high": 1 });
});

test("codex workspace scope resolves the git root and includes descendant worktrees", (t) => {
  const dir = sandbox(t);
  const repo = path.join(dir, "repo");
  const nested = path.join(repo, "packages", "app");
  const worktree = path.join(repo, ".claude", "worktrees", "agent-one");
  const stateRoot = path.join(dir, "state");
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  assert.strictEqual(runGit(dir, ["init", "--quiet", repo]).status, 0);
  writeCodexJob(stateRoot, worktree, "worktree-job", { status: "done", jobClass: "task", createdAt: "2026-07-14T00:00:00.000Z" });

  const result = run({ cwd: nested, codexState: stateRoot }, ["--json"]);
  assert.strictEqual(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.strictEqual(data.scope, repo);
  assert.strictEqual(data.codex.scope, repo);
  assert.strictEqual(data.codex.totalJobs, 1);
});

test("terminal ledgers supplement cleaned jobs and safely dedupe live state", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  writeTerminalLedger(stateRoot, dir, [
    {
      schemaVersion: 1,
      jobId: "cleaned-job",
      transportStatus: "error",
      workspaceRoot: dir,
      sessionId: "session-ledger",
      kind: "review",
      createdAt: "2026-07-14T00:00:00.000Z",
      startedAt: "2026-07-14T00:00:01.000Z",
      finishedAt: "2026-07-14T00:00:11.000Z",
      timeoutMs: 60000,
      failureKind: "timeout",
      observedAt: "2026-07-14T00:00:12.000Z",
      model: "ledger-model",
      effort: "high",
      tokenUsage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 120 },
      tokenUsageAvailability: "available"
    }
  ]);

  const recovered = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion") }, cwd: dir });
  assert.strictEqual(recovered.totalJobs, 1);
  assert.deepStrictEqual(recovered.byTransportStatus, { error: 1 });
  assert.deepStrictEqual(recovered.byAcceptance, { untracked: 1 });
  assert.deepStrictEqual(recovered.byModel, { "ledger-model@high": 1 });
  assert.strictEqual(recovered.evidence.recoveredTerminalJobs, 1);
  assert.deepStrictEqual(recovered.tokenUsage.totals, { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 120 });
  assert.deepStrictEqual(recovered.last7DaysBySku, [
    { sku: "ledger-model@high", jobs: 1, outputTokens: 20, outputTokenOverflow: false, timeouts: 1, salvagedTimeouts: 0, nearCap: 1, timeoutShare: 1, nearCapShare: 1 }
  ]);

  writeCodexJob(stateRoot, dir, "cleaned-job", {
    status: "done",
    jobClass: "review",
    createdAt: "2026-07-14T00:00:00.000Z",
    request: { model: "state-model", effort: "xhigh" }
  });
  const deduped = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion") }, cwd: dir });
  assert.strictEqual(deduped.totalJobs, 1);
  assert.deepStrictEqual(deduped.byModel, { "state-model@xhigh": 1 });
  assert.deepStrictEqual(deduped.evidence.bySource, { state: 1 });
});

test("peer worker ids resolve pruned Codex jobs, continuations, and unverified done jobs", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const env = { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion"), FUSION_WORKER_STATE_DIR: path.join(dir, "workers") };
  const [ledgerId, priorId, ownId, untrackedId, unverifiedId] = [1, 2, 3, 4, 5].map((value) => value.toString(16).padStart(32, "0"));
  writeTerminalLedger(stateRoot, dir, [{ jobId: ledgerId, transportStatus: "error", workspaceRoot: dir, createdAt: "2026-07-24T00:00:00.000Z", failureKind: "timeout", model: "ledger-sku", effort: "high" }]);
  for (const [id, fields] of [
    [priorId, { status: "error", failureKind: "timeout" }],
    [ownId, { status: "done", semanticStatus: "accepted" }],
    [untrackedId, { status: "done" }],
    [unverifiedId, { status: "done" }]
  ]) {
    writeCodexJob(stateRoot, dir, id, { jobClass: "task", createdAt: "2026-07-24T00:01:00.000Z", request: { model: "ledger-sku", effort: "high" }, ...fields });
  }
  const taskId = `fusion-${"a".repeat(24)}`;
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: ledgerId });
  updateWorkerRecord(taskId, env, (record) => ({ ...record, peerJobIds: [ledgerId, ownId, ledgerId], acceptance: "accepted", continuations: [{ peerJobIds: [priorId], acceptance: "rejected", acceptanceFailureKind: "wrong_approach" }] }));
  const pendingTask = `fusion-${"b".repeat(24)}`;
  createTerminalWorker({ taskId: pendingTask, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: unverifiedId });

  const stats = codexStats({ env, cwd: dir });
  assert.deepStrictEqual(stats.byAcceptance, { accepted: 2, rejected: 1, untracked: 1, unverified: 1 });
  assert.deepStrictEqual(stats.acceptanceAnomalies.doneWithoutAcceptance, [untrackedId, unverifiedId]);
  assert.strictEqual(stats.last7DaysBySku[0].salvagedTimeouts, 1);
  assert.deepStrictEqual(stats.judgedExcludingInfrastructure, { accepted: 2, judged: 3, rate: 2 / 3 });
  assert.match(renderFusionStats({ scope: dir, codex: stats }), /Done jobs without acceptance records: 2/);
});

test("collector expected peer ids join jobs without a captured peer job id", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const jobId = "6".repeat(32);
  const env = { FUSION_CODEX_STATE: stateRoot, FUSION_WORKER_STATE_DIR: path.join(dir, "workers") };
  writeCodexJob(stateRoot, dir, jobId, { status: "done", jobClass: "task" });
  const taskId = `fusion-${"6".repeat(24)}`;
  createTerminalWorker({ taskId, env, workspaceRoot: dir });
  updateWorkerRecord(taskId, env, (record) => ({ ...record, expectedPeerEngine: "codex", expectedPeerJobId: jobId, acceptance: "accepted" }));

  assert.deepStrictEqual(codexStats({ env, cwd: dir }).byAcceptance, { accepted: 1 });
});

test("historical infrastructure deaths do not exclude a resumed round from judged acceptance", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const firstId = "7".repeat(32);
  const nextId = "8".repeat(32);
  const env = { FUSION_CODEX_STATE: stateRoot, FUSION_WORKER_STATE_DIR: path.join(dir, "workers") };
  writeCodexJob(stateRoot, dir, firstId, { status: "error", jobClass: "task" });
  writeCodexJob(stateRoot, dir, nextId, { status: "done", jobClass: "task" });
  const taskId = `fusion-${"7".repeat(24)}`;
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: nextId });
  updateWorkerRecord(taskId, env, (record) => ({ ...record, peerJobIds: [firstId, nextId], acceptance: "accepted", infraFailure: true, continuations: [{ peerJobId: firstId, peerJobIds: [firstId], acceptance: "rejected", infraFailure: true, peerFailureKind: "network" }] }));

  const stats = codexStats({ env, cwd: dir });
  assert.deepStrictEqual(stats.byAcceptance, { accepted: 1, rejected: 1 });
  assert.deepStrictEqual(stats.infrastructureDeaths, { total: 1, byKind: { network: 1 } });
  assert.deepStrictEqual(stats.judgedExcludingInfrastructure, { accepted: 1, judged: 1, rate: 1 });
});

test("region peer failures count as infrastructure deaths outside judged acceptance", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const jobId = "9".repeat(32);
  const env = { FUSION_CODEX_STATE: stateRoot, FUSION_WORKER_STATE_DIR: path.join(dir, "workers") };
  writeCodexJob(stateRoot, dir, jobId, { status: "error", jobClass: "task", failureKind: "region" });
  const taskId = `fusion-${"9".repeat(24)}`;
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: jobId });
  updateWorkerRecord(taskId, env, (record) => ({ ...record, peerJobIds: [jobId], acceptance: "rejected", peerFailureKind: "region" }));

  const stats = codexStats({ env, cwd: dir });
  assert.deepStrictEqual(stats.infrastructureDeaths, { total: 1, byKind: { region: 1 } });
  assert.deepStrictEqual(stats.judgedExcludingInfrastructure, { accepted: 0, judged: 0, rate: 0 });
});

test("acceptance anomaly lists render at most ten ids each", () => {
  const ids = Array.from({ length: 13 }, (_, index) => index.toString(16).padStart(32, "0"));
  const report = renderFusionStats({ scope: "fixture", codex: { available: true, totalJobs: 13, byAcceptance: {}, acceptanceAnomalies: { acceptedWithErrorTransport: ids, doneWithoutAcceptance: ids } } });
  assert.match(report, /Accepted ledger entries with error transport: 13 \([^\n]+, and 3 more\)/);
  assert.match(report, /Done jobs without acceptance records: 13 \([^\n]+, and 3 more\)/);
  assert.doesNotMatch(report, new RegExp(ids[10]));
});

test("terminal ledger repository identity survives removal of a sibling worktree", (t) => {
  const dir = sandbox(t);
  const { main, sibling } = createSiblingWorktree(dir);
  const stateRoot = path.join(dir, "state");
  writeCodexJob(stateRoot, sibling, "removed-sibling-job", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-14T00:00:00.000Z"
  });
  writeTerminalLedger(stateRoot, sibling, [
    {
      schemaVersion: 1,
      jobId: "removed-sibling-job",
      transportStatus: "done",
      workspaceRoot: sibling,
      kind: "task",
      createdAt: "2026-07-14T00:00:00.000Z"
    }
  ]);
  const removed = runGit(dir, ["worktree", "remove", "--force", sibling], { cwd: main, encoding: "utf8" });
  assert.strictEqual(removed.status, 0, removed.stderr);

  const stats = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion") }, cwd: main });
  assert.strictEqual(stats.totalJobs, 1);
  assert.deepStrictEqual(stats.byTransportStatus, { done: 1 });
  assert.strictEqual(stats.evidence.recoveredTerminalJobs, 1);

  const all = codexStats({ all: true, env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion") }, cwd: main });
  assert.strictEqual(all.totalJobs, 1);
  assert.deepStrictEqual(all.byTransportStatus, { done: 1 });
  assert.deepStrictEqual(all.evidence.bySource, { state: 1 });
});

test("canonical state repository identity survives removal of a sibling worktree without a ledger", (t) => {
  const dir = sandbox(t);
  const { main, sibling } = createSiblingWorktree(dir);
  const stateRoot = path.join(dir, "state");
  const repositoryKey = fusionRepositoryKey(sibling);
  writeCodexJob(stateRoot, sibling, "stored-repository-job", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-14T00:00:00.000Z",
    finishedAt: "2026-07-14T00:00:01.000Z",
    repositoryKey
  });
  const removed = runGit(dir, ["worktree", "remove", "--force", sibling], { cwd: main, encoding: "utf8" });
  assert.strictEqual(removed.status, 0, removed.stderr);

  const stats = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion") }, cwd: main });
  assert.strictEqual(stats.totalJobs, 1);
  assert.deepStrictEqual(stats.byTransportStatus, { done: 1 });
  assert.deepStrictEqual(stats.evidence.bySource, { state: 1 });
});

test("authoritative terminal ledger repository identity rejects a conflicting path scope", (t) => {
  const dir = sandbox(t);
  const main = path.join(dir, "main");
  const nested = path.join(main, "nested");
  fs.mkdirSync(nested, { recursive: true });
  assert.strictEqual(runGit(dir, ["init", "-q"], { cwd: main }).status, 0);
  assert.strictEqual(runGit(dir, ["init", "-q"], { cwd: nested }).status, 0);
  const stateRoot = path.join(dir, "state");
  writeTerminalLedger(stateRoot, main, [
    {
      schemaVersion: 1,
      jobId: "nested-repo-job",
      transportStatus: "done",
      workspaceRoot: nested,
      repositoryKey: fusionRepositoryKey(nested),
      kind: "task"
    }
  ]);

  const scoped = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion") }, cwd: main });
  assert.strictEqual(scoped.totalJobs, 0);
  const all = codexStats({ all: true, env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion") }, cwd: main });
  assert.strictEqual(all.totalJobs, 1);
});

test("deleted worktree evidence does not merge with an unrelated repository that reuses the path", (t) => {
  const dir = sandbox(t);
  const { main, sibling } = createSiblingWorktree(dir);
  const stateRoot = path.join(dir, "state");
  writeTerminalLedger(stateRoot, sibling, [
    {
      schemaVersion: 1,
      jobId: "reused-path-job",
      transportStatus: "done",
      workspaceRoot: sibling,
      kind: "task"
    }
  ]);
  const removed = runGit(dir, ["worktree", "remove", "--force", sibling], { cwd: main, encoding: "utf8" });
  assert.strictEqual(removed.status, 0, removed.stderr);
  fs.mkdirSync(sibling, { recursive: true });
  assert.strictEqual(runGit(dir, ["init", "-q"], { cwd: sibling }).status, 0);
  writeCodexJob(stateRoot, sibling, "reused-path-job", { status: "error", jobClass: "task" });

  const env = { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion") };
  const all = codexStats({ all: true, env, cwd: main });
  assert.strictEqual(all.totalJobs, 2);
  assert.deepStrictEqual(all.byTransportStatus, { error: 1, done: 1 });

  const original = codexStats({ env, cwd: main });
  assert.strictEqual(original.totalJobs, 1);
  assert.deepStrictEqual(original.byTransportStatus, { done: 1 });
  const replacement = codexStats({ env, cwd: sibling });
  assert.strictEqual(replacement.totalJobs, 1);
  assert.deepStrictEqual(replacement.byTransportStatus, { error: 1 });
});

test("codex dedupe keeps identical ids from unrelated workspaces", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const firstRoot = path.join(dir, "first");
  const firstWorktree = path.join(firstRoot, ".claude", "worktrees", "one");
  const secondRoot = path.join(dir, "second");
  fs.mkdirSync(firstWorktree, { recursive: true });
  fs.mkdirSync(secondRoot, { recursive: true });
  writeCodexJob(stateRoot, firstWorktree, "shared-id", { status: "done", jobClass: "task" });
  writeCodexJob(stateRoot, secondRoot, "shared-id", { status: "error", jobClass: "task" });
  const all = codexStats({ all: true, env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion") }, cwd: dir });
  assert.strictEqual(all.totalJobs, 2);
  assert.deepStrictEqual(all.byTransportStatus, { done: 1, error: 1 });

  const first = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion") }, cwd: firstRoot });
  assert.strictEqual(first.totalJobs, 1);
  assert.deepStrictEqual(first.evidence.bySource, { state: 1 });
});

test("semantic acceptance reads the job record and excludes non-terminal transport jobs", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const completedJob = writeCodexJob(stateRoot, dir, "completed-job", { status: "done", jobClass: "task", createdAt: "2026-07-14T00:00:00.000Z" });
  writeCodexJob(stateRoot, dir, "running-job", { status: "running", jobClass: "task", createdAt: "2026-07-14T00:01:00.000Z" });

  const before = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion") }, cwd: dir });
  assert.deepStrictEqual(before.byAcceptance, { untracked: 1 });
  assert.strictEqual(before.pendingTransportJobs, 1);
  assert.strictEqual(before.acceptanceScope, "terminal transport jobs only");

  fs.writeFileSync(completedJob, JSON.stringify({ id: "completed-job", workspaceRoot: dir, status: "done", jobClass: "task", semanticStatus: "accepted", semanticAcceptance: "rejected" }));
  const after = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion") }, cwd: dir });
  assert.deepStrictEqual(after.byAcceptance, { accepted: 1 });

  fs.writeFileSync(completedJob, JSON.stringify({ id: "completed-job", workspaceRoot: dir, status: "done", jobClass: "task", semanticStatus: "rejected" }));
  const rejected = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion") }, cwd: dir });
  assert.deepStrictEqual(rejected.byAcceptance, { rejected: 1 });
});

test("Codex classifies resumable failed attempts as superseded without losing terminal totals", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const env = { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion") };
  writeCodexJob(stateRoot, dir, "timed-out", {
    status: "error",
    jobClass: "task",
    createdAt: "2026-07-14T00:00:00.000Z",
    threadId: "timeout-thread",
    failureKind: "timeout"
  });
  writeCodexJob(stateRoot, dir, "timed-out-resume", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-14T00:01:00.000Z",
    semanticStatus: "accepted",
    request: { resumeThreadId: "timeout-thread" }
  });
  writeCodexJob(stateRoot, dir, "rejected-timeout", {
    status: "error",
    jobClass: "task",
    createdAt: "2026-07-14T00:02:00.000Z",
    threadId: "rejected-thread",
    failureKind: "timeout",
    semanticStatus: "rejected"
  });
  writeCodexJob(stateRoot, dir, "rejected-timeout-resume", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-14T00:03:00.000Z",
    semanticStatus: "accepted",
    request: { resumeThreadId: "rejected-thread" }
  });
  writeCodexJob(stateRoot, dir, "unresumed-timeout", {
    status: "error",
    jobClass: "task",
    createdAt: "2026-07-14T00:04:00.000Z",
    threadId: "unresumed-thread",
    failureKind: "timeout"
  });
  writeCodexJob(stateRoot, dir, "policy-failure", {
    status: "error",
    jobClass: "task",
    createdAt: "2026-07-14T00:05:00.000Z",
    threadId: "policy-thread",
    failureKind: "policy"
  });
  writeCodexJob(stateRoot, dir, "policy-resume", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-14T00:06:00.000Z",
    semanticStatus: "accepted",
    request: { resumeThreadId: "policy-thread" }
  });

  const stats = codexStats({ env, cwd: dir });
  assert.deepStrictEqual(stats.byAcceptance, { superseded: 2, accepted: 3, rejected: 1, untracked: 1 });
  assert.deepStrictEqual(stats.acceptanceAnomalies.doneWithoutAcceptance, []);
  const terminalCount = Object.entries(stats.byTransportStatus)
    .filter(([status]) => ["done", "error", "cancelled"].includes(status))
    .reduce((total, [, count]) => total + count, 0);
  assert.strictEqual(Object.values(stats.byAcceptance).reduce((total, count) => total + count, 0), terminalCount);
  assert.match(renderFusionStats({ scope: dir, codex: stats }), /^- superseded: 2$/m);
});

test("Codex acceptance and token observations stay scoped when unrelated repositories reuse a job id", (t) => {
  const dir = sandbox(t);
  const firstRoot = path.join(dir, "first");
  const secondRoot = path.join(dir, "second");
  fs.mkdirSync(firstRoot, { recursive: true });
  fs.mkdirSync(secondRoot, { recursive: true });
  assert.strictEqual(runGit(dir, ["init", "-q"], { cwd: firstRoot }).status, 0);
  assert.strictEqual(runGit(dir, ["init", "-q"], { cwd: secondRoot }).status, 0);
  const stateRoot = path.join(dir, "state");
  const fusionData = path.join(dir, "fusion");
  writeCodexJob(stateRoot, firstRoot, "shared-observation-id", { status: "done", jobClass: "task", acceptance: "accepted" });
  writeCodexJob(stateRoot, secondRoot, "shared-observation-id", { status: "done", jobClass: "task", acceptance: "rejected" });
  writeTokenUsage(fusionData, firstRoot, [
    { jobId: "shared-observation-id", tokenUsage: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 3, reasoningOutputTokens: 1, totalTokens: 13 }, observedAt: "2026-07-14T00:01:00.000Z" }
  ]);
  writeTokenUsage(fusionData, secondRoot, [
    { jobId: "shared-observation-id", tokenUsage: { inputTokens: 99, cachedInputTokens: 9, outputTokens: 9, reasoningOutputTokens: 4, totalTokens: 108 }, observedAt: "2026-07-14T00:02:00.000Z" }
  ]);
  const first = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: fusionData }, cwd: firstRoot });
  assert.deepStrictEqual(first.byAcceptance, { accepted: 1 });
  assert.strictEqual(first.tokenUsage.totals.totalTokens, 13);
  const second = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: fusionData }, cwd: secondRoot });
  assert.deepStrictEqual(second.byAcceptance, { rejected: 1 });
  assert.strictEqual(second.tokenUsage.totals.totalTokens, 108);
});
