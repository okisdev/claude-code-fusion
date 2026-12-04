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
  const reasons = ["network", "toolchain", "long-build", "claude-surface", "privacy", "no-healthy-lane", "Requires  Local Settings.", "__proto__", "constructor"];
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
