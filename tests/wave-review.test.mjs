import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createDispatch } from "../plugins/fusion/scripts/lib/lifecycle/dispatch.mjs";
import { updateLifecycleWorkerRecord } from "../plugins/fusion/scripts/lib/lifecycle/records.mjs";
import { claimPendingWaveReview, claimSettlementWaveReview } from "../plugins/fusion/scripts/lib/lifecycle/wave-review.mjs";
import { createWorkerRecord, readWorkerSessionState } from "../plugins/fusion/scripts/lib/worker-state.mjs";

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fusion-wave-review-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "repo");
  const transcript = path.join(root, "parent.jsonl");
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(transcript, "", "utf8");
  return { root, cwd, transcript };
}

function envFor(box) {
  return {
    ...process.env,
    TMPDIR: box.root,
    HOME: box.root,
    FUSION_WORKER_STATE_DIR: path.join(box.root, "workers"),
    FUSION_DATA_DIR: path.join(box.root, "fusion-data"),
    FUSION_MODEL_ROUTING: path.join(box.root, "missing-routing.json")
  };
}

function terminalImplementation(box, env, taskId, { createdAt, finishedAt, transportStatus = "done", acceptance = "unverified" }) {
  createWorkerRecord({
    taskId,
    sessionId: "session-1",
    agentType: "fusion:claude-worker",
    workspaceRoot: box.cwd,
    packageType: "implementation",
    createdAt
  }, env);
  return updateLifecycleWorkerRecord(taskId, env, (record) => ({
    ...record,
    transportStatus,
    acceptance,
    finishedAt,
    collectedAt: finishedAt
  }));
}

function timestamp(base, secondsOffset) {
  return new Date(base + secondsOffset * 1000).toISOString();
}

function peerDispatch(box, env, prompt, toolUseId) {
  return createDispatch({
    session_id: "session-1",
    tool_use_id: toolUseId,
    transcript_path: box.transcript,
    cwd: box.cwd,
    tool_input: { subagent_type: "grok:grok-rescue", prompt }
  }, "grok:grok-rescue", false, env);
}

test("a failed-only implementation wave gives no review suggestion and does not arm the throttle", (t) => {
  const box = sandbox(t);
  const env = envFor(box);
  const base = Date.now();
  const failed = terminalImplementation(box, env, `fusion-${"1".repeat(24)}`, {
    createdAt: timestamp(base, -30),
    finishedAt: timestamp(base, -20),
    transportStatus: "failed"
  });

  assert.equal(readWorkerSessionState("session-1", env).waveReview?.pending, undefined);
  assert.equal(claimPendingWaveReview({ hook_event_name: "Stop", session_id: "session-1" }, env), null);
  assert.equal(claimSettlementWaveReview(env, "session-1", timestamp(base, -19), [failed]), null);

  terminalImplementation(box, env, `fusion-${"2".repeat(24)}`, {
    createdAt: timestamp(base, -5),
    finishedAt: timestamp(base, 0)
  });
  assert.equal(readWorkerSessionState("session-1", env).waveReview?.pending, true);
  assert.match(claimPendingWaveReview({ hook_event_name: "Stop", session_id: "session-1" }, env), /^Wave settled\. Dispatch one cross family read only review/);
});

test("a wave with one done and one failed implementation earns a review suggestion", (t) => {
  const box = sandbox(t);
  const env = envFor(box);
  const base = Date.now();
  terminalImplementation(box, env, `fusion-${"3".repeat(24)}`, {
    createdAt: timestamp(base, -30),
    finishedAt: timestamp(base, -15),
    transportStatus: "failed"
  });
  terminalImplementation(box, env, `fusion-${"4".repeat(24)}`, {
    createdAt: timestamp(base, -20),
    finishedAt: timestamp(base, -5)
  });

  assert.equal(readWorkerSessionState("session-1", env).waveReview?.pending, true);
  assert.match(claimPendingWaveReview({ hook_event_name: "Stop", session_id: "session-1" }, env), /^Wave settled\. Dispatch one cross family read only review/);
});

test("a rejected done implementation does not earn a review suggestion", (t) => {
  const box = sandbox(t);
  const env = envFor(box);
  const base = Date.now();
  const rejected = terminalImplementation(box, env, `fusion-${"5".repeat(24)}`, {
    createdAt: timestamp(base, -20),
    finishedAt: timestamp(base, -10),
    acceptance: "rejected"
  });

  assert.equal(readWorkerSessionState("session-1", env).waveReview?.pending, undefined);
  assert.equal(claimSettlementWaveReview(env, "session-1", timestamp(base, 0), [rejected]), null);
});

test("a read-only burst brief is a consult package", (t) => {
  const box = sandbox(t);
  const env = envFor(box);
  for (const [index, readonly] of [[1, "read only"], [2, "read-only"]]) {
    const prompt = `--effort low --cwd "${box.cwd}" -- grok-role: burst | effort low | ${readonly} | acceptance: exact marker line`;
    const record = peerDispatch(box, env, prompt, `read-only-burst-${index}`);
    assert.equal(record.packageType, "consult");
    assert.equal(record.mode, "consult");
  }
});

test("a write burst brief remains an implementation package", (t) => {
  const box = sandbox(t);
  const env = envFor(box);
  const record = peerDispatch(box, env, `--write -- grok-role: burst | effort low | acceptance: exact marker line`, "write-burst");

  assert.equal(record.packageType, "implementation");
  assert.equal(record.mode, "write");
});
