import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";

import { createJobRecord, jobFilePath, writeJobRecordFile } from "../../plugins/codex/scripts/lib/state.mjs";
import { envFor, runCompanion } from "./codex-companion-harness.mjs";
import { processInspectionAvailable } from "./companion-harness.mjs";
import { executionTimeoutGate } from "./execution-budget.mjs";
import { gitIsolation } from "./git-fixture.mjs";

const processInspectionTests = new Set([
  "task accepts an explicit cwd below a repository top level",
  "task preflight auto passes the Git bypass for consults and rejects writes outside Git",
  "task accepts an explicit repository top level from a subdirectory",
  "identity-replaced owners are terminalized without signaling the live replacement",
  "task stays foreground by default and persists the complete terminal record",
  "task records completed file changes",
  "task resolves an output schema, forwards it, and records parsed structured output",
  "task retains a non-JSON agent message and records the structured parsing error",
  "option shaped text after a task prompt cannot enable background or change execution settings",
  "single raw task arguments preserve prompt whitespace byte for byte",
  "structured raw transport preserves shell syntax without evaluating it",
  "a staged Fusion worktree request selects the Codex cwd and workspace root",
  "programmatic stdin ingress preserves opaque raw arguments without a staging file",
  "rescue transport write defaults remain overridable by raw arguments",
  "read-only task disables web search and omits workspace network config",
  "task proceeds with tested, alpha hotfix, and newer Codex CLI versions",
  "structured nonzero diagnostics persist typed auth, quota, and rate limit failures",
  "final response prose cannot promote or reject semantic acceptance",
  "job records retain request-seeded model and effort without runtime observations",
  "rollout observations replace request-seeded model and effort",
  "task fails closed when the rollout shows the persistent reasoning mode",
  "task records and renders model drift from a brief header",
  "task records model drift when Codex resolves a different model than the explicit request",
  "an explicit task model suppresses header model drift",
  "a matching task header model does not create model drift",
  "a task without a header does not create model drift",
  "task forwards --skip-git-repo-check to Codex",
  "trusted-directory failures store and render the skip-git remedy",
  "record-acceptance stores accepted and rejected semantic verdicts",
  "record-acceptance requires a reason for rejected verdicts",
  "record-acceptance permits failure kinds only for rejected verdicts",
  "record-acceptance rejects unknown semantic failure kinds",
  "record-acceptance stamps default stats provenance",
  "record-acceptance stamps explicit provenance",
  "record-acceptance blocks accepted verdicts on failed transport by default",
  "record-acceptance permits explicit acceptance of failed transport",
  "foreground timeout persists recovered partial delivery and incomplete cumulative usage",
  "timeout jobs without a thread do not advertise resumability",
  "policy failures with a live thread are resumable while unrelated failures are not",
  "history lists canonical jobs across workspaces with local thread and delivery metadata",
  "explicit background launch returns a durable receipt and result wait collects it",
  "managed background delivery remains pending until result collection",
  "tight history quotas retain a completed background review until result collects it",
  "result wait leaves a live background job running when its bounded wait expires",
  "workspace reservation makes simultaneous task launches single flight",
  "a single-flight bounce retains staged raw arguments for one retry",
  "main workspace and a sibling worktree admit concurrent tasks for the same repository",
  "resume-last uses the current Claude session without claiming an unverifiable usage delta",
  "resume-last inherits model, effort, and service tier from its thread",
  "resume applies explicit routing flags per field while inheriting the remaining fields",
  "fresh tasks do not inherit routing from prior threads",
  "completed tasks enforce configured history quotas without breaking resume-last",
  "resume-last never crosses Claude sessions when a session id is available",
  "resumed usage remains unavailable across workspaces while the thread lease stays reusable",
  "the same Codex thread cannot resume concurrently across workspaces",
  "plain native review uses target flags and focus switches to a read only task prompt",
  "adversarial review is a normal read only task with the explicit review contract",
  "cancel terminates the supervised process group and terminal state cannot be overwritten",
  "SIGHUP stays attached until the foreground Codex group is cancelled",
  "SIGQUIT stays attached until the foreground Codex group is cancelled",
  "a second interrupt cannot bypass foreground cleanup",
  "cancel retains a live PID when its ownership identity is unavailable",
  "an incomplete timeout cleanup retains process evidence for retry",
  "session-end cancels only jobs owned by the ending Claude session",
  "status repairs an ownerless running record as died"
]);

export function test(name, callback) {
  return nodeTest(name, (t) => {
    if (processInspectionTests.has(name) && !processInspectionAvailable()) {
      t.skip("process inspection unavailable in this environment");
      return;
    }
    return callback(t);
  });
}

export function childResult(child) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code, signal) => resolve({ code, signal, stderr, stdout }));
  });
}

export function createTransport(sandbox, raw, env = envFor(sandbox)) {
  const created = runCompanion(["transport-create"], { cwd: sandbox.workDir, env });
  assert.equal(created.status, 0, created.stderr);
  const transport = JSON.parse(created.stdout);
  assert.match(transport.token, /^[a-f0-9]{48}$/);
  assert.match(transport.file, /^[A-Za-z0-9_./:\\-]+$/);
  fs.writeFileSync(transport.file, raw, "utf8");
  return { ...transport, ownerFile: path.join(path.dirname(transport.file), "owner.json") };
}

export function runGit(sandbox, args, options = {}) {
  return execFileSync("git", args, {
    ...options,
    cwd: options.cwd ?? sandbox.workDir,
    env: { ...process.env, ...gitIsolation(sandbox.root), ...options.env }
  });
}

export function initializeGitRepository(sandbox, cwd = sandbox.workDir) {
  runGit(sandbox, ["init", "--quiet"], { cwd });
}

export function seedTerminalJob(sandbox, { id, status, ...fields }) {
  const record = createJobRecord({
    id,
    cwd: sandbox.workDir,
    finishedAt: "2026-01-01T00:00:00.000Z",
    request: { effort: "high", model: "gpt-test" },
    status,
    ...fields
  });
  writeJobRecordFile(jobFilePath(sandbox.dataDir, sandbox.workDir, id), record);
}

export function rolloutTimeoutEnv(sandbox) {
  const ready = path.join(sandbox.root, "rollout-ready");
  return envFor(sandbox, {
    CODEX_COMPANION_TIMEOUT_MS: "2000",
    FAKE_CODEX_MODE: "rollout-timeout",
    FAKE_CODEX_READY_FILE: ready,
    NODE_OPTIONS: executionTimeoutGate(sandbox.root, "executionTimedOut", ready)
  });
}
