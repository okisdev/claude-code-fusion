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
  const reasons = ["network", "toolchain", "long-build", "claude-surface", "privacy", "no-healthy-lane", "privacy", null, null, "Requires  Local Settings.", "__proto__", "__proto__"];
  for (const [index, fallbackReason] of reasons.entries()) {
    const taskId = `fusion-retired-fallback-${index}`;
    createTerminalWorker({ taskId, env, workspaceRoot: dir });
    updateWorkerRecord(taskId, env, (record) => ({ ...record, agentType: index % 2 ? "fusion:trivial-worker" : "fusion:claude-worker", fallbackReason, createdAt: new Date(old).toISOString() }));
    fs.utimesSync(workerRecordFile(taskId, env), old / 1000, old / 1000);
  }
  assert.equal(pruneExpiredWorkerRecords(env, now, { force: true }).records, reasons.length);
  const report = buildFusionStats({ all: true, env, cwd: dir });
  assert.equal(report.claudeWorkers.totalJobs, 0);
  const expected = { network: 1, toolchain: 1, "long-build": 1, "claude-surface": 1, privacy: 2, "no-healthy-lane": 1, unrecorded: 2, "Requires  Local Settings.": 1, ["__proto__"]: 2 };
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
