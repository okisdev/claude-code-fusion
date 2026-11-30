import assert from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  handleInlineDelegationHook,
  normalizeAuditEvent,
  readAuditEvents
} from "../plugins/fusion/scripts/inline-delegation-guard.mjs";
import { messageCode, messageTag, tagMessage } from "../plugins/fusion/scripts/lib/user-messages.mjs";
import { buildSessionReport } from "../plugins/fusion/scripts/lib/stats/reports.mjs";
import { normalizeState } from "../plugins/fusion/scripts/lib/guard/state.mjs";
import { resolveAuditDir, resolveStateDir } from "../plugins/fusion/scripts/lib/guard/config.mjs";
import { ENGINES } from "../plugins/fusion/scripts/lib/engines.mjs";
import { createWorkerRecord, readWorkerRecord, readWorkerSessionState, updateWorkerRecord } from "../plugins/fusion/scripts/lib/worker-state.mjs";
import { handleLifecycleHook } from "../plugins/fusion/scripts/worker-lifecycle.mjs";
import {
  NO_OP_HEARTBEAT_REASON,
  advisoryContext,
  assertMessageTagged,
  assertSingleReplay,
  auditFiles,
  bashPayload,
  createSettledWorker,
  dispatchPayload,
  envFor,
  makeSandbox,
  readAuditLines,
  readAuditRecords,
  readPayload,
  readState,
  repoRoot,
  reviewWaveWorkerEnv,
  run,
  runAsync,
  runAsyncRaw,
  runRaw,
  runStartedVerification,
  script,
  seedInFlightWorker,
  settlementPayload,
  stateFileFor,
  stopReplaySession,
  taskControlPayload,
  testSummary,
  verificationPayload,
  verificationWorker,
  workerStateEnv,
  writeDispatchTranscript,
  writePayload,
  writeRoutingFixture
} from "./lib/inline-delegation-guard-fixtures.mjs";

test("FUSION_DATA_DIR redirects guard state and audit while explicit paths take precedence", (t) => {
  const sandbox = makeSandbox(t);
  const env = { FUSION_DATA_DIR: ` ${sandbox.dataDir} ` };
  assert.strictEqual(resolveStateDir(env), path.join(sandbox.dataDir, "inline-guard"));
  assert.strictEqual(resolveAuditDir(env), path.join(sandbox.dataDir, "inline-guard-audit"));
  assert.deepStrictEqual(handleInlineDelegationHook(writePayload(sandbox), env), {});
  const stateFile = path.join(sandbox.dataDir, "inline-guard", "session-1.json");
  assert.strictEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")).writeCount, 1);
  const audit = readAuditEvents({ env });
  assert.strictEqual(audit.malformedCount, 0);
  assert.strictEqual(audit.events.filter((event) => event.event === "write").length, 1);
  const overrides = { ...env, FUSION_INLINE_GUARD_STATE: sandbox.stateDir, FUSION_INLINE_GUARD_AUDIT_DIR: sandbox.auditDir };
  assert.strictEqual(resolveStateDir(overrides), sandbox.stateDir);
  assert.strictEqual(resolveAuditDir(overrides), sandbox.auditDir);
});

test("guard state and audit retain their legacy paths without FUSION_DATA_DIR", () => {
  const legacy = path.join(os.homedir(), ".claude", "plugins", "data", "fusion-claude-code-fusion");
  for (const env of [{}, { FUSION_DATA_DIR: "  " }]) {
    assert.strictEqual(resolveStateDir(env), path.join(legacy, "inline-guard"));
    assert.strictEqual(resolveAuditDir(env), path.join(legacy, "inline-guard-audit"));
  }
});


test("legacy strict environment and persisted posture behave exactly like the default", (t) => {
  const outcomes = [];
  for (const source of ["default", "environment", "file", "both"]) {
    const sandbox = makeSandbox(t, 400_000);
    const extraEnv = source === "environment" || source === "both" ? { FUSION_POSTURE: "strict" } : {};
    const postureFile = path.join(sandbox.dataDir, "posture");
    if (source === "file" || source === "both") {
      fs.mkdirSync(sandbox.dataDir, { recursive: true });
      fs.writeFileSync(postureFile, "strict\n");
    }
    const outputs = [];
    for (let turn = 1; turn <= 20; turn += 1) {
      const payload = { ...writePayload(sandbox), tool_use_id: `legacy-write-${turn}` };
      const result = run(sandbox, payload, { ...extraEnv, FUSION_TEST_NOW: new Date(Date.parse("2026-07-21T00:00:00.000Z") + turn * 2000).toISOString() });
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.stdout, "");
      outputs.push(result.stdout);
    }
    const before = readState(sandbox, "session-1");
    assert.strictEqual(before.writesSinceDispatch, 20);
    assert.strictEqual(before.writeReplayTokens, 8_000_000);
    const verification = run(sandbox, verificationPayload(sandbox), { ...extraEnv, FUSION_TEST_NOW: "2026-07-21T00:01:00.000Z" });
    assert.strictEqual(verification.status, 0, verification.stderr);
    assert.strictEqual(verification.stdout, "");
    const after = readState(sandbox, "session-1");
    assert.strictEqual(after.writesSinceDispatch, 0);
    assert.strictEqual(after.writeReplayTokens, 0);
    const env = envFor(sandbox, { ...extraEnv, ...Object.fromEntries(Object.values(ENGINES).map((engine) => [engine.companionEnv, path.join(sandbox.root, `missing-${engine.id}.mjs`)])) });
    const prompt = JSON.stringify({ session_id: "session-1", cwd: sandbox.workDir });
    for (let index = 0; index < 2; index += 1) {
      const fleet = spawnSync(process.execPath, [path.join(repoRoot, "plugins/fusion/scripts/fleet-posture.mjs")], { env, input: prompt, encoding: "utf8" });
      assert.strictEqual(fleet.status, 0, fleet.stderr);
      assert.strictEqual(fleet.stdout, "");
      outputs.push(fleet.stdout);
    }
    const config = spawnSync(process.execPath, [path.join(repoRoot, "plugins/fusion/scripts/fusion-config.mjs"), "show", "--json"], { env, encoding: "utf8" });
    assert.strictEqual(config.status, 0, config.stderr);
    assert.strictEqual(Object.hasOwn(JSON.parse(config.stdout), "posture"), false);
    outcomes.push({ outputs, before, after, audit: readAuditRecords(sandbox), config: config.stdout.replaceAll(sandbox.root, "<root>") });
    if (source === "file" || source === "both") assert.strictEqual(fs.readFileSync(postureFile, "utf8"), "strict\n");
    else assert.strictEqual(fs.existsSync(postureFile), false);
  }
  for (const outcome of outcomes.slice(1)) assert.deepStrictEqual(outcome, outcomes[0]);
});

test("writes below the budget are allowed silently and accumulate", (t) => {
  const sandbox = makeSandbox(t, 400_000);
  for (let i = 0; i < 4; i += 1) {
    const result = run(sandbox, writePayload(sandbox));
    assert.strictEqual(result.status, 0);
    assert.strictEqual(result.stdout, "");
  }
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.writeCount, 4);
  assert.strictEqual(state.writeReplayTokens, 1_600_000);
});

test("five Edit calls in one turn price one context silently", (t) => {
  const sandbox = makeSandbox(t);
  for (let index = 0; index < 5; index += 1) {
    const payload = { ...writePayload(sandbox), tool_use_id: `edit-${index}` };
    assert.strictEqual(run(sandbox, payload, { FUSION_TEST_NOW: "2026-07-21T00:00:00.000Z" }).stdout, "");
  }
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.writeCount, 5);
  assert.strictEqual(state.writesSinceDispatch, 5);
  assert.strictEqual(state.writeReplayTokens, 20_000);
  assert.strictEqual(state.writeTurnKey, state.turn.key);
  assert.deepStrictEqual(state.pendingWrites.map((entry) => entry.turn), Array(5).fill(state.turn.key));
  assert.strictEqual(state.writeTurnTokens, 20_000);
  assert.strictEqual(state.writeTurnWrites, 5);
  assert.strictEqual(readAuditRecords(sandbox).filter((event) => event.event === "warn").length, 0);
});

for (const [contextTokens, turns] of [[800_000, 3], [80_000, 25], [2_000_000, 2]]) {
  test(`writes price ${contextTokens} tokens per turn without warnings or denials`, (t) => {
    const sandbox = makeSandbox(t);
    const formatted = contextTokens >= 1_000_000 ? `${(contextTokens / 1_000_000).toFixed(1)}M` : `${Math.round(contextTokens / 1000)}k`;
    for (let turn = 1; turn <= turns; turn += 1) {
      const payload = { ...writePayload(sandbox), tool_use_id: `write-${turn}` };
      fs.appendFileSync(payload.transcript_path, `${JSON.stringify({ type: "assistant", message: { id: `msg_${turn}`, usage: { input_tokens: 1000, cache_read_input_tokens: contextTokens - 2000, cache_creation_input_tokens: 1000 }, content: [{ type: "tool_use", id: payload.tool_use_id }] } })}\n`);
      const result = run(sandbox, payload);
      assert.strictEqual(result.status, 0, result.stderr);
      if (turn === 1 && contextTokens >= 600_000) {
        assert.strictEqual(advisoryContext(result, "fleet-posture.context-advisory"), tagMessage("fleet-posture.context-advisory", `This turn replayed ${formatted} tokens of context. Move reads, edits, and verification of separable work to a delegated lane, or compact the context.`));
      } else {
        assert.strictEqual(result.stdout, "");
      }
      assert.strictEqual(readState(sandbox, "session-1").writeReplayTokens, contextTokens * turn);
    }
    const state = readState(sandbox, "session-1");
    assert.strictEqual(state.writeCount, turns);
    assert.strictEqual(state.writeTurnKey, `msg_${turns}`);
    assert.deepStrictEqual(state.pendingWrites.map((entry) => entry.turn), Array.from({ length: turns }, (_, index) => `msg_${index + 1}`));
    assert.strictEqual(state.writeTurnTokens, contextTokens);
    assert.strictEqual(state.writeTurnWrites, 1);
    const records = readAuditRecords(sandbox);
    assert.strictEqual(records.filter((event) => event.event === "write").length, turns);
    assert.strictEqual(records.filter((event) => event.event === "deny" || (event.event === "warn" && event.reason !== "context-high-water-advisory")).length, 0);
    assert.strictEqual(records.filter((event) => event.reason === "context-high-water-advisory").length, contextTokens >= 600_000 ? 1 : 0);
  });
}

for (const [name, command] of [
  ["sed in place", "sed -i 's/old/new/' src/x"],
  ["cat heredoc", "cat > src/x <<'EOF'\nnew\nEOF"],
  ["python heredoc", "python3 - <<'PY'\nfrom pathlib import Path\nPath('src/x').write_text('new')\nPY"]
]) {
  test(`a ${name} Bash write counts and audits its path beyond the replay budget`, (t) => {
    const sandbox = makeSandbox(t, 400_000);
    const payload = { ...bashPayload(sandbox, { command }), tool_use_id: "bash-write" };
    const base = Date.parse("2026-07-21T00:00:00.000Z");
    assert.strictEqual(run(sandbox, payload, { FUSION_TEST_NOW: new Date(base).toISOString() }).stdout, "");
    let state = readState(sandbox, "session-1");
    assert.strictEqual(state.writeCount, 1);
    assert.strictEqual(state.writesSinceDispatch, 1);
    assert.strictEqual(state.writeReplayTokens, 400_000);
    assert.strictEqual(state.pendingWrites[0].turn, state.turn.key);
    assert.strictEqual(state.writeTurnTokens, 400_000);
    const [write] = readAuditRecords(sandbox).filter((event) => event.event === "write");
    assert.strictEqual(write.tool, "Bash");
    assert.strictEqual(write.path, "src/x");
    for (let index = 1; index <= 4; index += 1) run(sandbox, writePayload(sandbox, { filePath: path.join(sandbox.workDir, "src/x") }), { FUSION_TEST_NOW: new Date(base + index * 1600).toISOString() });
    const allowed = run(sandbox, { ...payload, tool_use_id: "next-bash-write" }, { FUSION_TEST_NOW: new Date(base + 8000).toISOString() });
    assert.strictEqual(allowed.stdout, "");
    state = readState(sandbox, "session-1");
    assert.strictEqual(state.writeCount, 6);
    assert.strictEqual(state.writeReplayTokens, 2_400_000);
    const auditWrite = readAuditRecords(sandbox).at(-1);
    assert.strictEqual(auditWrite.tool, "Bash");
    assert.strictEqual(auditWrite.path, "src/x");
    assert.strictEqual(auditWrite.budget, 2_000_000);
    assert.strictEqual(auditWrite.replayTokens, 2_400_000);
  });
}

test("a Bash redirect outside the workspace does not consume the write window", (t) => {
  const sandbox = makeSandbox(t);
  const result = run(sandbox, bashPayload(sandbox, { command: "cat > /tmp/fusion-output <<'EOF'\nnew\nEOF" }));
  assert.strictEqual(result.stdout, "");
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.writeCount, 0);
  assert.strictEqual(state.writeReplayTokens, 0);
  assert.strictEqual(state.writeTurnKey, null);
  assertSingleReplay(sandbox, "Bash", "other");
});

test("failed Bash write callbacks preserve their write count and replay tokens", (t) => {
  for (const response of [null, { is_error: true }, { isError: true }, { interrupted: true }, { exitCode: 1 }, { exit_code: 2 }, { code: -1 }, { returnCode: 3 }]) {
    const sandbox = makeSandbox(t);
    const payload = { ...bashPayload(sandbox, { command: "cat > src/x <<'EOF'\nnew\nEOF" }), tool_use_id: "failed-bash" };
    const env = { FUSION_INLINE_REPLAY_BUDGET_TOKENS: "20000" };
    assert.strictEqual(run(sandbox, payload, env).stdout, "");
    assert.strictEqual(readState(sandbox, "session-1").writeReplayTokens, 20_000);
    const result = run(sandbox, { ...payload, hook_event_name: response ? "PostToolUse" : "PostToolUseFailure", tool_response: response }, env);
    assert.strictEqual(result.stdout, "");
    const state = readState(sandbox, "session-1");
    assert.strictEqual(state.writeCount, 1);
    assert.strictEqual(state.writesSinceDispatch, 1);
    assert.strictEqual(state.writeReplayTokens, 20_000);
    assert.strictEqual(state.writeTurnTokens, 20_000);
    assert.strictEqual(state.writeTurnWrites, 1);
    assert.deepStrictEqual(state.pendingWrites, []);
  }
});

test("Bash and Edit writes in the same turn keep their charge when both report failure", (t) => {
  const sandbox = makeSandbox(t);
  const env = { FUSION_TEST_NOW: "2026-07-21T00:00:00.000Z" };
  const edit = { ...writePayload(sandbox), tool_use_id: "edit-first" };
  const bash = { ...bashPayload(sandbox, { command: "printf changed > src/a.ts; false" }), tool_use_id: "bash-second" };
  assert.strictEqual(run(sandbox, edit, env).stdout, "");
  assert.strictEqual(run(sandbox, bash, env).stdout, "");
  const admitted = readState(sandbox, "session-1");
  assert.deepStrictEqual(admitted.pendingWrites.map((entry) => entry.turn), [admitted.turn.key, admitted.turn.key]);
  run(sandbox, { ...bash, hook_event_name: "PostToolUseFailure" }, env);
  assert.strictEqual(readState(sandbox, "session-1").writeCount, 2);
  assert.strictEqual(readState(sandbox, "session-1").writeReplayTokens, 20_000);
  run(sandbox, { ...edit, hook_event_name: "PostToolUseFailure" }, env);
  assert.strictEqual(readState(sandbox, "session-1").writeReplayTokens, 20_000);
  assert.strictEqual(readState(sandbox, "session-1").writeTurnWrites, 1);
});

test("a successful Bash write consumes the window once", (t) => {
  const sandbox = makeSandbox(t);
  const payload = { ...bashPayload(sandbox, { command: "printf new > src/x" }), tool_use_id: "bash-success" };
  run(sandbox, payload);
  assert.strictEqual(run(sandbox, payload).stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").writeCount, 1);
  run(sandbox, { ...payload, hook_event_name: "PostToolUse", tool_response: { exitCode: 0 } });
  const confirmed = readState(sandbox, "session-1");
  assert.strictEqual(confirmed.writeReplayTokens, 20_000);
  assert.deepStrictEqual(confirmed.pendingWrites, []);
  run(sandbox, { ...payload, hook_event_name: "PostToolUseFailure" });
  assert.strictEqual(readState(sandbox, "session-1").writeCount, 1);
  assert.strictEqual(readState(sandbox, "session-1").writeReplayTokens, 20_000);
});

test("confirming B then failing A in one write turn keeps the turn charged", (t) => {
  const sandbox = makeSandbox(t);
  const env = { FUSION_TEST_NOW: "2026-07-21T00:00:00.000Z" };
  const a = { ...writePayload(sandbox), tool_use_id: "write-a" };
  const b = { ...writePayload(sandbox), tool_use_id: "write-b" };
  run(sandbox, a, env);
  run(sandbox, b, env);
  run(sandbox, { ...b, hook_event_name: "PostToolUse" }, env);
  run(sandbox, { ...a, hook_event_name: "PostToolUseFailure" }, env);
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.writeReplayTokens, 20_000);
  assert.strictEqual(state.writeTurnTokens, 20_000);
  assert.strictEqual(state.writeTurnWrites, 1);
  assert.strictEqual(state.writeCount, 1);
  assert.deepStrictEqual(state.pendingWrites, []);
});

test("failing A then retrying B in the same turn charges the turn again", (t) => {
  const sandbox = makeSandbox(t);
  const env = { FUSION_TEST_NOW: "2026-07-21T00:00:00.000Z" };
  const a = { ...writePayload(sandbox), tool_use_id: "write-a" };
  const b = { ...writePayload(sandbox), tool_use_id: "write-b" };
  run(sandbox, a, env);
  run(sandbox, { ...a, hook_event_name: "PostToolUseFailure" }, env);
  const failed = readState(sandbox, "session-1");
  assert.strictEqual(failed.writeReplayTokens, 0);
  assert.strictEqual(failed.writeTurnKey, null);
  assert.strictEqual(failed.writeTurnTokens, 0);
  assert.strictEqual(failed.writeTurnWrites, 0);
  run(sandbox, b, env);
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.writeReplayTokens, 20_000);
  assert.strictEqual(state.writeTurnKey, state.turn.key);
  assert.strictEqual(state.writeTurnTokens, 20_000);
  assert.strictEqual(state.writeTurnWrites, 1);
  assert.strictEqual(state.pendingWrites[0].turn, state.turn.key);
  assert.strictEqual(Object.hasOwn(state.pendingWrites[0], "tokens"), false);
});

test("failing every write in the current turn refunds its charge once", (t) => {
  for (const order of [["a", "b"], ["b", "a"]]) {
    const sandbox = makeSandbox(t);
    const env = { FUSION_TEST_NOW: "2026-07-21T00:00:00.000Z" };
    const writes = Object.fromEntries(order.map((id) => [id, { ...writePayload(sandbox), tool_use_id: id }]));
    run(sandbox, writes.a, env);
    run(sandbox, writes.b, env);
    run(sandbox, { ...writes[order[0]], hook_event_name: "PostToolUseFailure" }, env);
    assert.strictEqual(readState(sandbox, "session-1").writeReplayTokens, 20_000);
    run(sandbox, { ...writes[order[1]], hook_event_name: "PostToolUseFailure" }, env);
    const state = readState(sandbox, "session-1");
    assert.strictEqual(state.writeReplayTokens, 0);
    assert.strictEqual(state.writeTurnKey, null);
    assert.strictEqual(state.writeTurnTokens, 0);
    assert.strictEqual(state.writeTurnWrites, 0);
  }
});

test("failure of an older write turn does not refund replay tokens", (t) => {
  const sandbox = makeSandbox(t);
  const a = { ...writePayload(sandbox), tool_use_id: "write-a" };
  const b = { ...writePayload(sandbox), tool_use_id: "write-b" };
  writeDispatchTranscript(sandbox, [{ messageId: "msg_a", payloads: [a] }, { messageId: "msg_b", payloads: [b] }]);
  run(sandbox, a);
  run(sandbox, b);
  run(sandbox, { ...a, hook_event_name: "PostToolUseFailure" });
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.writeReplayTokens, 40_000);
  assert.strictEqual(state.writeTurnKey, "msg_b");
  assert.strictEqual(state.writeTurnTokens, 20_000);
  assert.strictEqual(state.writeTurnWrites, 1);
});

test("passing verification clears turn accounting before subsequent writes", (t) => {
  const sandbox = makeSandbox(t);
  const env = { FUSION_INLINE_REPLAY_BUDGET_TOKENS: "20000" };
  const first = { ...writePayload(sandbox), tool_use_id: "a" };
  assert.strictEqual(run(sandbox, first, env).stdout, "");
  run(sandbox, verificationPayload(sandbox), env);
  const reset = readState(sandbox, "session-1");
  assert.strictEqual(reset.writeTurnKey, null);
  assert.strictEqual(reset.writeTurnTokens, 0);
  assert.strictEqual(reset.writeTurnWrites, 0);
  assert.strictEqual(run(sandbox, { ...writePayload(sandbox), tool_use_id: "b" }, env).stdout, "");
  assert.strictEqual(readAuditRecords(sandbox).filter((event) => event.event === "warn").length, 0);
});

test("a late failure before verification cannot refund a new window in the same turn", (t) => {
  const sandbox = makeSandbox(t);
  const a = { ...writePayload(sandbox), tool_use_id: "a" };
  const b = { ...writePayload(sandbox), tool_use_id: "b" };
  writeDispatchTranscript(sandbox, [{ messageId: "msg_ab", payloads: [a, b] }]);
  run(sandbox, a);
  run(sandbox, verificationPayload(sandbox));
  run(sandbox, b);
  run(sandbox, { ...a, hook_event_name: "PostToolUseFailure" });
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.writeReplayTokens, 20_000);
  assert.strictEqual(state.writeTurnTokens, 20_000);
  assert.strictEqual(state.writeTurnWrites, 1);
  assert.strictEqual(state.writeTurnKey, "msg_ab");
});

test("a write waits for a held state lock and charges its current turn", async (t) => {
  const sandbox = makeSandbox(t);
  const a = { ...writePayload(sandbox), tool_use_id: "a" };
  const b = { ...writePayload(sandbox), tool_use_id: "b" };
  writeDispatchTranscript(sandbox, [{ messageId: "msg_a", payloads: [a] }, { messageId: "msg_b", payloads: [b] }]);
  run(sandbox, a);
  const lock = `${stateFileFor(sandbox, "session-1")}.lock`;
  const marker = path.join(sandbox.root, "contended");
  const preload = path.join(sandbox.root, "contention.mjs");
  fs.writeFileSync(preload, `import fs from 'node:fs'; const open = fs.openSync; let attempts = 0; fs.openSync = function (...args) { try { return open.apply(this, args); } catch (error) { if (args[0] === ${JSON.stringify(lock)} && error.code === 'EEXIST' && ++attempts === 2) fs.writeFileSync(${JSON.stringify(marker)}, ''); throw error; } };`);
  fs.writeFileSync(lock, String(process.pid));
  const pending = runAsyncRaw(sandbox, b, { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href}`.trim() });
  try {
    const deadline = performance.now() + 3000;
    while (!fs.existsSync(marker) && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(fs.existsSync(marker));
  } finally {
    fs.rmSync(lock, { force: true });
  }
  const result = await pending;
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, "");
  const state = readState(sandbox, "session-1");
  assert.strictEqual(state.turn.key, "msg_b");
  assert.strictEqual(state.writeTurnKey, "msg_b");
  assert.strictEqual(state.writeReplayTokens, 40_000);
});

test("late Bash failures do not subtract replay tokens from a window opened by verification or dispatch", (t) => {
  for (const reset of [verificationPayload, dispatchPayload]) {
    const sandbox = makeSandbox(t);
    const payload = { ...bashPayload(sandbox, { command: "printf new > src/x" }), tool_use_id: "old-bash" };
    run(sandbox, payload);
    assert.strictEqual(readState(sandbox, "session-1").writeReplayTokens, 20_000);
    run(sandbox, reset(sandbox));
    assert.strictEqual(readState(sandbox, "session-1").writeReplayTokens, 0);
    assert.strictEqual(readState(sandbox, "session-1").writeTurnKey, null);
    run(sandbox, writePayload(sandbox));
    assert.strictEqual(readState(sandbox, "session-1").writeReplayTokens, 20_000);
    run(sandbox, { ...payload, hook_event_name: "PostToolUseFailure" });
    assert.strictEqual(readState(sandbox, "session-1").writeReplayTokens, 20_000);
  }
});

test("allows a main loop write at count 200", (t) => {
  const sandbox = makeSandbox(t);
  assert.strictEqual(run(sandbox, writePayload(sandbox)).stdout, "");
  const file = stateFileFor(sandbox, "session-1");
  const state = readState(sandbox, "session-1");
  state.writeCount = 200;
  state.writesSinceDispatch = 200;
  fs.writeFileSync(file, JSON.stringify(state), "utf8");

  const result = run(sandbox, writePayload(sandbox, { toolName: "Write", filePath: path.join(sandbox.workDir, "write-201.txt"), toolInput: { content: "x" } }));
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout, "");
  assert.strictEqual(readState(sandbox, "session-1").writesSinceDispatch, 201);
  const records = readAuditRecords(sandbox);
  assert.strictEqual(records.filter((record) => record.event === "deny").length, 0);
  assert.strictEqual(records.filter((record) => record.event === "write").length, 2);
});

