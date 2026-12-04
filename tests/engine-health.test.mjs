import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { engineHealth } from "../plugins/fusion/scripts/lib/engine-health.mjs";
import { engineInfraDenial } from "../plugins/fusion/scripts/lib/lifecycle/dispatch.mjs";
import { envFor, sandbox } from "./lib/fusion-worker-lifecycle-fixtures.mjs";

test("mode failures must repeat within 30 minutes even when health reads a longer history", () => {
  const now = Date.now();
  const outcomes = [31, 1].map((minutes) => ({
    mode: "write", status: "error", failureKind: "timeout", finishedAt: new Date(now - minutes * 60_000).toISOString()
  }));
  const records = { engines: new Map([["codex", outcomes]]), workers: [], lookbackMs: 12 * 60 * 60_000 };
  const health = () => engineHealth("codex", "write", null, { records, now });
  assert.equal(health().healthy, true);
  outcomes.push({ ...outcomes[1], finishedAt: new Date(now).toISOString() });
  assert.equal(health().reason, "timeout");
});

function codexSession(t) {
  const box = sandbox(t);
  const env = envFor(box);
  const now = Date.now();
  const sessionId = "session-1";
  const jobs = path.join(env.FUSION_CODEX_STATE, "workspace", "jobs");
  fs.mkdirSync(jobs, { recursive: true });
  const workers = path.join(box.state, "jobs");
  fs.mkdirSync(workers, { recursive: true });
  const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  function job(id, minutesAgo, fields = {}) {
    const record = { id, mode: "write", status: "error", failureKind: "timeout", claudeSessionId: sessionId, cwd: box.cwd, finishedAt: at(minutesAgo), ...fields };
    const file = path.join(jobs, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify(record));
    return file;
  }
  function wrapper(taskId, minutesAgo, fields = {}) {
    const record = { taskId, sessionId, agentType: "codex:codex-rescue", workspaceRoot: box.cwd, mode: "write", transportStatus: "failed", finishedAt: at(minutesAgo), ...fields };
    fs.writeFileSync(path.join(workers, `${taskId}.json`), JSON.stringify(record));
  }
  const health = (time = now) => engineHealth("codex", "write", null, { env, now: time, sessionId });
  const denial = (time = now) => engineInfraDenial(sessionId, "codex:codex-rescue", "", env, time, "--write -- bounded");
  return { env, now, sessionId, at, job, wrapper, health, denial };
}

test("Codex dispatch requires two distinct write timeouts in the session window since the last write success", (t) => {
  const { env, now, sessionId, job, wrapper } = codexSession(t);
  function check(healthy) {
    const health = engineHealth("codex", "write", null, { env, now, sessionId });
    assert.equal(health.healthy, healthy);
    const denial = engineInfraDenial(sessionId, "codex:codex-rescue", "", env, now, "--write -- bounded");
    if (healthy) {
      assert.equal(denial, null);
    } else {
      assert.equal(health.scope, "mode");
      assert.equal(health.reason, "timeout");
      assert.match(denial, /Codex failed with failure: timeout/);
    }
  }

  const firstId = "a".repeat(32);
  job(firstId, 6, { id: undefined });
  wrapper("wrapper", 5, { peerJobId: firstId, peerFailureKind: "timeout" });
  job("expired", 36);
  job("different-session", 5, { claudeSessionId: "other" });
  job("different-mode", 5, { mode: "consult" });
  check(true);
  job("local-error", 4, { failureKind: "input" });
  job("second", 3);
  check(false);
  assert.equal(engineHealth("codex", "consult", null, { env, now, sessionId }).healthy, true);
  job("success", 2, { status: "done", failureKind: null });
  job("third", 1);
  check(true);
  job("fourth", 0);
  check(false);
});

test("dispatch reopens exactly 30 minutes after the second failure even with a short breaker lookback", (t) => {
  const { env, at, job, now, health, denial } = codexSession(t);
  env.FUSION_BREAKER_LOOKBACK_HOURS = "0.1";
  const first = job("first", 58);
  fs.utimesSync(first, new Date(at(58)), new Date(at(58)));
  job("second", 29);
  const until = now + 60_000;
  assert.equal(health().until, until);
  assert.match(denial(until - 1), /reopens after 1 minutes/);
  assert.equal(health(until).healthy, true);
  assert.equal(denial(until), null);
});

test("a failed wind-down and its origin count as one failed package", (t) => {
  const { job, health } = codexSession(t);
  job("origin", 8);
  job("wind-down", 6, { windDownOf: "origin" });
  assert.equal(health().healthy, true);
  job("separate", 4);
  const failure = health().failures[0];
  assert.equal(failure.failureKind, "timeout");
  assert.equal(failure.kindCount, 2);
  assert.equal(failure.terminalCount, 2);
});

test("a wrapper wall timeout and its unlinked job timeout count once", (t) => {
  const { at, job, wrapper, health } = codexSession(t);
  wrapper("wrapper", 6, { createdAt: at(12), failureKind: "timeout", limitKind: "wall" });
  job("overlapping", 4, { createdAt: at(10) });
  assert.equal(health().healthy, true);
  job("separate", 2, { createdAt: at(3) });
  const failure = health().failures[0];
  assert.equal(failure.failureKind, "timeout");
  assert.equal(failure.terminalCount, 2);
});

test("an unlinked wrapper timeout counts alongside an independent job", (t) => {
  const { at, job, wrapper, health } = codexSession(t);
  job("earlier", 10, { createdAt: at(12) });
  wrapper("wrapper", 4, { createdAt: at(8), failureKind: "timeout", limitKind: "wall" });
  assert.equal(health().reason, "timeout");
});

test("a delivered wrapper with a missing failed peer contributes its reported failure kind", (t) => {
  const { wrapper, job, health } = codexSession(t);
  job("first", 8);
  wrapper("wrapper", 4, { transportStatus: "done", peerJobId: "missing", peerFailureKind: "timeout" });
  assert.equal(health().reason, "timeout");
  wrapper("success", 2, { transportStatus: "done" });
  assert.equal(health().healthy, true);
});
