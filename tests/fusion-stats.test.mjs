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

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "fusion", "scripts", "fusion-stats.mjs");

function sandbox(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fusion-stats-test-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runGit(root, args, options = {}) {
  return spawnSync("git", args, {
    ...options,
    env: { ...process.env, ...gitIsolation(root), ...options.env }
  });
}

let slugCounter = 0;

function writeCodexJob(stateRoot, workspaceRoot, id, fields) {
  slugCounter += 1;
  const dir = path.join(stateRoot, `ws-${slugCounter}`, "jobs");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ id, workspaceRoot, ...fields }));
  return file;
}

function writeModelRouting(file, models, defaults = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    costProfile: "",
    models: models.map((id) => ({ id, lane: "codex", intelligence: 3, taste: 3, cost: 3 })),
    defaults
  }));
}

function grokWorkspaceSlug(cwd) {
  const absolute = path.resolve(cwd);
  const hash = createHash("sha256").update(absolute).digest("hex").slice(0, 16);
  return `${path.basename(absolute)}-${hash}`;
}

function writeGrokJob(dataDir, cwd, id, fields) {
  const dir = path.join(dataDir, "state", grokWorkspaceSlug(cwd), "jobs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, cwd, ...fields }));
}

function writeCursorJob(dataDir, cwd, id, fields) {
  const dir = path.join(dataDir, "state", grokWorkspaceSlug(cwd), "jobs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, engine: "cursor", cwd, ...fields }));
}

function runtimeEnv(env, extraEnv = {}) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key !== "HOME" && key !== "CLAUDE_CODE_SESSION_ID" && !/^(?:FUSION|GROK|CODEX|CURSOR|DEVIN|AGY)_/.test(key))
  );
  const root = path.join(path.resolve(env.cwd), ".fusion-stats-runtime");
  return {
    ...inherited,
    TMPDIR: path.resolve(env.cwd),
    HOME: path.join(root, "home"),
    CLAUDE_CODE_SESSION_ID: "fusion-stats-test-session",
    FUSION_DATA_DIR: path.join(root, "fusion-data"),
    FUSION_WORKER_STATE_DIR: path.join(root, "worker-state"),
    FUSION_INLINE_GUARD_STATE: path.join(root, "guard-state"),
    FUSION_INLINE_GUARD_AUDIT_DIR: path.join(root, "guard-audit"),
    FUSION_CODEX_STATE: env.codexState,
    FUSION_CODEX_STATE_DIR: path.join(root, "codex-state-compat"),
    FUSION_GROK_COMPANION: "/nonexistent/grok-companion.mjs",
    FUSION_CURSOR_COMPANION: "/nonexistent/cursor-companion.mjs",
    GROK_COMPANION_DATA: path.join(root, "grok-data"),
    CURSOR_COMPANION_DATA: path.join(root, "cursor-data"),
    DEVIN_COMPANION_DATA: path.join(root, "devin-data"),
    AGY_COMPANION_DATA: path.join(root, "agy-data"),
    GROK_HOME: path.join(root, "grok-home"),
    CODEX_COMPANION_DATA: path.join(root, "codex-data"),
    CODEX_HOME: path.join(root, "codex-home"),
    ...extraEnv
  };
}

function run(env, extraArgs = [], extraEnv = {}) {
  const childEnv = runtimeEnv(env, extraEnv);
  const transport = createRawArgsTransport({ sessionId: childEnv.CLAUDE_CODE_SESSION_ID, temporaryRoot: childEnv.TMPDIR });
  fs.writeFileSync(transport.file, extraArgs.map((argument) => JSON.stringify(argument)).join(" "), "utf8");
  return spawnSync(process.execPath, [SCRIPT, "--raw-args-token", transport.token], {
    cwd: env.cwd,
    encoding: "utf8",
    env: childEnv
  });
}

function runDirect(env, extraArgs = [], extraEnv = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...extraArgs], {
    cwd: env.cwd,
    encoding: "utf8",
    env: runtimeEnv(env, extraEnv)
  });
}

function writeCodexAcceptanceCompanion(directory, jobFile = null) {
  const companion = path.join(directory, "codex-companion.mjs");
  fs.writeFileSync(
    companion,
    [
      'import fs from "node:fs";',
      "const argv = process.argv.slice(2);",
      'if (process.env.FUSION_TEST_CODEX_COMPANION_MODE === "absent") {',
      '  process.stderr.write("Unknown subcommand: record-acceptance.\\n");',
      "  process.exitCode = 1;",
      "} else if (process.env.FUSION_TEST_CODEX_COMPANION_MODE === \"gate\") {",
      '  process.stderr.write("Accepted Codex jobs must have done transport status.\\n");',
      "  process.exitCode = 1;",
      "} else {",
      "  if (process.env.FUSION_TEST_CODEX_COMPANION_ARGS) {",
      "    fs.writeFileSync(process.env.FUSION_TEST_CODEX_COMPANION_ARGS, JSON.stringify(argv));",
      "  }",
      ...(jobFile ? [
        `  const file = ${JSON.stringify(jobFile)};`,
        '  const record = JSON.parse(fs.readFileSync(file, "utf8"));',
        '  const value = (flag) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : null;',
        '  fs.writeFileSync(file, JSON.stringify({ ...record, semanticStatus: value("--acceptance"), acceptanceSource: value("--source"), acceptanceRecordedAt: new Date().toISOString(), semanticFailureMessage: value("--reason"), semanticFailureKind: value("--failure-kind") }));'
      ] : []),
      '  process.stdout.write("Recorded Codex acceptance.\\n");',
      "}"
    ].join("\n")
  );
  return companion;
}

function writeSelectiveCodexAcceptanceCompanion(directory, failedJobId) {
  const companion = path.join(directory, "selective-codex-companion.mjs");
  fs.writeFileSync(
    companion,
    [
      "const argv = process.argv.slice(2);",
      `if (argv[argv.indexOf("--job-id") + 1] === "${failedJobId}") {`,
      '  process.stderr.write("Codex acceptance record update failed.\\n");',
      "  process.exitCode = 1;",
      "}"
    ].join("\n")
  );
  return companion;
}

function writeGrokAcceptanceCompanion(directory) {
  const companion = path.join(directory, "grok-companion.mjs");
  fs.writeFileSync(
    companion,
    [
      'import fs from "node:fs";',
      "const argv = process.argv.slice(2);",
      'if (process.env.FUSION_TEST_GROK_COMPANION_MODE === "absent") {',
      '  process.stderr.write("Unknown subcommand: record-acceptance.\\n");',
      "  process.exitCode = 1;",
      "} else {",
      "  if (process.env.FUSION_TEST_GROK_COMPANION_ARGS) {",
      "    fs.writeFileSync(process.env.FUSION_TEST_GROK_COMPANION_ARGS, JSON.stringify(argv));",
      "  }",
      '  process.stdout.write("Recorded Grok acceptance.\\n");',
      "}"
    ].join("\n")
  );
  return companion;
}

function writeCursorAcceptanceCompanion(directory) {
  const companion = path.join(directory, "cursor-companion.mjs");
  fs.writeFileSync(companion, [
    'import fs from "node:fs";',
    'fs.writeFileSync(process.env.FUSION_TEST_CURSOR_COMPANION_ARGS, JSON.stringify(process.argv.slice(2)));',
    'process.stdout.write("Recorded Cursor acceptance.\\n");'
  ].join("\n"));
  return companion;
}

function writeCacheCompanion(home, engine, version, modifiedAt) {
  const companion = path.join(home, ".claude", "plugins", "cache", "claude-code-fusion", engine, version, "scripts", `${engine}-companion.mjs`);
  fs.mkdirSync(path.dirname(companion), { recursive: true });
  fs.writeFileSync(companion, "export {};\n");
  fs.utimesSync(companion, modifiedAt, modifiedAt);
  return companion;
}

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

function createSiblingWorktree(root) {
  const main = path.join(root, "main");
  const sibling = path.join(root, "sibling");
  fs.mkdirSync(main, { recursive: true });
  const initialized = runGit(root, ["init", "-q"], { cwd: main, encoding: "utf8" });
  assert.strictEqual(initialized.status, 0, initialized.stderr);
  const added = runGit(root, ["worktree", "add", "--orphan", sibling], { cwd: main, encoding: "utf8" });
  assert.strictEqual(added.status, 0, added.stderr);
  return { main, sibling };
}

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

function writeGuardState(guardStateDir, sessionId, state) {
  const file = guardStateFile(guardStateDir, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state));
}

function sessionRunEnv(dir, extra = {}) {
  return run({ cwd: dir, codexState: path.join(dir, "missing-codex") }, extra.args ?? [], {
    GROK_COMPANION_DATA: path.join(dir, "missing-grok"),
    ...extra.env
  });
}

function writeTraceFixture(dir) {
  const guardStateDir = path.join(dir, "guard-state");
  const grokDataDir = path.join(dir, "grok-data");
  const codexState = path.join(dir, "codex-state");
  writeGuardState(guardStateDir, "session-trace", {
    writeCount: 0,
    dispatches: { grok: 1, codex: 1 },
    dispatchLog: [
      { at: "2026-07-10T10:00:00.000Z", lane: "grok", subagentType: "grok:grok-rescue", description: "first dispatch" },
      { at: "2026-07-10T10:10:00.000Z", lane: "codex", subagentType: "codex:codex-rescue", description: "last dispatch" }
    ],
    advisedMultiples: [],
    createdAt: "2026-07-10T10:00:00.000Z",
    updatedAt: "2026-07-10T10:10:00.000Z"
  });
  writeGrokJob(grokDataDir, dir, "grok-exact", {
    status: "done",
    mode: "consult",
    claudeSessionId: "session-trace",
    createdAt: "2026-07-10T10:04:00.000Z",
    request: { model: "grok-model", effort: "high" }
  });
  writeCodexJob(codexState, dir, "codex-approximate", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-10T10:06:00.000Z",
    request: { model: "codex-model", effort: "xhigh" }
  });
  writeCodexJob(codexState, dir, "codex-outside-span", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-10T11:11:00.000Z",
    request: { model: "outside-model", effort: "low" }
  });
  return { guardStateDir, grokDataDir, codexState };
}

test("--session prints a clean line when no guard state is recorded", (t) => {
  const dir = sandbox(t);
  const result = sessionRunEnv(dir, { args: ["--session"], env: { CLAUDE_CODE_SESSION_ID: "" } });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /no dispatches recorded/);
});

test("--session reports the seeded lane counters for the current session", (t) => {
  const dir = sandbox(t);
  const guardStateDir = path.join(dir, "guard-state");
  writeGuardState(guardStateDir, "session-abc", {
    writeCount: 7,
    dispatches: { grok: 2, "fusion:claude-worker": 1 },
    advisedMultiples: [1],
    createdAt: "2026-07-10T00:00:00.000Z",
    updatedAt: "2026-07-10T00:00:05.000Z"
  });

  const result = sessionRunEnv(dir, {
    args: ["--session", "--json"],
    env: { CLAUDE_CODE_SESSION_ID: "session-abc", FUSION_INLINE_GUARD_STATE: guardStateDir }
  });
  assert.strictEqual(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.strictEqual(data.sessionId, "session-abc");
  assert.strictEqual(data.guard.writeCount, 7);
  assert.deepStrictEqual(data.guard.dispatches, { grok: 2, "fusion:claude-worker": 1 });
});

test("--session scopes per-engine job counts to the current session where available", (t) => {
  const dir = sandbox(t);
  const codexState = path.join(dir, "codex-state");
  writeCodexJob(codexState, dir, "own-job", { status: "done", jobClass: "task", sessionId: "session-abc", createdAt: "2026-07-02T06:00:00.000Z" });
  writeCodexJob(codexState, dir, "other-job", { status: "done", jobClass: "task", sessionId: "session-xyz", createdAt: "2026-07-02T06:00:00.000Z" });

  const grokDataDir = path.join(dir, "grok-data");
  writeGrokJob(grokDataDir, dir, "own-grok-job", { status: "done", mode: "consult", claudeSessionId: "session-abc", createdAt: "2026-07-04T00:00:00.000Z" });
  writeGrokJob(grokDataDir, dir, "other-grok-job", { status: "done", mode: "consult", claudeSessionId: "session-xyz", createdAt: "2026-07-04T00:00:00.000Z" });

  const result = run({ cwd: dir, codexState }, ["--session", "--json"], {
    GROK_COMPANION_DATA: grokDataDir,
    CLAUDE_CODE_SESSION_ID: "session-abc"
  });
  assert.strictEqual(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.strictEqual(data.engines.codex.available, true);
  assert.strictEqual(data.engines.codex.totalJobs, 1);
  assert.deepStrictEqual(data.engines.codex.byStatus, { done: 1 });
  assert.strictEqual(data.engines.grok.available, true);
  assert.strictEqual(data.engines.grok.totalJobs, 1);
  assert.deepStrictEqual(data.engines.grok.byStatus, { done: 1 });
});

test("buildSessionReport and renderSessionReport agree on an unset session", (t) => {
  const dir = sandbox(t);
  const report = buildSessionReport({ env: runtimeEnv({ cwd: dir, codexState: path.join(dir, "missing-codex") }, { CLAUDE_CODE_SESSION_ID: "", FUSION_INLINE_GUARD_STATE: path.join(dir, "missing-guard") }) });
  assert.strictEqual(report.sessionId, null);
  assert.strictEqual(report.guard, null);
  assert.match(renderSessionReport(report), /no dispatches recorded/);
});

test("--trace joins exact Grok and approximate Codex jobs into dispatch time order", (t) => {
  const dir = sandbox(t);
  const fixture = writeTraceFixture(dir);
  const result = run({ cwd: dir, codexState: fixture.codexState }, ["--trace", "--session", "session-trace"], {
    CLAUDE_CODE_SESSION_ID: "different-session",
    FUSION_INLINE_GUARD_STATE: fixture.guardStateDir,
    GROK_COMPANION_DATA: fixture.grokDataDir
  });
  assert.strictEqual(result.status, 0, result.stderr);
  const rows = result.stdout.split("\n").filter((line) => line.startsWith("2026-07-10T"));
  assert.deepStrictEqual(rows.map((row) => row.split(" | ").slice(0, 3)), [
    ["2026-07-10T10:00:00.000Z", "dispatch", "grok"],
    ["2026-07-10T10:04:00.000Z", "engine job", "grok"],
    ["2026-07-10T10:06:00.000Z", "engine job", "codex (approximate)"],
    ["2026-07-10T10:10:00.000Z", "dispatch", "codex"]
  ]);
  assert.match(result.stdout, /grok-model@high \| done/);
  assert.match(result.stdout, /codex-model@xhigh \| done/);
  assert.match(result.stdout, /codex \(approximate\)/);
  assert.doesNotMatch(result.stdout, /outside-model/);
});

test("--trace --json returns the session timeline shape", (t) => {
  const dir = sandbox(t);
  const fixture = writeTraceFixture(dir);
  const result = run({ cwd: dir, codexState: fixture.codexState }, ["--trace", "--session", "session-trace", "--json"], {
    FUSION_INLINE_GUARD_STATE: fixture.guardStateDir,
    GROK_COMPANION_DATA: fixture.grokDataDir
  });
  assert.strictEqual(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.strictEqual(data.available, true);
  assert.strictEqual(data.sessionId, "session-trace");
  assert.strictEqual(data.workspaceRoot, dir);
  assert.ok(Array.isArray(data.timeline));
  assert.deepStrictEqual(data.timeline.map((entry) => entry.source), ["dispatch", "engine job", "engine job", "dispatch"]);
  assert.deepStrictEqual(data.timeline[0], {
    time: "2026-07-10T10:00:00.000Z",
    source: "dispatch",
    lane: "grok",
    subagentType: "grok:grok-rescue",
    description: "first dispatch"
  });
  assert.deepStrictEqual(data.timeline[1], {
    time: "2026-07-10T10:04:00.000Z",
    source: "engine job",
    engine: "grok",
    join: "exact",
    jobId: "grok-exact",
    model: "grok-model",
    effort: "high",
    status: "done"
  });
  assert.deepStrictEqual(data.timeline[2], {
    time: "2026-07-10T10:06:00.000Z",
    source: "engine job",
    engine: "codex",
    join: "approximate",
    jobId: "codex-approximate",
    model: "codex-model",
    effort: "xhigh",
    status: "done"
  });
});

test("--trace uses canonical Codex session ids exactly and keeps legacy time fallback isolated", (t) => {
  const dir = sandbox(t);
  const fixture = writeTraceFixture(dir);
  writeCodexJob(fixture.codexState, dir, "codex-exact", {
    status: "done",
    sessionId: "session-trace",
    createdAt: "2026-07-10T12:00:00.000Z",
    request: { model: "exact-model", effort: "high" }
  });
  writeCodexJob(fixture.codexState, dir, "codex-other-session", {
    status: "done",
    sessionId: "other-session",
    createdAt: "2026-07-10T10:08:00.000Z",
    request: { model: "other-model", effort: "high" }
  });
  writeCodexJob(fixture.codexState, dir, "codex-session-alias", {
    status: "done",
    sessionId: "",
    claudeSessionId: "session-trace",
    createdAt: "2026-07-10T13:00:00.000Z",
    request: { model: "alias-model", effort: "high" }
  });

  const result = run({ cwd: dir, codexState: fixture.codexState }, ["--trace", "--session", "session-trace", "--json"], {
    FUSION_INLINE_GUARD_STATE: fixture.guardStateDir,
    GROK_COMPANION_DATA: fixture.grokDataDir
  });
  assert.strictEqual(result.status, 0, result.stderr);
  const codexEntries = JSON.parse(result.stdout).timeline.filter((entry) => entry.engine === "codex");
  assert.deepStrictEqual(codexEntries.map((entry) => [entry.model, entry.join]), [
    ["codex-model", "approximate"],
    ["exact-model", "exact"],
    ["alias-model", "exact"]
  ]);
  assert.ok(!codexEntries.some((entry) => entry.model === "other-model"));
});

test("--trace includes Codex jobs from a sibling worktree in the same repository", (t) => {
  const dir = sandbox(t);
  const { main, sibling } = createSiblingWorktree(dir);
  const fixture = writeTraceFixture(main);
  writeCodexJob(fixture.codexState, sibling, "codex-sibling", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-10T10:07:00.000Z",
    request: { model: "sibling-model", effort: "high" }
  });

  const result = run({ cwd: main, codexState: fixture.codexState }, ["--trace", "--session", "session-trace"], {
    FUSION_INLINE_GUARD_STATE: fixture.guardStateDir,
    GROK_COMPANION_DATA: fixture.grokDataDir
  });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /sibling-model@high \| done/);
});

test("--prune-dead dry run lists only workspace dirs whose every job cwd is gone", (t) => {
  const dir = sandbox(t);
  const codexState = path.join(dir, "codex-state");
  const grokDataDir = path.join(dir, "grok-data");
  const goneCodexRoot = path.join(dir, "gone-codex-root");
  const goneGrokCwd = path.join(dir, "gone-grok-cwd");

  writeCodexJob(codexState, goneCodexRoot, "dead-codex", { status: "done", jobClass: "task", createdAt: "2026-07-01T00:00:00.000Z" });
  writeCodexJob(codexState, dir, "live-codex", { status: "done", jobClass: "task", createdAt: "2026-07-01T00:00:00.000Z" });

  writeGrokJob(grokDataDir, goneGrokCwd, "dead-grok-1", { status: "done", mode: "consult", createdAt: "2026-07-01T00:00:00.000Z" });
  writeGrokJob(grokDataDir, goneGrokCwd, "dead-grok-2", { status: "error", mode: "consult", createdAt: "2026-07-01T00:00:00.000Z" });
  writeGrokJob(grokDataDir, dir, "live-cwd-grok", { status: "done", mode: "consult", createdAt: "2026-07-01T00:00:00.000Z" });
  writeGrokJob(grokDataDir, goneGrokCwd, "running-grok", { status: "running", mode: "consult", createdAt: "2026-07-01T00:00:00.000Z" });

  const result = run({ cwd: dir, codexState }, ["--prune-dead", "--json"], { GROK_COMPANION_DATA: grokDataDir });
  assert.strictEqual(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.strictEqual(data.applied, false);
  assert.strictEqual(data.dead.codex.length, 1);
  assert.strictEqual(data.dead.codex[0].jobCount, 1);
  assert.match(data.dead.codex[0].dir, /codex-state/);

  assert.strictEqual(data.dead.grok.length, 0);

  const goneGrokWorkspace = path.join(grokDataDir, "state", grokWorkspaceSlug(goneGrokCwd));
  assert.ok(fs.existsSync(goneGrokWorkspace), "the running job keeps its workspace out of the dead list entirely");

  const text = renderPruneReport(data);
  assert.match(text, /## Codex\n\n- .*\(1 job\)/);
  assert.match(text, /## Grok\n\nno dead workspace directories found/);
  assert.match(text, /dry run: rerun with --prune-dead --yes/);
});

test("--prune-dead --yes removes only the all-dead workspace dirs and spares live ones", (t) => {
  const dir = sandbox(t);
  const codexState = path.join(dir, "codex-state");
  const grokDataDir = path.join(dir, "grok-data");
  const goneGrokCwd = path.join(dir, "gone-grok-cwd-2");

  writeCodexJob(codexState, path.join(dir, "gone-codex-root-2"), "dead-codex", {
    status: "error",
    jobClass: "task",
    createdAt: "2026-07-01T00:00:00.000Z"
  });
  writeCodexJob(codexState, dir, "live-codex", { status: "done", jobClass: "task", createdAt: "2026-07-01T00:00:00.000Z" });
  writeGrokJob(grokDataDir, goneGrokCwd, "dead-grok", { status: "done", mode: "consult", createdAt: "2026-07-01T00:00:00.000Z" });
  writeGrokJob(grokDataDir, dir, "live-cwd-grok", { status: "done", mode: "consult", createdAt: "2026-07-01T00:00:00.000Z" });

  const before = findDeadWorkspaces({
    FUSION_CODEX_STATE: codexState,
    GROK_COMPANION_DATA: grokDataDir
  });
  assert.strictEqual(before.codex.length, 1);
  assert.strictEqual(before.grok.length, 1);

  const liveCodexWorkspaceDirs = fs
    .readdirSync(codexState)
    .map((entry) => path.join(codexState, entry))
    .filter((entryDir) => entryDir !== before.codex[0].dir);
  const liveGrokWorkspaceDir = path.join(grokDataDir, "state", grokWorkspaceSlug(dir));

  const result = run({ cwd: dir, codexState }, ["--prune-dead", "--yes", "--json"], { GROK_COMPANION_DATA: grokDataDir });
  assert.strictEqual(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.strictEqual(data.applied, true);
  assert.strictEqual(data.dead.codex.length, 1);
  assert.strictEqual(data.dead.grok.length, 1);

  assert.strictEqual(fs.existsSync(before.codex[0].dir), false);
  assert.strictEqual(fs.existsSync(before.grok[0].dir), false);
  for (const stillThere of liveCodexWorkspaceDirs) {
    assert.ok(fs.existsSync(stillThere), `${stillThere} should survive the prune`);
  }
  assert.ok(fs.existsSync(liveGrokWorkspaceDir), "the live-cwd grok workspace should survive the prune");

  const after = findDeadWorkspaces({ FUSION_CODEX_STATE: codexState, GROK_COMPANION_DATA: grokDataDir });
  assert.strictEqual(after.codex.length, 0);
  assert.strictEqual(after.grok.length, 0);
});

test("--prune-dead lists and removes unused acceptance observations", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const fusionData = path.join(dir, "fusion-data");
  const key = "retired-acceptance";
  const file = path.join(fusionData, "observations", key, "acceptance.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{\"jobId\":\"obsolete\"}\n");

  const dryRun = run({ cwd: dir, codexState: stateRoot }, ["--prune-dead", "--json"], { FUSION_DATA_DIR: fusionData });
  assert.strictEqual(dryRun.status, 0, dryRun.stderr);
  assert.deepStrictEqual(JSON.parse(dryRun.stdout).dead.acceptance, [{ key, file }]);
  assert.ok(fs.existsSync(file));

  const confirmed = run({ cwd: dir, codexState: stateRoot }, ["--prune-dead", "--yes", "--json"], { FUSION_DATA_DIR: fusionData });
  assert.strictEqual(confirmed.status, 0, confirmed.stderr);
  assert.deepStrictEqual(JSON.parse(confirmed.stdout).dead.acceptance, [{ key, file }]);
  assert.strictEqual(fs.existsSync(file), false);
});

test("prune-dead lists old dead observation directories and orphan Cursor runs, then removes only those", (t) => {
  const dir = sandbox(t);
  const state = path.join(dir, "state");
  const fusion = path.join(dir, "fusion");
  const cursor = path.join(dir, "cursor");
  const gone = path.join(dir, "gone");
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  const hourOld = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const observationDir = path.join(fusion, "observations", "dead-key");
  fs.mkdirSync(observationDir, { recursive: true });
  const observationFile = path.join(observationDir, "model-audit.jsonl");
  fs.writeFileSync(observationFile, `${JSON.stringify({ jobId: "removed-job", workspaceRoot: gone })}\n`);
  fs.utimesSync(observationFile, old, old);
  fs.utimesSync(observationDir, old, old);
  const liveObservationDir = path.join(fusion, "observations", "live-key");
  fs.mkdirSync(liveObservationDir, { recursive: true });
  const liveObservationFile = path.join(liveObservationDir, "model-audit.jsonl");
  fs.writeFileSync(liveObservationFile, `${JSON.stringify({ jobId: "live-job", workspaceRoot: dir })}\n`);
  fs.utimesSync(liveObservationFile, old, old);
  fs.utimesSync(liveObservationDir, old, old);
  const orphan = path.join(cursor, "runs", "orphan");
  const retained = path.join(cursor, "runs", "retained");
  fs.mkdirSync(orphan, { recursive: true });
  fs.mkdirSync(retained, { recursive: true });
  fs.utimesSync(orphan, hourOld, hourOld);
  fs.utimesSync(retained, hourOld, hourOld);
  writeCursorJob(cursor, dir, "retained", { status: "done" });
  const env = { FUSION_DATA_DIR: fusion, CURSOR_COMPANION_DATA: cursor };
  const dry = run({ cwd: dir, codexState: state }, ["--prune-dead", "--json"], env);
  assert.strictEqual(dry.status, 0, dry.stderr);
  assert.deepStrictEqual(JSON.parse(dry.stdout).dead.observations.map((item) => item.dir), [observationDir]);
  assert.deepStrictEqual(JSON.parse(dry.stdout).dead.cursorRuns.map((item) => item.dir), [orphan]);
  assert.match(renderPruneReport(JSON.parse(dry.stdout)), /dead-key/);
  assert.match(renderPruneReport(JSON.parse(dry.stdout)), /orphan/);
  assert.ok(fs.existsSync(observationDir) && fs.existsSync(orphan));
  const yes = run({ cwd: dir, codexState: state }, ["--prune-dead", "--yes", "--json"], env);
  assert.strictEqual(yes.status, 0, yes.stderr);
  assert.ok(!fs.existsSync(observationDir) && !fs.existsSync(orphan));
  assert.ok(fs.existsSync(retained));
  assert.ok(fs.existsSync(liveObservationDir));
});

test("automatic sidecar retention runs once per day and spares recorded jobs", (t) => {
  const dir = sandbox(t);
  const state = path.join(dir, "state");
  const fusion = path.join(dir, "fusion");
  const old = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000);
  const add = (key, id) => {
    const folder = path.join(fusion, "observations", key);
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, "model-audit.jsonl");
    fs.writeFileSync(file, `${JSON.stringify({ jobId: id, workspaceRoot: dir })}\n`);
    fs.utimesSync(file, old, old);
    fs.utimesSync(folder, old, old);
    return folder;
  };
  const stale = add("stale", "missing");
  const live = add("live", "c".repeat(32));
  writeCodexJob(state, dir, "c".repeat(32), { status: "done" });
  const env = { FUSION_CODEX_STATE: state, FUSION_DATA_DIR: fusion, GROK_COMPANION_DATA: path.join(dir, "grok"), CURSOR_COMPANION_DATA: path.join(dir, "cursor") };
  assert.deepStrictEqual(pruneOldObservationSidecars(env).map((item) => item.dir), [stale]);
  assert.ok(!fs.existsSync(stale) && fs.existsSync(live));
  const later = add("later", "later-missing");
  assert.deepStrictEqual(pruneOldObservationSidecars(env), []);
  assert.ok(fs.existsSync(later));
});

test("stats pruning compacts oversized rollup and token journals without changing JSON output", (t) => {
  const dir = sandbox(t);
  const state = path.join(dir, "state");
  const fusion = path.join(dir, "fusion");
  const workers = path.join(dir, "workers");
  const jobId = "compacted-token-job";
  writeCodexJob(state, dir, jobId, {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-02T06:00:00.000Z",
    startedAt: "2026-07-02T06:00:01.000Z",
    finishedAt: "2026-07-02T06:00:04.000Z"
  });
  const latestUsage = {
    schemaVersion: 1,
    jobId,
    engine: "codex",
    workspaceRoot: dir,
    availability: "available",
    tokenUsage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 30, reasoningOutputTokens: 5, totalTokens: 130 },
    observedAt: "2026-07-02T06:00:10.000Z"
  };
  const tokenFile = writeTokenUsage(fusion, dir, [latestUsage]);
  fs.mkdirSync(workers, { recursive: true });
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
    count: 7,
    wallClockMsSum: 7000,
    outputTokensSum: 70,
    uncachedTokensSum: 80,
    cacheReadInputTokensSum: 90,
    retirementIds: [`fusion-${"a".repeat(24)}`]
  };
  fs.writeFileSync(rollupFile, `${JSON.stringify(rollupBase)}\n`);
  const env = { FUSION_DATA_DIR: fusion, FUSION_WORKER_STATE_DIR: workers };
  const before = run({ cwd: dir, codexState: state }, ["--all", "--json"], env);
  assert.strictEqual(before.status, 0, before.stderr);
  assert.strictEqual(JSON.parse(before.stdout).retiredWorkers.totalJobs, 7);
  assert.strictEqual(JSON.parse(before.stdout).codex.tokenUsage.totals.totalTokens, 130);

  const padding = "x".repeat(1000);
  for (let index = 0; index < 3800; index += 1) {
    fs.appendFileSync(tokenFile, `${JSON.stringify({
      ...latestUsage,
      availability: "unavailable",
      tokenUsage: null,
      observedAt: new Date(Date.parse("2026-07-02T05:00:00.000Z") + index).toISOString(),
      padding
    })}\n`);
    fs.appendFileSync(rollupFile, `${JSON.stringify({ ...rollupBase, count: 0, wallClockMsSum: 0, outputTokensSum: 0, uncachedTokensSum: 0, cacheReadInputTokensSum: 0, retirementIds: [], padding })}\n`);
  }
  const oversizedToken = fs.statSync(tokenFile).size;
  const oversizedRollup = fs.statSync(rollupFile).size;
  assert.ok(oversizedToken > 4 * 1024 * 1024);
  assert.ok(oversizedRollup > 4 * 1024 * 1024);

  const after = run({ cwd: dir, codexState: state }, ["--all", "--json"], env);
  assert.strictEqual(after.status, 0, after.stderr);
  assert.strictEqual(after.stdout, before.stdout);
  assert.ok(fs.statSync(tokenFile).size < oversizedToken);
  assert.ok(fs.statSync(rollupFile).size < oversizedRollup);
  assert.strictEqual(fs.readFileSync(tokenFile, "utf8").trim().split("\n").length, 1);
  assert.strictEqual(fs.readFileSync(rollupFile, "utf8").trim().split("\n").length, 1);
});

test("model audit batch loads and rewrites a sidecar once while preserving rank", (t) => {
  const dir = sandbox(t);
  const file = path.join(dir, "observations", "model-audit.jsonl");
  const read = fs.readFileSync;
  const rename = fs.renameSync;
  let reads = 0;
  let writes = 0;
  fs.readFileSync = function (...args) { if (args[0] === file) reads += 1; return read.apply(this, args); };
  fs.renameSync = function (...args) { if (args[1] === file) writes += 1; return rename.apply(this, args); };
  try {
    assert.strictEqual(appendModelAuditObservations(file, [
      { jobId: "one", source: "argv", model: "a" },
      { jobId: "one", source: "rollout-turn-context", model: "b" },
      { jobId: "two", source: "argv", model: "c" }
    ]), true);
  } finally { fs.readFileSync = read; fs.renameSync = rename; }
  assert.strictEqual(reads, 1);
  assert.strictEqual(writes, 1);
  assert.deepStrictEqual(fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line).model), ["b", "c"]);
});

test("pruneDeadWorkspaces never touches a workspace with any running job even without a live cwd", (t) => {
  const dir = sandbox(t);
  const grokDataDir = path.join(dir, "grok-data");
  const goneCwd = path.join(dir, "gone-cwd-3");
  writeGrokJob(grokDataDir, goneCwd, "finished", { status: "done", mode: "consult", createdAt: "2026-07-01T00:00:00.000Z" });
  writeGrokJob(grokDataDir, goneCwd, "still-running", { status: "running", mode: "consult", createdAt: "2026-07-01T00:00:00.000Z" });

  const env = { GROK_COMPANION_DATA: grokDataDir, FUSION_CODEX_STATE: path.join(dir, "missing-codex") };
  const dead = findDeadWorkspaces(env);
  assert.strictEqual(dead.grok.length, 0);

  const applied = pruneDeadWorkspaces({ env, yes: true });
  assert.strictEqual(applied.dead.grok.length, 0);
  assert.ok(fs.existsSync(path.join(grokDataDir, "state", grokWorkspaceSlug(goneCwd))));
});

test("WORKSPACE_ENGINE_DESCRIPTORS covers every peer engine", () => {
  const ids = WORKSPACE_ENGINE_DESCRIPTORS.map((descriptor) => descriptor.id);
  assert.deepStrictEqual(ids.sort(), ["agy", "codex", "cursor", "devin", "grok", "opencode"]);
});

test("prune-dead treats any unreadable job record as unsafe for the whole workspace", (t) => {
  const dir = sandbox(t);
  const codexState = path.join(dir, "codex-state");
  const workspaceDir = path.join(codexState, "unsafe-workspace");
  const jobsDir = path.join(workspaceDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobsDir, "dead.json"),
    JSON.stringify({ id: "dead", workspaceRoot: path.join(dir, "gone"), status: "done" })
  );
  fs.mkdirSync(path.join(jobsDir, "unreadable.json"));

  const env = { FUSION_CODEX_STATE: codexState, GROK_COMPANION_DATA: path.join(dir, "missing-grok") };
  assert.deepStrictEqual(findDeadWorkspaces(env).codex, []);
  assert.deepStrictEqual(pruneDeadWorkspaces({ env, yes: true }).dead.codex, []);
  assert.ok(fs.existsSync(workspaceDir));
});

test("prune-dead requires every terminal record to carry an absolute missing cwd", (t) => {
  const dir = sandbox(t);
  const codexState = path.join(dir, "codex-state");
  writeCodexJob(codexState, undefined, "missing-cwd", { status: "done" });
  writeCodexJob(codexState, "", "empty-cwd", { status: "error" });
  writeCodexJob(codexState, "relative/workspace", "relative-cwd", { status: "cancelled" });

  const env = { FUSION_CODEX_STATE: codexState, GROK_COMPANION_DATA: path.join(dir, "missing-grok") };
  assert.deepStrictEqual(findDeadWorkspaces(env).codex, []);
  assert.deepStrictEqual(pruneDeadWorkspaces({ env, yes: true }).dead.codex, []);
  assert.strictEqual(fs.readdirSync(codexState).length, 3);
});

test("prune-dead revalidates directory mtime, file membership, and running state immediately before removal", (t) => {
  const dir = sandbox(t);
  const codexState = path.join(dir, "codex-state");
  writeCodexJob(codexState, path.join(dir, "gone-a"), "dead-a", { status: "done" });
  writeCodexJob(codexState, path.join(dir, "gone-b"), "dead-b", { status: "error" });
  const env = { FUSION_CODEX_STATE: codexState, GROK_COMPANION_DATA: path.join(dir, "missing-grok") };
  const candidates = findDeadWorkspaces(env).codex;
  assert.strictEqual(candidates.length, 2);

  const changedMtimeWorkspace = candidates[0].workspace;
  const result = pruneDeadWorkspaces({
    env,
    yes: true,
    beforeRemove(candidate) {
      const jobsDir = path.join(candidate.dir, "jobs");
      if (candidate.workspace === changedMtimeWorkspace) {
        const future = new Date(Date.now() + 60000);
        fs.utimesSync(jobsDir, future, future);
      } else {
        fs.writeFileSync(
          path.join(jobsDir, "new-running.json"),
          JSON.stringify({ id: "new-running", workspaceRoot: path.join(dir, "gone-b"), status: "running" })
        );
      }
    }
  });

  assert.deepStrictEqual(result.dead.codex, []);
  for (const candidate of candidates) {
    assert.ok(fs.existsSync(candidate.dir));
  }
});

test("--session explicitly reports unavailable data when the session id is unset", (t) => {
  const dir = sandbox(t);
  const report = buildSessionReport({
    env: {
      CLAUDE_CODE_SESSION_ID: "",
      FUSION_DATA_DIR: path.join(dir, "fusion-data"),
      FUSION_INLINE_GUARD_STATE: path.join(dir, "guard"),
      FUSION_CODEX_STATE: path.join(dir, "codex"),
      GROK_COMPANION_DATA: path.join(dir, "grok")
    }
  });
  assert.strictEqual(report.available, false);
  assert.match(report.reason, /CLAUDE_CODE_SESSION_ID is unset/);
  assert.strictEqual(report.engines.codex.available, false);
  assert.strictEqual(report.engines.grok.available, false);
  assert.strictEqual(report.engines.cursor.available, false);
  const rendered = renderSessionReport(report);
  assert.match(rendered, /Session data unavailable: CLAUDE_CODE_SESSION_ID is unset/);
  assert.doesNotMatch(rendered, /Total jobs: 0/);
});

function writeModelAudit(fusionData, workspaceRoot, observations) {
  const workspaceKey = createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 16);
  const file = path.join(fusionData, "observations", workspaceKey, "model-audit.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, observations.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return file;
}

function writeTerminalLedger(stateRoot, workspaceRoot, records, { sessionId = "session-ledger" } = {}) {
  fs.mkdirSync(stateRoot, { recursive: true });
  const workspaceKey = createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 16);
  const repositoryKey = fusionRepositoryKey(workspaceRoot);
  const file = path.join(stateRoot, `codex-jobs-monitor-announced.${sessionId}.${workspaceKey}.json`);
  fs.writeFileSync(
    file,
    `${JSON.stringify({
      schemaVersion: 3,
      engine: "codex",
      workspaceRoot,
      repositoryKey,
      updatedAt: "2026-07-14T00:00:00.000Z",
      keys: records.map((record) => `${record.jobId}:${record.transportStatus}`),
      records: records.map((record) => ({ repositoryKey, ...record }))
    })}\n`
  );
  return file;
}

function writeTokenUsage(fusionData, workspaceRoot, observations) {
  const workspaceKey = createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 16);
  const file = path.join(fusionData, "observations", workspaceKey, "token-usage.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${observations.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return file;
}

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

function createTerminalWorker({ taskId, env, workspaceRoot, peerEngine = null, peerJobId = null }) {
  createWorkerRecord({ taskId, sessionId: "session-settlement", dispatchToolUseId: `tool-${taskId}`, agentType: "fusion:claude-worker", workspaceRoot, limits: {} }, env);
  updateWorkerRecord(taskId, env, (record) => ({
    ...record,
    transportStatus: "done",
    ...(peerEngine ? { peerEngine } : {}),
    ...(peerJobId ? { peerJobId, peerTransportStatus: "done" } : {})
  }));
}

test("direct --json emits the Fusion stats JSON report", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  writeCodexJob(stateRoot, dir, "direct-json", { status: "done", jobClass: "task", createdAt: "2026-07-25T00:00:00.000Z" });

  const result = runDirect({ cwd: dir, codexState: stateRoot }, ["--json"]);

  assert.strictEqual(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.strictEqual(report.scope, dir);
  assert.strictEqual(report.codex.totalJobs, 1);
});

test("direct --audit prints the audit report", (t) => {
  const dir = sandbox(t);

  const result = runDirect({ cwd: dir, codexState: path.join(dir, "missing") }, ["--audit"]);

  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /# Fusion inline audit/);
});

test("direct --help prints usage without loading a report", (t) => {
  const dir = sandbox(t);
  const result = runDirect({ cwd: dir, codexState: path.join(dir, "missing") }, ["--help"]);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Usage: fusion-stats\.mjs/);
  assert.match(result.stdout, /--unsettled \[--days <positive integer> \| --all\] \[--json\]/);
});

test("direct fixed report flags and audit days run without a transport", (t) => {
  const dir = sandbox(t);
  const env = { cwd: dir, codexState: path.join(dir, "missing") };
  for (const [args, heading] of [
    [["--unsettled"], /# Fusion unsettled/],
    [["--unsettled", "--days", "3"], /# Fusion unsettled/],
    [["--unsettled", "--all"], /# Fusion unsettled/],
    [["--all"], /# Fusion stats/],
    [["--identities", "--by-day"], /# Fusion stats/],
    [["--audit", "--days", "3"], /# Fusion inline audit/]
  ]) {
    const result = runDirect(env, args);
    assert.strictEqual(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stdout, heading);
  }
  assert.strictEqual(isStrictDirectReportOrMaintenanceArguments(["--audit", "--days", "3"]), true);
  assert.strictEqual(isStrictDirectReportOrMaintenanceArguments(["--audit", "--days", "3", "--days", "4"]), false);
  assert.strictEqual(isStrictDirectReportOrMaintenanceArguments(["--audit", "--days", "text"]), false);
  assert.strictEqual(isStrictDirectReportOrMaintenanceArguments(["--unsettled", "--days", "3"]), true);
  assert.strictEqual(isStrictDirectReportOrMaintenanceArguments(["--unsettled", "--all"]), true);
  for (const days of ["0", "-1", "+1", "1.5", "1x", "9007199254740992"]) {
    assert.strictEqual(isStrictDirectReportOrMaintenanceArguments(["--unsettled", "--days", days]), false);
    const result = runDirect(env, ["--unsettled", "--days", days]);
    assert.notStrictEqual(result.status, 0, days);
  }
  assert.strictEqual(isStrictDirectReportOrMaintenanceArguments(["--unsettled", "--days", "3", "--days", "4"]), false);
});

test("bare direct invocation prints the Fusion stats report", (t) => {
  const dir = sandbox(t);

  const result = runDirect({ cwd: dir, codexState: path.join(dir, "missing") });

  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /# Fusion stats/);
});

test("direct --json --all emits the all-workspace JSON report", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  writeCodexJob(stateRoot, path.join(dir, "other-workspace"), "direct-all", { status: "done", jobClass: "task", createdAt: "2026-07-25T00:00:00.000Z" });

  const result = runDirect({ cwd: dir, codexState: stateRoot }, ["--json", "--all"]);

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(JSON.parse(result.stdout).codex.totalJobs, 1);
});

test("direct --prune-dead runs against fixture state", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  writeCodexJob(stateRoot, path.join(dir, "gone-workspace"), "direct-prune", { status: "done", jobClass: "task", createdAt: "2026-07-25T00:00:00.000Z" });

  const result = runDirect({ cwd: dir, codexState: stateRoot }, ["--prune-dead"]);

  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /# Fusion dead workspace prune \(dry run\)/);
  assert.match(result.stdout, /codex-state/);
});

test("direct --session requires the raw-args transport", (t) => {
  const dir = sandbox(t);

  const result = runDirect({ cwd: dir, codexState: path.join(dir, "missing") }, ["--session", "123e4567-e89b-12d3-a456-426614174000"]);

  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(result.stderr, `Fusion stats requests must be supplied through --raw-args-token. [fusion:${messageCode("stats.request-error")}]\n`);
});

test("direct --source without --record fails argument validation", (t) => {
  const dir = sandbox(t);

  const result = runDirect({ cwd: dir, codexState: path.join(dir, "missing") }, ["--source", "main-loop"]);

  assert.strictEqual(result.status, 2);
  assert.strictEqual(result.stderr, "Usage: --source: cannot be used with this request\n");
});

test("direct report requests reject unsupported flags", (t) => {
  const dir = sandbox(t);

  const result = runDirect({ cwd: dir, codexState: path.join(dir, "missing") }, ["--json", "--bogus"]);

  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(result.status, 2);
  assert.strictEqual(result.stderr, "Usage: --bogus: unknown argument\n");
});

test("stats validates all arguments before reading state or writing a verdict", (t) => {
  const dir = sandbox(t);
  const state = path.join(dir, "state");
  const id = "a".repeat(32);
  const file = writeCodexJob(state, dir, id, { status: "done" });
  const before = fs.readFileSync(file, "utf8");
  for (const args of [["--audit", "--bogus"], ["--audit", "--record", `${id}=accepted`], ["--record", `${id}=accepted`, "--bogus"], ["--record", "bad=accepted"], ["--record", "=accepted"], ["--record"], ["--audit", "--days"]]) {
    const result = run({ cwd: dir, codexState: state }, args);
    if (args[1] === "bad=accepted") {
      assert.strictEqual(result.status, 1, result.stderr);
      assert.match(result.stderr, /Engine job bad was not found/);
      assert.match(result.stderr, /^state: error$/m);
    } else {
      assert.strictEqual(result.status, 2, result.stderr);
      assert.match(result.stderr, /^Usage: /);
      assert.strictEqual(result.stderr.trim().split("\n").length, 1);
    }
    assert.strictEqual(result.stdout, "");
    assert.strictEqual(fs.readFileSync(file, "utf8"), before);
  }
});

test("nonterminal Codex and Grok settlements explain when to retry", (t) => {
  const dir = sandbox(t);
  const state = path.join(dir, "state");
  const grok = path.join(dir, "grok");
  const codexId = "a".repeat(32);
  const grokId = "b".repeat(32);
  const file = writeCodexJob(state, dir, codexId, { status: "running" });
  writeGrokJob(grok, dir, grokId, { status: "running" });
  for (const [id, engine] of [[codexId, "Codex"], [grokId, "Grok"]]) {
    const result = run({ cwd: dir, codexState: state }, ["--record", `${id}=accepted`], { GROK_COMPANION_DATA: grok });
    assert.strictEqual(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`${engine} job ${id} is not terminal`));
    assert.strictEqual(result.stderr.trim().split("\n").length, 1);
  }
  assert.strictEqual(JSON.parse(fs.readFileSync(file, "utf8")).acceptance, undefined);
});

test("direct report requests reject duplicate flags", (t) => {
  const dir = sandbox(t);

  const result = runDirect({ cwd: dir, codexState: path.join(dir, "missing") }, ["--json", "--json"]);

  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /Fusion stats requests must be supplied through --raw-args-token\./);
});

test("--messages renders every registry entry with its computed digest", (t) => {
  const dir = sandbox(t);
  const first = MESSAGE_REGISTRY[0];
  const last = MESSAGE_REGISTRY.at(-1);

  const result = runDirect({ cwd: dir, codexState: path.join(dir, "missing") }, ["--messages"]);

  assert.strictEqual(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.strictEqual(lines.length, MESSAGE_REGISTRY.length);
  assert.ok(lines.includes(`[fusion:${messageCode(first.slug)}] ${first.slug} - ${first.description}`));
  assert.ok(lines.includes(`[fusion:${messageCode(last.slug)}] ${last.slug} - ${last.description}`));
  assert.deepStrictEqual(lines.map((line) => Number(line.match(/^\[fusion:(\d{4})\]/)?.[1])), [...lines.map((line) => Number(line.match(/^\[fusion:(\d{4})\]/)?.[1]))].sort((left, right) => left - right));
});

test("--message renders recorded digest occurrences and unrecorded message kinds", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "inline-guard-audit");
  const entry = MESSAGE_REGISTRY[0];
  const unrecorded = MESSAGE_REGISTRY[1];
  const code = messageCode(entry.slug);
  writeGuardAuditEvents(auditDir, "2026-08-01", [
    { schemaVersion: 1, at: "2026-08-01T10:00:00.000Z", session: "session-earlier", event: "warn", messageCode: code },
    { schemaVersion: 1, at: "2026-08-01T11:00:00.000Z", session: "session-later", event: "deny", messageCode: code },
    { schemaVersion: 1, at: "2026-08-01T12:00:00.000Z", session: "session-untagged", event: "deny" }
  ]);

  const env = { FUSION_INLINE_GUARD_AUDIT_DIR: auditDir };
  const result = runDirect({ cwd: dir, codexState: path.join(dir, "missing") }, ["--message", String(code)], env);

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, `[fusion:${code}] ${entry.slug} - ${entry.description}\nOccurrences: 2\n2026-08-01T11:00:00.000Z  session-later  deny\n2026-08-01T10:00:00.000Z  session-earlier  warn\n`);

  const unrecordedResult = runDirect({ cwd: dir, codexState: path.join(dir, "missing") }, ["--message", String(messageCode(unrecorded.slug))], env);

  assert.strictEqual(unrecordedResult.status, 0, unrecordedResult.stderr);
  assert.strictEqual(unrecordedResult.stdout, `[fusion:${messageCode(unrecorded.slug)}] ${unrecorded.slug} - ${unrecorded.description}\nOccurrences are not recorded for this message kind.\n`);
});

test("--message rejects unknown digest codes with a --messages hint", (t) => {
  const dir = sandbox(t);
  const codes = new Set(MESSAGE_REGISTRY.map((entry) => messageCode(entry.slug)));
  let unknownCode = 1000;
  while (codes.has(unknownCode)) {
    unknownCode += 1;
  }

  const result = runDirect({ cwd: dir, codexState: path.join(dir, "missing") }, ["--message", String(unknownCode)]);

  assert.strictEqual(result.status, 1);
  assert.strictEqual(result.stdout, "");
  assert.strictEqual(result.stderr, `Unknown fusion message code ${unknownCode}. Run --messages to list every fusion message digest.\n`);
});

test("message digest direct arguments satisfy the strict report allowlist", () => {
  assert.strictEqual(isStrictDirectReportOrMaintenanceArguments(["--messages"]), true);
  assert.strictEqual(isStrictDirectReportOrMaintenanceArguments(["--message", "1234"]), true);
  assert.strictEqual(isStrictDirectReportOrMaintenanceArguments(["--message", "not-an-integer"]), false);
});

test("record grammar accepts consecutive mixed pairs, repeated flags, and the Stop command", () => {
  const ids = ["a", "b", "c"].map((letter) => `fusion-${letter.repeat(24)}`);
  const argv = ["--record", `${ids[0]}=accepted`, `${ids[1]}=rejected`, "--reason", "Verification failed.", "--record", `${ids[2]}=unverified`];
  assert.doesNotThrow(() => validateArgumentShape(argv));
  assert.strictEqual(isStrictDirectRecordArguments(argv), true);
  assert.deepStrictEqual(parseRecordArguments(argv).records.map(({ id, verdict, reason }) => ({ id, verdict, reason })), [
    { id: ids[0], verdict: "accepted", reason: null },
    { id: ids[1], verdict: "rejected", reason: "Verification failed." },
    { id: ids[2], verdict: "unverified", reason: null }
  ]);
  const command = settlementCommand(ids.map((taskId) => ({ taskId })));
  assert.strictEqual(command.match(/--record/g).length, 1);
  const printedArgs = command.slice(command.indexOf("--record")).replaceAll("accepted|rejected|unverified", "accepted").split(" ");
  assert.doesNotThrow(() => validateArgumentShape(printedArgs));
  assert.strictEqual(parseRecordArguments(printedArgs).records.length, 3);
  for (const invalid of ["invalid", `${ids[1]}=bogus`]) {
    assert.throws(() => parseRecordArguments(["--record", `${ids[0]}=accepted`, invalid]));
    assert.strictEqual(isStrictDirectRecordArguments(["--record", `${ids[0]}=accepted`, invalid]), false);
  }
});

test("worker elapsed stats sum continuation rounds and leave legacy spans unchanged", (t) => {
  const dir = sandbox(t);
  const env = { ...process.env, FUSION_WORKER_STATE_DIR: path.join(dir, "workers"), FUSION_DATA_DIR: path.join(dir, "data") };
  const worker = createWorkerRecord({ taskId: `fusion-${"d".repeat(24)}`, sessionId: "session-rounds", agentType: "fusion:claude-worker", workspaceRoot: dir }, env);
  let current = updateWorkerRecord(worker.taskId, env, (record) => ({ ...record, transportStatus: "done", acceptance: "accepted", startedAt: "2026-11-18T00:00:00.000Z", finishedAt: "2026-11-18T00:01:00.000Z" }));
  current = reopenWorkerContinuation(current, "2026-11-18T01:00:00.000Z");
  current = { ...current, transportStatus: "done", acceptance: "accepted", finishedAt: "2026-11-18T01:02:00.000Z" };
  current = reopenWorkerContinuation(current, "2026-11-18T05:00:00.000Z");
  current = updateWorkerRecord(worker.taskId, env, () => ({ ...current, transportStatus: "done", finishedAt: "2026-11-18T05:03:00.000Z" }));
  assert.strictEqual(workerElapsedMs(current), 360_000);
  assert.strictEqual(claudeWorkerStats({ all: true, env, cwd: dir }).meanWallClockSeconds, 360);
  const legacySpan = 18_180_000;
  for (const continuations of [[], [{ acceptance: "accepted" }], [{ startedAt: "invalid", finishedAt: current.finishedAt }]]) {
    const legacy = { ...current, continuations };
    assert.strictEqual(workerElapsedMs(legacy), legacySpan);
  }
});

test("Claude quota is excluded from semantic failure statistics", (t) => {
  const dir = sandbox(t);
  const env = { ...process.env, FUSION_WORKER_STATE_DIR: path.join(dir, "workers"), FUSION_DATA_DIR: path.join(dir, "data") };
  const worker = createWorkerRecord({ taskId: `fusion-${"e".repeat(24)}`, sessionId: "quota-session", agentType: "fusion:deep-reasoner", workspaceRoot: dir }, env);
  updateWorkerRecord(worker.taskId, env, (record) => ({ ...record, transportStatus: "failed", acceptance: "rejected", failureKind: "quota", infraFailure: true }));
  const stats = claudeWorkerStats({ all: true, env, cwd: dir });
  assert.deepStrictEqual(stats.infrastructureDeaths, { total: 1, byKind: { quota: 1 } });
  assert.strictEqual(stats.judgedExcludingInfrastructure.judged, 0);
});

test("--record settles a Fusion task and its Codex peer with direct strict argv", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"a".repeat(24)}`;
  const jobId = "b".repeat(32);
  const argsFile = path.join(dir, "codex-companion-args.json");
  const companion = writeCodexAcceptanceCompanion(dir);
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: jobId });

  writeCodexJob(stateRoot, dir, jobId, { status: "done", jobClass: "task" });

  const result = runDirect(
    { cwd: dir, codexState: stateRoot },
    ["--record", `${taskId}=accepted`],
    { ...env, FUSION_CODEX_COMPANION: companion, FUSION_TEST_CODEX_COMPANION_ARGS: argsFile }
  );

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, `Recorded accepted for Fusion worker task ${taskId}.\nRecorded accepted for Codex job ${jobId}.\n`);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(argsFile, "utf8")), ["record-acceptance", "--job-id", jobId, "--acceptance", "accepted", "--source", "main-loop"]);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "accepted");
});

function verifyCollectedWorkers(dir, env, sessionId) {
  const bash = { session_id: sessionId, cwd: dir, tool_name: "Bash", tool_use_id: "verify", tool_input: { command: "npm test" } };
  handleInlineDelegationHook({ ...bash, hook_event_name: "PreToolUse" }, env);
  return handleInlineDelegationHook({ ...bash, hook_event_name: "PostToolUse", tool_response: { exitCode: 0 } }, env);
}

test("verification acceptance and its rejection override reach the peer ledger", (t) => {
  const dir = sandbox(t);
  const runtime = { cwd: dir, codexState: path.join(dir, "codex-state") };
  const jobId = "b".repeat(32);
  const jobFile = writeCodexJob(runtime.codexState, dir, jobId, { status: "error", failureKind: "timeout" });
  const env = runtimeEnv(runtime, { FUSION_CODEX_COMPANION: writeCodexAcceptanceCompanion(dir, jobFile) });
  const taskId = `fusion-${"a".repeat(24)}`;
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: jobId });
  const collectedAt = new Date(Date.now() - 1000).toISOString();
  const pending = updateWorkerRecord(taskId, env, (record) => ({
    ...record, packageType: "implementation", verificationCommand: "npm test", awaitingVerdict: true, finishedAt: collectedAt, collectedAt
  }));
  const verify = () => verifyCollectedWorkers(dir, env, pending.sessionId);
  assert.deepStrictEqual(verify(), {});
  assert.deepStrictEqual(readWorkerRecord(taskId, env), pending);
  fs.writeFileSync(jobFile, JSON.stringify({ id: jobId, workspaceRoot: dir, status: "done" }));
  const advisory = verify().additionalContext;
  assert.ok(advisory.includes(`--record ${taskId}=rejected`));
  assert.strictEqual(readWorkerRecord(taskId, env).engineAcceptanceDelivery.status, "delivered");
  const acceptedPeer = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  assert.strictEqual(acceptedPeer.semanticStatus, "accepted");
  assert.strictEqual(acceptedPeer.semanticFailureMessage, "verification passed: npm test");
  const stats = buildFusionStats({ all: true, cwd: dir, env });
  assert.strictEqual(stats.verificationEvidence.accepted, 1);
  assert.strictEqual(stats.verificationEvidence.evidenced, 1);
  const override = advisory.split("To override, run: ")[1];
  const rejected = spawnSync(override, { cwd: dir, env, shell: true, encoding: "utf8" });
  assert.strictEqual(rejected.status, 0, rejected.stderr);
  assert.throws(() => acceptVerifiedWorker(pending, env), /changed before settlement/);
  assert.deepStrictEqual(verify(), {});
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "rejected");
  assert.strictEqual(JSON.parse(fs.readFileSync(jobFile, "utf8")).semanticStatus, "rejected");
});

test("automatic peer deliveries share a deadline and Stop retries timed out and pending jobs", async (t) => {
  const dir = sandbox(t);
  const runtime = { cwd: dir, codexState: path.join(dir, "codex-state") };
  const companion = writeCodexAcceptanceCompanion(dir);
  const env = runtimeEnv(runtime, { FUSION_CODEX_COMPANION: companion, FUSION_ACCEPTANCE_RETRY_BACKOFF_MS: "0" });
  const at = new Date(Date.now() - 1000).toISOString();
  const tasks = [];
  for (let index = 1; index <= 5; index++) {
    const taskId = `fusion-${String(index).padStart(24, "0")}`;
    const jobId = String(index).padStart(32, "0");
    writeCodexJob(runtime.codexState, dir, jobId, { status: "done" });
    createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: jobId });
    updateWorkerRecord(taskId, env, (record) => ({ ...record, packageType: "implementation", verificationCommand: "npm test", awaitingVerdict: true, collectedAt: at, finishedAt: at }));
    tasks.push(taskId);
  }
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const originalSpawnSync = childProcess.spawnSync;
  let timingOut = true;
  const delivery = t.mock.method(childProcess, "spawnSync", (bin, args, options) => {
    if (args[0] !== companion) return originalSpawnSync(bin, args, options);
    if (!timingOut) return { status: 0 };
    t.mock.timers.tick(options.timeout);
    return { status: null, error: { code: "ETIMEDOUT" } };
  });
  syncBuiltinESMExports();
  try {
    assert.match(verifyCollectedWorkers(dir, env, "session-settlement").additionalContext, /Peer acceptance delivery is pending/);
    const entries = tasks.map((id) => {
      const worker = readWorkerRecord(id, env);
      assert.equal(worker.acceptance, "accepted");
      return worker.engineAcceptanceDelivery.entries[0];
    });
    assert.match(entries[0].lastError, /timed out after 0\.5 seconds/);
    assert.equal(entries.at(-1).attempts, 0);
    timingOut = false;
    await handleLifecycleHook({ hook_event_name: "Stop", session_id: "session-settlement", cwd: dir, background_tasks: [] }, env);
    for (const [index, id] of tasks.entries()) {
      const retried = readWorkerRecord(id, env).engineAcceptanceDelivery;
      assert.equal(retried.status, "delivered");
      assert.equal(retried.entries[0].attempts, entries[index].attempts + 1);
    }
  } finally {
    delivery.mock.restore();
    syncBuiltinESMExports();
  }
});

test("--record settles a Codex collector task through the Codex ledger", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"c".repeat(24)}`;
  const jobId = "d".repeat(32);
  const argsFile = path.join(dir, "codex-companion-args.json");
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createWorkerRecord({ taskId, sessionId: "session-settlement", dispatchToolUseId: `tool-${taskId}`, agentType: "fusion:job-collector", workspaceRoot: dir, completionContract: "collector", limits: {} }, env);
  updateWorkerRecord(taskId, env, (record) => ({ ...record, transportStatus: "done", peerEngine: "codex", peerJobId: jobId, peerTransportStatus: "done" }));

  writeCodexJob(stateRoot, dir, jobId, { status: "done", jobClass: "task" });

  const result = runDirect(
    { cwd: dir, codexState: stateRoot },
    ["--record", `${taskId}=accepted`],
    { ...env, FUSION_CODEX_COMPANION: writeCodexAcceptanceCompanion(dir), FUSION_TEST_CODEX_COMPANION_ARGS: argsFile }
  );

  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(argsFile, "utf8")), ["record-acceptance", "--job-id", jobId, "--acceptance", "accepted", "--source", "main-loop"]);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "accepted");
});

for (const agentType of ["fusion:job-collector", "codex:codex-rescue"]) {
  for (const verdict of ["accepted", "rejected", "unverified"]) {
    test(`--record ${verdict} has identical linked ${agentType} ledger outcomes by task id and engine job id`, (t) => {
      const dir = sandbox(t);
      const taskId = `fusion-${"e".repeat(24)}`;
      const jobId = "f".repeat(32);
      const outcomes = [];
      for (const id of [taskId, jobId]) {
        const root = path.join(dir, id);
        fs.mkdirSync(root);
        const codexData = path.join(root, "codex-data");
        const stateRoot = path.join(codexData, "state");
        const env = {
          FUSION_WORKER_STATE_DIR: path.join(root, "worker-state"),
          CODEX_COMPANION_DATA: codexData
        };
        const jobFile = writeCodexJob(stateRoot, root, jobId, { status: "done", jobClass: "task" });
        env.FUSION_CODEX_COMPANION = writeCodexAcceptanceCompanion(root, jobFile);
        createWorkerRecord({ taskId, sessionId: "session-settlement", agentType, workspaceRoot: root, completionContract: agentType === "fusion:job-collector" ? "collector" : "execution" }, env);
        updateWorkerRecord(taskId, env, (record) => ({ ...record, transportStatus: "done", peerEngine: "codex", peerJobId: jobId, peerTransportStatus: "done", awaitingVerdict: true }));
        const reason = verdict === "rejected" ? "The result failed verification." : null;
        const failureKind = verdict === "rejected" ? "wrong_approach" : null;
        const result = run(
          { cwd: root, codexState: stateRoot },
          ["--record", `${id}=${verdict}`, ...(reason ? ["--reason", reason, "--failure-kind", failureKind] : []), "--json"],
          env
        );

        assert.strictEqual(result.status, 0, result.stderr);
        const worker = readWorkerRecord(taskId, env);
        const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
        assert.strictEqual(worker.acceptance, verdict);
        assert.strictEqual(worker.acceptanceSource, "main-loop");
        assert.strictEqual(worker.acceptanceReason, reason);
        assert.strictEqual(worker.acceptanceFailureKind, failureKind);
        assert.strictEqual(worker.awaitingVerdict, false);
        assert.ok(Number.isFinite(Date.parse(worker.acceptanceRecordedAt)));
        assert.strictEqual(job.semanticStatus, verdict);
        assert.strictEqual(job.acceptanceSource, "main-loop");
        assert.strictEqual(job.semanticFailureMessage, reason);
        assert.strictEqual(job.semanticFailureKind, failureKind);
        assert.ok(Number.isFinite(Date.parse(job.acceptanceRecordedAt)));
        outcomes.push({ worker: { acceptance: worker.acceptance, reason: worker.acceptanceReason, failureKind: worker.acceptanceFailureKind }, job: { acceptance: job.semanticStatus, reason: job.semanticFailureMessage, failureKind: job.semanticFailureKind } });
      }
      assert.deepStrictEqual(outcomes[0], outcomes[1]);
    });
  }
}

test("--record settles multiple direct pairs after one flag", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const firstTaskId = `fusion-${"1".repeat(24)}`;
  const secondTaskId = `fusion-${"2".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId: firstTaskId, env, workspaceRoot: dir });
  createTerminalWorker({ taskId: secondTaskId, env, workspaceRoot: dir });

  const result = runDirect(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${firstTaskId}=accepted`, `${secondTaskId}=unverified`],
    env
  );

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(readWorkerRecord(firstTaskId, env).acceptance, "accepted");
  assert.strictEqual(readWorkerRecord(secondTaskId, env).acceptance, "unverified");
});

test("--record preserves a terminal worker verdict for retry when its engine companion fails", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"1".repeat(24)}`;
  const jobId = "2".repeat(32);
  const companion = writeCodexAcceptanceCompanion(dir);
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: jobId });
  updateWorkerRecord(taskId, env, (record) => ({
    ...record,
    collectedAt: "2026-07-22T00:00:00.000Z",
    awaitingVerdict: true,
    awaitingVerdictArmedAt: "2026-07-22T00:00:00.000Z"
  }));

  writeCodexJob(path.join(dir, "missing"), dir, jobId, { status: "done", jobClass: "task" });

  const result = runDirect(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=accepted`],
    { ...env, FUSION_CODEX_COMPANION: companion, FUSION_TEST_CODEX_COMPANION_MODE: "gate" }
  );

  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`Failed to settle ${taskId}: Engine settlement failed for Codex job ${jobId}`));
  const worker = readWorkerRecord(taskId, env);
  assert.strictEqual(worker.acceptance, "accepted");
  assert.ok(worker.acceptanceRecordedAt);
  assert.strictEqual(worker.awaitingVerdict, false);
  assert.strictEqual(worker.engineAcceptanceDelivery.status, "failed");
  assert.strictEqual(worker.engineAcceptanceDelivery.attempts, 1);
});

test("--record resolves a bare Codex job with a raw transport reason and settles matching worker rows", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"c".repeat(24)}`;
  const jobId = "d".repeat(32);
  const argsFile = path.join(dir, "codex-companion-args.json");
  const companion = writeCodexAcceptanceCompanion(dir);
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  writeCodexJob(stateRoot, dir, jobId, { status: "done", jobClass: "task" });
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: jobId });

  const reason = "The result did not satisfy the requested behavior.";
  const failureKind = "oversized";
  const result = run(
    { cwd: dir, codexState: stateRoot },
    ["--record", `${jobId}=rejected`, "--reason", reason, "--failure-kind", failureKind, "--json"],
    { ...env, FUSION_CODEX_COMPANION: companion, FUSION_TEST_CODEX_COMPANION_ARGS: argsFile }
  );

  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(result.stdout.trim().split("\n").map((line) => JSON.parse(line)), [
    { kind: "engine", engine: "codex", jobId, acceptance: "rejected" },
    { kind: "worker", taskId, acceptance: "rejected" }
  ]);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(argsFile, "utf8")), ["record-acceptance", "--job-id", jobId, "--acceptance", "rejected", "--source", "main-loop", "--reason", reason, "--failure-kind", failureKind, "--json"]);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "rejected");
  assert.strictEqual(readWorkerRecord(taskId, env).acceptanceReason, reason);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptanceFailureKind, failureKind);
});

test("--record refuses a rejected strict direct argument", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"d".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId, env, workspaceRoot: dir });

  const result = runDirect(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=rejected`],
    env
  );

  assert.strictEqual(result.status, 1);
  assert.strictEqual(result.stdout, "");
  assert.strictEqual(result.stderr, `Rejected verdicts require --reason through the raw-args transport. For batch settlements, use --reason-for <id> <text> for each rejected pair. [fusion:${messageCode("stats.raw-args-required")}]\n`);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "unverified");
});

test("--record accepts a safe direct reason and failure kind", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"e".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId, env, workspaceRoot: dir });

  const result = runDirect(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=rejected`, "--reason", "The output did not meet the requested scope.", "--failure-kind", "scope_rewrite"],
    env
  );

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "rejected");
  assert.strictEqual(readWorkerRecord(taskId, env).acceptanceReason, "The output did not meet the requested scope.");
  assert.strictEqual(readWorkerRecord(taskId, env).acceptanceFailureKind, "scope_rewrite");
});

test("--record normalizes direct reasons and preserves raw-args reasons", (t) => {
  const dir = sandbox(t);
  const runtime = { cwd: dir, codexState: path.join(dir, "missing") };
  const env = { FUSION_WORKER_STATE_DIR: path.join(dir, "worker-state") };
  const reasons = [
    ["The result's scope changed.", "The result s scope changed."],
    ["The `check` failed.", "The check failed."],
    ["  “Check”\tfailed…\nworker’s edits — and 1–2 tests 🚫  ", "Check failed... worker s edits - and 1-2 tests"],
    ["x".repeat(301), "x".repeat(300)]
  ];
  for (const [index, [reason, normalized]] of reasons.entries()) {
    const directId = `fusion-${String(index + 1).repeat(24)}`;
    const stagedId = `fusion-${String(index + 5).repeat(24)}`;
    for (const taskId of [directId, stagedId]) createTerminalWorker({ taskId, env, workspaceRoot: dir });
    const args = ["--record", `${directId}=rejected`, "--reason", reason];
    assert.strictEqual(parseRecordArguments(args).records[0].reason, normalized);
    const direct = runDirect(runtime, args, env);
    assert.strictEqual(direct.status, 0, direct.stderr);
    assert.strictEqual(readWorkerRecord(directId, env).acceptance, "rejected");
    assert.strictEqual(readWorkerRecord(directId, env).acceptanceReason, normalized.slice(0, 240));

    const stagedReason = reason.replace(/[\t\n]/g, " ").trim();
    const staged = run(runtime, ["--record", `${stagedId}=rejected`, "--reason", stagedReason], env);
    assert.strictEqual(staged.status, 0, staged.stderr);
    assert.strictEqual(readWorkerRecord(stagedId, env).acceptanceReason, stagedReason.slice(0, 240));
  }
});

test("--record rejects direct reasons that become empty without writing", (t) => {
  const dir = sandbox(t);
  const taskId = `fusion-${"a".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: path.join(dir, "worker-state") };
  createTerminalWorker({ taskId, env, workspaceRoot: dir });
  const result = runDirect({ cwd: dir, codexState: path.join(dir, "missing") }, ["--record", `${taskId}=rejected`, "--reason", " \t“🚫” ' "], env);
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /--reason direct text is empty after normalization/);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "unverified");
});

test("--record points Claude agent ids to the Fusion task id in the Stop hook", (t) => {
  const dir = sandbox(t);
  const runtime = { cwd: dir, codexState: path.join(dir, "missing") };
  for (const invoke of [runDirect, run]) {
    const result = invoke(runtime, ["--record", "a0123456789abcdef=accepted"]);
    assert.notStrictEqual(result.status, 0);
    assert.strictEqual(result.stdout, "");
    assert.match(result.stderr, /Claude agent id.*Fusion task ids are fusion- plus 24 lowercase hex digits.*printed by the Stop hook/);
  }
});

test("--record accepts safe per-pair reasons and failure kinds after one flag", (t) => {
  const dir = sandbox(t);
  const env = { FUSION_WORKER_STATE_DIR: path.join(dir, "worker-state") };
  const acceptedId = `fusion-${"a".repeat(24)}`;
  const rejectedId = `fusion-${"b".repeat(24)}`;
  for (const taskId of [acceptedId, rejectedId]) createTerminalWorker({ taskId, env, workspaceRoot: dir });

  const result = runDirect({ cwd: dir, codexState: path.join(dir, "missing") }, ["--reason-for", rejectedId, "“Check” failed — output/incomplete…", "--failure-kind-for", rejectedId, " wrong_approach 🚫 ", "--record", `${acceptedId}=accepted`, `${rejectedId}=rejected`], env);

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(readWorkerRecord(acceptedId, env).acceptance, "accepted");
  assert.strictEqual(readWorkerRecord(rejectedId, env).acceptance, "rejected");
  assert.strictEqual(readWorkerRecord(rejectedId, env).acceptanceReason, "Check failed - output/incomplete...");
  assert.strictEqual(readWorkerRecord(rejectedId, env).acceptanceFailureKind, "wrong_approach");
});

test("--record rejects semantic failure kinds on non-rejected verdicts", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"f".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId, env, workspaceRoot: dir });

  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=accepted`, "--failure-kind", "intent_override"],
    env
  );

  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /--failure-kind requires at least one rejected --record pair\./);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "unverified");
});

test("--record rejects invalid semantic failure kinds", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"0".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId, env, workspaceRoot: dir });

  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=rejected`, "--reason", "The output did not meet the requested scope.", "--failure-kind", "not_a_kind"],
    env
  );

  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /The --failure-kind value must be one of intent_override, scope_rewrite, wrong_approach, style_mismatch, oversized\./);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "unverified");
});

test("--record resolves a bare Grok job and settles matching worker rows", (t) => {
  const dir = sandbox(t);
  const grokData = path.join(dir, "grok-data");
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"e".repeat(24)}`;
  const jobId = "f".repeat(32);
  const argsFile = path.join(dir, "grok-companion-args.json");
  const companion = writeGrokAcceptanceCompanion(dir);
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  writeGrokJob(grokData, dir, jobId, { status: "done", mode: "consult" });
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "grok", peerJobId: jobId });

  const result = runDirect(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${jobId}=unverified`],
    { ...env, GROK_COMPANION_DATA: grokData, FUSION_GROK_COMPANION: companion, FUSION_TEST_GROK_COMPANION_ARGS: argsFile }
  );

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, `Recorded unverified for Grok job ${jobId}.\nRecorded unverified for Fusion worker task ${taskId}.\n`);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(argsFile, "utf8")), ["record-acceptance", "--job-id", jobId, "--acceptance", "unverified", "--source", "main-loop"]);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "unverified");
});

test("--record rejects an engine id that exists in multiple peer states", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const grokData = path.join(dir, "grok-data");
  const cursorData = path.join(dir, "cursor-data");
  const jobId = "1".repeat(32);
  writeCodexJob(stateRoot, dir, jobId, { status: "done", jobClass: "task" });
  writeGrokJob(grokData, dir, jobId, { status: "done", mode: "consult" });
  writeCursorJob(cursorData, dir, jobId, { status: "done", mode: "consult" });

  const result = runDirect(
    { cwd: dir, codexState: stateRoot },
    ["--record", `${jobId}=accepted`],
    { GROK_COMPANION_DATA: grokData, CURSOR_COMPANION_DATA: cursorData, FUSION_CODEX_COMPANION: writeCodexAcceptanceCompanion(dir), FUSION_GROK_COMPANION: writeGrokAcceptanceCompanion(dir) }
  );

  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /exists in Codex, Grok, and Cursor state/);
});

test("--record routes Cursor jobs to the Cursor companion", (t) => {
  const dir = sandbox(t);
  const cursorData = path.join(dir, "cursor-data");
  const argsFile = path.join(dir, "cursor-companion-args.json");
  const jobId = "9".repeat(32);
  writeCursorJob(cursorData, dir, jobId, { status: "done", mode: "consult" });
  const result = runDirect(
    { cwd: dir, codexState: path.join(dir, "missing-codex") },
    ["--record", `${jobId}=unverified`],
    { CURSOR_COMPANION_DATA: cursorData, FUSION_CURSOR_COMPANION: writeCursorAcceptanceCompanion(dir), FUSION_TEST_CURSOR_COMPANION_ARGS: argsFile }
  );
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, `Recorded unverified for Cursor job ${jobId}.\n`);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(argsFile, "utf8")), ["record-acceptance", "--job-id", jobId, "--acceptance", "unverified", "--source", "main-loop"]);
});

test("--record batches mixed verdicts with per-pair rejection reasons and failure kinds", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const firstTaskId = `fusion-${"2".repeat(24)}`;
  const secondTaskId = `fusion-${"3".repeat(24)}`;
  const jobId = "4".repeat(32);
  const argsFile = path.join(dir, "codex-companion-args.json");
  const companion = writeCodexAcceptanceCompanion(dir);
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId: firstTaskId, env, workspaceRoot: dir });
  createTerminalWorker({ taskId: secondTaskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: jobId });

  writeCodexJob(path.join(dir, "missing"), dir, jobId, { status: "done", jobClass: "task" });

  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${firstTaskId}=accepted`, "--record", `${secondTaskId}=rejected`, "--reason-for", secondTaskId, "The result did not satisfy the requested behavior.", "--failure-kind-for", secondTaskId, "scope_rewrite"],
    { ...env, FUSION_CODEX_COMPANION: companion, FUSION_TEST_CODEX_COMPANION_ARGS: argsFile }
  );

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, `Recorded accepted for Fusion worker task ${firstTaskId}.\nRecorded rejected for Fusion worker task ${secondTaskId}.\nRecorded rejected for Codex job ${jobId}.\n`);
  assert.strictEqual(readWorkerRecord(firstTaskId, env).acceptance, "accepted");
  assert.strictEqual(readWorkerRecord(secondTaskId, env).acceptance, "rejected");
  assert.strictEqual(readWorkerRecord(secondTaskId, env).acceptanceReason, "The result did not satisfy the requested behavior.");
  assert.strictEqual(readWorkerRecord(secondTaskId, env).acceptanceFailureKind, "scope_rewrite");
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(argsFile, "utf8")), ["record-acceptance", "--job-id", jobId, "--acceptance", "rejected", "--source", "main-loop", "--reason", "The result did not satisfy the requested behavior.", "--failure-kind", "scope_rewrite"]);
});

test("--record binds --reason-for by id anywhere in a raw request", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const acceptedTaskId = `fusion-${"7".repeat(24)}`;
  const firstRejectedTaskId = `fusion-${"8".repeat(24)}`;
  const secondRejectedTaskId = `fusion-${"9".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId: acceptedTaskId, env, workspaceRoot: dir });
  createTerminalWorker({ taskId: firstRejectedTaskId, env, workspaceRoot: dir });
  createTerminalWorker({ taskId: secondRejectedTaskId, env, workspaceRoot: dir });

  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--reason-for", secondRejectedTaskId, "The final check failed.", "--record", `${acceptedTaskId}=accepted`, "--record", `${firstRejectedTaskId}=rejected`, "--record", `${secondRejectedTaskId}=rejected`, "--reason-for", firstRejectedTaskId, "The requested behavior was missing."],
    env
  );

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(readWorkerRecord(acceptedTaskId, env).acceptanceReason, null);
  assert.strictEqual(readWorkerRecord(firstRejectedTaskId, env).acceptanceReason, "The requested behavior was missing.");
  assert.strictEqual(readWorkerRecord(secondRejectedTaskId, env).acceptanceReason, "The final check failed.");
});

test("--record binds --failure-kind-for by id before or after its pair", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const firstTaskId = `fusion-${"1".repeat(24)}`;
  const secondTaskId = `fusion-${"2".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId: firstTaskId, env, workspaceRoot: dir });
  createTerminalWorker({ taskId: secondTaskId, env, workspaceRoot: dir });

  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--failure-kind-for", secondTaskId, "oversized", "--record", `${firstTaskId}=rejected`, "--failure-kind-for", firstTaskId, "scope_rewrite", "--record", `${secondTaskId}=rejected`, "--reason", "The output failed verification."],
    env
  );

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(readWorkerRecord(firstTaskId, env).acceptanceFailureKind, "scope_rewrite");
  assert.strictEqual(readWorkerRecord(secondTaskId, env).acceptanceFailureKind, "oversized");
});

test("--record rejects unknown, non-rejected, and duplicate --failure-kind-for bindings", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"3".repeat(24)}`;
  const unknownId = `fusion-${"4".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId, env, workspaceRoot: dir });
  const base = { cwd: dir, codexState: path.join(dir, "missing") };

  const unknown = run(base, ["--failure-kind-for", unknownId, "oversized", "--record", `${taskId}=accepted`], env);
  assert.match(unknown.stderr, new RegExp(`--failure-kind-for record id ${unknownId} does not match a recorded pair`));
  const accepted = run(base, ["--record", `${taskId}=accepted`, "--failure-kind-for", taskId, "oversized"], env);
  assert.match(accepted.stderr, new RegExp(`--failure-kind-for applies only to rejected record ${taskId}`));
  const duplicate = run(base, ["--record", `${taskId}=rejected`, "--reason", "Failed.", "--failure-kind-for", taskId, "oversized", "--failure-kind-for", taskId, "oversized"], env);
  assert.match(duplicate.stderr, new RegExp(`Duplicate --failure-kind-for for record ${taskId}`));
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "unverified");
});

test("record grammar errors include the example and a fresh-token instruction", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"0".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId, env, workspaceRoot: dir });

  const result = run({ cwd: dir, codexState: path.join(dir, "missing") }, ["--record", `${taskId}=rejected`], env);

  assert.strictEqual(result.status, 1);
  assert.strictEqual(result.stdout, "");
  assert.strictEqual(result.stderr, `Rejected verdict for ${taskId} requires --reason or --reason-for <id> <text>. The transport token was consumed; run transport-create again before retrying. [fusion:${messageCode("stats.request-error")}]\nexample: --record <id>=rejected --reason-for <id> "why it failed"\n`);
});

test("--record broadcasts --failure-kind across rejected pairs and rejects overlap", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const acceptedId = `fusion-${"5".repeat(24)}`;
  const firstRejectedId = `fusion-${"6".repeat(24)}`;
  const secondRejectedId = `fusion-${"7".repeat(24)}`;
  const thirdRejectedId = `fusion-${"8".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  for (const taskId of [acceptedId, firstRejectedId, secondRejectedId, thirdRejectedId]) {
    createTerminalWorker({ taskId, env, workspaceRoot: dir });
  }
  const base = { cwd: dir, codexState: path.join(dir, "missing") };
  const pairs = ["--record", `${acceptedId}=accepted`, `${firstRejectedId}=rejected`, `${secondRejectedId}=rejected`, `${thirdRejectedId}=rejected`, "--reason", "Failed verification."];
  const overlap = run(base, [...pairs, "--failure-kind", "oversized", "--failure-kind-for", firstRejectedId, "scope_rewrite", "--failure-kind-for", secondRejectedId, "scope_rewrite", "--failure-kind-for", thirdRejectedId, "scope_rewrite"], env);
  assert.match(overlap.stderr, /--failure-kind has no rejected pair without --failure-kind-for\./);
  assert.strictEqual(readWorkerRecord(acceptedId, env).acceptance, "unverified");

  const result = run(base, [...pairs, "--failure-kind", "oversized", "--failure-kind-for", secondRejectedId, "scope_rewrite"], env);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(readWorkerRecord(acceptedId, env).acceptanceFailureKind, null);
  assert.strictEqual(readWorkerRecord(firstRejectedId, env).acceptanceFailureKind, "oversized");
  assert.strictEqual(readWorkerRecord(secondRejectedId, env).acceptanceFailureKind, "scope_rewrite");
  assert.strictEqual(readWorkerRecord(thirdRejectedId, env).acceptanceFailureKind, "oversized");
});

test("--record settles each retained peer job once and skips pruned older jobs", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"8".repeat(24)}`;
  const olderId = "9".repeat(32);
  const prunedId = "a".repeat(32);
  const currentId = "b".repeat(32);
  const callsFile = path.join(dir, "companion-calls.jsonl");
  const companion = path.join(dir, "codex-companion.mjs");
  fs.writeFileSync(companion, 'import fs from "node:fs";\nfs.appendFileSync(process.env.FUSION_TEST_COMPANION_CALLS, `${JSON.stringify(process.argv.slice(2))}\\n`);\n');
  writeCodexJob(stateRoot, dir, olderId, { status: "done", jobClass: "task" });
  writeCodexJob(stateRoot, dir, currentId, { status: "done", jobClass: "task" });
  fs.writeFileSync(path.join(stateRoot, "codex-jobs-monitor-announced.0123456789abcdef.json"), JSON.stringify({ workspaceRoot: dir, records: [{ jobId: prunedId, transportStatus: "done" }] }));
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: currentId });
  updateWorkerRecord(taskId, env, (record) => ({ ...record, peerJobIds: [olderId, prunedId, olderId, currentId] }));

  const result = runDirect(
    { cwd: dir, codexState: stateRoot },
    ["--record", `${taskId}=accepted`],
    { ...env, FUSION_CODEX_COMPANION: companion, FUSION_TEST_COMPANION_CALLS: callsFile }
  );

  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(fs.readFileSync(callsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)[2]), [olderId, currentId]);
  assert.strictEqual(result.stdout, `Recorded accepted for Fusion worker task ${taskId}.\nRecorded accepted for Codex job ${olderId}.\nRecorded accepted for Codex job ${currentId}.\n`);
});

test("--record accepts a timed out peer in a successful salvage chain", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const env = { FUSION_WORKER_STATE_DIR: path.join(dir, "worker-state") };
  const taskId = `fusion-${"9".repeat(24)}`;
  const firstId = "a".repeat(32);
  const nextId = "b".repeat(32);
  writeCodexJob(stateRoot, dir, firstId, { status: "error", failureKind: "timeout", jobClass: "task" });
  writeCodexJob(stateRoot, dir, nextId, { status: "done", jobClass: "task" });
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: nextId });
  updateWorkerRecord(taskId, env, (record) => ({ ...record, peerJobIds: [firstId, nextId] }));
  const callsFile = path.join(dir, "calls.jsonl");
  const companion = path.join(dir, "codex-companion.mjs");
  fs.writeFileSync(companion, [
    'import fs from "node:fs";',
    "const argv = process.argv.slice(2);",
    'fs.appendFileSync(process.env.FUSION_TEST_COMPANION_CALLS, `${JSON.stringify(argv)}\\n`);',
    `if (argv.includes("${firstId}") && !argv.includes("--accept-failed-transport")) {`,
    '  process.stderr.write("Accepted Codex jobs must have done transport status.\\n");',
    "  process.exitCode = 1;",
    "}"
  ].join("\n"));

  const result = runDirect({ cwd: dir, codexState: stateRoot }, ["--record", `${taskId}=accepted`], { ...env, FUSION_CODEX_COMPANION: companion, FUSION_TEST_COMPANION_CALLS: callsFile });

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stderr, "");
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "accepted");
  const calls = fs.readFileSync(callsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepStrictEqual(calls.map((args) => args[2]), [firstId, nextId]);
  assert.ok(calls[0].includes("--accept-failed-transport"));
  assert.ok(!calls[1].includes("--accept-failed-transport"));
});

test("--record skips a nonfinal engine error with one warning", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const env = { FUSION_WORKER_STATE_DIR: path.join(dir, "worker-state") };
  const taskId = `fusion-${"a".repeat(24)}`;
  const firstId = "c".repeat(32);
  const nextId = "d".repeat(32);
  writeCodexJob(stateRoot, dir, firstId, { status: "error", failureKind: "unknown", jobClass: "task" });
  writeCodexJob(stateRoot, dir, nextId, { status: "done", jobClass: "task" });
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: nextId });
  updateWorkerRecord(taskId, env, (record) => ({ ...record, peerJobIds: [firstId, nextId] }));
  const callsFile = path.join(dir, "calls.jsonl");
  const companion = path.join(dir, "codex-companion.mjs");
  fs.writeFileSync(companion, 'import fs from "node:fs";\nfs.appendFileSync(process.env.FUSION_TEST_COMPANION_CALLS, `${JSON.stringify(process.argv.slice(2))}\\n`);\n');

  const result = runDirect({ cwd: dir, codexState: stateRoot }, ["--record", `${taskId}=accepted`], { ...env, FUSION_CODEX_COMPANION: companion, FUSION_TEST_COMPANION_CALLS: callsFile });

  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stderr, new RegExp(`^Skipped engine settlement for Codex job ${firstId}:.*\\n$`));
  assert.strictEqual(result.stderr.trim().split("\n").length, 1);
  assert.deepStrictEqual(fs.readFileSync(callsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)[2]), [nextId]);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "accepted");
});

test("--record keeps a nonfinal companion failure best effort", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const env = { FUSION_WORKER_STATE_DIR: path.join(dir, "worker-state") };
  const taskId = `fusion-${"b".repeat(24)}`;
  const firstId = "e".repeat(32);
  const nextId = "f".repeat(32);
  writeCodexJob(stateRoot, dir, firstId, { status: "done", jobClass: "task" });
  writeCodexJob(stateRoot, dir, nextId, { status: "done", jobClass: "task" });
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: nextId });
  updateWorkerRecord(taskId, env, (record) => ({ ...record, peerJobIds: [firstId, nextId] }));
  const companion = writeSelectiveCodexAcceptanceCompanion(dir, firstId);

  const result = runDirect({ cwd: dir, codexState: stateRoot }, ["--record", `${taskId}=accepted`], { ...env, FUSION_CODEX_COMPANION: companion });

  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stderr, new RegExp(`^Skipped engine settlement for Codex job ${firstId}: Codex acceptance record update failed\\.\\n$`));
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "accepted");
});

test("--record settles only the current continuation's peer job", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"3".repeat(24)}`;
  const firstId = "4".repeat(32);
  const nextId = "5".repeat(32);
  const callsFile = path.join(dir, "companion-calls.jsonl");
  const companion = path.join(dir, "codex-companion.mjs");
  fs.writeFileSync(companion, 'import fs from "node:fs";\nfs.appendFileSync(process.env.FUSION_TEST_COMPANION_CALLS, `${JSON.stringify(process.argv.slice(2))}\\n`);\n');
  writeCodexJob(stateRoot, dir, firstId, { status: "done", jobClass: "task", semanticStatus: "accepted" });
  writeCodexJob(stateRoot, dir, nextId, { status: "done", jobClass: "task" });
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: nextId });
  updateWorkerRecord(taskId, env, (record) => ({ ...record, peerJobIds: [firstId, nextId], continuations: [{ peerJobId: firstId, peerJobIds: [firstId], acceptance: "accepted" }] }));

  const result = run({ cwd: dir, codexState: stateRoot }, ["--record", `${taskId}=rejected`, "--reason", "second round failed"], { ...env, FUSION_CODEX_COMPANION: companion, FUSION_TEST_COMPANION_CALLS: callsFile });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(fs.readFileSync(callsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)[2]), [nextId]);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "rejected");
  assert.strictEqual(readWorkerRecord(taskId, env).continuations[0].acceptance, "accepted");
});

test("--record still requires the current peer job when older jobs exist", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"c".repeat(24)}`;
  const olderId = "d".repeat(32);
  const currentId = "e".repeat(32);
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  writeCodexJob(stateRoot, dir, olderId, { status: "done", jobClass: "task" });
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerJobId: currentId });
  updateWorkerRecord(taskId, env, (record) => ({ ...record, peerJobIds: [olderId] }));

  const result = runDirect({ cwd: dir, codexState: stateRoot }, ["--record", `${taskId}=accepted`], env);

  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, new RegExp(`Engine job ${currentId} was not found`));
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "unverified");
});

test("--record accepts an apostrophe inside an unquoted reason token", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"f".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId, env, workspaceRoot: dir });
  const childEnv = runtimeEnv({ cwd: dir, codexState: path.join(dir, "missing") }, env);
  const transport = createRawArgsTransport({ sessionId: childEnv.CLAUDE_CODE_SESSION_ID, temporaryRoot: childEnv.TMPDIR });
  fs.writeFileSync(transport.file, `--record ${taskId}=rejected --reason worker's --failure-kind oversized`);

  const result = spawnSync(process.execPath, [SCRIPT, "--raw-args-token", transport.token], { cwd: dir, env: childEnv, encoding: "utf8" });

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptanceReason, "worker's");
  assert.strictEqual(readWorkerRecord(taskId, env).acceptanceFailureKind, "oversized");
});

test("--record identifies the known pairs for an unknown --reason-for id", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const knownTaskId = `fusion-${"a".repeat(24)}`;
  const unknownTaskId = `fusion-${"b".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId: knownTaskId, env, workspaceRoot: dir });

  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--reason-for", unknownTaskId, "The final check failed.", "--record", `${knownTaskId}=accepted`],
    env
  );

  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`--reason-for record id ${unknownTaskId} does not match a recorded pair\\. Known pair ids: ${knownTaskId}\\.`));
  assert.match(result.stderr, /^example: --record <id>=rejected --reason-for <id> "why it failed"$/m);
  assert.strictEqual(readWorkerRecord(knownTaskId, env).acceptance, "unverified");
});

test("--record rejects duplicate --reason-for entries", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"c".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId, env, workspaceRoot: dir });

  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=rejected`, "--reason-for", taskId, "The final check failed.", "--reason-for", taskId, "The retry also failed."],
    env
  );

  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`Duplicate --reason-for for record ${taskId}\\.`));
  assert.match(result.stderr, /^example: --record <id>=rejected --reason-for <id> "why it failed"$/m);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "unverified");
});

test("--record settles multiple transported pairs after one flag", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const firstTaskId = `fusion-${"c".repeat(24)}`;
  const secondTaskId = `fusion-${"d".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId: firstTaskId, env, workspaceRoot: dir });
  createTerminalWorker({ taskId: secondTaskId, env, workspaceRoot: dir });

  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${firstTaskId}=accepted`, `${secondTaskId}=unverified`],
    env
  );

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(readWorkerRecord(firstTaskId, env).acceptance, "accepted");
  assert.strictEqual(readWorkerRecord(secondTaskId, env).acceptance, "unverified");
});

test("--record rejects a raw batch with a rejected pair that has no reason before writing", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const acceptedTaskId = `fusion-${"4".repeat(24)}`;
  const rejectedTaskId = `fusion-${"5".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId: acceptedTaskId, env, workspaceRoot: dir });
  createTerminalWorker({ taskId: rejectedTaskId, env, workspaceRoot: dir });

  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${acceptedTaskId}=accepted`, "--record", `${rejectedTaskId}=rejected`],
    env
  );

  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`Rejected verdict for ${rejectedTaskId} requires --reason or --reason-for <id> <text>\\.`));
  assert.match(result.stderr, /^example: --record <id>=rejected --reason-for <id> "why it failed"$/m);
  assert.strictEqual(result.stdout, "");
  assert.strictEqual(readWorkerRecord(acceptedTaskId, env).acceptance, "unverified");
  assert.strictEqual(readWorkerRecord(rejectedTaskId, env).acceptance, "unverified");
});

test("--record queues a nonterminal worker verdict and applies it once terminal", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"7".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createWorkerRecord({ taskId, sessionId: "session-queued", dispatchToolUseId: "tool-queued", agentType: "fusion:claude-worker", workspaceRoot: dir, limits: {} }, env);

  const queued = runDirect(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=accepted`],
    env
  );

  assert.strictEqual(queued.status, 0, queued.stderr);
  assert.strictEqual(queued.stdout, `Queued accepted for ${taskId}; applies when the record turns terminal.\n`);
  assert.strictEqual(readWorkerRecord(taskId, env).pendingVerdict.acceptance, "accepted");
  updateWorkerRecord(taskId, env, (record) => applyQueuedVerdict({ ...record, transportStatus: "done" }, "2026-07-22T00:00:00.000Z"));
  const settled = readWorkerRecord(taskId, env);
  assert.strictEqual(settled.acceptance, "accepted");
  assert.strictEqual(settled.acceptanceRecordedAt, "2026-07-22T00:00:00.000Z");
  assert.strictEqual(settled.pendingVerdict, undefined);
});

test("--record rejects a whole batch before writes when a pair fails transport validation", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const firstTaskId = `fusion-${"8".repeat(24)}`;
  const failedTaskId = `fusion-${"9".repeat(24)}`;
  const thirdTaskId = `fusion-${"a".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId: firstTaskId, env, workspaceRoot: dir });
  createTerminalWorker({ taskId: failedTaskId, env, workspaceRoot: dir });
  createTerminalWorker({ taskId: thirdTaskId, env, workspaceRoot: dir });
  updateWorkerRecord(failedTaskId, env, (record) => ({ ...record, transportStatus: "failed" }));

  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${firstTaskId}=accepted`, "--record", `${failedTaskId}=accepted`, "--record", `${thirdTaskId}=rejected`, "--reason-for", thirdTaskId, "The result did not satisfy the requested behavior."],
    env
  );

  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(failedTaskId));
  assert.doesNotMatch(result.stderr, new RegExp(firstTaskId));
  assert.doesNotMatch(result.stderr, new RegExp(thirdTaskId));
  assert.strictEqual(result.stdout, "");
  assert.strictEqual(readWorkerRecord(firstTaskId, env).acceptance, "unverified");
  assert.strictEqual(readWorkerRecord(failedTaskId, env).acceptance, "unverified");
  assert.strictEqual(readWorkerRecord(thirdTaskId, env).acceptance, "unverified");
});

test("--record continues a batch after a partial engine transport failure and can rerun", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const failedTaskId = `fusion-${"8".repeat(24)}`;
  const settledTaskId = `fusion-${"9".repeat(24)}`;
  const failedJobId = "a".repeat(32);
  const settledJobId = "b".repeat(32);
  const env = { FUSION_WORKER_STATE_DIR: stateDir, FUSION_ACCEPTANCE_RETRY_BACKOFF_MS: "60000" };
  createTerminalWorker({ taskId: failedTaskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: failedJobId });
  createTerminalWorker({ taskId: settledTaskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: settledJobId });
  const args = ["--record", `${failedTaskId}=accepted`, "--record", `${settledTaskId}=accepted`];
  const companion = writeSelectiveCodexAcceptanceCompanion(dir, failedJobId);

  writeCodexJob(path.join(dir, "missing"), dir, failedJobId, { status: "done", jobClass: "task" });
  writeCodexJob(path.join(dir, "missing"), dir, settledJobId, { status: "done", jobClass: "task" });

  const result = runDirect(
    { cwd: dir, codexState: path.join(dir, "missing") },
    args,
    { ...env, FUSION_CODEX_COMPANION: companion }
  );

  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`Failed to settle ${failedTaskId}`));
  assert.strictEqual(readWorkerRecord(failedTaskId, env).acceptance, "accepted");
  assert.strictEqual(readWorkerRecord(failedTaskId, env).engineAcceptanceDelivery.status, "failed");
  assert.strictEqual(readWorkerRecord(failedTaskId, env).engineAcceptanceDelivery.attempts, 1);
  assert.strictEqual(readWorkerRecord(settledTaskId, env).acceptance, "accepted");

  const retry = runDirect(
    { cwd: dir, codexState: path.join(dir, "missing") },
    args,
    { ...env, FUSION_CODEX_COMPANION: companion }
  );

  assert.notStrictEqual(retry.status, 0);
  assert.strictEqual(readWorkerRecord(failedTaskId, env).acceptance, "accepted");
  assert.strictEqual(readWorkerRecord(failedTaskId, env).engineAcceptanceDelivery.attempts, 2);
  assert.strictEqual(readWorkerRecord(settledTaskId, env).acceptance, "accepted");
});

test("--record accepts a per-pair failed transport override", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"b".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId, env, workspaceRoot: dir });
  updateWorkerRecord(taskId, env, (record) => ({ ...record, transportStatus: "failed" }));

  const result = runDirect(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=accepted:accept-failed-transport`],
    env
  );

  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "accepted");
});

for (const recordEngineId of [false, true]) {
  test(`--record ${recordEngineId ? "engine" : "worker"} delivery failure retries on the next unrelated CLI settlement`, (t) => {
    const dir = sandbox(t);
    const stateRoot = path.join(dir, "codex-state");
    const env = { FUSION_WORKER_STATE_DIR: path.join(dir, "workers"), FUSION_ACCEPTANCE_RETRY_BACKOFF_MS: "60000" };
    const taskId = `fusion-${"b".repeat(24)}`;
    const nextTaskId = `fusion-${"c".repeat(24)}`;
    const jobId = "d".repeat(32);
    const calls = path.join(dir, "calls.jsonl");
    const companion = path.join(dir, "codex-companion.mjs");
    const lock = `${workerRecordFile(taskId, env)}.lock`;
    fs.writeFileSync(companion, [
      'import assert from "node:assert/strict";',
      'import fs from "node:fs";',
      `assert.equal(fs.existsSync(${JSON.stringify(lock)}), false);`,
      'fs.appendFileSync(process.env.TEST_CALLS, "called\\n");',
      'if (fs.readFileSync(process.env.TEST_CALLS, "utf8").trim().split("\\n").length === 1) { process.stderr.write("temporary failure"); process.exitCode = 1; }'
    ].join("\n"));
    writeCodexJob(stateRoot, dir, jobId, { status: "done", jobClass: "task" });
    createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: jobId });
    createTerminalWorker({ taskId: nextTaskId, env, workspaceRoot: dir });
    const runtime = { cwd: dir, codexState: stateRoot };
    const childEnv = { ...env, FUSION_CODEX_COMPANION: companion, TEST_CALLS: calls };

    const failed = runDirect(runtime, ["--record", `${recordEngineId ? jobId : taskId}=accepted`], childEnv);
    assert.strictEqual(failed.status, 1);
    assert.strictEqual(failed.stdout, "");
    assert.match(failed.stderr, /temporary failure/);
    assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "accepted");
    assert.strictEqual(readWorkerRecord(taskId, env).engineAcceptanceDelivery.status, "failed");

    const retry = runDirect(runtime, ["--record", `${nextTaskId}=accepted`, "--json"], childEnv);
    assert.strictEqual(retry.status, 0, retry.stderr);
    assert.strictEqual(retry.stderr, "");
    assert.deepStrictEqual(JSON.parse(retry.stdout), { kind: "worker", taskId: nextTaskId, acceptance: "accepted" });
    assert.strictEqual(readWorkerRecord(taskId, env).engineAcceptanceDelivery.status, "delivered");
    assert.strictEqual(readWorkerRecord(taskId, env).engineAcceptanceDelivery.attempts, 2);
    assert.strictEqual(fs.readFileSync(calls, "utf8").trim().split("\n").length, 2);
  });
}

test("--record broadcasts --reason to rejected pairs without a per-pair reason", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const firstTaskId = `fusion-${"4".repeat(24)}`;
  const secondTaskId = `fusion-${"5".repeat(24)}`;
  const thirdTaskId = `fusion-${"6".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId: firstTaskId, env, workspaceRoot: dir });
  createTerminalWorker({ taskId: secondTaskId, env, workspaceRoot: dir });
  createTerminalWorker({ taskId: thirdTaskId, env, workspaceRoot: dir });
  const args = ["--record", `${firstTaskId}=accepted`, "--record", `${secondTaskId}=rejected`, "--record", `${thirdTaskId}=rejected`, "--reason", "shared failure", "--reason-for", thirdTaskId, "specific failure"];

  const direct = runDirect({ cwd: dir, codexState: path.join(dir, "missing") }, args, env);
  assert.strictEqual(direct.status, 0, direct.stderr);
  assert.strictEqual(readWorkerRecord(firstTaskId, env).acceptanceReason, null);
  assert.strictEqual(readWorkerRecord(secondTaskId, env).acceptanceReason, "shared failure");
  assert.strictEqual(readWorkerRecord(thirdTaskId, env).acceptanceReason, "specific failure");
});

test("--record keeps a broadcast --reason on accepted pairs", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const taskId = `fusion-${"7".repeat(24)}`;
  const secondTaskId = `fusion-${"8".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId, env, workspaceRoot: dir });
  createTerminalWorker({ taskId: secondTaskId, env, workspaceRoot: dir });

  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=accepted`, `${secondTaskId}=accepted`, "--reason", "Verified together."],
    env
  );

  assert.strictEqual(result.status, 0, result.stderr);
  for (const id of [taskId, secondTaskId]) {
    assert.strictEqual(readWorkerRecord(id, env).acceptance, "accepted");
    assert.strictEqual(readWorkerRecord(id, env).acceptanceReason, "Verified together.");
  }
});

test("--record settles valid batch pairs despite missing ids", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const presentTaskId = `fusion-${"6".repeat(24)}`;
  const missingTaskId = `fusion-${"7".repeat(24)}`;
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createTerminalWorker({ taskId: presentTaskId, env, workspaceRoot: dir });

  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${presentTaskId}=accepted`, "--record", `${missingTaskId}=accepted`],
    env
  );

  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`Fusion worker task ${missingTaskId} was not found`));
  assert.strictEqual(result.stdout, `Recorded accepted for Fusion worker task ${presentTaskId}.\n`);
  assert.strictEqual(readWorkerRecord(presentTaskId, env).acceptance, "accepted");
});

test("--unsettled legacy Grok jobs remain settleable across bad batch ids", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const grokData = path.join(dir, "grok-data");
  const ids = ["3a13daf9", "Legacy.job_1-2", `fusion-${"f".repeat(24)}`];
  for (const id of ids) writeGrokJob(grokData, dir, id, createGrokJobRecord({ id, cwd: dir, status: "done", mode: "consult", briefFile: null, background: false }));
  const env = { GROK_COMPANION_DATA: grokData };
  const runtime = { cwd: dir, codexState: stateRoot };
  const before = runDirect(runtime, ["--unsettled", "--all", "--json"], env);
  assert.equal(before.status, 0, before.stderr);
  assert.deepEqual(JSON.parse(before.stdout).unsettled.map((entry) => entry.id).sort(), [...ids].sort());
  const result = runDirect(runtime, ["--record", "missing-job=unverified", `${ids[0]}=unverified`, "../escape=unverified", `${ids[1]}=unverified`, `${ids[2]}=unverified`], env);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Failed to settle missing-job/);
  assert.match(result.stderr, /Failed to settle \.\.\/escape/);
  assert.match(result.stderr, /^state: error$/m);
  assert.doesNotMatch(result.stderr, /\n\s+at |file:\/\//);
  for (const id of ids) assert.ok(result.stdout.includes(`Recorded unverified for Grok job ${id}.`), result.stderr);
  const after = runDirect(runtime, ["--unsettled", "--all", "--json"], env);
  assert.equal(after.status, 0, after.stderr);
  assert.deepEqual(JSON.parse(after.stdout).unsettled, []);
});

test("--record settles collectors without peer identity only as unverified or rejected", (t) => {
  const dir = sandbox(t);
  const env = { FUSION_WORKER_STATE_DIR: path.join(dir, "workers") };
  const runtime = { cwd: dir, codexState: path.join(dir, "missing") };
  for (const [index, verdict] of ["accepted", "unverified", "rejected"].entries()) {
    const taskId = `fusion-${String(index).repeat(24)}`;
    createWorkerRecord({ taskId, sessionId: "legacy-collector", agentType: "fusion:job-collector", completionContract: "collector", workspaceRoot: dir }, env);
    updateWorkerRecord(taskId, env, (record) => ({ ...record, transportStatus: "done", acceptance: "unverified", awaitingVerdict: true, collectedAt: "2026-10-02T06:34:38.599Z" }));
    const result = run(runtime, ["--record", `${taskId}=${verdict}`, ...(verdict === "rejected" ? ["--reason", "No verified collection identity."] : [])], env);
    const worker = readWorkerRecord(taskId, env);
    if (verdict === "accepted") {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /does not contain a verified peer collection identity/);
      assert.match(result.stderr, /^state: error$/m);
      assert.doesNotMatch(result.stderr, /\n\s+at |file:\/\//);
      assert.equal(worker.acceptanceRecordedAt, undefined);
      assert.equal(worker.awaitingVerdict, true);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(worker.acceptance, verdict);
      assert.ok(worker.acceptanceRecordedAt);
      assert.equal(worker.awaitingVerdict, false);
    }
    assert.equal(worker.engineAcceptanceDelivery, undefined);
  }
});

test("--record skips missing engine records and preserves terminal worker verdicts", (t) => {
  const dir = sandbox(t);
  const taskId = `fusion-${"4".repeat(24)}`;
  const jobId = "58b39b7735eb35642d878b6e9915bded";
  const env = { FUSION_WORKER_STATE_DIR: path.join(dir, "workers") };
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "cursor", peerJobId: jobId });
  updateWorkerRecord(taskId, env, (record) => ({ ...record, agentType: "cursor:cursor-rescue", completionContract: "transport", collectedAt: "2026-10-02T06:34:38.599Z", awaitingVerdict: true }));
  const runtime = { cwd: dir, codexState: path.join(dir, "missing") };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = runDirect(runtime, ["--record", `${taskId}=unverified`], env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `Recorded unverified for Fusion worker task ${taskId}.\n`);
    assert.match(result.stderr, /Skipped engine settlement for Cursor job .*engine record no longer exists/);
    const worker = readWorkerRecord(taskId, env);
    assert.equal(worker.acceptance, "unverified");
    assert.ok(worker.acceptanceRecordedAt);
    assert.equal(worker.awaitingVerdict, false);
    assert.equal(worker.engineAcceptanceDelivery.status, "skipped");
    assert.equal(worker.engineAcceptanceDelivery.entries[0].status, "skipped");
    assert.equal(worker.engineAcceptanceDelivery.entries[0].skipReason, "record-missing");
    assert.equal(worker.engineAcceptanceDelivery.attempts, 0);
  }
});

test("--record refuses the derived superseded classification without changing a Codex job", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const jobId = "a".repeat(32);
  const jobFile = writeCodexJob(stateRoot, dir, jobId, { status: "done", jobClass: "task" });
  const before = fs.readFileSync(jobFile, "utf8");

  const result = run(
    { cwd: dir, codexState: stateRoot },
    ["--record", `${jobId}=superseded`]
  );

  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /--record verdict must be accepted, rejected, or unverified\./);
  assert.strictEqual(fs.readFileSync(jobFile, "utf8"), before);
});

test("Codex reports direct done jobs without acceptance as anomalies", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const fusionData = path.join(dir, "fusion");
  const acceptedErrorId = "e".repeat(32);
  const doneWithoutAcceptanceId = "f".repeat(32);
  writeCodexJob(stateRoot, dir, acceptedErrorId, { status: "error", jobClass: "task", acceptance: "accepted" });
  writeCodexJob(stateRoot, dir, doneWithoutAcceptanceId, { status: "done", jobClass: "task" });

  const stats = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: fusionData }, cwd: dir });
  assert.deepStrictEqual(stats.acceptanceAnomalies, {
    acceptedWithErrorTransport: [acceptedErrorId],
    doneWithoutAcceptance: [doneWithoutAcceptanceId]
  });
  const rendered = renderFusionStats({ scope: dir, codex: stats });
  assert.match(rendered, /Acceptance anomalies:\n- Accepted ledger entries with error transport: 1 \(eeeeeeee\)/);
  assert.match(rendered, /Done jobs without acceptance records: 1/);
});

test("Codex acceptedWithErrorTransport excludes resumable failures but keeps other error kinds", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const fusionData = path.join(dir, "fusion");
  const nonTimeoutAcceptedId = "1".repeat(32);
  const salvagedTimeoutId = "2".repeat(32);
  const salvagedPolicyId = "3".repeat(32);
  const salvagedPatchThrashId = "4".repeat(32);
  writeCodexJob(stateRoot, dir, nonTimeoutAcceptedId, {
    status: "error",
    jobClass: "task",
    semanticStatus: "accepted",
    failureKind: "tool_error"
  });
  writeCodexJob(stateRoot, dir, salvagedTimeoutId, {
    status: "error",
    jobClass: "task",
    semanticStatus: "accepted",
    failureKind: "timeout"
  });
  writeCodexJob(stateRoot, dir, salvagedPolicyId, {
    status: "error",
    jobClass: "task",
    semanticStatus: "accepted",
    failureKind: "policy"
  });
  writeCodexJob(stateRoot, dir, salvagedPatchThrashId, {
    status: "error",
    jobClass: "task",
    semanticStatus: "accepted",
    failureKind: "patch_thrash"
  });

  const stats = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: fusionData }, cwd: dir });
  assert.deepStrictEqual(stats.acceptanceAnomalies, {
    acceptedWithErrorTransport: [nonTimeoutAcceptedId],
    doneWithoutAcceptance: []
  });
  assert.ok(!stats.acceptanceAnomalies.acceptedWithErrorTransport.includes(salvagedTimeoutId));
  assert.ok(!stats.acceptanceAnomalies.acceptedWithErrorTransport.includes(salvagedPolicyId));
  assert.ok(!stats.acceptanceAnomalies.acceptedWithErrorTransport.includes(salvagedPatchThrashId));
});

test("Codex acceptance anomalies include terminal jobs regardless of date", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const fusionData = path.join(dir, "fusion");
  const historicalAccepted = "a".repeat(32);
  const historicalUnverified = "b".repeat(32);
  const currentAccepted = "c".repeat(32);
  const currentUnverified = "d".repeat(32);
  writeCodexJob(stateRoot, dir, historicalAccepted, { status: "error", jobClass: "task", acceptance: "accepted", finishedAt: "2026-07-21T23:59:59.000Z" });
  writeCodexJob(stateRoot, dir, historicalUnverified, { status: "done", jobClass: "task", finishedAt: "2026-07-21T23:59:59.000Z" });
  writeCodexJob(stateRoot, dir, currentAccepted, { status: "error", jobClass: "task", acceptance: "accepted", finishedAt: "2026-07-22T00:00:00.000Z" });
  writeCodexJob(stateRoot, dir, currentUnverified, { status: "done", jobClass: "task", finishedAt: "2026-07-22T00:00:00.000Z" });

  const baseEnv = { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: fusionData };
  const defaultStats = codexStats({ env: baseEnv, cwd: dir });
  assert.deepStrictEqual(defaultStats.acceptanceAnomalies, {
    acceptedWithErrorTransport: [historicalAccepted, currentAccepted],
    doneWithoutAcceptance: [historicalUnverified, currentUnverified]
  });
  const rendered = renderFusionStats({ scope: dir, codex: defaultStats });
  assert.match(rendered, /Accepted ledger entries with error transport: 2/);
  assert.match(rendered, /Done jobs without acceptance records: 2/);
});

test("generic worker acceptance rejects Codex collectors", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createWorkerRecord({
    taskId: "fusion-collector-guard",
    sessionId: "session-guard",
    dispatchToolUseId: "tool-guard",
    agentType: "fusion:job-collector",
    workspaceRoot: dir,
    completionContract: "collector",
    limits: {}
  }, env);
  updateWorkerRecord("fusion-collector-guard", env, (record) => ({ ...record, transportStatus: "done", peerEngine: "codex", peerJobId: "c".repeat(32) }));

  assert.throws(
    () => recordWorkerAcceptance({ taskId: "fusion-collector-guard", acceptance: "accepted", env }),
    /must be recorded through the Codex acceptance ledger/
  );
  const collector = readWorkerRecord("fusion-collector-guard", env);
  assert.strictEqual(collector.acceptance, "unverified");
  assert.strictEqual(collector.acceptanceRecordedAt, undefined);
});

test("generic worker acceptance records a terminal Grok collector judgment", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  const taskId = "fusion-grok-collector-acceptance";
  createWorkerRecord({
    taskId,
    sessionId: "session-grok",
    dispatchToolUseId: "tool-grok",
    agentType: "fusion:job-collector",
    workspaceRoot: dir,
    completionContract: "collector",
    limits: {}
  }, env);
  updateWorkerRecord(taskId, env, (record) => ({
    ...record,
    transportStatus: "done",
    peerEngine: "grok",
    peerJobId: "d".repeat(32),
    peerTransportStatus: "done"
  }));

  const updated = recordWorkerAcceptance({ taskId, acceptance: "accepted", env });
  assert.strictEqual(updated.acceptance, "accepted");
  assert.strictEqual(updated.acceptanceSource, "main-loop");
  assert.ok(updated.acceptanceRecordedAt);
});

test("worker acceptance requires --accept-failed-transport only for accepted failed records", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  const taskId = `fusion-${"e".repeat(24)}`;
  createWorkerRecord({
    taskId,
    sessionId: "session-reaped",
    dispatchToolUseId: "tool-reaped",
    agentType: "fusion:claude-worker",
    workspaceRoot: dir,
    limits: {}
  }, env);
  updateWorkerRecord(taskId, env, (record) => ({
    ...record,
    transportStatus: "failed",
    failureKind: "task_reaped",
    collectionMethod: "reaped",
    finishedAt: "2026-07-19T00:00:00.000Z",
    collectedAt: "2026-07-19T00:00:00.000Z"
  }));

  const blocked = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=accepted`, "--json"],
    env
  );
  assert.notStrictEqual(blocked.status, 0);
  assert.match(blocked.stderr, /Pass --accept-failed-transport to record accepted/);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "unverified");

  const rejected = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=rejected`, "--reason", "The result did not satisfy the requested behavior.", "--json"],
    env
  );
  assert.strictEqual(rejected.status, 0, rejected.stderr);
  assert.strictEqual(JSON.parse(rejected.stdout).acceptance, "rejected");

  const unverified = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=unverified`, "--json"],
    env
  );
  assert.strictEqual(unverified.status, 0, unverified.stderr);
  assert.strictEqual(JSON.parse(unverified.stdout).acceptance, "unverified");

  const accepted = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=accepted`, "--accept-failed-transport", "--json"],
    env
  );
  assert.strictEqual(accepted.status, 0, accepted.stderr);
  assert.strictEqual(JSON.parse(accepted.stdout).acceptance, "accepted");
});

test("--record settles accepted failed-transport with --accept-failed-transport", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  const taskId = `fusion-${"a8".repeat(12)}`;
  createWorkerRecord({
    taskId,
    sessionId: "session-record-reaped",
    dispatchToolUseId: "tool-record-reaped",
    agentType: "fusion:claude-worker",
    workspaceRoot: dir,
    limits: {}
  }, env);
  updateWorkerRecord(taskId, env, (record) => ({
    ...record,
    transportStatus: "failed",
    failureKind: "task_reaped",
    collectionMethod: "reaped",
    finishedAt: "2026-07-19T00:00:00.000Z",
    collectedAt: "2026-07-19T00:00:00.000Z"
  }));

  const blocked = runDirect(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=accepted`, "--json"],
    env
  );
  assert.notStrictEqual(blocked.status, 0);
  assert.match(blocked.stderr, /Pass --accept-failed-transport to record accepted/);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "unverified");

  const accepted = runDirect(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--record", `${taskId}=accepted`, "--accept-failed-transport", "--json"],
    env
  );
  assert.strictEqual(accepted.status, 0, accepted.stderr);
  assert.deepStrictEqual(JSON.parse(accepted.stdout.trim().split("\n")[0]), {
    kind: "worker",
    taskId,
    acceptance: "accepted"
  });
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "accepted");
});

test("--record rejects duplicate --accept-failed-transport", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  const taskId = `fusion-${"b9".repeat(12)}`;
  createTerminalWorker({ taskId, env, workspaceRoot: dir });
  const args = ["--record", `${taskId}=accepted`, "--accept-failed-transport", "--accept-failed-transport"];

  const direct = runDirect({ cwd: dir, codexState: path.join(dir, "missing") }, args, env);
  assert.notStrictEqual(direct.status, 0);
  assert.match(direct.stderr, /must be supplied through --raw-args-token/);

  const staged = run({ cwd: dir, codexState: path.join(dir, "missing") }, args, env);
  assert.notStrictEqual(staged.status, 0);
  assert.match(staged.stderr, /Duplicate --accept-failed-transport/);
  assert.strictEqual(readWorkerRecord(taskId, env).acceptance, "unverified");
});

test("exact rollout model observations override request and argv values", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const fusionData = path.join(dir, "fusion");
  writeCodexJob(stateRoot, dir, "model-conflict", {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-14T00:00:00.000Z",
    request: { model: "requested-model", effort: "low" }
  });
  writeModelAudit(fusionData, dir, [
    { jobId: "model-conflict", model: "argv-model", effort: "medium", source: "argv", observedAt: "2026-07-14T00:00:01.000Z" },
    { jobId: "model-conflict", model: "actual-model", effort: "xhigh", source: "rollout-turn-context", observedAt: "2026-07-14T00:00:02.000Z" }
  ]);

  const stats = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: fusionData }, cwd: dir });
  assert.deepStrictEqual(stats.byModel, { "actual-model@xhigh": 1 });
  assert.deepStrictEqual(stats.byEffort, { xhigh: 1 });
});

test("token totals aggregate exact sidecars and mark missing jobs unavailable", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const fusionData = path.join(dir, "fusion");
  writeCodexJob(stateRoot, dir, "with-usage", { status: "done", jobClass: "task", createdAt: "2026-07-14T00:00:00.000Z" });
  writeCodexJob(stateRoot, dir, "without-usage", { status: "error", jobClass: "task", createdAt: "2026-07-14T00:01:00.000Z" });
  writeTokenUsage(fusionData, dir, [
    {
      jobId: "with-usage",
      availability: "available",
      tokenUsage: { inputTokens: 80, cachedInputTokens: 30, outputTokens: 20, reasoningOutputTokens: 7, totalTokens: 100 },
      observedAt: "2026-07-14T00:02:00.000Z"
    }
  ]);

  const stats = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: fusionData }, cwd: dir });
  assert.strictEqual(stats.tokenUsage.availability, "partial");
  assert.strictEqual(stats.tokenUsage.jobsWithUsage, 1);
  assert.strictEqual(stats.tokenUsage.jobsWithoutUsage, 1);
  assert.deepStrictEqual(stats.tokenUsage.totals, { inputTokens: 80, cachedInputTokens: 30, outputTokens: 20, reasoningOutputTokens: 7, totalTokens: 100 });
});

test("Codex token totals exclude incomplete usage from records and sidecars", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  const fusionData = path.join(dir, "fusion");
  writeCodexJob(stateRoot, dir, "exact-record", {
    status: "done",
    jobClass: "task",
    tokenUsageAvailability: "available",
    tokenUsage: { inputTokens: 10, cachedInputTokens: 3, outputTokens: 2, reasoningOutputTokens: 1, totalTokens: 12 }
  });
  writeCodexJob(stateRoot, dir, "partial-record", {
    status: "error",
    jobClass: "task",
    tokenUsageAvailability: "partial",
    tokenUsage: { inputTokens: 1_000, cachedInputTokens: 300, outputTokens: 200, reasoningOutputTokens: 100, totalTokens: 1_200 }
  });
  writeCodexJob(stateRoot, dir, "partial-sidecar", { status: "error", jobClass: "task" });
  writeCodexJob(stateRoot, dir, "exact-sidecar", {
    status: "error",
    jobClass: "task",
    tokenUsageAvailability: "partial",
    tokenUsage: { inputTokens: 2_000, cachedInputTokens: 600, outputTokens: 400, reasoningOutputTokens: 200, totalTokens: 2_400 }
  });
  writeCodexJob(stateRoot, dir, "unreported", { status: "cancelled", jobClass: "task" });
  writeTokenUsage(fusionData, dir, [
    {
      jobId: "partial-sidecar",
      availability: "partial",
      tokenUsage: { inputTokens: 3_000, cachedInputTokens: 900, outputTokens: 600, reasoningOutputTokens: 300, totalTokens: 3_600 },
      observedAt: "2026-07-14T00:00:01.000Z"
    },
    {
      jobId: "exact-sidecar",
      availability: "available",
      tokenUsage: { inputTokens: 20, cachedInputTokens: 4, outputTokens: 5, reasoningOutputTokens: 2, totalTokens: 25 },
      observedAt: "2026-07-14T00:00:02.000Z"
    }
  ]);

  const stats = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: fusionData }, cwd: dir });
  assert.strictEqual(stats.tokenUsage.availability, "partial");
  assert.strictEqual(stats.tokenUsage.jobsWithUsage, 2);
  assert.strictEqual(stats.tokenUsage.jobsWithIncompleteUsage, 2);
  assert.strictEqual(stats.tokenUsage.jobsWithoutUsage, 3);
  assert.strictEqual(stats.tokenUsage.jobsWithUnreportedUsage, 1);
  assert.deepStrictEqual(stats.tokenUsage.totals, { inputTokens: 30, cachedInputTokens: 7, outputTokens: 7, reasoningOutputTokens: 3, totalTokens: 37 });
  const rendered = renderFusionStats({ scope: dir, claudeWorkers: { available: false, reason: "not tested" }, grok: { available: false, reason: "not tested" }, codex: stats });
  assert.match(rendered, /Exact token usage coverage, terminal transport jobs only: partial \(2 complete, 2 incomplete, 1 unreported\)/);
});

test("Codex token coverage classifies malformed available usage as incomplete", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "state");
  writeCodexJob(stateRoot, dir, "malformed-usage", {
    status: "done",
    jobClass: "task",
    tokenUsageAvailability: "available",
    tokenUsage: { inputTokens: 10, cachedInputTokens: 3, outputTokens: 2, reasoningOutputTokens: 1, totalTokens: 13 }
  });

  const stats = codexStats({ env: { FUSION_CODEX_STATE: stateRoot, FUSION_DATA_DIR: path.join(dir, "fusion-data") }, cwd: dir });
  assert.deepStrictEqual(stats.tokenUsage, {
    availability: "unavailable",
    scope: "terminal transport jobs only",
    jobsWithUsage: 0,
    jobsWithIncompleteUsage: 1,
    jobsWithoutUsage: 1,
    jobsWithUnreportedUsage: 0,
    totals: null
  });
});

test("rendered peer usage includes Grok exact totals", () => {
  const report = {
    scope: "all",
    grok: {
      available: true,
      totalJobs: 2,
      byStatus: { done: 2 },
      usage: { reportedJobs: 1, inputTokens: 10, cacheReadInputTokens: 4, outputTokens: 3, reasoningTokens: 2, totalTokens: 13 }
    },
    codex: { available: false, reason: "not installed" }
  };
  const rendered = renderFusionStats(report);
  assert.match(rendered, /Exact token usage coverage: partial \(1 complete, 0 incomplete, 1 unreported\)/);
  assert.match(rendered, /Observed tokens: 13 total, 10 input, 4 cached input, 3 output, 2 reasoning output/);
  assert.match(rendered, /Unavailable jobs are never estimated/);
});

test("rendered Grok usage states when no job reports tokens", () => {
  const rendered = renderFusionStats({
    scope: "all",
    grok: { available: true, totalJobs: 2, byStatus: { done: 2 }, usage: null },
    codex: { available: false, reason: "not installed" }
  });
  assert.match(rendered, /Exact token usage coverage: unavailable \(0 complete, 0 incomplete, 2 unreported\)/);
});

test("rendered Grok usage distinguishes incomplete from unreported jobs", () => {
  const rendered = renderFusionStats({
    scope: "all",
    grok: {
      available: true,
      totalJobs: 3,
      byStatus: { done: 3 },
      usage: { reportedJobs: 1, inputTokens: 10, cacheReadInputTokens: 4, outputTokens: 3, reasoningTokens: 2, totalTokens: 13 },
      usageCoverage: { availability: "partial", completeJobs: 1, incompleteJobs: 1, unreportedJobs: 1 }
    },
    codex: { available: false, reason: "not installed" }
  });
  assert.match(rendered, /Exact token usage coverage: partial \(1 complete, 1 incomplete, 1 unreported\)/);
  assert.match(rendered, /Observed tokens: 13 total/);
});

test("long-term guard audit aggregates recent events without exposing event details", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "audit");
  fs.mkdirSync(auditDir, { recursive: true });
  const events = [
    { schemaVersion: 1, at: "2026-07-13T00:00:00.000Z", session: "session-a", event: "write", lane: "main", tool: "Edit", path: "src/a.mjs" },
    { schemaVersion: 1, at: "2026-07-13T00:01:00.000Z", session: "session-a", event: "dispatch", lane: "codex", tool: "Agent", description: "implement repair" },
    { schemaVersion: 1, at: "2026-07-13T00:02:00.000Z", session: "session-b", event: "dispatch", lane: "grok", tool: "Task", description: "review repair" },
    { schemaVersion: 1, at: "2026-07-13T00:03:00.000Z", session: "session-a", event: "warn", lane: "main", tool: "Edit", path: "src/a.mjs", writeCount: 5, dispatchCount: 1, budget: 5, mode: "enforce" },
    { schemaVersion: 1, at: "2026-07-14T00:00:00.000Z", session: "session-b", event: "deny", lane: "main", tool: "Write", path: "src/b.mjs", writeCount: 5, dispatchCount: 1, budget: 5, mode: "enforce" }
  ];
  fs.writeFileSync(path.join(auditDir, "events-2026-07-13.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n{ malformed\n`, "utf8");
  const env = { FUSION_INLINE_GUARD_AUDIT_DIR: auditDir };
  const report = buildAuditReport({ env, days: 7, now: Date.parse("2026-07-14T00:00:00.000Z") });
  assert.deepStrictEqual(report.byEvent, { write: 1, dispatch: 2, warn: 1, deny: 1 });
  assert.deepStrictEqual(report.eventsByDay, {
    "2026-07-13": { dispatch: 2, write: 1, deny: 0, warn: 1 },
    "2026-07-14": { dispatch: 0, write: 0, deny: 1, warn: 0 }
  });
  assert.deepStrictEqual(report.dispatchesByLane, { codex: 1, grok: 1 });
  assert.strictEqual(report.totalEvents, 5);
  assert.strictEqual(report.sessionCount, 2);
  assert.strictEqual(report.malformedCount, 1);
  const rendered = renderAuditReport(report);
  assert.match(rendered, /Total events: 5/);
  assert.match(rendered, /2026-07-13: dispatch 2, write 1, deny 0, warn 1/);
  assert.match(rendered, /2026-07-14: dispatch 0, write 0, deny 1, warn 0/);
  assert.match(rendered, /Malformed audit entries skipped: 1/);
  assert.doesNotMatch(rendered, /src\/a\.mjs|implement repair|review repair/);
});

test("audit reports verification evidence without exposing command output", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "audit");
  fs.mkdirSync(auditDir, { recursive: true });
  const events = [
    { schemaVersion: 1, at: "2026-07-14T00:00:00.000Z", session: "session-a", event: "verification", lane: "main", tool: "Bash", writeCount: 5, dispatchCount: 0, budget: 5, mode: "advisory", evidence: "exit-status" },
    { schemaVersion: 1, at: "2026-07-14T00:01:00.000Z", session: "session-a", event: "verification", lane: "main", tool: "Bash", writeCount: 3, dispatchCount: 1, budget: 5, mode: "advisory", evidence: "output-summary" }
  ];
  fs.writeFileSync(path.join(auditDir, "events-2026-07-14.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`, "utf8");

  const report = buildAuditReport({ env: { FUSION_INLINE_GUARD_AUDIT_DIR: auditDir }, days: 7, now: Date.parse("2026-07-14T00:02:00.000Z") });
  assert.deepStrictEqual(report.verificationByEvidence, { "exit-status": 1, "output-summary": 1 });
  assert.deepStrictEqual(report.eventsByDay, { "2026-07-14": { dispatch: 0, write: 0, deny: 0, warn: 0, verification: 2 } });
  const rendered = renderAuditReport(report);
  assert.match(rendered, /Verification evidence:\n- exit-status: 1\n- output-summary: 1/);
  assert.doesNotMatch(rendered, /tests\/|pass 1073|fail 0/);
});

test("three day audit reports count malformed entries only in overlapping segments and timestamps", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "audit");
  fs.mkdirSync(auditDir);
  const event = { schemaVersion: 1, at: "2026-11-18T10:00:00.000Z", session: "session-a", event: "dispatch", lane: "codex", tool: "Agent" };
  for (const [day, lines] of [
    ["2026-11-07", ["{old", "null", JSON.stringify(event)]],
    ["2026-11-16", ["{boundary"]],
    ["2026-11-19", ["{recent", JSON.stringify({ at: event.at }), JSON.stringify({ at: "2026-11-07T10:00:00.000Z" }), JSON.stringify({ at: "2026-11-20T10:00:00.000Z" })]],
    ["2026-11-20", ["{future"]]
  ]) {
    fs.writeFileSync(path.join(auditDir, `events-${day}.jsonl`), `${lines.join("\n")}\n`);
  }
  const env = { FUSION_INLINE_GUARD_AUDIT_DIR: auditDir };
  const report = buildAuditReport({ env, days: 3, now: Date.parse("2026-11-19T12:00:00.000Z") });
  assert.strictEqual(report.malformedCount, 3);
  assert.strictEqual(report.totalEvents, 1);
  assert.match(renderAuditReport(report), /Malformed audit entries skipped: 3/);
  assert.strictEqual(readStatsAuditEvents(env).malformedCount, 8);
});

test("session stats and trace fall back to the long-term audit after short-lived state expires", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "audit");
  fs.mkdirSync(auditDir, { recursive: true });
  fs.writeFileSync(
    path.join(auditDir, "events-2026-07-13.jsonl"),
    `${JSON.stringify({ schemaVersion: 1, at: "2026-07-13T00:00:00.000Z", session: "expired-session", event: "write", lane: "main", tool: "Edit", path: "src/a.mjs" })}\n${JSON.stringify({ schemaVersion: 1, at: "2026-07-13T00:01:00.000Z", session: "expired-session", event: "dispatch", lane: "codex", tool: "Agent", description: "implement repair" })}\n`,
    "utf8"
  );
  const env = {
    FUSION_DATA_DIR: path.join(dir, "fusion-data"),
    FUSION_INLINE_GUARD_STATE: path.join(dir, "missing-state"),
    FUSION_INLINE_GUARD_AUDIT_DIR: auditDir,
    GROK_COMPANION_DATA: path.join(dir, "missing-grok"),
    FUSION_CODEX_STATE: path.join(dir, "missing-codex")
  };
  const session = buildSessionReport({ env, sessionId: "expired-session" });
  assert.deepStrictEqual(session.guard, { writeCount: 1, dispatches: { codex: 1 }, source: "long term audit", malformedCount: 0 });
  const trace = buildTraceReport({ env, cwd: dir, sessionId: "expired-session" });
  assert.strictEqual(trace.timeline.length, 1);
  assert.strictEqual(trace.timeline[0].lane, "codex");
  assert.strictEqual(trace.timeline[0].description, "implement repair");
});

test("--audit supports a recent window, explicit session scope, and JSON output", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "audit");
  fs.mkdirSync(auditDir, { recursive: true });
  const now = new Date();
  fs.writeFileSync(
    path.join(auditDir, `events-${now.toISOString().slice(0, 10)}.jsonl`),
    `${JSON.stringify({ schemaVersion: 1, at: now.toISOString(), session: "session-a", event: "dispatch", lane: "codex", tool: "Agent" })}\n${JSON.stringify({ schemaVersion: 1, at: now.toISOString(), session: "session-b", event: "write", lane: "main", tool: "Write", path: "README.md" })}\n`,
    "utf8"
  );
  const result = run(
    { cwd: dir, codexState: path.join(dir, "missing") },
    ["--audit", "--days", "1", "--session", "session-a", "--json"],
    { FUSION_INLINE_GUARD_AUDIT_DIR: auditDir }
  );
  assert.strictEqual(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.strictEqual(report.scope, "session session-a, last 1 day");
  assert.deepStrictEqual(report.byEvent, { dispatch: 1 });
  assert.deepStrictEqual(report.dispatchesByLane, { codex: 1 });
});

test("Claude worker stats expose lifecycle, exact usage, acceptance, and the unified identity map", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  createWorkerRecord({
    taskId: "fusion-1234567890abcdef12345678",
    sessionId: "session-workers",
    dispatchToolUseId: "tool-1",
    agentType: "fusion:claude-worker",
    workspaceRoot: dir,
    limits: {}
  }, env);
  updateWorkerRecord("fusion-1234567890abcdef12345678", env, (record) => ({
    ...record,
    agentId: "agent-1",
    backgroundTaskId: "agent-1",
    transportStatus: "done",
    acceptance: "unverified",
    startedAt: "2026-07-16T00:00:00.000Z",
    finishedAt: "2026-07-16T00:00:02.000Z",
    usageAvailability: "available",
    usageSource: "tool-response",
    usage: { inputTokens: 10, cacheCreationInputTokens: 5, cacheReadInputTokens: 20, outputTokens: 4, totalTokens: 39, uncachedTokens: 19 }
  }));
  createWorkerRecord({
    taskId: "fusion-collector1",
    sessionId: "session-workers",
    dispatchToolUseId: "tool-collector",
    agentType: "fusion:job-collector",
    workspaceRoot: dir,
    limits: {}
  }, env);

  const stats = claudeWorkerStats({ all: true, env, cwd: dir, sessionId: "session-workers" });
  assert.strictEqual(stats.totalJobs, 1);
  assert.deepStrictEqual(stats.byTransportStatus, { done: 1 });
  assert.deepStrictEqual(stats.byAcceptance, { unverified: 1 });
  assert.strictEqual(stats.usage.totalTokens, 39);
  assert.deepStrictEqual(stats.identities[0], {
    taskId: "fusion-1234567890abcdef12345678",
    sessionId: "session-workers",
    agentId: "agent-1",
    backgroundTaskId: "agent-1",
    agentType: "fusion:claude-worker",
    transportStatus: "done",
    acceptance: "unverified"
  });

  const secret = `sk-${"q".repeat(24)}`;
  const rejected = run({ cwd: dir, codexState: path.join(dir, "missing") }, ["--record", "fusion-1234567890abcdef12345678=rejected", "--reason", `verified ${secret}`, "--json"], env);
  assert.strictEqual(rejected.status, 0, rejected.stderr);
  assert.strictEqual(readWorkerRecord("fusion-1234567890abcdef12345678", env).acceptanceReason, "verified [redacted]");
  assert.deepStrictEqual(claudeWorkerStats({ all: true, env, cwd: dir }).byAcceptance, { rejected: 1 });
  const jobFile = path.join(stateDir, "jobs", "fusion-1234567890abcdef12345678.json");
  assert.strictEqual(fs.statSync(stateDir).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(path.dirname(jobFile)).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(jobFile).mode & 0o777, 0o600);
});

test("infrastructure deaths stay outside judged acceptance for workers and joined peers", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const grokData = path.join(dir, "grok-data");
  const env = { FUSION_CODEX_STATE: stateRoot, GROK_COMPANION_DATA: grokData, FUSION_DATA_DIR: path.join(dir, "fusion"), FUSION_WORKER_STATE_DIR: path.join(dir, "workers") };
  for (let index = 0; index < 12; index += 1) {
    const id = (index + 30).toString(16).padStart(32, "0");
    const infrastructure = index >= 10;
    writeCodexJob(stateRoot, dir, id, {
      status: index < 8 ? "done" : "error",
      jobClass: "task",
      semanticStatus: index < 8 ? "accepted" : "rejected",
      createdAt: `2026-07-25T00:${String(index).padStart(2, "0")}:00.000Z`,
      request: { model: "infra-model", effort: "high" }
    });
    if (infrastructure) {
      const taskId = `fusion-${(index + 30).toString(16).padStart(24, "0")}`;
      createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: id });
      updateWorkerRecord(taskId, env, (record) => ({ ...record, acceptance: "rejected", peerFailureKind: index === 10 ? "network" : "quota", infraFailure: true }));
    }
  }
  writeGrokJob(grokData, dir, "grok-accepted", { status: "done", semanticStatus: "accepted" });
  writeGrokJob(grokData, dir, "grok-dead", { status: "error" });
  writeGrokJob(grokData, dir, "grok-untracked", { status: "done" });
  const grokTask = `fusion-${"c".repeat(24)}`;
  createTerminalWorker({ taskId: grokTask, env, workspaceRoot: dir, peerEngine: "grok", peerJobId: "grok-dead" });
  updateWorkerRecord(grokTask, env, (record) => ({ ...record, acceptance: "rejected", failureKind: "launch" }));
  const healthyTask = `fusion-${"d".repeat(24)}`;
  createTerminalWorker({ taskId: healthyTask, env, workspaceRoot: dir });
  updateWorkerRecord(healthyTask, env, (record) => ({ ...record, acceptance: "accepted" }));

  const codex = codexStats({ env, cwd: dir });
  assert.deepStrictEqual(codex.infrastructureDeaths, { total: 2, byKind: { network: 1, quota: 1 } });
  assert.deepStrictEqual(codex.judgedExcludingInfrastructure, { accepted: 8, judged: 10, rate: 0.8 });
  assert.strictEqual(codex.laneSignalDrift, undefined);
  const grok = fileBasedEngineStats(FILE_ENGINE_DESCRIPTORS.grok, { env, cwd: dir });
  assert.deepStrictEqual(grok.byAcceptance, { accepted: 1, rejected: 1, untracked: 1 });
  assert.deepStrictEqual(grok.infrastructureDeaths, { total: 1, byKind: { launch: 1 } });
  assert.deepStrictEqual(grok.judgedExcludingInfrastructure, { accepted: 1, judged: 1, rate: 1 });
  const workers = claudeWorkerStats({ env, cwd: dir });
  assert.deepStrictEqual(workers.infrastructureDeaths, { total: 3, byKind: { network: 1, quota: 1, launch: 1 } });
  assert.deepStrictEqual(workers.judgedExcludingInfrastructure, { accepted: 1, judged: 1, rate: 1 });
  const rendered = renderFusionStats({ scope: dir, codex, grok, claudeWorkers: workers });
  assert.match(rendered, /## Grok[\s\S]*By semantic acceptance:[\s\S]*- untracked: 1/);
  assert.match(rendered, /Infrastructure deaths: 2[\s\S]*Judged acceptance excluding infrastructure: 8\/10 \(80\.0%\)/);
  assert.match(rendered, /Infrastructure deaths: 1[\s\S]*Judged acceptance excluding infrastructure: 1\/1 \(100\.0%\)/);
});

test("R1 stats invocation reads each live worker record once for all providers", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex-state") });
  const taskId = `fusion-${"1".repeat(24)}`;
  createTerminalWorker({ taskId, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: "1".repeat(32) });
  writeCodexJob(env.FUSION_CODEX_STATE, dir, "1".repeat(32), { status: "done", jobClass: "task", createdAt: "2026-07-25T00:00:00Z" });
  const workerFile = workerRecordFile(taskId, env);
  const original = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (...args) {
    if (args[0] === workerFile) reads += 1;
    return original.apply(this, args);
  };
  let report;
  try {
    report = buildFusionStats({ all: true, env, cwd: dir });
  } finally {
    fs.readFileSync = original;
  }
  assert.strictEqual(reads, 1);
  assert.strictEqual(report.claudeWorkers.totalJobs, 1);
  assert.strictEqual(report.codex.acceptanceGaps.unsettled, 1);
});

test("R2 acceptance gaps separate linked and direct terminal peers", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const env = { FUSION_CODEX_STATE: stateRoot, FUSION_WORKER_STATE_DIR: path.join(dir, "workers"), FUSION_DATA_DIR: path.join(dir, "fusion") };
  const ids = [1, 2, 3, 4].map((value) => value.toString(16).padStart(32, "0"));
  for (const [index, id] of ids.entries()) {
    writeCodexJob(stateRoot, dir, id, { status: index === 3 ? "running" : "done", jobClass: "task", createdAt: index === 2 ? "2026-07-21T00:00:00Z" : "2026-07-25T00:00:00Z" });
  }
  createTerminalWorker({ taskId: `fusion-${"a".repeat(24)}`, env, workspaceRoot: dir, peerEngine: "codex", peerJobId: ids[0] });
  const stats = codexStats({ env, cwd: dir });
  assert.deepStrictEqual(stats.acceptanceGaps, { unsettled: 1, direct: 2 });
  assert.deepStrictEqual(stats.byAcceptance, { unverified: 1, untracked: 2 });
  assert.deepStrictEqual(stats.acceptanceAnomalies.doneWithoutAcceptance, ids.slice(0, 3));
  const rendered = renderFusionStats({ scope: dir, codex: stats });
  assert.match(rendered, /unsettled \(linked Fusion worker\): 1/);
  assert.match(rendered, /direct \(no worker link\): 2/);
});

test("R3 sourced Grok rejection stays in judged acceptance", (t) => {
  const dir = sandbox(t);
  const grokData = path.join(dir, "grok-data");
  const env = { GROK_COMPANION_DATA: grokData, FUSION_WORKER_STATE_DIR: path.join(dir, "workers") };
  writeGrokJob(grokData, dir, "judged", { status: "error", semanticStatus: "rejected", failureKind: "network", acceptanceSource: "main-loop" });
  writeGrokJob(grokData, dir, "accepted", { status: "done", semanticStatus: "accepted" });
  const stats = fileBasedEngineStats(FILE_ENGINE_DESCRIPTORS.grok, { env, cwd: dir });
  assert.deepStrictEqual(stats.infrastructureDeaths, { total: 0, byKind: {} });
  assert.deepStrictEqual(stats.judgedExcludingInfrastructure, { accepted: 1, judged: 2, rate: 0.5 });
  assert.deepStrictEqual(stats.byAcceptance, { rejected: 1, accepted: 1 });
});

test("R4 --all reports retired worker rollups separately from live workers", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "missing-codex") });
  createTerminalWorker({ taskId: `fusion-${"b".repeat(24)}`, env, workspaceRoot: dir });
  fs.mkdirSync(env.FUSION_WORKER_STATE_DIR, { recursive: true });
  fs.writeFileSync(path.join(env.FUSION_WORKER_STATE_DIR, "rollup.jsonl"), [
    { schemaVersion: 1, agentType: "fusion:claude-worker", acceptance: "accepted", failureKind: null, count: 2, outputTokensSum: 20, uncachedTokensSum: 30, cacheReadInputTokensSum: 40 },
    { schemaVersion: 1, agentType: "fusion:reviewer", acceptance: "rejected", failureKind: "timeout", count: 1, outputTokensSum: 5, uncachedTokensSum: 6, cacheReadInputTokensSum: 7 }
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  const all = buildFusionStats({ all: true, env, cwd: dir });
  assert.strictEqual(all.claudeWorkers.totalJobs, 1);
  assert.deepStrictEqual(all.retiredWorkers, {
    totalJobs: 3,
    byAgent: { "fusion:claude-worker": 2, "fusion:reviewer": 1 },
    byAcceptance: { accepted: 2, rejected: 1 },
    byFailureKind: { none: 2, timeout: 1 },
    fallbackReasons: { unrecorded: 2 },
    tokenSums: { outputTokens: 25, uncachedTokens: 36, cacheReadInputTokens: 47 }
  });
  assert.match(renderFusionStats(all), /## Retired Claude workers[\s\S]*Total jobs: 3[\s\S]*Token sums: 25 output, 36 uncached, 47 cache read input/);
  assert.strictEqual(buildFusionStats({ env, cwd: dir }).retiredWorkers, undefined);
});

test("Claude fallback reasons render in text and JSON with historical records unrecorded", (t) => {
  const dir = sandbox(t);
  const env = { ...process.env, HOME: dir, FUSION_WORKER_STATE_DIR: path.join(dir, "workers"), FUSION_DATA_DIR: path.join(dir, "data") };
  const reasons = ["network", "toolchain", "long-build", "claude-surface", "privacy", "no-healthy-lane"];
  for (const [index, fallbackReason] of [...reasons, null, null].entries()) {
    const taskId = `fusion-fallback-${index}`;
    createWorkerRecord({ taskId, sessionId: "fallback-stats", agentType: index % 2 ? "fusion:trivial-worker" : "fusion:claude-worker", workspaceRoot: dir, fallbackReason }, env);
    if (fallbackReason === null) updateWorkerRecord(taskId, env, ({ fallbackReason: _reason, ...record }) => record);
  }
  for (const agentType of ["fusion:deep-reasoner", "fusion:job-collector"]) {
    createWorkerRecord({ taskId: `fusion-${agentType.split(":")[1]}`, sessionId: "fallback-stats", agentType, workspaceRoot: dir }, env);
  }
  const expected = { ...Object.fromEntries(reasons.map((reason) => [reason, 1])), unrecorded: 2 };
  const stats = claudeWorkerStats({ all: true, env, cwd: dir });
  assert.deepEqual(stats.fallbackReasons, expected);
  const text = renderFusionStats({ scope: dir, claudeWorkers: stats });
  assert.match(text, /Claude fallback reasons:/);
  for (const [reason, count] of Object.entries(expected)) assert.ok(text.includes(`- ${reason}: ${count}`));
  let output = "";
  runStats(["--all", "--json"], { env, cwd: dir, stdout: { write: (chunk) => { output += chunk; } } });
  assert.deepEqual(JSON.parse(output).claudeWorkers.fallbackReasons, expected);
});

test("Claude worker stats group current and stored collection methods for display", (t) => {
  const dir = sandbox(t);
  const env = { FUSION_WORKER_STATE_DIR: path.join(dir, "worker-state") };
  const workers = [
    ["fusion-method-stop", "subagent_stop"],
    ["fusion-method-agent", "agent_result"],
    ["fusion-method-legacy", "task_output"]
  ];
  for (const [taskId, collectionMethod] of workers) {
    createWorkerRecord({ taskId, sessionId: "session-workers", dispatchToolUseId: taskId, agentType: "fusion:claude-worker", workspaceRoot: dir, limits: {} }, env);
    updateWorkerRecord(taskId, env, (record) => ({ ...record, transportStatus: "done", collectionMethod }));
  }

  const stats = claudeWorkerStats({ all: true, env, cwd: dir });
  assert.strictEqual(normalizeCollectionMethod("subagent_stop"), "subagent_stop");
  assert.strictEqual(normalizeCollectionMethod("agent_result"), "agent_result");
  assert.strictEqual(normalizeCollectionMethod("task_output"), "task_output");
  assert.strictEqual(normalizeCollectionMethod("Agent"), null);
  assert.deepStrictEqual(stats.byCollectionMethod, { subagent_stop: 1, agent_result: 1, task_output: 1 });
  assert.deepStrictEqual(stats.identities.map((identity) => identity.collectionMethod).sort(), ["agent_result", "subagent_stop", "task_output"]);
  assert.match(renderFusionStats({ scope: dir, claudeWorkers: stats }), /By collection method:\n- agent_result: 1\n- subagent_stop: 1\n- task_output: 1/);
});

test("--unsettled lists terminal unverified jobs and preserves Codex acceptance provenance", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const workerState = path.join(dir, "worker-state");
  const grokData = path.join(dir, "grok-data");
  const codexUnsettledId = "a".repeat(32);
  const codexNoProvenanceId = "b".repeat(32);
  const codexSettledId = "c".repeat(32);
  const codexSupersededId = "d".repeat(32);

  writeCodexJob(stateRoot, dir, codexUnsettledId, {
    status: "done",
    jobClass: "task",
    acceptance: "unverified",
    acceptanceSource: "collector",
    acceptanceRecordedAt: "2026-07-21T00:03:00.000Z",
    finishedAt: "2026-07-21T00:03:00.000Z"
  });
  writeCodexJob(stateRoot, dir, "f".repeat(32), {
    status: "done",
    jobClass: "task",
    acceptance: "unverified",
    acceptanceSource: "main-loop",
    acceptanceRecordedAt: "2026-07-21T00:03:30.000Z",
    finishedAt: "2026-07-21T00:03:30.000Z"
  });
  writeCodexJob(stateRoot, dir, codexNoProvenanceId, {
    status: "done",
    jobClass: "review",
    acceptance: "unverified",
    finishedAt: "2026-07-21T00:00:00.000Z"
  });
  writeCodexJob(stateRoot, dir, codexSettledId, {
    status: "done",
    jobClass: "task",
    acceptance: "accepted",
    finishedAt: "2026-07-21T00:04:00.000Z"
  });
  writeCodexJob(stateRoot, dir, codexSupersededId, {
    status: "error",
    jobClass: "task",
    createdAt: "2026-07-21T00:04:00.000Z",
    threadId: "superseded-thread",
    failureKind: "timeout"
  });
  writeCodexJob(stateRoot, dir, "e".repeat(32), {
    status: "done",
    jobClass: "task",
    createdAt: "2026-07-21T00:05:00.000Z",
    acceptance: "accepted",
    request: { resumeThreadId: "superseded-thread" }
  });
  writeGrokJob(grokData, dir, "grok-unsettled", {
    status: "done",
    mode: "consult",
    acceptance: "unverified",
    finishedAt: "2026-07-21T00:02:00.000Z"
  });
  writeGrokJob(grokData, dir, "grok-settled", {
    status: "done",
    mode: "consult",
    acceptance: "rejected",
    finishedAt: "2026-07-21T00:04:00.000Z"
  });
  createWorkerRecord({ taskId: "fusion-unsettled", sessionId: "session-workers", dispatchToolUseId: "tool-unsettled", agentType: "fusion:claude-worker", description: "worker task", workspaceRoot: dir, limits: {} }, { FUSION_WORKER_STATE_DIR: workerState });
  updateWorkerRecord("fusion-unsettled", { FUSION_WORKER_STATE_DIR: workerState }, (record) => ({ ...record, transportStatus: "done", finishedAt: "2026-07-21T00:01:00.000Z" }));
  createWorkerRecord({ taskId: "fusion-settled", sessionId: "session-workers", dispatchToolUseId: "tool-settled", agentType: "fusion:claude-worker", workspaceRoot: dir, limits: {} }, { FUSION_WORKER_STATE_DIR: workerState });
  updateWorkerRecord("fusion-settled", { FUSION_WORKER_STATE_DIR: workerState }, (record) => ({ ...record, transportStatus: "done", acceptance: "rejected", finishedAt: "2026-07-21T00:04:00.000Z" }));
  createWorkerRecord({ taskId: "fusion-recorded-unverified", sessionId: "session-workers", dispatchToolUseId: "tool-recorded-unverified", agentType: "fusion:claude-worker", workspaceRoot: dir, limits: {} }, { FUSION_WORKER_STATE_DIR: workerState });
  updateWorkerRecord("fusion-recorded-unverified", { FUSION_WORKER_STATE_DIR: workerState }, (record) => ({ ...record, transportStatus: "done", acceptance: "unverified", acceptanceRecordedAt: "2026-07-21T00:04:30.000Z", finishedAt: "2026-07-21T00:04:30.000Z" }));

  const extraEnv = { FUSION_WORKER_STATE_DIR: workerState, GROK_COMPANION_DATA: grokData };
  const json = run({ cwd: dir, codexState: stateRoot }, ["--unsettled", "--all", "--json"], extraEnv);
  assert.strictEqual(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.deepStrictEqual(report.unsettled.map((entry) => [entry.engine, entry.id]), [
    ["codex", codexUnsettledId],
    ["grok", "grok-unsettled"],
    ["fusion", "fusion-unsettled"],
    ["codex", codexNoProvenanceId]
  ]);
  const withProvenance = report.unsettled.find((entry) => entry.id === codexUnsettledId);
  assert.strictEqual(withProvenance.acceptanceSource, "collector");
  assert.strictEqual(withProvenance.acceptanceRecordedAt, "2026-07-21T00:03:00.000Z");
  const withoutProvenance = report.unsettled.find((entry) => entry.id === codexNoProvenanceId);
  assert.strictEqual(Object.hasOwn(withoutProvenance, "acceptanceSource"), false);
  assert.strictEqual(Object.hasOwn(withoutProvenance, "acceptanceRecordedAt"), false);
  assert.ok(!report.unsettled.some((entry) => entry.id === codexSupersededId));

  const rendered = run({ cwd: dir, codexState: stateRoot }, ["--unsettled", "--all"], extraEnv);
  assert.strictEqual(rendered.status, 0, rendered.stderr);
  assert.match(rendered.stdout, /acceptance source: collector, acceptance recorded at: 2026-07-21T00:03:00.000Z/);
  assert.doesNotMatch(rendered.stdout.split("\n").find((line) => line.includes(codexNoProvenanceId)), /acceptance source|acceptance recorded at/);
});

test("--unsettled limits recent jobs, reports hidden counts, and widens with --days or --all", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const now = Date.now();
  for (let index = 0; index < 22; index += 1) {
    writeCodexJob(stateRoot, dir, `recent-${String(index).padStart(2, "0")}`, {
      status: "done", jobClass: "task", finishedAt: new Date(now - (index + 1) * 60_000).toISOString()
    });
  }
  writeCodexJob(stateRoot, dir, "middle", { status: "done", jobClass: "task", finishedAt: new Date(now - 3 * 86_400_000).toISOString() });
  for (let index = 0; index < 2; index += 1) {
    writeCodexJob(stateRoot, dir, `old-${index}`, { status: "done", jobClass: "task", finishedAt: new Date(now - (10 + index) * 86_400_000).toISOString() });
  }
  const target = { cwd: dir, codexState: stateRoot };
  const current = runDirect(target, ["--unsettled", "--json"]);
  assert.strictEqual(current.status, 0, current.stderr);
  const report = JSON.parse(current.stdout);
  assert.deepStrictEqual(report.unsettled.map((entry) => entry.id), Array.from({ length: 20 }, (_, index) => `recent-${String(index).padStart(2, "0")}`));
  assert.deepStrictEqual(report.hidden, { older: 2, further: 3 });

  const rendered = runDirect(target, ["--unsettled"]);
  assert.strictEqual(rendered.status, 0, rendered.stderr);
  assert.strictEqual(rendered.stdout.split("\n").filter((line) => line.startsWith("codex | ")).length, 20);
  assert.match(rendered.stdout, /Hidden: 2 older, 3 further rows\. Use --days <n> or --all to see them\.\n$/);

  const oneDay = runDirect(target, ["--unsettled", "--days", "1", "--json"]);
  assert.strictEqual(oneDay.status, 0, oneDay.stderr);
  assert.deepStrictEqual(JSON.parse(oneDay.stdout).hidden, { older: 3, further: 2 });
  assert.strictEqual(JSON.parse(oneDay.stdout).unsettled.length, 20);

  const all = runDirect(target, ["--unsettled", "--all", "--json"]);
  assert.strictEqual(all.status, 0, all.stderr);
  assert.deepStrictEqual(JSON.parse(all.stdout).hidden, { older: 0, further: 0 });
  assert.deepStrictEqual(JSON.parse(all.stdout).unsettled.slice(-3).map((entry) => entry.id), ["middle", "old-0", "old-1"]);
  assert.strictEqual(JSON.parse(all.stdout).unsettled.length, 25);
});

test("unsettled windows use creation when finish is missing and include future timestamps", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const now = Date.now();
  const recent = new Date(now - 60_000).toISOString();
  const old = new Date(now - 20 * 86_400_000).toISOString();
  writeCodexJob(stateRoot, dir, "created-recent", { status: "done", createdAt: recent });
  writeCodexJob(stateRoot, dir, "created-old", { status: "done", createdAt: old, updatedAt: recent });
  writeCodexJob(stateRoot, dir, "future-finish", { status: "error", finishedAt: new Date(now + 86_400_000).toISOString() });
  writeCodexJob(stateRoot, dir, "future-created", { status: "done", createdAt: new Date(now + 2 * 86_400_000).toISOString() });
  const workerEnv = { FUSION_WORKER_STATE_DIR: path.join(dir, "workers") };
  createWorkerRecord({ taskId: "fusion-created-recent", sessionId: "unsettled", agentType: "fusion:claude-worker", workspaceRoot: dir }, workerEnv);
  updateWorkerRecord("fusion-created-recent", workerEnv, (record) => ({ ...record, transportStatus: "done", createdAt: recent, finishedAt: null }));
  const result = runDirect({ cwd: dir, codexState: stateRoot }, ["--unsettled", "--json"], workerEnv);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(new Set(report.unsettled.map((entry) => entry.id)), new Set(["created-recent", "future-finish", "future-created", "fusion-created-recent"]));
  assert.deepEqual(report.hidden, { older: 1, further: 0 });
  assert.equal(report.unsettled.find((entry) => entry.id === "created-recent").createdAt, recent);
});

test("an empty unsettled window acknowledges hidden older jobs", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  writeCodexJob(stateRoot, dir, "old", { status: "done", finishedAt: new Date(Date.now() - 20 * 86_400_000).toISOString() });
  const target = { cwd: dir, codexState: stateRoot };
  const result = runDirect(target, ["--unsettled"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No unsettled jobs in the window\./);
  assert.doesNotMatch(result.stdout, /No terminal jobs are awaiting/);
  assert.match(result.stdout, /Hidden: 1 older, 0 further rows/);
  const all = runDirect(target, ["--unsettled", "--all"]);
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /codex \| old/);
});

test("invalid or repeated days fail in direct, staged, and exported report paths", (t) => {
  const dir = sandbox(t);
  const target = { cwd: dir, codexState: path.join(dir, "codex-state") };
  for (const mode of ["--unsettled", "--audit"]) {
    for (const suffix of [["--days", "0"], ["--days", "-1"], ["--days", "+1"], ["--days", "1.5"], ["--days", "1x"], ["--days", "9007199254740992"], ["--days"], ["--days", "3", "--days", "4"], ["--all", "--days", "3", "--days", "4"], ["--all", "--days", "invalid"]]) {
      const args = [mode, ...suffix];
      assert.throws(() => runStats(args), /--days:/);
      assert.throws(() => validateArgumentShape(args), /--days:/);
      assert.equal(isStrictDirectReportOrMaintenanceArguments(args), false);
      for (const runner of [runDirect, run]) {
        const result = runner(target, args);
        assert.notEqual(result.status, 0, args.join(" "));
        assert.equal(result.stdout, "");
      }
    }
  }
});

test("Claude worker stats report completed harness async deliveries separately from failures", (t) => {
  const dir = sandbox(t);
  const stateDir = path.join(dir, "worker-state");
  const env = { FUSION_WORKER_STATE_DIR: stateDir };
  for (const [taskId, dispatchToolUseId] of [["fusion-async-legacy", "tool-legacy"], ["fusion-async-modern", "tool-modern"], ["fusion-async-pending", "tool-pending"]]) {
    createWorkerRecord({ taskId, sessionId: "session-workers", dispatchToolUseId, agentType: "fusion:claude-worker", workspaceRoot: dir, limits: {} }, env);
  }
  updateWorkerRecord("fusion-async-legacy", env, (record) => ({ ...record, transportStatus: "done", failureKind: "unexpected_async" }));
  updateWorkerRecord("fusion-async-modern", env, (record) => ({ ...record, transportStatus: "done", deliveryMode: "harness_async" }));
  updateWorkerRecord("fusion-async-pending", env, (record) => ({ ...record, transportStatus: "pending_async", failureKind: "unexpected_async" }));

  const stats = claudeWorkerStats({ all: true, env, cwd: dir });
  assert.strictEqual(stats.harnessAsyncDeliveries, 1);
  assert.deepStrictEqual(stats.byFailureKind, { unexpected_async: 2 });
  assert.match(renderFusionStats({ scope: dir, claudeWorkers: stats }), /Harness async deliveries: 1/);
});

test("Claude worker stats fail closed on malformed complete usage and aggregate overflow", (t) => {
  const dir = sandbox(t);
  const malformedState = path.join(dir, "malformed-worker-state");
  const malformedEnv = { FUSION_WORKER_STATE_DIR: malformedState };
  createWorkerRecord({
    taskId: "fusion-worker-malformed",
    sessionId: "session-workers",
    dispatchToolUseId: "tool-malformed",
    agentType: "fusion:claude-worker",
    workspaceRoot: dir,
    limits: {}
  }, malformedEnv);
  updateWorkerRecord("fusion-worker-malformed", malformedEnv, (record) => ({
    ...record,
    transportStatus: "done",
    usageAvailability: "available",
    usage: { inputTokens: 10, cacheCreationInputTokens: 5, cacheReadInputTokens: 20, outputTokens: 4, totalTokens: 38, uncachedTokens: 19 }
  }));
  const malformed = claudeWorkerStats({ all: true, env: malformedEnv, cwd: dir });
  assert.deepStrictEqual(malformed.usageCoverage, {
    availability: "unavailable",
    completeJobs: 0,
    incompleteJobs: 1,
    unreportedJobs: 0
  });
  assert.deepStrictEqual(malformed.usage, { inputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0, totalTokens: 0, uncachedTokens: 0 });

  const overflowState = path.join(dir, "overflow-worker-state");
  const overflowEnv = { FUSION_WORKER_STATE_DIR: overflowState };
  const perJobTokens = 2 ** 52;
  for (const [taskId, toolId] of [["fusion-worker-overflow-a", "tool-overflow-a"], ["fusion-worker-overflow-b", "tool-overflow-b"]]) {
    createWorkerRecord({
      taskId,
      sessionId: "session-workers",
      dispatchToolUseId: toolId,
      agentType: "fusion:claude-worker",
      workspaceRoot: dir,
      limits: {}
    }, overflowEnv);
    updateWorkerRecord(taskId, overflowEnv, (record) => ({
      ...record,
      transportStatus: "done",
      usageAvailability: "available",
      usage: {
        inputTokens: perJobTokens,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        outputTokens: 0,
        totalTokens: perJobTokens,
        uncachedTokens: perJobTokens
      }
    }));
  }
  const overflow = claudeWorkerStats({ all: true, env: overflowEnv, cwd: dir });
  assert.deepStrictEqual(overflow.usageCoverage, {
    availability: "overflow",
    completeJobs: 2,
    incompleteJobs: 0,
    unreportedJobs: 0,
    aggregationOverflow: true
  });
  assert.strictEqual(overflow.usage, null);
});

test("canonical Codex resolved model and effort override requested and sidecar values", () => {
  const raw = {
    resolvedModel: "gpt-resolved",
    resolvedEffort: "xhigh",
    request: { model: "gpt-requested", effort: "low" },
    _fusionObservedModel: "gpt-ledger",
    _fusionObservedEffort: "medium"
  };
  const observation = { source: "rollout-turn-context", model: "gpt-rollout", effort: "high" };
  assert.strictEqual(resolveCodexJobModel(raw, observation), "gpt-resolved");
  assert.strictEqual(resolveCodexJobEffort(raw, observation), "xhigh");
});

function writeGuardAuditEvents(auditDir, date, events) {
  fs.mkdirSync(auditDir, { recursive: true });
  fs.writeFileSync(
    path.join(auditDir, `events-${date}.jsonl`),
    `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
    "utf8"
  );
}

function replayAuditEvent(fields = {}) {
  return { schemaVersion: 1, at: "2026-08-01T10:00:00.000Z", session: "replay-session", event: "replay", lane: "main", tool: "Read", turn: "turn-1", kind: "read", tokens: 400_000, measured: true, ...fields };
}

test("main loop replay reports the exact per-package headline and token shares after verification evidence", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  const events = [];
  const kinds = [["read", 210, 78_125_000], ["write", 101, 37_500_000], ["verify", 84, 31_250_000], ["settle", 34, 12_500_000], ["dispatch", 33, 12_500_000], ["other", 380, 140_625_000]];
  for (const [kind, turns, tokens] of kinds.toReversed()) {
    const perTurn = Math.floor(tokens / turns);
    for (let index = 0; index < turns; index += 1) {
      events.push(replayAuditEvent({ turn: `${kind}-${index}`, kind, tokens: perTurn + (index === 0 ? tokens % turns : 0) }));
    }
  }
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", events);
  for (let index = 0; index < 42; index += 1) {
    const taskId = `fusion-replay-${index}`;
    createWorkerRecord({ taskId, sessionId: "replay-session", dispatchToolUseId: `tool-${index}`, agentType: "fusion:claude-worker", packageType: "implementation", workspaceRoot: dir, limits: {} }, env);
    updateWorkerRecord(taskId, env, (record) => ({ ...record, transportStatus: "done", finishedAt: "2026-08-01T10:00:00.000Z", acceptance: "accepted", acceptanceRecordedAt: "2026-08-01T10:01:00.000Z" }));
  }

  const report = buildFusionStats({ env, cwd: dir });
  assert.strictEqual(report.mainLoopReplay.totalTokens, 312_500_000);
  assert.strictEqual(report.mainLoopReplay.totalTurns, 842);
  assert.strictEqual(report.mainLoopReplay.acceptedPackages, report.verificationEvidence.accepted);
  assert.strictEqual(report.mainLoopReplay.tokensPerAcceptedPackage, 312_500_000 / 42);
  const rendered = renderFusionStats(report);
  assert.ok(rendered.includes("With a credited verification before the verdict: 0 (0.0%)\n- main loop replay in dispatching sessions: 7.4M tokens per accepted package (312.5M tokens over 842 turns, 42 accepted packages)\n- replay by kind: read 25% (210 turns), write 12% (101 turns), verify 10% (84 turns), settle 4% (34 turns), dispatch 4% (33 turns), other 45% (380 turns)"));
  assert.doesNotMatch(rendered, /replay turns had no context reading/);
  const json = runDirect({ cwd: dir, codexState: env.FUSION_CODEX_STATE }, ["--json"], env);
  assert.strictEqual(json.status, 0, json.stderr);
  assert.deepStrictEqual(JSON.parse(json.stdout).mainLoopReplay, report.mainLoopReplay);

  const session = run({ cwd: dir, codexState: env.FUSION_CODEX_STATE }, ["--session", "replay-session", "--json"], env);
  assert.strictEqual(session.status, 0, session.stderr);
  assert.deepStrictEqual(JSON.parse(session.stdout).mainLoopReplay, report.mainLoopReplay);
});

test("main loop replay reports total tokens when no packages were accepted", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  createWorkerRecord({ taskId: "fusion-unaccepted-replay", sessionId: "replay-session", dispatchToolUseId: "unaccepted", agentType: "fusion:claude-worker", packageType: "implementation", workspaceRoot: dir, limits: {} }, env);
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", Array.from({ length: 842 }, (_, index) => replayAuditEvent({ turn: `turn-${index}`, tokens: index === 0 ? 312_500_000 - 841 * 371_000 : 371_000 })));
  const report = buildFusionStats({ env, cwd: dir });
  assert.strictEqual(report.mainLoopReplay.acceptedPackages, 0);
  assert.strictEqual(report.mainLoopReplay.tokensPerAcceptedPackage, null);
  assert.ok(renderFusionStats(report).includes("- main loop replay in dispatching sessions: 312.5M tokens over 842 turns, no accepted packages\n"));
});

test("main loop replay follows the recent verification evidence line", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  const at = new Date(Date.now() - 60_000).toISOString();
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, at.slice(0, 10), [replayAuditEvent({ at })]);
  createWorkerRecord({ taskId: "fusion-recent-replay", sessionId: "replay-session", dispatchToolUseId: "recent", agentType: "fusion:claude-worker", packageType: "implementation", workspaceRoot: dir, limits: {} }, env);
  updateWorkerRecord("fusion-recent-replay", env, (record) => ({ ...record, transportStatus: "done", finishedAt: at, acceptance: "accepted", acceptanceRecordedAt: at }));
  const rendered = renderFusionStats(buildFusionStats({ env, cwd: dir }));
  assert.ok(rendered.includes("Last 7 days: 1 accepted, 0 with a credited verification (0.0%)\n- main loop replay in dispatching sessions: 400k tokens per accepted package (400k tokens over 1 turn, 1 accepted package)\n"));
});

test("main loop replay deduplicates raised kinds and maximum token readings independently per session and turn", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  for (const sessionId of ["replay-session", "other-session"]) {
    createWorkerRecord({ taskId: `fusion-dedup-${sessionId}`, sessionId, dispatchToolUseId: sessionId, agentType: "fusion:claude-worker", packageType: "implementation", workspaceRoot: dir, limits: {} }, env);
  }
  const events = [
    replayAuditEvent({ kind: "read", tokens: 300_000 }),
    replayAuditEvent({ kind: "other", tokens: 350_000 }),
    replayAuditEvent({ kind: "settle", tokens: 200_000 }),
    replayAuditEvent({ kind: "verify", tokens: 250_000 }),
    replayAuditEvent({ kind: "write", tokens: 100_000 }),
    replayAuditEvent({ kind: "dispatch", tokens: 150_000 }),
    replayAuditEvent({ kind: "read", tokens: 360_000 }),
    replayAuditEvent({ kind: "read", tokens: 400_000, measured: false }),
    replayAuditEvent({ turn: "turn-2", kind: "verify", tokens: 80_000 }),
    replayAuditEvent({ session: "other-session", kind: "write", tokens: 60_000 }),
    replayAuditEvent({ lane: "worker", tokens: 900_000 }),
    replayAuditEvent({ kind: "unknown", tokens: 900_000 })
  ];
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", events.toReversed());
  const report = buildFusionStats({ env, cwd: dir });
  assert.strictEqual(report.mainLoopReplay.unmeasuredTurns, 0);
  assert.strictEqual(report.mainLoopReplay.totalTokens, 500_000);
  assert.strictEqual(report.mainLoopReplay.totalTurns, 3);
  assert.deepStrictEqual(report.mainLoopReplay.byKind, {
    dispatch: { tokens: 360_000, turns: 1 },
    write: { tokens: 60_000, turns: 1 },
    verify: { tokens: 80_000, turns: 1 },
    settle: { tokens: 0, turns: 0 },
    other: { tokens: 0, turns: 0 },
    read: { tokens: 0, turns: 0 }
  });
});

test("main loop replay renders token percentages in fixed kind order and omits kinds with zero turns", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  createWorkerRecord({ taskId: "fusion-kind-replay", sessionId: "replay-session", dispatchToolUseId: "kind", agentType: "fusion:claude-worker", packageType: "implementation", workspaceRoot: dir, limits: {} }, env);
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", [
    replayAuditEvent({ turn: "other", kind: "other", tokens: 501_000 }),
    replayAuditEvent({ turn: "dispatch", kind: "dispatch", tokens: 49_000 }),
    replayAuditEvent({ turn: "settle", kind: "settle", tokens: 50_000 }),
    replayAuditEvent({ turn: "write", kind: "write", tokens: 200_000 }),
    replayAuditEvent({ turn: "read", kind: "read", tokens: 200_000 })
  ]);
  const rendered = renderFusionStats(buildFusionStats({ env, cwd: dir }));
  assert.ok(rendered.includes("- replay by kind: read 20% (1 turn), write 20% (1 turn), settle 5% (1 turn), dispatch 5% (1 turn), other 50% (1 turn)\n"));
  assert.doesNotMatch(rendered, /verify 0%/);
});

test("main loop replay counts nominal context turns once and uses singular labels", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", [
    replayAuditEvent({ measured: false }),
    replayAuditEvent({ measured: false, kind: "write" })
  ]);
  createWorkerRecord({ taskId: "fusion-single-replay", sessionId: "replay-session", dispatchToolUseId: "single", agentType: "fusion:claude-worker", packageType: "implementation", workspaceRoot: dir, limits: {} }, env);
  updateWorkerRecord("fusion-single-replay", env, (record) => ({ ...record, transportStatus: "done", finishedAt: "2026-08-01T10:00:00.000Z", acceptance: "accepted", acceptanceRecordedAt: "2026-08-01T10:01:00.000Z" }));
  const report = buildFusionStats({ env, cwd: dir });
  assert.strictEqual(report.mainLoopReplay.unmeasuredTurns, 1);
  const rendered = renderFusionStats(report);
  assert.ok(rendered.includes("- main loop replay in dispatching sessions: 400k tokens per accepted package (400k tokens over 1 turn, 1 accepted package)\n- replay by kind: write 100% (1 turn)\n- 1 replay turn had no context reading (400k estimated tokens)\n"));
  const session = buildSessionReport({ env, sessionId: "replay-session" });
  assert.deepStrictEqual(session.mainLoopReplay, report.mainLoopReplay);
  assert.ok(renderSessionReport(session).includes("- 1 replay turn had no context reading (400k estimated tokens)\n"));

  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", Array.from({ length: 12 }, (_, index) => replayAuditEvent({ turn: `nominal-${index}`, measured: false })));
  const plural = buildFusionStats({ env, cwd: dir });
  assert.strictEqual(plural.mainLoopReplay.unmeasuredTurns, 12);
  assert.ok(renderFusionStats(plural).includes("- 12 replay turns had no context reading (4.8M estimated tokens)\n"));
});

test("main loop replay filters the audit window and session before deduplicating turns and counting packages", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  const now = Date.parse("2026-08-02T12:00:00.000Z");
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", [
    replayAuditEvent({ at: "2026-08-01T11:59:59.999Z", kind: "dispatch", tokens: 900_000, measured: false }),
    replayAuditEvent({ at: "2026-08-01T12:00:00.000Z", tokens: 100_000 }),
    replayAuditEvent({ at: "2026-08-02T12:00:00.000Z", turn: "turn-2", kind: "write", tokens: 200_000 }),
    replayAuditEvent({ at: "2026-08-02T12:00:00.001Z", turn: "turn-2", kind: "dispatch", tokens: 900_000, measured: false }),
    replayAuditEvent({ at: "2026-08-02T11:00:00.000Z", session: "other-session", tokens: 600_000 })
  ]);
  const records = [
    ["before", "replay-session", "2026-08-01T11:59:59.999Z", "implementation"],
    ["start", "replay-session", "2026-08-01T12:00:00.000Z", "implementation"],
    ["end", "replay-session", "2026-08-02T12:00:00.000Z", "implementation"],
    ["after", "replay-session", "2026-08-02T12:00:00.001Z", "implementation"],
    ["other", "other-session", "2026-08-02T11:00:00.000Z", "implementation"],
    ["consult", "replay-session", "2026-08-02T11:00:00.000Z", "consult"]
  ];
  for (const [id, sessionId, acceptanceRecordedAt, packageType] of records) {
    const taskId = `fusion-replay-${id}`;
    createWorkerRecord({ taskId, sessionId, dispatchToolUseId: id, agentType: "fusion:claude-worker", packageType, workspaceRoot: dir, limits: {} }, env);
    updateWorkerRecord(taskId, env, (record) => ({ ...record, transportStatus: "done", finishedAt: "2026-08-01T11:00:00.000Z", acceptance: "accepted", acceptanceRecordedAt }));
  }

  const report = buildAuditReport({ env, sessionId: "replay-session", days: 1, now });
  assert.strictEqual(report.mainLoopReplay.totalTokens, 300_000);
  assert.strictEqual(report.mainLoopReplay.totalTurns, 2);
  assert.strictEqual(report.mainLoopReplay.acceptedPackages, 2);
  assert.strictEqual(report.mainLoopReplay.tokensPerAcceptedPackage, 150_000);
  assert.strictEqual(report.mainLoopReplay.unmeasuredTurns, 0);
  assert.deepStrictEqual(report.mainLoopReplay.byKind.dispatch, { tokens: 0, turns: 0 });
  assert.ok(renderAuditReport(report).includes("- main loop replay in this session: 150k tokens per accepted package (300k tokens over 2 turns, 2 accepted packages)"));
  const everySession = buildAuditReport({ env, days: 1, now });
  assert.strictEqual(everySession.mainLoopReplay.totalTokens, 900_000);
  assert.strictEqual(everySession.mainLoopReplay.acceptedPackages, 3);
  const retained = buildAuditReport({ env, sessionId: "replay-session", all: true, now });
  assert.strictEqual(retained.mainLoopReplay.totalTokens, 300_000);
  assert.strictEqual(retained.mainLoopReplay.unmeasuredTurns, 0);
  assert.strictEqual(retained.mainLoopReplay.acceptedPackages, 3);
  const session = buildSessionReport({ env, sessionId: "other-session" });
  assert.strictEqual(session.mainLoopReplay.totalTokens, 600_000);
  assert.strictEqual(session.mainLoopReplay.totalTurns, 1);
  assert.strictEqual(session.mainLoopReplay.acceptedPackages, 1);
});

test("main loop replay uses accepted packages in the retained window and existing workspace scope", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", [replayAuditEvent()]);
  for (const [id, workspaceRoot, acceptanceRecordedAt, finishedAt, acceptance, packageType] of [
    ["kept", dir, "2026-08-01T12:00:00.000Z", "2026-08-01T11:00:00.000Z", "accepted", "implementation"],
    ["other", sandbox(t), "2026-08-01T12:00:00.000Z", "2026-08-01T11:00:00.000Z", "accepted", "implementation"],
    ["old", dir, "2026-07-31T23:59:59.999Z", "2026-07-31T23:00:00.000Z", "accepted", "implementation"],
    ["unfinished", dir, "2026-08-01T12:00:00.000Z", null, "accepted", "implementation"],
    ["rejected", dir, "2026-08-01T12:00:00.000Z", "2026-08-01T11:00:00.000Z", "rejected", "implementation"],
    ["consult", dir, "2026-08-01T12:00:00.000Z", "2026-08-01T11:00:00.000Z", "accepted", "consult"]
  ]) {
    const taskId = `fusion-replay-${id}`;
    createWorkerRecord({ taskId, sessionId: "replay-session", dispatchToolUseId: id, agentType: "fusion:claude-worker", packageType, workspaceRoot, limits: {} }, env);
    updateWorkerRecord(taskId, env, (record) => ({ ...record, transportStatus: "done", finishedAt, acceptance, acceptanceRecordedAt }));
  }
  assert.strictEqual(buildFusionStats({ env, cwd: dir }).mainLoopReplay.acceptedPackages, 1);
  assert.strictEqual(buildFusionStats({ env, cwd: dir, all: true }).mainLoopReplay.acceptedPackages, 2);
});

test("main loop replay scopes tokens to sessions with worker records in each repository", (t) => {
  const dir = sandbox(t);
  const other = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", [
    replayAuditEvent(),
    replayAuditEvent({ session: "other-session", tokens: 4_000_000 })
  ]);
  createWorkerRecord({ taskId: "fusion-scoped-replay", sessionId: "replay-session", dispatchToolUseId: "scoped", agentType: "fusion:claude-worker", packageType: "implementation", workspaceRoot: dir, limits: {} }, env);
  updateWorkerRecord("fusion-scoped-replay", env, (record) => ({ ...record, transportStatus: "done", finishedAt: "2026-08-01T10:00:00.000Z", acceptance: "accepted", acceptanceRecordedAt: "2026-08-01T10:01:00.000Z" }));
  createWorkerRecord({ taskId: "fusion-other-replay", sessionId: "other-session", dispatchToolUseId: "other", agentType: "fusion:claude-worker", packageType: "consult", workspaceRoot: other, limits: {} }, env);

  const scoped = buildFusionStats({ env, cwd: dir }).mainLoopReplay;
  assert.strictEqual(scoped.totalTokens, 400_000);
  assert.strictEqual(scoped.totalTurns, 1);
  assert.strictEqual(scoped.acceptedPackages, 1);
  assert.strictEqual(scoped.tokensPerAcceptedPackage, 400_000);
  const otherScope = buildFusionStats({ env, cwd: other }).mainLoopReplay;
  assert.strictEqual(otherScope.totalTokens, 4_000_000);
  assert.strictEqual(otherScope.acceptedPackages, 0);
  const all = buildFusionStats({ env, cwd: dir, all: true }).mainLoopReplay;
  assert.strictEqual(all.totalTokens, 4_400_000);
  assert.strictEqual(all.totalTurns, 2);
  assert.strictEqual(all.tokensPerAcceptedPackage, 4_400_000);
  assert.deepStrictEqual(buildSessionReport({ env, sessionId: "replay-session" }).mainLoopReplay, scoped);
  assert.deepStrictEqual(buildSessionReport({ env, sessionId: "other-session" }).mainLoopReplay, otherScope);
  assert.deepStrictEqual(buildAuditReport({ env, all: true }).mainLoopReplay, all);
});

test("aggregate replay omits sessions without an in scope worker record and session reports include them", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", [replayAuditEvent()]);
  createWorkerRecord({ taskId: "fusion-without-replay", sessionId: "quiet-session", dispatchToolUseId: "quiet", agentType: "fusion:claude-worker", packageType: "implementation", workspaceRoot: dir, limits: {} }, env);
  for (const [report, render] of [
    [buildFusionStats({ env, cwd: dir }), renderFusionStats],
    [buildFusionStats({ env, cwd: dir, all: true }), renderFusionStats],
    [buildAuditReport({ env, all: true }), renderAuditReport]
  ]) {
    assert.strictEqual(Object.hasOwn(report, "mainLoopReplay"), false);
    assert.doesNotMatch(render(report), /main loop replay|replay by kind|no context reading/);
  }
  assert.strictEqual(buildSessionReport({ env, sessionId: "replay-session" }).mainLoopReplay.totalTokens, 400_000);
  createWorkerRecord({ taskId: "fusion-outside-replay", sessionId: "replay-session", dispatchToolUseId: "outside", agentType: "fusion:claude-worker", packageType: "implementation", workspaceRoot: sandbox(t), limits: {} }, env);
  assert.strictEqual(Object.hasOwn(buildFusionStats({ env, cwd: dir }), "mainLoopReplay"), false);
  assert.strictEqual(buildFusionStats({ env, cwd: dir, all: true }).mainLoopReplay.totalTokens, 400_000);
});

test("main loop replay counts acceptances at or after the earliest counted replay event", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", [
    { schemaVersion: 1, at: "2026-08-01T00:00:00.000Z", session: "replay-session", event: "dispatch", lane: "codex", tool: "Agent" },
    replayAuditEvent({ at: "2026-08-01T09:00:00.000Z", session: "undispatched-session", tokens: 9_000_000 }),
    replayAuditEvent({ at: "2026-08-01T11:00:00.000Z", turn: "later", tokens: 200_000 }),
    replayAuditEvent()
  ]);
  for (const [id, acceptanceRecordedAt] of [
    ["before", "2026-08-01T09:59:59.999Z"],
    ["boundary", "2026-08-01T10:00:00.000Z"],
    ["after", "2026-08-01T10:00:00.001Z"]
  ]) {
    const taskId = `fusion-coverage-${id}`;
    createWorkerRecord({ taskId, sessionId: "replay-session", dispatchToolUseId: id, agentType: "fusion:claude-worker", packageType: "implementation", workspaceRoot: dir, limits: {} }, env);
    updateWorkerRecord(taskId, env, (record) => ({ ...record, transportStatus: "done", finishedAt: "2026-08-01T09:00:00.000Z", acceptance: "accepted", acceptanceRecordedAt }));
  }
  const workspace = buildFusionStats({ env, cwd: dir });
  assert.strictEqual(workspace.verificationEvidence.accepted, 3);
  for (const report of [
    workspace,
    buildFusionStats({ env, cwd: dir, all: true }),
    buildSessionReport({ env, sessionId: "replay-session" }),
    buildAuditReport({ env, all: true }),
    buildAuditReport({ env, sessionId: "replay-session", days: 1, now: Date.parse("2026-08-01T12:00:00.000Z") })
  ]) {
    assert.strictEqual(report.mainLoopReplay.acceptedPackages, 2);
    assert.strictEqual(report.mainLoopReplay.totalTokens, 600_000);
    assert.strictEqual(report.mainLoopReplay.tokensPerAcceptedPackage, 300_000);
  }
});

test("main loop replay shares one audit directory read and one read of each segment per report", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  const auditDir = env.FUSION_INLINE_GUARD_AUDIT_DIR;
  writeGuardAuditEvents(auditDir, "2026-08-01", [replayAuditEvent()]);
  writeGuardAuditEvents(auditDir, "2026-08-02", [replayAuditEvent({ at: "2026-08-02T10:00:00.000Z", turn: "second" })]);
  createWorkerRecord({ taskId: "fusion-read-once", sessionId: "replay-session", dispatchToolUseId: "once", agentType: "fusion:claude-worker", packageType: "implementation", workspaceRoot: dir, limits: {} }, env);
  const originalReaddir = fs.readdirSync;
  const originalReadFile = fs.readFileSync;
  const directoryReads = t.mock.method(fs, "readdirSync", function (root, ...args) { return originalReaddir.call(this, root, ...args); });
  const segmentReads = t.mock.method(fs, "readFileSync", function (file, ...args) { return originalReadFile.call(this, file, ...args); });
  for (const build of [
    () => buildFusionStats({ env, cwd: dir }),
    () => buildFusionStats({ env, cwd: dir, all: true }),
    () => buildSessionReport({ env, sessionId: "replay-session" }),
    () => buildAuditReport({ env, all: true }),
    () => buildAuditReport({ env, sessionId: "replay-session", days: 2, now: Date.parse("2026-08-02T12:00:00.000Z") })
  ]) {
    directoryReads.mock.resetCalls();
    segmentReads.mock.resetCalls();
    assert.strictEqual(build().mainLoopReplay.totalTurns, 2);
    assert.strictEqual(directoryReads.mock.calls.filter(({ arguments: [root] }) => root === auditDir).length, 1);
    for (const day of ["2026-08-01", "2026-08-02"]) {
      const segment = path.join(auditDir, `events-${day}.jsonl`);
      assert.strictEqual(segmentReads.mock.calls.filter(({ arguments: [file] }) => file === segment).length, 1);
    }
  }
});

test("coercion ledger includes Bash write audits in unverified window depth and sprawl", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", [
    { schemaVersion: 1, at: "2026-08-01T10:00:00.000Z", session: "bash-write", event: "write", lane: "main", tool: "Bash", writeCount: 12, budget: 2_000_000, replayTokens: 4_000_000 }
  ]);
  const ledger = buildFusionStats({ env, cwd: dir }).coercionLedger;
  assert.strictEqual(ledger.deepestUnverifiedWindow, 12);
  assert.strictEqual(ledger.inlineSprawlWindows, 1);
});

test("coercion ledger excludes Bash heartbeat denials from write windows", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", [
    { schemaVersion: 1, at: "2026-08-01T10:00:00.000Z", session: "heartbeat", event: "deny", lane: "main", tool: "Bash", writeCount: 99, dispatchCount: 1, budget: 2_000_000, replayTokens: 4_000_000, mode: "enforce", messageCode: messageCode("inline-guard.no-op-heartbeat-deny") }
  ]);
  const ledger = buildFusionStats({ env, cwd: dir }).coercionLedger;
  assert.strictEqual(ledger.deepestUnverifiedWindow, 0);
  assert.strictEqual(ledger.inlineSprawlWindows, 0);
});

test("main loop replay stays absent from reports without replay events", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", [
    { schemaVersion: 1, at: "2026-08-01T10:00:00.000Z", session: "replay-session", event: "dispatch", lane: "codex", tool: "Agent" }
  ]);
  createWorkerRecord({ taskId: "fusion-no-replay", sessionId: "replay-session", dispatchToolUseId: "no-replay", agentType: "fusion:claude-worker", packageType: "implementation", workspaceRoot: dir, limits: {} }, env);
  updateWorkerRecord("fusion-no-replay", env, (record) => ({ ...record, transportStatus: "done", finishedAt: "2026-08-01T10:00:00.000Z", acceptance: "accepted", acceptanceRecordedAt: "2026-08-01T10:01:00.000Z" }));
  for (const [report, render] of [
    [buildFusionStats({ env, cwd: dir }), renderFusionStats],
    [buildSessionReport({ env, sessionId: "replay-session" }), renderSessionReport],
    [buildSessionReport({ env, sessionId: "missing-session" }), renderSessionReport],
    [buildAuditReport({ env, all: true }), renderAuditReport]
  ]) {
    assert.strictEqual(Object.hasOwn(report, "mainLoopReplay"), false);
    assert.doesNotMatch(render(report), /main loop replay|replay by kind|no context reading/);
  }
});

test("coercion ledger measures replay sprawl against token budgets on warnings denials and verification", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  const events = [];
  for (const event of ["warn", "deny", "verification"]) {
    for (const [suffix, replayTokens, writeCount] of [["below", 3_999_999, 5_000_000], ["at", 4_000_000, 1], ["above", 4_000_001, 1], ["zero", 0, 5_000_000]]) {
      events.push({ schemaVersion: 1, at: "2026-08-01T10:00:00.000Z", session: `${event}-${suffix}`, event, lane: "main", tool: event === "verification" ? "Bash" : "Edit", writeCount, dispatchCount: 0, budget: 2_000_000, replayTokens, mode: "advisory" });
    }
  }
  events.push({ schemaVersion: 1, at: "2026-08-01T10:01:00.000Z", session: "warn-at", event: "verification", lane: "main", tool: "Bash", writeCount: 1, dispatchCount: 0, budget: 2_000_000, replayTokens: 4_000_000, mode: "advisory" });
  events.push({ schemaVersion: 1, at: "2026-08-01T10:00:00.000Z", session: "read-advisory", event: "warn", lane: "main", tool: "Read", reason: "read-streak-advisory", streakTurns: 7, budget: 2_000_000, replayTokens: 4_000_000 });
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", events);
  const ledger = buildFusionStats({ env, cwd: dir }).coercionLedger;
  assert.strictEqual(ledger.inlineSprawlWindows, 7);
  assert.strictEqual(ledger.deepestUnverifiedWindow, 5_000_000);
  assert.strictEqual(ledger.verificationResets, 5);
});

test("coercion ledger retains the write count sprawl rule for events without replay tokens", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "codex") });
  writeGuardAuditEvents(env.FUSION_INLINE_GUARD_AUDIT_DIR, "2026-08-01", [
    ...[["below", 9, 5], ["at", 10, 5], ["above", 11, 5], ["custom-below", 11, 6], ["custom-at", 12, 6], ["default", 10, undefined]].map(([session, writeCount, budget]) => ({ schemaVersion: 1, at: "2026-08-01T10:00:00.000Z", session, event: "warn", lane: "main", tool: "Edit", writeCount, dispatchCount: 0, budget, mode: "advisory" })),
    { schemaVersion: 1, at: "2026-08-01T10:00:00.000Z", session: "deny", event: "deny", lane: "main", tool: "Edit", writeCount: 20, dispatchCount: 0, budget: 5, mode: "enforce" },
    { schemaVersion: 1, at: "2026-08-01T10:00:00.000Z", session: "verification", event: "verification", lane: "main", tool: "Bash", writeCount: 20, dispatchCount: 0, budget: 5, mode: "advisory" }
  ]);
  const ledger = buildFusionStats({ env, cwd: dir }).coercionLedger;
  assert.strictEqual(ledger.inlineSprawlWindows, 4);
  assert.strictEqual(ledger.deepestUnverifiedWindow, 12);
});

test("fleet usage surface counts a width-4 burst and scattered singles from the guard audit log", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "inline-guard-audit");
  const day = "2026-07-15";
  const fleetSession = "session-ultra-fleet";
  const singleSession = "session-single";
  writeGuardAuditEvents(auditDir, day, [
    { schemaVersion: 1, at: "2026-07-15T10:00:00.000Z", session: fleetSession, event: "dispatch", lane: "grok", tool: "Agent" },
    { schemaVersion: 1, at: "2026-07-15T10:00:00.100Z", session: fleetSession, event: "dispatch", lane: "codex", tool: "Agent" },
    { schemaVersion: 1, at: "2026-07-15T10:00:00.200Z", session: fleetSession, event: "dispatch", lane: "grok", tool: "Agent" },
    { schemaVersion: 1, at: "2026-07-15T10:00:00.300Z", session: fleetSession, event: "dispatch", lane: "codex", tool: "Agent" },
    { schemaVersion: 1, at: "2026-07-15T11:00:00.000Z", session: singleSession, event: "dispatch", lane: "codex", tool: "Agent" },
    { schemaVersion: 1, at: "2026-07-15T12:00:00.000Z", session: fleetSession, event: "dispatch", lane: "grok", tool: "Agent" },
    { schemaVersion: 1, at: "2026-07-15T13:00:00.000Z", session: singleSession, event: "write", lane: "main", tool: "Edit", path: "src/a.mjs" },
    { schemaVersion: 1, at: "2026-07-15T14:00:00.000Z", session: "session-other", event: "dispatch", lane: "grok", tool: "Task" }
  ]);

  const fleet = buildFleetUsageStats({ env: { FUSION_INLINE_GUARD_AUDIT_DIR: auditDir } });
  assert.strictEqual(fleet.surface, "ultra");
  assert.strictEqual(fleet.totalDispatches, 7);
  assert.strictEqual(fleet.totalBursts, 4);
  assert.strictEqual(fleet.fleetShapedBursts, 1);
  assert.deepStrictEqual(fleet.widthDistribution, { "1": 3, "4": 1 });
  assert.deepStrictEqual(fleet.widest, { width: 4, session: fleetSession, day });
  assert.strictEqual(fleet.byDay[day].bursts, 4);
  assert.strictEqual(fleet.byDay[day].fleetShapedBursts, 1);
  assert.deepStrictEqual(fleet.byDay[day].widthDistribution, { "1": 3, "4": 1 });
  assert.deepStrictEqual(fleet.byDay[day].widest, { width: 4, session: fleetSession, at: "2026-07-15T10:00:00.000Z" });

  const report = buildFusionStats({
    env: {
      FUSION_DATA_DIR: path.join(dir, "fusion-data"),
      FUSION_INLINE_GUARD_AUDIT_DIR: auditDir,
      FUSION_CODEX_STATE: path.join(dir, "missing-codex"),
      GROK_COMPANION_DATA: path.join(dir, "missing-grok"),
      FUSION_WORKER_STATE_DIR: path.join(dir, "missing-workers")
    },
    cwd: dir
  });
  assert.deepStrictEqual(report.fleet.widthDistribution, { "1": 3, "4": 1 });
  const rendered = renderFusionStats(report);
  assert.match(rendered, /## Ultra usage surface/);
  assert.match(rendered, /Fleet-shaped bursts \(width ≥ 3\): 1/);
  assert.match(rendered, /Widest burst: width 4, session session-ultra-fleet/);
  assert.match(rendered, /Burst width distribution:/);
  assert.match(rendered, /- 1: 3/);
  assert.match(rendered, /- 4: 1/);
});

test("fleet bursts use message ids and the inline guard wave gap for legacy events", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "audit");
  const events = [
    { at: "2026-07-15T10:00:00.000Z", session: "session-a", event: "dispatch", messageId: "message-1" },
    { at: "2026-07-15T10:00:17.000Z", session: "session-a", event: "dispatch", messageId: "message-1" },
    { at: "2026-07-15T10:00:18.000Z", session: "session-a", event: "dispatch", messageId: "message-2" },
    { at: "2026-07-15T11:00:00.000Z", session: "session-a", event: "dispatch" },
    { at: "2026-07-15T11:01:59.000Z", session: "session-a", event: "dispatch" },
    { at: "2026-07-15T11:04:00.000Z", session: "session-a", event: "dispatch" },
    { at: "2026-07-15T10:00:00.000Z", session: "session-b", event: "dispatch", messageId: "message-1" }
  ].map((event) => ({ schemaVersion: 1, lane: "codex", tool: "Agent", ...event }));
  assert.deepStrictEqual(clusterDispatchBursts(events, 120000).map((burst) => burst.width).sort(), [1, 1, 1, 2, 2]);
  assert.deepStrictEqual(clusterDispatchBursts(events, 5000).map((burst) => burst.width).sort(), [1, 1, 1, 1, 1, 2]);
  writeGuardAuditEvents(auditDir, "2026-07-15", events.filter((event) => !event.messageId));
  const env = { FUSION_INLINE_GUARD_AUDIT_DIR: auditDir };
  const fleet = buildFleetUsageStats({ env });
  assert.deepStrictEqual(fleet.widthDistribution, { "1": 1, "2": 1 });
  assert.strictEqual(fleet.totalBursts, 2);
  assert.deepStrictEqual(buildFleetUsageStats({ env: { ...env, FUSION_FLEET_WAVE_GAP_MS: "5000" } }).widthDistribution, { "1": 3 });
});

test("fleet bursts bridge an idless dispatch between message ids within the gap", () => {
  const events = [
    { at: "2026-07-15T10:00:02.000Z", session: "session-a", messageId: "B" },
    { at: "2026-07-15T10:00:00.000Z", session: "session-a", messageId: "A" },
    { at: "2026-07-15T10:00:01.000Z", session: "session-a" }
  ];
  assert.deepStrictEqual(clusterDispatchBursts(events, 10000).map((burst) => burst.width), [3]);
});

test("fleet usage surface reports zeros without error when the audit dir is empty or missing", (t) => {
  const dir = sandbox(t);
  const emptyAuditDir = path.join(dir, "empty-audit");
  fs.mkdirSync(emptyAuditDir, { recursive: true });
  const empty = buildFleetUsageStats({ env: { FUSION_INLINE_GUARD_AUDIT_DIR: emptyAuditDir } });
  assert.deepStrictEqual(empty, {
    surface: "ultra",
    totalDispatches: 0,
    totalBursts: 0,
    fleetShapedBursts: 0,
    widthDistribution: {},
    byDay: {},
    widest: null
  });

  const missing = buildFleetUsageStats({ env: { FUSION_INLINE_GUARD_AUDIT_DIR: path.join(dir, "missing-audit") } });
  assert.deepStrictEqual(missing, empty);

  const report = buildFusionStats({
    env: {
      FUSION_DATA_DIR: path.join(dir, "fusion-data"),
      FUSION_INLINE_GUARD_AUDIT_DIR: emptyAuditDir,
      FUSION_CODEX_STATE: path.join(dir, "missing-codex"),
      GROK_COMPANION_DATA: path.join(dir, "missing-grok"),
      FUSION_WORKER_STATE_DIR: path.join(dir, "missing-workers")
    },
    cwd: dir
  });
  assert.deepStrictEqual(report.fleet.totalBursts, 0);
  const rendered = renderFusionStats(report);
  assert.match(rendered, /## Ultra usage surface/);
  assert.match(rendered, /Dispatch bursts: 0/);
  assert.match(rendered, /Fleet-shaped bursts \(width ≥ 3\): 0/);
  assert.match(rendered, /Widest burst: none/);
});

test("fleet usage surface keeps daily lines behind --by-day and watches narrow dispatch waves", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "inline-guard-audit");
  const day = "2026-07-16";
  const narrowSession = "session-narrow";
  const wideSession = "session-wide";
  const events = [];
  for (let index = 0; index < 8; index += 1) {
    events.push({ schemaVersion: 1, at: `2026-07-16T10:${String(index * 3).padStart(2, "0")}:00.000Z`, session: narrowSession, event: "dispatch", lane: "codex", tool: "Agent" });
    events.push({ schemaVersion: 1, at: `2026-07-16T11:${String(index * 2).padStart(2, "0")}:00.000Z`, session: wideSession, event: "dispatch", lane: "codex", tool: "Agent" });
    events.push({ schemaVersion: 1, at: `2026-07-16T11:${String(index * 2).padStart(2, "0")}:00.100Z`, session: wideSession, event: "dispatch", lane: "grok", tool: "Agent" });
  }
  writeGuardAuditEvents(auditDir, day, events);

  const fleet = buildFleetUsageStats({ env: { FUSION_INLINE_GUARD_AUDIT_DIR: auditDir } });
  assert.deepStrictEqual(fleet.narrowWaveWatch, [{ day, session: narrowSession, dispatches: 8 }]);
  const rendered = renderFusionStats({ scope: dir, fleet });
  assert.doesNotMatch(rendered, /By day:/);
  assert.match(renderFusionStats({ scope: dir, fleet }, { byDay: true }), /By day:[\s\S]*- 2026-07-16:/);
  assert.match(rendered, /Narrow-wave watch:\n- 2026-07-16, session-narrow, 8, all width 1/);
  assert.doesNotMatch(rendered, /session-wide, 16, all width 1/);
});

test("default markdown stays under 8 KB with 205 workers across 65 days; direct and raw flags restore detail", (t) => {
  const dir = sandbox(t);
  const stateRoot = path.join(dir, "codex-state");
  const workerState = path.join(dir, "workers");
  const auditDir = path.join(dir, "audit");
  const env = { FUSION_WORKER_STATE_DIR: workerState };
  const dayMs = 24 * 60 * 60 * 1000;
  const start = Date.parse("2026-01-01T10:00:00.000Z");
  for (let index = 0; index < 205; index += 1) {
    const taskId = `fusion-${index.toString(16).padStart(24, "0")}`;
    createWorkerRecord({ taskId, sessionId: `session-${index}`, dispatchToolUseId: `tool-${index}`, agentType: "fusion:claude-worker", workspaceRoot: dir, limits: {} }, env);
    updateWorkerRecord(taskId, env, (record) => ({ ...record, createdAt: new Date(start + (index % 65) * dayMs).toISOString(), transportStatus: "done" }));
  }
  for (let index = 0; index < 65; index += 1) {
    const at = new Date(start + index * dayMs).toISOString();
    const dispatch = { schemaVersion: 1, at, session: `session-${index}`, event: "dispatch", lane: "codex", tool: "Agent" };
    writeGuardAuditEvents(auditDir, at.slice(0, 10), index === 0 ? [dispatch, dispatch, dispatch] : [dispatch]);
  }
  const args = { cwd: dir, codexState: stateRoot };
  const extraEnv = { FUSION_WORKER_STATE_DIR: workerState, FUSION_INLINE_GUARD_AUDIT_DIR: auditDir };
  const compact = runDirect(args, [], extraEnv);
  assert.strictEqual(compact.status, 0, compact.stderr);
  assert.ok(Buffer.byteLength(compact.stdout) < 8 * 1024, `report is ${Buffer.byteLength(compact.stdout)} bytes`);
  for (const header of ["## Claude workers", "## Codex", "## Grok", "## Cursor", "## Ultra usage surface", "## Coercion ledger"]) {
    assert.ok(compact.stdout.includes(header), header);
  }
  assert.doesNotMatch(compact.stdout, /Task identity map:|By day:/);
  const identitiesOnly = runDirect(args, ["--identities"], extraEnv);
  assert.strictEqual(identitiesOnly.status, 0, identitiesOnly.stderr);
  assert.match(identitiesOnly.stdout, /Task identity map:/);
  assert.doesNotMatch(identitiesOnly.stdout, /By day:/);
  const byDayOnly = runDirect(args, ["--by-day"], extraEnv);
  assert.strictEqual(byDayOnly.status, 0, byDayOnly.stderr);
  assert.match(byDayOnly.stdout, /By day:/);
  assert.doesNotMatch(byDayOnly.stdout, /Task identity map:/);
  const detailed = runDirect(args, ["--identities", "--by-day"], extraEnv);
  assert.strictEqual(detailed.status, 0, detailed.stderr);
  assert.match(detailed.stdout, /Task identity map:/);
  assert.match(detailed.stdout, /By day:/);
  assert.strictEqual(detailed.stdout.match(/^fusion-[0-9a-f]{24} \|/gm)?.length, 100);
  assert.strictEqual(detailed.stdout.match(/^- 2026-\d\d-\d\d: \d+ burst/gm)?.length, 65);
  const raw = run(args, ["--identities", "--by-day"], extraEnv);
  assert.strictEqual(raw.status, 0, raw.stderr);
  assert.strictEqual(raw.stdout, detailed.stdout);
  const plainJson = runDirect(args, ["--json"], extraEnv);
  const flaggedJson = runDirect(args, ["--json", "--identities", "--by-day"], extraEnv);
  assert.strictEqual(plainJson.status, 0, plainJson.stderr);
  assert.strictEqual(flaggedJson.status, 0, flaggedJson.stderr);
  assert.deepStrictEqual(JSON.parse(flaggedJson.stdout), JSON.parse(plainJson.stdout));
});

test("coercion ledger renders every counter in text and JSON", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "inline-guard-audit");
  const day = "2026-07-17";
  writeGuardAuditEvents(auditDir, day, [
    { schemaVersion: 1, at: "2026-07-17T10:00:00.000Z", session: "session-a", event: "dispatch", lane: "grok", tool: "Agent" },
    { schemaVersion: 1, at: "2026-07-17T10:00:00.100Z", session: "session-a", event: "dispatch", lane: "codex", tool: "Agent" },
    { schemaVersion: 1, at: "2026-07-17T10:00:00.200Z", session: "session-a", event: "dispatch", lane: "grok", tool: "Agent" },
    { schemaVersion: 1, at: "2026-07-17T10:01:00.000Z", session: "session-a", event: "warn", lane: "main", tool: "Agent", reason: "read-streak-advisory", posture: "judgment" },
    { schemaVersion: 1, at: "2026-07-17T10:02:00.000Z", session: "session-a", event: "warn", lane: "main", tool: "Agent", reason: "read-streak-advisory", posture: "strict" },
    { schemaVersion: 1, at: "2026-07-17T10:03:00.000Z", session: "session-a", event: "warn", lane: "main", tool: "Bash", reason: "other" },
    { schemaVersion: 1, at: "2026-07-17T10:04:00.000Z", session: "session-a", event: "deny", lane: "main", tool: "Edit", posture: "strict" },
    { schemaVersion: 1, at: "2026-07-17T10:05:00.000Z", session: "session-a", event: "verification", lane: "main", tool: "Bash", posture: "judgment", writeCount: 3 },
    { schemaVersion: 1, at: "2026-07-17T10:06:00.000Z", session: "session-a", event: "deny", lane: "main", tool: "Write" },
    { schemaVersion: 1, at: "2026-07-17T11:00:00.000Z", session: "session-b", event: "verification", lane: "main", tool: "Bash", posture: "strict", writeCount: 1 },
    { schemaVersion: 1, at: "2026-07-17T11:00:30.000Z", session: "session-b", event: "verification", lane: "main", tool: "Bash", posture: "strict", writeCount: 0 },
    { schemaVersion: 1, at: "2026-07-17T11:01:00.000Z", session: "session-b", event: "deny", lane: "main", tool: "NotebookEdit", posture: "judgment" },
    { schemaVersion: 1, at: "2026-07-17T11:02:00.000Z", session: "session-b", event: "dispatch", lane: "codex", tool: "Agent" }
  ]);
  const env = {
    FUSION_DATA_DIR: path.join(dir, "fusion-data"),
    FUSION_INLINE_GUARD_AUDIT_DIR: auditDir,
    FUSION_CODEX_STATE: path.join(dir, "missing-codex"),
    GROK_COMPANION_DATA: path.join(dir, "missing-grok"),
    FUSION_WORKER_STATE_DIR: path.join(dir, "missing-workers")
  };

  const report = buildFusionStats({ env, cwd: dir });
  assert.deepStrictEqual(report.coercionLedger, {
    readStreakAdvisories: 2,
    fleetShapedWaves: 1,
    verificationResets: 2,
    inlineSprawlWindows: 0,
    deepestUnverifiedWindow: 0,
  });
  const expectedSection = `## Coercion ledger

Read-streak advisories: 2
Fleet-shaped waves: 1
Verification resets: 2
Inline sprawl windows: 0
Deepest unverified window: 0`;
  assert.ok(renderFusionStats(report).includes(expectedSection));
  assert.doesNotMatch(renderFusionStats(report), /Posture mix|Unverified accumulations/);
  assert.strictEqual(Object.hasOwn(report.coercionLedger, "postureMix"), false);
  assert.strictEqual(Object.hasOwn(report.coercionLedger, "unverifiedAccumulations"), false);
  assert.deepStrictEqual(report.verificationEvidence, { accepted: 0, evidenced: 0, rate: 0, recent: { days: 7, accepted: 0, evidenced: 0, rate: 0 } });
  assert.doesNotMatch(renderFusionStats(report), /## Verification evidence/);
  assert.deepStrictEqual(report.wrapperDelivery, []);
  assert.doesNotMatch(renderFusionStats(report), /## Wrapper delivery by plugin version/);

  const result = runDirect({ cwd: dir, codexState: path.join(dir, "missing-codex") }, ["--json"], { FUSION_INLINE_GUARD_AUDIT_DIR: auditDir });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout).coercionLedger, report.coercionLedger);
});

test("coercion ledger tolerates legacy audit events without window counts or verification", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "inline-guard-audit");
  writeGuardAuditEvents(auditDir, "2026-07-19", [
    { schemaVersion: 1, at: "2026-07-19T10:00:00.000Z", session: "session-legacy", event: "write", lane: "main", tool: "Edit", path: "src/a.mjs" },
    { schemaVersion: 1, at: "2026-07-19T11:00:00.000Z", session: "session-legacy", event: "dispatch", lane: "codex", tool: "Agent" }
  ]);

  const report = buildFusionStats({
    env: {
      FUSION_DATA_DIR: path.join(dir, "fusion-data"),
      FUSION_INLINE_GUARD_AUDIT_DIR: auditDir,
      FUSION_CODEX_STATE: path.join(dir, "missing-codex"),
      GROK_COMPANION_DATA: path.join(dir, "missing-grok"),
      FUSION_WORKER_STATE_DIR: path.join(dir, "missing-workers")
    },
    cwd: dir
  });

  assert.deepStrictEqual(report.coercionLedger, {
    readStreakAdvisories: 0,
    fleetShapedWaves: 0,
    verificationResets: 0,
    inlineSprawlWindows: 0,
    deepestUnverifiedWindow: 0,
  });
  assert.doesNotMatch(renderFusionStats(report), /## Coercion ledger/);
});

test("coercion ledger skips malformed lines and unknown event kinds", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "inline-guard-audit");
  fs.mkdirSync(auditDir, { recursive: true });
  fs.writeFileSync(path.join(auditDir, "events-2026-07-20.jsonl"), [
    "{malformed",
    JSON.stringify({ schemaVersion: 1, at: "2026-07-20T10:00:00.000Z", session: "session-unknown", event: "future-event", posture: "strict" }),
    JSON.stringify({ schemaVersion: 1, at: "not-a-date", session: "session-invalid", event: "deny", lane: "main", tool: "Edit" }),
    JSON.stringify({ schemaVersion: 1, at: "2026-07-20T10:01:00.000Z", session: "session-invalid", event: "warn", reason: "unknown" }),
    JSON.stringify({ schemaVersion: 1, at: "2026-07-20T10:02:00.000Z", session: "session-valid", event: "warn", reason: "read-streak-advisory", posture: "strict" })
  ].join("\n"), "utf8");

  const report = buildFusionStats({
    env: {
      FUSION_DATA_DIR: path.join(dir, "fusion-data"),
      FUSION_INLINE_GUARD_AUDIT_DIR: auditDir,
      FUSION_CODEX_STATE: path.join(dir, "missing-codex"),
      GROK_COMPANION_DATA: path.join(dir, "missing-grok"),
      FUSION_WORKER_STATE_DIR: path.join(dir, "missing-workers")
    },
    cwd: dir
  });

  assert.deepStrictEqual(report.coercionLedger, {
    readStreakAdvisories: 1,
    fleetShapedWaves: 0,
    verificationResets: 0,
    inlineSprawlWindows: 0,
    deepestUnverifiedWindow: 0,
  });
});

test("coercion ledger counts inline sprawl windows from write audits without warnings", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "inline-guard-audit");
  writeGuardAuditEvents(auditDir, "2026-07-30", [
    { schemaVersion: 1, at: "2026-07-30T10:00:00.000Z", session: "session-sprawl", event: "write", lane: "main", tool: "Edit", writeCount: 5, replayTokens: 2_000_000, dispatchCount: 0, budget: 2_000_000, mode: "advisory", posture: "judgment" },
    { schemaVersion: 1, at: "2026-07-30T10:01:00.000Z", session: "session-sprawl", event: "write", lane: "main", tool: "Write", writeCount: 15, replayTokens: 6_000_000, dispatchCount: 0, budget: 2_000_000, mode: "advisory", posture: "judgment" },
    { schemaVersion: 1, at: "2026-07-30T10:02:00.000Z", session: "session-sprawl", event: "verification", lane: "main", tool: "Bash", writeCount: 15, replayTokens: 6_000_000, dispatchCount: 0, budget: 2_000_000, mode: "advisory", posture: "judgment" },
    { schemaVersion: 1, at: "2026-07-30T10:03:00.000Z", session: "session-sprawl", event: "write", lane: "main", tool: "Edit", writeCount: 5, replayTokens: 2_000_000, dispatchCount: 0, budget: 2_000_000, mode: "advisory", posture: "judgment" },
    { schemaVersion: 1, at: "2026-07-30T11:00:00.000Z", session: "session-tidy", event: "write", lane: "main", tool: "Edit", writeCount: 5, replayTokens: 2_000_000, dispatchCount: 1, budget: 2_000_000, mode: "advisory", posture: "judgment" },
    { schemaVersion: 1, at: "2026-07-30T11:01:00.000Z", session: "session-tidy", event: "dispatch", lane: "codex", tool: "Agent" }
  ]);

  const report = buildFusionStats({
    env: {
      FUSION_DATA_DIR: path.join(dir, "fusion-data"),
      FUSION_INLINE_GUARD_AUDIT_DIR: auditDir,
      FUSION_CODEX_STATE: path.join(dir, "missing-codex"),
      GROK_COMPANION_DATA: path.join(dir, "missing-grok"),
      FUSION_WORKER_STATE_DIR: path.join(dir, "missing-workers")
    },
    cwd: dir
  });

  assert.strictEqual(report.coercionLedger.inlineSprawlWindows, 1);
  assert.strictEqual(report.coercionLedger.deepestUnverifiedWindow, 15);
  assert.match(renderFusionStats(report), /Inline sprawl windows: 1\nDeepest unverified window: 15/);
});

test("verification evidence includes later unevidenced acceptances and excludes records without finish times", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "inline-guard-audit");
  const workerState = path.join(dir, "workers");
  const env = {
    FUSION_DATA_DIR: path.join(dir, "fusion-data"),
    FUSION_INLINE_GUARD_AUDIT_DIR: auditDir,
    FUSION_WORKER_STATE_DIR: workerState,
    FUSION_CODEX_STATE: path.join(dir, "missing-codex"),
    GROK_COMPANION_DATA: path.join(dir, "missing-grok")
  };
  writeGuardAuditEvents(auditDir, "2026-07-21", [
    { schemaVersion: 1, at: "2026-07-21T10:00:15.000Z", session: "margin", event: "verification", lane: "main", tool: "Bash" },
    { schemaVersion: 1, at: "2026-07-21T10:01:15.001Z", session: "late", event: "verification", lane: "main", tool: "Bash" },
    { schemaVersion: 1, at: "2026-07-21T10:02:00.000Z", session: "early", event: "verification", lane: "main", tool: "Bash" },
    { schemaVersion: 1, at: "2026-07-21T10:03:05.000Z", session: "other", event: "verification", lane: "main", tool: "Bash" },
    { schemaVersion: 1, at: "2026-07-21T10:04:05.000Z", session: "before-verdict", event: "verification", lane: "main", tool: "Bash" }
  ]);
  const records = [
    ["margin", "2026-07-21T10:00:00.000Z", "2026-07-21T10:00:10.000Z", "implementation"],
    ["late", "2026-07-21T10:01:00.000Z", "2026-07-21T10:01:10.000Z", "implementation"],
    ["early", "2026-07-21T10:02:01.000Z", "2026-07-21T10:02:10.000Z", "implementation"],
    ["target", "2026-07-21T10:03:00.000Z", "2026-07-21T10:03:10.000Z", "implementation"],
    ["before-verdict", "2026-07-21T10:04:00.000Z", "2026-07-21T10:04:10.000Z", "implementation"],
    ["at-audit-end", "2026-07-21T23:59:59.000Z", "2026-07-22T00:00:00.000Z", "implementation"],
    ["no-audit-day", "2026-07-24T10:00:00.000Z", "2026-07-24T10:00:10.000Z", "implementation"],
    ["missing-finish", null, "2026-07-25T10:00:10.000Z", "implementation"],
    ["outside-window", "2026-07-20T10:00:00.000Z", "2026-07-20T10:00:10.000Z", "implementation"],
    ["consult", "2026-07-21T10:04:00.000Z", "2026-07-21T10:04:10.000Z", "consult"]
  ];
  for (const [sessionId, finishedAt, acceptanceRecordedAt, packageType] of records) {
    const taskId = `fusion-${sessionId}`;
    createWorkerRecord({ taskId, sessionId, dispatchToolUseId: `tool-${sessionId}`, agentType: "fusion:claude-worker", packageType, workspaceRoot: dir, limits: {} }, env);
    updateWorkerRecord(taskId, env, (record) => ({ ...record, transportStatus: "done", finishedAt, acceptance: "accepted", acceptanceRecordedAt }));
  }

  const report = buildFusionStats({ env, cwd: dir });
  assert.deepStrictEqual(report.verificationEvidence, { accepted: 7, evidenced: 2, rate: 2 / 7, recent: { days: 7, accepted: 0, evidenced: 0, rate: 0 } });
  const rendered = renderFusionStats(report);
  assert.match(rendered, /## Verification evidence\n\nAccepted implementation packages: 7\nWith a credited verification before the verdict: 2 \(28\.6%\)/);
  assert.doesNotMatch(rendered, /Last 7 days:/);
  const result = runDirect({ cwd: dir, codexState: env.FUSION_CODEX_STATE }, ["--json"], env);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout).verificationEvidence, report.verificationEvidence);
});

test("a dispatched package settled after verification with zero inline writes is evidenced", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "audit");
  const env = {
    FUSION_DATA_DIR: path.join(dir, "fusion-data"),
    FUSION_INLINE_GUARD_AUDIT_DIR: auditDir,
    FUSION_WORKER_STATE_DIR: path.join(dir, "workers"),
    FUSION_CODEX_STATE: path.join(dir, "missing-codex"),
    GROK_COMPANION_DATA: path.join(dir, "missing-grok")
  };
  writeGuardAuditEvents(auditDir, "2026-07-21", [
    { schemaVersion: 1, at: "2026-07-21T10:00:00.000Z", session: "session-dispatched", event: "dispatch", lane: "codex", tool: "Agent" },
    { schemaVersion: 1, at: "2026-07-21T10:00:03.000Z", session: "session-dispatched", event: "verification", lane: "main", tool: "Bash", writeCount: 0, evidence: "exit-status" }
  ]);
  createWorkerRecord({ taskId: "fusion-dispatched", sessionId: "session-dispatched", dispatchToolUseId: "tool-dispatched", agentType: "fusion:claude-worker", packageType: "implementation", workspaceRoot: dir, limits: {} }, env);
  updateWorkerRecord("fusion-dispatched", env, (record) => ({ ...record, transportStatus: "done", finishedAt: "2026-07-21T10:00:02.000Z", acceptance: "accepted", acceptanceRecordedAt: "2026-07-21T10:00:05.000Z" }));
  const report = buildFusionStats({ env, cwd: dir });
  assert.deepStrictEqual(report.verificationEvidence, { accepted: 1, evidenced: 1, rate: 1, recent: { days: 7, accepted: 0, evidenced: 0, rate: 0 } });
  assert.strictEqual(report.coercionLedger.verificationResets, 0);
});

test("verification evidence reports the last seven days by verdict time", (t) => {
  const dir = sandbox(t);
  const auditDir = path.join(dir, "audit");
  const env = {
    FUSION_DATA_DIR: path.join(dir, "fusion-data"),
    FUSION_INLINE_GUARD_AUDIT_DIR: auditDir,
    FUSION_WORKER_STATE_DIR: path.join(dir, "workers"),
    FUSION_CODEX_STATE: path.join(dir, "missing-codex"),
    GROK_COMPANION_DATA: path.join(dir, "missing-grok")
  };
  const now = Date.now();
  const recentAt = now - 86400000;
  const oldAt = now - 8 * 86400000;
  for (const [session, at] of [["recent-evidenced", recentAt], ["old-evidenced", oldAt]]) {
    writeGuardAuditEvents(auditDir, new Date(at).toISOString().slice(0, 10), [
      { schemaVersion: 1, at: new Date(at + 1000).toISOString(), session, event: "verification", lane: "main", tool: "Bash" }
    ]);
  }
  for (const [session, at] of [["recent-evidenced", recentAt], ["recent-plain", recentAt], ["old-evidenced", oldAt]]) {
    const taskId = `fusion-${session}`;
    createWorkerRecord({ taskId, sessionId: session, dispatchToolUseId: `tool-${session}`, agentType: "fusion:claude-worker", packageType: "implementation", workspaceRoot: dir, limits: {} }, env);
    updateWorkerRecord(taskId, env, (record) => ({ ...record, transportStatus: "done", finishedAt: new Date(at).toISOString(), acceptance: "accepted", acceptanceRecordedAt: new Date(at + 2000).toISOString() }));
  }
  const report = buildFusionStats({ env, cwd: dir });
  assert.deepStrictEqual(report.verificationEvidence, { accepted: 3, evidenced: 2, rate: 2 / 3, recent: { days: 7, accepted: 2, evidenced: 1, rate: 0.5 } });
  assert.match(renderFusionStats(report), /With a credited verification before the verdict: 2 \(66\.7%\)\nLast 7 days: 2 accepted, 1 with a credited verification \(50\.0%\)/);
  const result = runDirect({ cwd: dir, codexState: env.FUSION_CODEX_STATE }, ["--json"], env);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout).verificationEvidence, report.verificationEvidence);
});

test("wrapper delivery groups recent rescue records by version and honors scope", (t) => {
  const dir = sandbox(t);
  const other = sandbox(t);
  const env = {
    FUSION_DATA_DIR: path.join(dir, "fusion-data"),
    FUSION_WORKER_STATE_DIR: path.join(dir, "workers"),
    FUSION_CODEX_STATE: path.join(dir, "missing-codex"),
    GROK_COMPANION_DATA: path.join(dir, "missing-grok")
  };
  const recent = new Date(Date.now() - 86400000).toISOString();
  const old = new Date(Date.now() - 8 * 86400000).toISOString();
  const records = [
    ["new-failed", dir, "codex:codex-rescue", "1.10.0", recent, "delivery", 1],
    ["new-retried", dir, "grok:grok-rescue", "1.10.0", recent, null, 2],
    ["older-version", dir, "codex:codex-rescue", "1.9.0", recent, "delivery", 0],
    ["other-repo", other, "codex:codex-rescue", "1.10.0", recent, "delivery", 0],
    ["old-record", dir, "codex:codex-rescue", "1.10.0", old, "delivery", 1],
    ["not-rescue", dir, "fusion:claude-worker", "1.10.0", recent, "delivery", 1]
  ];
  for (const [name, workspaceRoot, agentType, version, createdAt, failureKind, retryCount] of records) {
    const taskId = `fusion-${name}`;
    createWorkerRecord({ taskId, sessionId: `session-${name}`, dispatchToolUseId: `tool-${name}`, agentType, workspaceRoot, limits: {} }, env);
    updateWorkerRecord(taskId, env, (record) => ({ ...record, companionVersion: version, createdAt, failureKind, retryCount }));
  }
  const report = buildFusionStats({ env, cwd: dir });
  assert.deepStrictEqual(report.wrapperDelivery, [
    { version: "1.10.0", jobs: 2, deliveryFailures: 1, retried: 2 },
    { version: "1.9.0", jobs: 1, deliveryFailures: 1, retried: 0 }
  ]);
  assert.match(renderFusionStats(report), /## Wrapper delivery by plugin version, last 7 days\n\n1\.10\.0: 2 jobs, 1 delivery failures \(50\.0%\), 2 retried \(100\.0%\)\n1\.9\.0: 1 jobs, 1 delivery failures \(100\.0%\), 0 retried \(0\.0%\)/);
  const all = buildFusionStats({ all: true, env, cwd: dir });
  assert.deepStrictEqual(all.wrapperDelivery, [
    { version: "1.10.0", jobs: 3, deliveryFailures: 2, retried: 2 },
    { version: "1.9.0", jobs: 1, deliveryFailures: 1, retried: 0 }
  ]);
  const result = runDirect({ cwd: dir, codexState: env.FUSION_CODEX_STATE }, ["--json"], env);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout).wrapperDelivery, report.wrapperDelivery);
});

test("Antigravity stats retain resolved effort, subscription billing, tokens, and unsettled evidence", (t) => {
  const dir = sandbox(t);
  const data = path.join(dir, "agy-data");
  const jobs = path.join(data, "state", grokWorkspaceSlug(dir), "jobs");
  fs.mkdirSync(jobs, { recursive: true });
  const jobId = "a".repeat(32);
  fs.writeFileSync(path.join(jobs, `${jobId}.json`), JSON.stringify({
    id: jobId, engine: "agy", cwd: dir, status: "done", role: "independence", mode: "consult",
    resolvedModel: "gemini-4-neon", requestedEffort: "default", resolvedEffort: "high", effortApplied: true,
    claudeSessionId: "agy-session", createdAt: "2026-10-13T00:00:00.000Z", billingPool: "subscription",
    usage: { inputTokens: 500, outputTokens: 100, cachedReadTokens: 100, cachedWriteTokens: 20, thoughtTokens: 50, totalTokens: 650 }
  }));
  const options = { AGY_COMPANION_DATA: data };
  const base = { cwd: dir, codexState: path.join(dir, "missing-codex") };
  const result = run(base, ["--json"], options);
  assert.strictEqual(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.strictEqual(report.agy.available, true);
  assert.deepStrictEqual(report.agy.byModel, { "gemini-4-neon@high (subscription)": 1 });
  assert.deepStrictEqual(report.agy.tokenUsage.totals, { inputTokens: 380, outputTokens: 150, cacheReadTokens: 100, cacheWriteTokens: 20, totalTokens: 650 });
  assert.match(renderFusionStats(report), /## Antigravity[\s\S]*gemini-4-neon@high \(subscription\): 1/);
  const session = run(base, ["--session", "agy-session", "--json"], options);
  assert.deepStrictEqual(JSON.parse(session.stdout).engines.agy.byStatus, { done: 1 });
  const trace = run(base, ["--trace", "--session", "agy-session", "--json"], options);
  assert.deepStrictEqual(JSON.parse(trace.stdout).timeline.filter((row) => row.engine === "agy").map((row) => [row.model, row.effort]), [["gemini-4-neon", "high"]]);
  const unsettled = run(base, ["--unsettled", "--all", "--json"], options);
  assert.deepStrictEqual(JSON.parse(unsettled.stdout).unsettled.filter((row) => row.engine === "agy").map((row) => row.id), [jobId]);
  const argsFile = path.join(dir, "acceptance-args.json");
  const companion = path.join(dir, "acceptance.mjs");
  fs.writeFileSync(companion, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\n`);
  const settled = runDirect(base, ["--record", `${jobId}=accepted`], { ...options, FUSION_AGY_COMPANION: companion });
  assert.strictEqual(settled.status, 0, settled.stderr);
  assert.match(settled.stdout, /Recorded accepted for Antigravity job/);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(argsFile, "utf8")), ["record-acceptance", "--job-id", jobId, "--acceptance", "accepted", "--source", "main-loop"]);
});

test("Antigravity token evidence rejects inconsistent counters without inventing totals", () => {
  const resolve = FILE_ENGINE_DESCRIPTORS.agy.resolveTokenUsage;
  const usage = { inputTokens: 500, outputTokens: 100, cachedReadTokens: 100, cachedWriteTokens: 20, thoughtTokens: 50, totalTokens: 650 };
  for (const invalid of [{ totalTokens: 649 }, { cachedWriteTokens: 401 }, { thoughtTokens: -1 }, { cachedReadTokens: null }]) {
    assert.deepStrictEqual(resolve({ usage: { ...usage, ...invalid } }), { availability: "partial", usage: null });
  }
  const included = resolve({ usage: { ...usage, totalTokens: 600 } });
  assert.strictEqual(included.availability, "available");
  assert.strictEqual(included.usage.outputTokens, 100);
});

test("Antigravity token evidence marks interrupted usage as partial", () => {
  const resolve = FILE_ENGINE_DESCRIPTORS.agy.resolveTokenUsage;
  const usage = { inputTokens: 500, outputTokens: 100, cachedReadTokens: 100, totalTokens: 600 };
  assert.deepStrictEqual(resolve({ usage, usageIsIncomplete: true }), { availability: "partial", usage: null });
  assert.deepStrictEqual(resolve({ usage: null, usageIsIncomplete: true }), { availability: "partial", usage: null });
});

test("Antigravity stats preserve permission failures and exclude incomplete tokens", (t) => {
  const dir = sandbox(t);
  const data = path.join(dir, "agy-data");
  const jobs = path.join(data, "state", grokWorkspaceSlug(dir), "jobs");
  fs.mkdirSync(jobs, { recursive: true });
  const id = "b".repeat(32);
  fs.writeFileSync(path.join(jobs, `${id}.json`), JSON.stringify({
    id, engine: "agy", cwd: dir, status: "error", failureKind: "permission", permissionsRejected: 1, resultText: "",
    usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 0, totalTokens: 110 }, usageIsIncomplete: true
  }));
  const stats = fileBasedEngineStats(FILE_ENGINE_DESCRIPTORS.agy, { env: { AGY_COMPANION_DATA: data }, cwd: dir });
  assert.deepStrictEqual(stats.byStatus, { error: 1 });
  assert.deepStrictEqual(stats.byFailureKind, { permission: 1 });
  assert.deepStrictEqual(stats.tokenUsage, {
    availability: "unavailable", scope: "terminal jobs only", jobsWithUsage: 0,
    jobsWithIncompleteUsage: 1, jobsWithoutUsage: 1, jobsWithUnreportedUsage: 0, totals: null
  });
});

test("Fusion pruning skips Antigravity run directories", (t) => {
  const dir = sandbox(t);
  const data = path.join(dir, "agy-data");
  const orphan = path.join(data, "runs", "orphan");
  fs.mkdirSync(orphan, { recursive: true });
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(orphan, old, old);
  const options = { AGY_COMPANION_DATA: data };
  const base = { cwd: dir, codexState: path.join(dir, "missing-codex") };
  const dry = run(base, ["--prune-dead", "--json"], options);
  assert.strictEqual(dry.status, 0, dry.stderr);
  const dead = JSON.parse(dry.stdout).dead;
  assert.deepStrictEqual(dead.agy, []);
  assert.strictEqual(Object.hasOwn(dead, "agyRuns"), false);
  const rendered = run(base, ["--prune-dead"], options);
  assert.strictEqual(rendered.status, 0, rendered.stderr);
  assert.doesNotMatch(rendered.stdout, /Orphan Antigravity runs/);
  const applied = run(base, ["--prune-dead", "--yes", "--json"], options);
  assert.strictEqual(applied.status, 0, applied.stderr);
  assert.strictEqual(Object.hasOwn(JSON.parse(applied.stdout).dead, "agyRuns"), false);
  assert.strictEqual(fs.existsSync(orphan), true);
});


test("retired worker stats preserve fallback reasons through retention", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "missing-codex") }, { FUSION_WORKER_RETENTION_DAYS: "30" });
  const now = Date.now();
  const old = now - 40 * 24 * 60 * 60_000;
  const reasons = ["network", "toolchain", "long-build", "claude-surface", "privacy", "no-healthy-lane", "privacy", null, null];
  for (const [index, fallbackReason] of reasons.entries()) {
    const taskId = `fusion-retired-fallback-${index}`;
    createTerminalWorker({ taskId, env, workspaceRoot: dir });
    updateWorkerRecord(taskId, env, (record) => ({ ...record, agentType: index % 2 ? "fusion:trivial-worker" : "fusion:claude-worker", fallbackReason, createdAt: new Date(old).toISOString() }));
    fs.utimesSync(workerRecordFile(taskId, env), old / 1000, old / 1000);
  }
  assert.equal(pruneExpiredWorkerRecords(env, now, { force: true }).records, reasons.length);
  const report = buildFusionStats({ all: true, env, cwd: dir });
  assert.equal(report.claudeWorkers.totalJobs, 0);
  const expected = { network: 1, toolchain: 1, "long-build": 1, "claude-surface": 1, privacy: 2, "no-healthy-lane": 1, unrecorded: 2 };
  assert.deepEqual(report.retiredWorkers.fallbackReasons, expected);
  let output = "";
  runStats(["--all", "--json"], { env, cwd: dir, stdout: { write: (chunk) => { output += chunk; } } });
  assert.deepEqual(JSON.parse(output).retiredWorkers.fallbackReasons, expected);
});

test("Stop prices MCP, Skill and text messages once in session stats", async (t) => {
  const cwd = sandbox(t);
  const env = runtimeEnv({ cwd, codexState: path.join(cwd, "codex") });
  const input = { session_id: "stop-replay", cwd, transcript_path: path.join(cwd, "parent.jsonl") };
  const append = (id, tokens, content, extra = {}) => fs.appendFileSync(input.transcript_path, JSON.stringify({
    type: "assistant", timestamp: new Date().toISOString(), message: { id, usage: { input_tokens: 10, cache_read_input_tokens: tokens - 10 }, content }, ...extra
  }) + "\n");
  const stop = () => handleLifecycleHook({ ...input, hook_event_name: "Stop" }, env);
  const report = () => {
    const result = run({ cwd, codexState: env.FUSION_CODEX_STATE }, ["--session", input.session_id, "--json"], env);
    assert.strictEqual(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).mainLoopReplay;
  };
  append("msg_mcp", 12_000, [{ type: "tool_use", name: "mcp__repo__lookup", id: "mcp_1" }]);
  append("msg_mcp", 12_000, [{ type: "tool_use", name: "mcp__repo__lookup", id: "mcp_2" }]);
  append("msg_skill", 13_000, [{ type: "tool_use", name: "Skill", id: "skill_1" }]);
  append("msg_worker", 900_000, [], { isSidechain: true });
  append("msg_meta", 900_000, [], { isMeta: true });
  append("msg_text", 14_000, [{ type: "text", text: "done" }]);
  const opens = t.mock.method(fs, "openSync");
  await stop();
  assert.strictEqual(opens.mock.calls.filter(({ arguments: [file] }) => file === input.transcript_path).length, 1);
  opens.mock.restore();
  await stop();
  const pure = report();
  assert.strictEqual(pure.totalTurns, 3);
  assert.strictEqual(pure.unmeasuredTurns, 0);
  assert.deepStrictEqual(pure.byKind.other, { turns: 3, tokens: 39_000 });
  assert.deepStrictEqual(readStatsAuditEvents(env).events.map(({ turn, tool }) => [turn, tool]), [
    ["msg_mcp", "mcp__repo__lookup"], ["msg_skill", "Skill"], ["msg_text", "Stop"]
  ]);

  createWorkerRecord({ taskId: "fusion-stop-replay", sessionId: input.session_id, dispatchToolUseId: "dispatch", agentType: "fusion:claude-worker", workspaceRoot: cwd, limits: {} }, env);
  const workspace = runDirect({ cwd, codexState: env.FUSION_CODEX_STATE }, ["--json"], env);
  assert.strictEqual(workspace.status, 0, workspace.stderr);
  assert.deepStrictEqual(JSON.parse(workspace.stdout).mainLoopReplay, pure);

  const read = { ...input, hook_event_name: "PreToolUse", tool_use_id: "read_late", tool_name: "Read" };
  handleInlineDelegationHook(read, env);
  append("msg_read", 15_000, [{ type: "tool_use", name: "Read", id: read.tool_use_id }]);
  append("msg_read", 15_000, [{ type: "text", text: "reading" }]);
  append("msg_final", 16_000, [{ type: "text", text: "finished" }]);
  await stop();
  await stop();
  const mixed = report();
  assert.strictEqual(mixed.totalTurns, 5);
  assert.deepStrictEqual(mixed.byKind.read, { turns: 1, tokens: 15_000 });
  assert.deepStrictEqual(mixed.byKind.other, { turns: 4, tokens: 55_000 });
  assert.strictEqual(readStatsAuditEvents(env).events.length, 6);
});

test("Stop replaces a fresh session's provisional replay price once the first tool call is flushed", async (t) => {
  const cwd = sandbox(t);
  const env = runtimeEnv({ cwd, codexState: path.join(cwd, "codex") });
  const input = { session_id: "fresh-session", cwd, transcript_path: path.join(cwd, "parent.jsonl") };
  handleInlineDelegationHook({ ...input, hook_event_name: "PreToolUse", tool_use_id: "one", tool_name: "Read" }, env);
  fs.writeFileSync(input.transcript_path, JSON.stringify({ type: "assistant", message: {
    id: "msg_one", usage: { input_tokens: 100, cache_read_input_tokens: 8_000 }, content: [{ type: "tool_use", name: "Read", id: "one" }]
  } }) + "\n");
  await handleLifecycleHook({ ...input, hook_event_name: "Stop" }, env);
  const events = readStatsAuditEvents(env).events;
  assert.strictEqual(events[1].turn, "msg_one");
  assert.deepStrictEqual(events[1].replaces, [events[0].turn]);
  assert.strictEqual(events[1].measured, true);
  assert.strictEqual(events[1].tokens, 8_100);
  const replay = buildSessionReport({ env, sessionId: input.session_id }).mainLoopReplay;
  assert.strictEqual(replay.totalTurns, 1);
  assert.strictEqual(replay.unmeasuredTurns, 0);
  assert.deepStrictEqual(replay.byKind.read, { turns: 1, tokens: 8_100 });
  handleInlineDelegationHook({ ...input, hook_event_name: "PreToolUse", tool_use_id: "two", tool_name: "Read" }, env);
  const next = readStatsAuditEvents(env).events.at(-1);
  assert.notStrictEqual(next.turn, events[0].turn);
  assert.strictEqual(next.measured, true);
  assert.strictEqual(next.tokens, 8_100);
});

test("excludes smoke probes from peer engine and Claude worker stats in text and JSON", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "missing-codex") });
  const smokeGrokBrief = path.join(dir, "grok-smoke-brief.md");
  const normalGrokBrief = path.join(dir, "grok-normal-brief.md");
  const smokeWorkerBrief = path.join(dir, "worker-smoke-brief.md");
  const normalWorkerBrief = path.join(dir, "worker-normal-brief.md");
  fs.writeFileSync(smokeGrokBrief, "grok-role: burst | effort low | read only | acceptance: exact marker line\n\nReturn exactly FUSION-SMOKE-GROK-OK.\n");
  fs.writeFileSync(normalGrokBrief, "grok-role: burst | effort low | read only\n\nInspect the module.\n");
  fs.writeFileSync(smokeWorkerBrief, "fusion-brief: v1\nclaude-fallback: claude-surface\n\nReturn exactly FUSION-SMOKE-WORKER-OK.\n");
  fs.writeFileSync(normalWorkerBrief, "fusion-brief: v1\nclaude-fallback: claude-surface\n\nUpdate the helper.\n");

  writeGrokJob(env.GROK_COMPANION_DATA, dir, "grok-smoke", {
    status: "error",
    mode: "consult",
    role: "burst",
    semanticStatus: "rejected",
    failureKind: "sandbox",
    resolvedModel: "grok-smoke-model",
    resolvedEffort: "low",
    claudeSessionId: "smoke-session",
    briefFile: smokeGrokBrief,
    createdAt: "2026-10-13T00:00:00.000Z",
    finishedAt: "2026-10-13T00:00:02.000Z",
    usage: { inputTokens: 900, cacheReadInputTokens: 0, outputTokens: 100, reasoningTokens: 0, totalTokens: 1000 }
  });
  writeGrokJob(env.GROK_COMPANION_DATA, dir, "grok-normal", {
    status: "done",
    mode: "write",
    role: "burst",
    semanticStatus: "accepted",
    resolvedModel: "grok-4.1",
    resolvedEffort: "high",
    claudeSessionId: "smoke-session",
    briefFile: normalGrokBrief,
    createdAt: "2026-10-13T00:01:00.000Z",
    finishedAt: "2026-10-13T00:01:05.000Z",
    usage: { inputTokens: 50, cacheReadInputTokens: 20, outputTokens: 10, reasoningTokens: 4, totalTokens: 80 }
  });

  createWorkerRecord({
    taskId: "fusion-smoke-worker",
    sessionId: "smoke-session",
    dispatchToolUseId: "tool-smoke",
    agentType: "fusion:trivial-worker",
    workspaceRoot: dir,
    limits: {}
  }, env);
  updateWorkerRecord("fusion-smoke-worker", env, (record) => ({
    ...record,
    briefFile: smokeWorkerBrief,
    transportStatus: "failed",
    acceptance: "rejected",
    failureKind: "timeout",
    resolvedModel: "claude-haiku-smoke",
    usageAvailability: "available",
    usage: { inputTokens: 500, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 50, totalTokens: 550, uncachedTokens: 550 }
  }));

  createWorkerRecord({
    taskId: "fusion-normal-worker",
    sessionId: "smoke-session",
    dispatchToolUseId: "tool-normal",
    agentType: "fusion:claude-worker",
    workspaceRoot: dir,
    limits: {}
  }, env);
  updateWorkerRecord("fusion-normal-worker", env, (record) => ({
    ...record,
    briefFile: normalWorkerBrief,
    transportStatus: "done",
    acceptance: "accepted",
    resolvedModel: "claude-sonnet-4-6",
    usageAvailability: "available",
    usage: { inputTokens: 100, cacheCreationInputTokens: 10, cacheReadInputTokens: 20, outputTokens: 20, totalTokens: 150, uncachedTokens: 130 }
  }));

  const base = { cwd: dir, codexState: env.FUSION_CODEX_STATE };
  const jsonResult = run(base, ["--json"], env);
  assert.strictEqual(jsonResult.status, 0, jsonResult.stderr);
  const report = JSON.parse(jsonResult.stdout);

  assert.strictEqual(report.grok.totalJobs, 1);
  assert.strictEqual(report.grok.smokeProbesExcluded, 1);
  assert.deepStrictEqual(report.grok.byStatus, { done: 1 });
  assert.deepStrictEqual(report.grok.byAcceptance, { accepted: 1 });
  assert.deepStrictEqual(report.grok.byFailureKind, {});
  assert.deepStrictEqual(report.grok.byModel, { "grok-4.1@high": 1 });
  assert.strictEqual(report.grok.tokenUsage.jobsWithUsage, 1);
  assert.strictEqual(report.grok.tokenUsage.totals.totalTokens, 80);

  assert.strictEqual(report.claudeWorkers.totalJobs, 1);
  assert.strictEqual(report.claudeWorkers.smokeProbesExcluded, 1);
  assert.deepStrictEqual(report.claudeWorkers.byTransportStatus, { done: 1 });
  assert.deepStrictEqual(report.claudeWorkers.byAcceptance, { accepted: 1 });
  assert.deepStrictEqual(report.claudeWorkers.byFailureKind, {});
  assert.deepStrictEqual(report.claudeWorkers.byModel, { "claude-sonnet-4-6": 1 });
  assert.strictEqual(report.claudeWorkers.usage.totalTokens, 150);

  const textResult = run(base, [], env);
  assert.strictEqual(textResult.status, 0, textResult.stderr);
  assert.match(textResult.stdout, /## Claude workers\n\nTotal jobs: 1\nSmoke probes excluded: 1/);
  assert.match(textResult.stdout, /## Grok\n\nTotal jobs: 1\nSmoke probes excluded: 1/);
  assert.doesNotMatch(textResult.stdout, /grok-smoke-model/);
  assert.doesNotMatch(textResult.stdout, /claude-haiku-smoke/);

  const sessionJson = run(base, ["--session", "smoke-session", "--json"], env);
  assert.strictEqual(sessionJson.status, 0, sessionJson.stderr);
  const sessionReport = JSON.parse(sessionJson.stdout);
  assert.strictEqual(sessionReport.workers.totalJobs, 1);
  assert.strictEqual(sessionReport.workers.smokeProbesExcluded, 1);
  assert.strictEqual(sessionReport.engines.grok.totalJobs, 1);
  assert.strictEqual(sessionReport.engines.grok.smokeProbesExcluded, 1);

  const sessionText = run(base, ["--session", "smoke-session"], env);
  assert.strictEqual(sessionText.status, 0, sessionText.stderr);
  assert.match(sessionText.stdout, /## Claude workers \(session scope\)\n\nTotal jobs: 1\nSmoke probes excluded: 1/);
  assert.match(sessionText.stdout, /## Grok jobs \(session scope\)\n\nTotal jobs: 1\nSmoke probes excluded: 1/);
});

test("treats missing or unreadable briefs as non-smoke, caches brief reads per run, and omits zero smoke lines", (t) => {
  const dir = sandbox(t);
  const env = runtimeEnv({ cwd: dir, codexState: path.join(dir, "missing-codex") });
  const sharedSmokeBrief = path.join(dir, "shared-smoke.md");
  fs.writeFileSync(sharedSmokeBrief, "Return exactly FUSION-SMOKE-GROK-OK.\n");

  writeGrokJob(env.GROK_COMPANION_DATA, dir, "grok-missing-brief", {
    status: "done",
    mode: "consult",
    briefFile: path.join(dir, "does-not-exist.md")
  });
  writeGrokJob(env.GROK_COMPANION_DATA, dir, "grok-dir-brief", {
    status: "done",
    mode: "consult",
    briefFile: dir
  });

  const noSmokeReport = buildFusionStats({ env, cwd: dir });
  assert.strictEqual(noSmokeReport.grok.totalJobs, 2);
  assert.strictEqual(noSmokeReport.grok.smokeProbesExcluded, 0);
  assert.strictEqual(noSmokeReport.claudeWorkers.smokeProbesExcluded, 0);
  assert.doesNotMatch(renderFusionStats(noSmokeReport), /Smoke probes excluded:/);

  writeGrokJob(env.GROK_COMPANION_DATA, dir, "grok-smoke-a", {
    status: "error",
    mode: "consult",
    briefFile: sharedSmokeBrief
  });
  writeGrokJob(env.GROK_COMPANION_DATA, dir, "grok-smoke-b", {
    status: "error",
    mode: "consult",
    briefFile: sharedSmokeBrief
  });

  const reads = t.mock.method(fs, "readFileSync");
  const cachedReport = buildFusionStats({ env, cwd: dir });
  const briefReads = reads.mock.calls.filter(({ arguments: [file] }) => file === path.resolve(sharedSmokeBrief)).length;
  reads.mock.restore();

  assert.strictEqual(briefReads, 1);
  assert.strictEqual(cachedReport.grok.totalJobs, 2);
  assert.strictEqual(cachedReport.grok.smokeProbesExcluded, 2);
});
