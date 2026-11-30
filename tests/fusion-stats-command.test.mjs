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

  fs.utimesSync(path.join(fusion, ".observation-prune-stamp"), 0, 0);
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
