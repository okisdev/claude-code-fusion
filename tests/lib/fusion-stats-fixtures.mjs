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
} from "../../plugins/fusion/scripts/fusion-stats.mjs";
import { handleInlineDelegationHook, resolveStateDir as guardResolveStateDir, stateFile as guardStateFile } from "../../plugins/fusion/scripts/inline-delegation-guard.mjs";
import { createRawArgsTransport } from "../../plugins/fusion/scripts/lib/raw-args-transport.mjs";
import { MESSAGE_REGISTRY, messageCode } from "../../plugins/fusion/scripts/lib/user-messages.mjs";
import { applyQueuedVerdict, createWorkerRecord, pruneExpiredWorkerRecords, readWorkerRecord, recordWorkerAcceptance, reopenWorkerContinuation, updateWorkerRecord, workerElapsedMs, workerRecordFile } from "../../plugins/fusion/scripts/lib/worker-state.mjs";
import { isStrictDirectRecordArguments, parseRecordArguments, validateArgumentShape } from "../../plugins/fusion/scripts/lib/stats/arguments.mjs";
import { acceptVerifiedWorker } from "../../plugins/fusion/scripts/lib/stats/settlement.mjs";
import { settlementCommand } from "../../plugins/fusion/scripts/lib/lifecycle/stop.mjs";
import { handleLifecycleHook } from "../../plugins/fusion/scripts/worker-lifecycle.mjs";
import { readStatsAuditEvents } from "../../plugins/fusion/scripts/lib/stats/fleet.mjs";
import { gitIsolation } from "./git-fixture.mjs";
import { createJobRecord as createGrokJobRecord } from "../../plugins/grok/scripts/lib/state.mjs";

export const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "fusion", "scripts", "fusion-stats.mjs");

export function sandbox(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fusion-stats-test-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function runGit(root, args, options = {}) {
  return spawnSync("git", args, {
    ...options,
    env: { ...process.env, ...gitIsolation(root), ...options.env }
  });
}

export let slugCounter = 0;

export function writeCodexJob(stateRoot, workspaceRoot, id, fields) {
  slugCounter += 1;
  const dir = path.join(stateRoot, `ws-${slugCounter}`, "jobs");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ id, workspaceRoot, ...fields }));
  return file;
}

export function writeModelRouting(file, models, defaults = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    costProfile: "",
    models: models.map((id) => ({ id, lane: "codex", intelligence: 3, taste: 3, cost: 3 })),
    defaults
  }));
}

export function grokWorkspaceSlug(cwd) {
  const absolute = path.resolve(cwd);
  const hash = createHash("sha256").update(absolute).digest("hex").slice(0, 16);
  return `${path.basename(absolute)}-${hash}`;
}

export function writeGrokJob(dataDir, cwd, id, fields) {
  const dir = path.join(dataDir, "state", grokWorkspaceSlug(cwd), "jobs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, cwd, ...fields }));
}

export function writeCursorJob(dataDir, cwd, id, fields) {
  const dir = path.join(dataDir, "state", grokWorkspaceSlug(cwd), "jobs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, engine: "cursor", cwd, ...fields }));
}

export function runtimeEnv(env, extraEnv = {}) {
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

export function run(env, extraArgs = [], extraEnv = {}) {
  const childEnv = runtimeEnv(env, extraEnv);
  const transport = createRawArgsTransport({ sessionId: childEnv.CLAUDE_CODE_SESSION_ID, temporaryRoot: childEnv.TMPDIR });
  fs.writeFileSync(transport.file, extraArgs.map((argument) => JSON.stringify(argument)).join(" "), "utf8");
  return spawnSync(process.execPath, [SCRIPT, "--raw-args-token", transport.token], {
    cwd: env.cwd,
    encoding: "utf8",
    env: childEnv
  });
}

export function runDirect(env, extraArgs = [], extraEnv = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...extraArgs], {
    cwd: env.cwd,
    encoding: "utf8",
    env: runtimeEnv(env, extraEnv)
  });
}

export function writeCodexAcceptanceCompanion(directory, jobFile = null) {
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

export function writeSelectiveCodexAcceptanceCompanion(directory, failedJobId) {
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

export function writeGrokAcceptanceCompanion(directory) {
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

export function writeCursorAcceptanceCompanion(directory) {
  const companion = path.join(directory, "cursor-companion.mjs");
  fs.writeFileSync(companion, [
    'import fs from "node:fs";',
    'fs.writeFileSync(process.env.FUSION_TEST_CURSOR_COMPANION_ARGS, JSON.stringify(process.argv.slice(2)));',
    'process.stdout.write("Recorded Cursor acceptance.\\n");'
  ].join("\n"));
  return companion;
}

export function writeCacheCompanion(home, engine, version, modifiedAt) {
  const companion = path.join(home, ".claude", "plugins", "cache", "claude-code-fusion", engine, version, "scripts", `${engine}-companion.mjs`);
  fs.mkdirSync(path.dirname(companion), { recursive: true });
  fs.writeFileSync(companion, "export {};\n");
  fs.utimesSync(companion, modifiedAt, modifiedAt);
  return companion;
}

export function createSiblingWorktree(root) {
  const main = path.join(root, "main");
  const sibling = path.join(root, "sibling");
  fs.mkdirSync(main, { recursive: true });
  const initialized = runGit(root, ["init", "-q"], { cwd: main, encoding: "utf8" });
  assert.strictEqual(initialized.status, 0, initialized.stderr);
  const added = runGit(root, ["worktree", "add", "--orphan", sibling], { cwd: main, encoding: "utf8" });
  assert.strictEqual(added.status, 0, added.stderr);
  return { main, sibling };
}

export function writeGuardState(guardStateDir, sessionId, state) {
  const file = guardStateFile(guardStateDir, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state));
}

export function sessionRunEnv(dir, extra = {}) {
  return run({ cwd: dir, codexState: path.join(dir, "missing-codex") }, extra.args ?? [], {
    GROK_COMPANION_DATA: path.join(dir, "missing-grok"),
    ...extra.env
  });
}

export function writeTraceFixture(dir) {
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

export function writeModelAudit(fusionData, workspaceRoot, observations) {
  const workspaceKey = createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 16);
  const file = path.join(fusionData, "observations", workspaceKey, "model-audit.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, observations.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return file;
}

export function writeTerminalLedger(stateRoot, workspaceRoot, records, { sessionId = "session-ledger" } = {}) {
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

export function writeTokenUsage(fusionData, workspaceRoot, observations) {
  const workspaceKey = createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 16);
  const file = path.join(fusionData, "observations", workspaceKey, "token-usage.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${observations.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return file;
}

export function createTerminalWorker({ taskId, env, workspaceRoot, peerEngine = null, peerJobId = null }) {
  createWorkerRecord({ taskId, sessionId: "session-settlement", dispatchToolUseId: `tool-${taskId}`, agentType: "fusion:claude-worker", workspaceRoot, limits: {} }, env);
  updateWorkerRecord(taskId, env, (record) => ({
    ...record,
    transportStatus: "done",
    ...(peerEngine ? { peerEngine } : {}),
    ...(peerJobId ? { peerJobId, peerTransportStatus: "done" } : {})
  }));
}

export function verifyCollectedWorkers(dir, env, sessionId) {
  const bash = { session_id: sessionId, cwd: dir, tool_name: "Bash", tool_use_id: "verify", tool_input: { command: "npm test" } };
  handleInlineDelegationHook({ ...bash, hook_event_name: "PreToolUse" }, env);
  return handleInlineDelegationHook({ ...bash, hook_event_name: "PostToolUse", tool_response: { exitCode: 0 } }, env);
}

export function writeGuardAuditEvents(auditDir, date, events) {
  fs.mkdirSync(auditDir, { recursive: true });
  fs.writeFileSync(
    path.join(auditDir, `events-${date}.jsonl`),
    `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
    "utf8"
  );
}

export function replayAuditEvent(fields = {}) {
  return { schemaVersion: 1, at: "2026-08-01T10:00:00.000Z", session: "replay-session", event: "replay", lane: "main", tool: "Read", turn: "turn-1", kind: "read", tokens: 400_000, measured: true, ...fields };
}
