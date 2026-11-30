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
