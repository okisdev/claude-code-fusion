import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { runningRecordNeedsReconciliation } from "../plugins/codex/scripts/codex-companion.mjs";
import { seedTerminalJob, test } from "./lib/codex-companion-fixtures.mjs";
import { envFor, jobRecords, makeSandbox, runCompanion } from "./lib/codex-companion-harness.mjs";

test("running record reconciliation waits for the pidless grace window", () => {
  const createdAt = new Date(Date.now() - 1000).toISOString();
  assert.equal(runningRecordNeedsReconciliation({ createdAt, pid: null, status: "running" }, { CODEX_COMPANION_PIDLESS_RUNNING_GRACE_MS: "0" }), true);
  assert.equal(runningRecordNeedsReconciliation({ createdAt: new Date().toISOString(), pid: null, status: "running" }, { CODEX_COMPANION_PIDLESS_RUNNING_GRACE_MS: "60000" }), false);
  assert.equal(runningRecordNeedsReconciliation({ createdAt, pid: 99999999, status: "running" }, { CODEX_COMPANION_PIDLESS_RUNNING_GRACE_MS: "0" }), true);
  assert.equal(runningRecordNeedsReconciliation({ createdAt, pid: process.pid, pidIdentity: null, status: "running" }, { CODEX_COMPANION_PIDLESS_RUNNING_GRACE_MS: "0" }), false);
});

test("pidless cleanup-required records reconcile only after the grace boundary", () => {
  const originalNow = Date.now;
  const now = Date.parse("2026-07-20T00:00:00.000Z");
  Date.now = () => now;
  try {
    const env = { CODEX_COMPANION_PIDLESS_RUNNING_GRACE_MS: "500" };
    const record = (elapsed) => ({
      createdAt: new Date(now - elapsed).toISOString(),
      phase: "cleanup-required",
      pid: null,
      status: "running"
    });
    assert.equal(runningRecordNeedsReconciliation(record(499), env), false);
    assert.equal(runningRecordNeedsReconciliation(record(500), env), false);
    assert.equal(runningRecordNeedsReconciliation(record(501), env), true);
  } finally {
    Date.now = originalNow;
  }
});

test("future createdAt values do not bypass pidless reconciliation grace", () => {
  const originalNow = Date.now;
  const now = Date.parse("2026-07-20T00:00:00.000Z");
  Date.now = () => now;
  try {
    assert.equal(
      runningRecordNeedsReconciliation(
        {
          createdAt: new Date(now + 60_000).toISOString(),
          phase: "cleanup-required",
          pid: null,
          status: "running"
        },
        { CODEX_COMPANION_PIDLESS_RUNNING_GRACE_MS: "0" }
      ),
      false
    );
  } finally {
    Date.now = originalNow;
  }
});

test("structured nonzero diagnostics persist typed auth, quota, and rate limit failures", (t) => {
  const sandbox = makeSandbox(t);
  const cases = [
    ["auth", "authentication failed api_key=sk-secretvalue123"],
    ["quota", "account quota exhausted"],
    ["rate_limited", "too many requests status 429"]
  ];
  for (const [failureKind, diagnostic] of cases) {
    const result = runCompanion(["task", "--json", `check ${failureKind}`], {
      cwd: sandbox.workDir,
      env: envFor(sandbox, {
        FAKE_CODEX_DIAGNOSTIC: diagnostic,
        FAKE_CODEX_MODE: "diagnostic-nonzero"
      })
    });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "");
    const record = JSON.parse(result.stdout);
    assert.equal(record.status, "error");
    assert.equal(record.failureKind, failureKind);
    assert.equal(record.diagnostics.length, 1);
    assert.doesNotMatch(JSON.stringify(record), /sk-secretvalue123/);
  }
});

test("final response prose cannot promote or reject semantic acceptance", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "--json", "implement the change"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_CODEX_MODE: "transport-failure-completed" })
  });
  assert.equal(result.status, 0, result.stderr);
  const record = JSON.parse(result.stdout);
  assert.equal(record.status, "done");
  assert.equal(record.semanticStatus, "unverified");
  assert.equal(record.semanticFailureKind, null);
  assert.equal(record.semanticFailureMessage, null);
});

test("job records retain request-seeded model and effort without runtime observations", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "--json", "--model", "requested-model", "--effort", "high", "inspect"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 0, result.stderr);
  const record = JSON.parse(result.stdout);
  assert.equal(record.request.model, "requested-model");
  assert.equal(record.request.effort, "high");
  assert.equal(record.resolvedModel, "requested-model");
  assert.equal(record.resolvedEffort, "high");
});

test("rollout observations replace request-seeded model and effort", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "--json", "--model", "requested-model", "--effort", "high", "inspect"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, {
      CODEX_HOME: path.join(sandbox.root, "codex-home"),
      FAKE_CODEX_MODE: "rollout-completed",
      FAKE_CODEX_RESOLVED_EFFORT: "xhigh",
      FAKE_CODEX_RESOLVED_MODEL: "gpt-resolved"
    })
  });
  assert.equal(result.status, 0, result.stderr);
  const record = JSON.parse(result.stdout);
  assert.equal(record.request.model, "requested-model");
  assert.equal(record.request.effort, "high");
  assert.equal(record.resolvedModel, "gpt-resolved");
  assert.equal(record.resolvedEffort, "xhigh");
  assert.equal(record.rolloutRecoveryStatus, "recovered");
});

test("task fails closed when the rollout shows the persistent reasoning mode", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "--model", "gpt-test", "inspect"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, {
      CODEX_HOME: path.join(sandbox.root, "codex-home"),
      FAKE_CODEX_MODE: "rollout-completed",
      FAKE_CODEX_RESOLVED_EFFORT: "persistent",
      FAKE_CODEX_RESOLVED_MODEL: "gpt-test"
    })
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /state: error\nfailure: policy\n$/);
  const [record] = jobRecords(sandbox);
  assert.equal(record.status, "error");
  assert.equal(record.failureKind, "policy");
  assert.equal(record.semanticStatus, "rejected");
  assert.match(record.semanticFailureMessage, /persistent reasoning mode/);
  assert.equal(record.resolvedEffort, "persistent");
});

test("task records and renders model drift from a brief header", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "lane: codex | model: gpt-header | effort: xhigh\nImplement the change."], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, {
      CODEX_HOME: path.join(sandbox.root, "codex-home"),
      FAKE_CODEX_MODE: "rollout-completed",
      FAKE_CODEX_RESOLVED_MODEL: "gpt-resolved"
    })
  });
  assert.equal(result.status, 0, result.stderr);
  const warning = "warning: brief header names gpt-header but the job ran gpt-resolved; pass --model to select the model.";
  assert.equal(result.stdout.split(warning).length - 1, 1);
  const [record] = jobRecords(sandbox);
  assert.deepEqual(record.modelDrift, {
    headerModel: "gpt-header",
    headerEffort: "xhigh",
    resolvedModel: "gpt-resolved"
  });
  const rerendered = runCompanion(["result", record.id], { cwd: sandbox.workDir, env: envFor(sandbox) });
  assert.equal(rerendered.status, 0, rerendered.stderr);
  assert.equal(rerendered.stdout.split(warning).length - 1, 1);
});

test("task records model drift when Codex resolves a different model than the explicit request", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "--model", "gpt-5.6-terra", "Implement the change."], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, {
      CODEX_HOME: path.join(sandbox.root, "codex-home"),
      FAKE_CODEX_MODE: "rollout-completed",
      FAKE_CODEX_RESOLVED_MODEL: "gpt-reserve"
    })
  });
  assert.equal(result.status, 0, result.stderr);
  const warning = "warning: the request named gpt-5.6-terra but the job ran gpt-reserve; Codex substituted the model, which after a Luna Reserve handoff means the account's advanced model allowance is exhausted.";
  assert.equal(result.stdout.split(warning).length - 1, 1);
  const [record] = jobRecords(sandbox);
  assert.deepEqual(record.modelDrift, {
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-reserve"
  });
  const rerendered = runCompanion(["result", record.id], { cwd: sandbox.workDir, env: envFor(sandbox) });
  assert.equal(rerendered.status, 0, rerendered.stderr);
  assert.equal(rerendered.stdout.split(warning).length - 1, 1);
});

test("an explicit task model suppresses header model drift", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "--model", "gpt-explicit", "lane: codex | model: gpt-header | effort: xhigh\nImplement the change."], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, {
      CODEX_HOME: path.join(sandbox.root, "codex-home"),
      FAKE_CODEX_MODE: "rollout-completed",
      FAKE_CODEX_RESOLVED_MODEL: "gpt-explicit"
    })
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /warning: brief header names/);
  assert.equal(Object.hasOwn(jobRecords(sandbox)[0], "modelDrift"), false);
});

test("a matching task header model does not create model drift", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "lane: codex | model: gpt-resolved\nImplement the change."], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, {
      CODEX_HOME: path.join(sandbox.root, "codex-home"),
      FAKE_CODEX_MODE: "rollout-completed",
      FAKE_CODEX_RESOLVED_MODEL: "gpt-resolved"
    })
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /warning: brief header names/);
  assert.equal(Object.hasOwn(jobRecords(sandbox)[0], "modelDrift"), false);
});

test("a task without a header does not create model drift", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "Implement the change."], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, {
      CODEX_HOME: path.join(sandbox.root, "codex-home"),
      FAKE_CODEX_MODE: "rollout-completed",
      FAKE_CODEX_RESOLVED_MODEL: "gpt-resolved"
    })
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /warning: brief header names/);
  assert.equal(Object.hasOwn(jobRecords(sandbox)[0], "modelDrift"), false);
});

test("record-acceptance stores accepted and rejected semantic verdicts", (t) => {
  const sandbox = makeSandbox(t);
  const id = "a".repeat(32);
  seedTerminalJob(sandbox, { id, status: "done" });
  const accepted = runCompanion(["record-acceptance", "--job-id", id, "--acceptance", "accepted"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(accepted.stdout, `Recorded verdict for Codex job ${id}: accepted.\n`);
  let [record] = jobRecords(sandbox);
  assert.equal(record.semanticStatus, "accepted");

  const rejected = runCompanion(["record-acceptance", "--job-id", id, "--acceptance", "rejected", "--reason", "Verification did not pass.", "--failure-kind", "intent_override"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(rejected.status, 0, rejected.stderr);
  [record] = jobRecords(sandbox);
  assert.equal(record.semanticStatus, "rejected");
  assert.equal(record.semanticFailureKind, "intent_override");
  assert.equal(record.semanticFailureMessage, "Verification did not pass.");

  const oversized = runCompanion(["record-acceptance", "--job-id", id, "--acceptance", "rejected", "--reason", "Delivery had no delta.", "--failure-kind", "oversized"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(oversized.status, 0, oversized.stderr);
  [record] = jobRecords(sandbox);
  assert.equal(record.semanticFailureKind, "oversized");
});

test("record-acceptance requires a reason for rejected verdicts", (t) => {
  const sandbox = makeSandbox(t);
  const id = "1".repeat(32);
  seedTerminalJob(sandbox, { id, status: "done" });
  const result = runCompanion(["record-acceptance", "--job-id", id, "--acceptance", "rejected"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "A rejected acceptance requires --reason.\nstate: error\nfailure: input\n");
});

test("record-acceptance permits failure kinds only for rejected verdicts", (t) => {
  const sandbox = makeSandbox(t);
  const id = "2".repeat(32);
  seedTerminalJob(sandbox, { id, status: "done" });
  const result = runCompanion(["record-acceptance", "--job-id", id, "--acceptance", "accepted", "--failure-kind", "intent_override"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--failure-kind option is valid only with --acceptance rejected/);
  assert.match(result.stderr, /failure: input/);
});

test("record-acceptance rejects unknown semantic failure kinds", (t) => {
  const sandbox = makeSandbox(t);
  const id = "3".repeat(32);
  seedTerminalJob(sandbox, { id, status: "done" });
  const result = runCompanion(["record-acceptance", "--job-id", id, "--acceptance", "rejected", "--reason", "Verification did not pass.", "--failure-kind", "unknown"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /intent_override, scope_rewrite, wrong_approach, style_mismatch, or oversized/);
  assert.match(result.stderr, /failure: input/);
});

test("record-acceptance stamps default stats provenance", (t) => {
  const sandbox = makeSandbox(t);
  const id = "e".repeat(32);
  seedTerminalJob(sandbox, { id, status: "done" });
  const result = runCompanion(["record-acceptance", "--job-id", id, "--acceptance", "accepted"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 0, result.stderr);
  const [record] = jobRecords(sandbox);
  assert.equal(record.acceptanceSource, "stats");
  assert.match(record.acceptanceRecordedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test("record-acceptance stamps explicit provenance", (t) => {
  const sandbox = makeSandbox(t);
  const id = "f".repeat(32);
  seedTerminalJob(sandbox, { id, status: "done" });
  const result = runCompanion(["record-acceptance", "--job-id", id, "--acceptance", "accepted", "--source", "main-loop"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 0, result.stderr);
  const [record] = jobRecords(sandbox);
  assert.equal(record.acceptanceSource, "main-loop");
  assert.match(record.acceptanceRecordedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test("record-acceptance blocks accepted verdicts on failed transport by default", (t) => {
  const sandbox = makeSandbox(t);
  const id = "b".repeat(32);
  seedTerminalJob(sandbox, { id, status: "error", exitCode: 1, failureKind: "timeout" });
  const result = runCompanion(["record-acceptance", "--job-id", id, "--acceptance", "accepted"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--accept-failed-transport/);
  assert.equal(jobRecords(sandbox)[0].semanticStatus, "unverified");
});

test("record-acceptance permits explicit acceptance of failed transport", (t) => {
  const sandbox = makeSandbox(t);
  const id = "c".repeat(32);
  seedTerminalJob(sandbox, { id, status: "error" });
  const result = runCompanion(["record-acceptance", "--job-id", id, "--acceptance", "accepted", "--accept-failed-transport"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `Recorded verdict for Codex job ${id}: accepted.\n`);
  const [record] = jobRecords(sandbox);
  assert.equal(record.status, "error");
  assert.equal(record.semanticStatus, "accepted");
});

test("record-acceptance rejects unknown job ids", (t) => {
  const sandbox = makeSandbox(t);
  const id = "d".repeat(32);
  const result = runCompanion(["record-acceptance", "--job-id", id, "--acceptance", "accepted"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, new RegExp(`No job record found for ${id}`));
});

test("history lists canonical jobs across workspaces with local thread and delivery metadata", (t) => {
  const sandbox = makeSandbox(t);
  const sibling = path.join(sandbox.root, "sibling");
  fs.mkdirSync(sibling);
  const env = envFor(sandbox);
  assert.equal(runCompanion(["task", "first"], { cwd: sandbox.workDir, env }).status, 0);
  assert.equal(runCompanion(["task", "second"], { cwd: sibling, env }).status, 0);
  const history = runCompanion(["history", "--request-stdin"], { cwd: sandbox.workDir, env, input: "--json" });
  assert.equal(history.status, 0, history.stderr);
  const payload = JSON.parse(history.stdout);
  assert.equal(payload.source, "canonical");
  assert.equal(payload.sidebarVisibility, "not_guaranteed_for_exec_sessions");
  assert.equal(payload.jobs.length, 2);
  assert.ok(payload.jobs.every((record) => record.threadId === "thread-123"));
  assert.ok(payload.jobs.every((record) => record.delivery === "foreground"));
  assert.ok(payload.jobs.every((record) => record.semanticStatus === "unverified"));
});
