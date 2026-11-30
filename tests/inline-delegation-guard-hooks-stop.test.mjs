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

test("hooks configuration wires PreToolUse read, write, Bash, dispatch, and TaskStop tools through the inline guard", () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugins", "fusion", "hooks", "hooks.json"), "utf8")).hooks;
  const preToolHandlers = hooks.PreToolUse.flatMap((group) => group.hooks.map((hook) => ({ matcher: group.matcher, command: hook.command }))).filter((hook) => hook.command?.includes("fusion-hook.mjs"));
  assert.deepStrictEqual(preToolHandlers, [
    {
      matcher: "^(Read|Grep|Glob|Edit|Write|NotebookEdit|MultiEdit|Bash)$",
      command: 'command -v node >/dev/null 2>&1 || exit 0; node "${CLAUDE_PLUGIN_ROOT}/scripts/fusion-hook.mjs"'
    },
    {
      matcher: "^(Agent|Task)$",
      command: 'command -v node >/dev/null 2>&1 || exit 0; node "${CLAUDE_PLUGIN_ROOT}/scripts/fusion-hook.mjs"'
    },
    {
      matcher: "^SendMessage$",
      command: 'command -v node >/dev/null 2>&1 || exit 0; node "${CLAUDE_PLUGIN_ROOT}/scripts/fusion-hook.mjs"'
    },
    {
      matcher: "^TaskStop$",
      command: 'command -v node >/dev/null 2>&1 || exit 0; node "${CLAUDE_PLUGIN_ROOT}/scripts/fusion-hook.mjs"'
    }
  ]);
  const postToolHandlers = hooks.PostToolUse.flatMap((group) => group.hooks.map((hook) => ({ matcher: group.matcher, command: hook.command }))).filter((hook) => hook.command?.includes("fusion-hook.mjs"));
  assert.deepStrictEqual(postToolHandlers, [
    {
      matcher: "^(Agent|Task|Bash|SendMessage)$",
      command: 'command -v node >/dev/null 2>&1 || exit 0; node "${CLAUDE_PLUGIN_ROOT}/scripts/fusion-hook.mjs"'
    },
    {
      matcher: "^(Edit|Write|NotebookEdit|MultiEdit)$",
      command: 'command -v node >/dev/null 2>&1 || exit 0; node "${CLAUDE_PLUGIN_ROOT}/scripts/fusion-hook.mjs"'
    }
  ]);
  const failedHandlers = hooks.PostToolUseFailure.flatMap((group) => group.hooks.map((hook) => ({ matcher: group.matcher, command: hook.command }))).filter((hook) => hook.command?.includes("fusion-hook.mjs"));
  assert.deepStrictEqual(failedHandlers, [{ matcher: "^(Edit|Write|NotebookEdit|MultiEdit|Bash)$", command: 'command -v node >/dev/null 2>&1 || exit 0; node "${CLAUDE_PLUGIN_ROOT}/scripts/fusion-hook.mjs"' }]);
});

test("all plugin node hooks fail open without node and compact runs the session context hook", () => {
  for (const plugin of ["codex", "grok", "cursor", "fusion"]) {
    const hooks = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugins", plugin, "hooks", "hooks.json"), "utf8")).hooks;
    for (const groups of Object.values(hooks)) for (const group of groups) for (const hook of group.hooks) {
      if (!hook.command.includes("node ") || hook.command.includes("session-start.mjs\" --compact")) continue;
      assert.ok(hook.command.startsWith("command -v node >/dev/null 2>&1 || exit 0; "), `${plugin}: ${hook.command}`);
      const result = spawnSync("/bin/sh", ["-c", hook.command], { env: { PATH: "/nonexistent", CLAUDE_PLUGIN_ROOT: "/nonexistent" }, encoding: "utf8" });
      assert.strictEqual(result.status, 0);
      assert.strictEqual(result.stdout, "");
      assert.strictEqual(result.stderr, "");
    }
    if (plugin === "fusion") {
      const compactCommand = hooks.SessionStart.find((group) => group.matcher === "compact").hooks[0].command;
      assert.strictEqual(compactCommand, `command -v node >/dev/null 2>&1 || { echo 'Fusion rules are in ~/.claude/rules/orchestration.md. Collect and settle any in-flight work. [fusion:9902]'; exit 0; }; node "\${CLAUDE_PLUGIN_ROOT}/scripts/session-start.mjs" --compact`);
      const fallback = spawnSync("/bin/sh", ["-c", compactCommand], { env: { PATH: "/nonexistent", CLAUDE_PLUGIN_ROOT: "/nonexistent" }, encoding: "utf8" });
      assert.strictEqual(fallback.status, 0);
      assert.strictEqual(fallback.stdout, "Fusion rules are in ~/.claude/rules/orchestration.md. Collect and settle any in-flight work. [fusion:9902]\n");
      assert.strictEqual(fallback.stderr, "");
    }
  }
});

test("unflushed calls use nearby measured context across blobs and retain the last reading per session", (t) => {
  const sandbox = makeSandbox(t);
  const input = readPayload(sandbox);
  const file = input.transcript_path;
  const append = (entry) => fs.appendFileSync(file, JSON.stringify(entry) + "\n");
  const price = (tool_use_id, session_id = input.session_id) => {
    const now = new Date(Date.UTC(2026, 10, 26, 0, 0, Number(tool_use_id) * 2)).toISOString();
    assert.strictEqual(run(sandbox, { ...input, session_id, tool_use_id }, { FUSION_TEST_NOW: now }).status, 0);
    const { turn, tokens, measured } = readAuditRecords(sandbox).at(-1);
    assert.strictEqual(turn, `t:${Date.parse(now)}`);
    return { tokens, measured };
  };
  append({ type: "user", message: { content: "start" } });
  assert.deepStrictEqual(price("1"), { tokens: 20_000, measured: false });
  append({ type: "assistant", message: { id: "msg_first", usage: { input_tokens: 300, cache_creation_input_tokens: 18_700 } } });
  assert.deepStrictEqual(price("2"), { tokens: 19_000, measured: true });
  append({ type: "assistant", message: { id: "msg_next", usage: { input_tokens: 500, cache_read_input_tokens: 21_000 } } });
  append({ type: "api-request-blob", payload: "x".repeat(700_000) });
  assert.deepStrictEqual(price("3"), { tokens: 21_500, measured: true });
  append({ type: "api-request-blob", payload: "x".repeat(4 * 1024 * 1024) });
  assert.deepStrictEqual(price("4"), { tokens: 21_500, measured: true });
  assert.deepStrictEqual(price("5", "fresh"), { tokens: 19_000, measured: true });
  fs.unlinkSync(file);
  assert.deepStrictEqual(price("6"), { tokens: 21_500, measured: true });
  assert.deepStrictEqual(price("7", "empty"), { tokens: 20_000, measured: false });
});


test("Stop bounds peak buffer memory while scanning a 64 MiB request blob", (t) => {
  const { sandbox, input, append, events } = stopReplaySession(t);
  append("before", 7000, []);
  fs.appendFileSync(input.transcript_path, '{"meta":{"type":"assistant"},"type":"api-request-blob","data":"');
  const chunk = Buffer.alloc(1024 * 1024, "x");
  for (let i = 0; i < 64; i++) fs.appendFileSync(input.transcript_path, chunk);
  fs.appendFileSync(input.transcript_path, '"}\n');
  append("after", 8000, []);
  const probe = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", `
    import fs from "node:fs";
    import { recordStoppedTurns } from "./plugins/fusion/scripts/lib/guard/turn.mjs";
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    global.gc();
    const baseline = process.memoryUsage().arrayBuffers;
    let peak = baseline;
    const observe = () => { peak = Math.max(peak, process.memoryUsage().arrayBuffers); };
    const read = fs.readSync;
    fs.readSync = (...args) => { observe(); return read(...args); };
    const decode = Buffer.prototype.toString;
    Buffer.prototype.toString = function (...args) { observe(); return decode.apply(this, args); };
    recordStoppedTurns(input, process.env);
    observe();
    console.log(peak - baseline);
  `], { cwd: repoRoot, env: envFor(sandbox), input: JSON.stringify(input), encoding: "utf8" });
  assert.strictEqual(probe.status, 0, probe.stderr);
  const peak = Number.parseInt(probe.stdout, 10);
  assert.ok(peak <= 512 * 1024, `peak buffer growth was ${peak} bytes`);
  assert.deepStrictEqual(events().map(({ turn, tokens }) => [turn, tokens]), [["before", 7000], ["after", 8000]]);
});

test("Stop respects legacy time and message watermarks across missing and invalid timestamps", async (t) => {
  const at = "2026-07-21T00:00:00Z";
  const key = `t:${Date.parse(at)}`;
  for (const saved of [
    { turn: { id: null, at, key, kind: "read", tokens: 100, measured: true } },
    { lastStopTurn: key, turn: { id: "msg_seen", at, key, kind: "read", tokens: 100, measured: true } },
    { lastStopTurn: "msg_seen" }
  ]) {
    const { sandbox, input, append, stop, state, events } = stopReplaySession(t);
    fs.mkdirSync(sandbox.stateDir);
    fs.writeFileSync(stateFileFor(sandbox, input.session_id), JSON.stringify(saved));
    append("msg_older", 10, [], "2026-07-21T00:00:09Z");
    append("msg_seen", 20, [], saved.turn?.id === null ? at : "2026-07-21T00:00:01Z");
    append("msg_new", 30, [], saved.turn?.id === null ? "2026-07-21T00:00:02Z" : at);
    append("msg_missing", 40, []);
    append("msg_invalid", 50, [], "invalid");
    append("msg_latest", 60, [], "2026-07-21T00:00:03Z");
    await stop();
    await stop();
    assert.deepStrictEqual(events().map(({ turn }) => turn), ["msg_new", "msg_latest"]);
    assert.strictEqual(state().lastStopTurn, "msg_latest");
  }
});

test("Stop consumes every priced key of a message with calls on either side of a flush", async (t) => {
  const { sandbox, input, append, stop, state, events, replay } = stopReplaySession(t);
  const pre = (id, at) => run(sandbox, { ...input, tool_use_id: id }, { FUSION_TEST_NOW: at });
  pre("early", "2026-07-21T00:00:00Z");
  const calls = ["early", "late"].map((id) => ({ type: "tool_use", name: "Read", id }));
  append("msg_parallel", 8000, calls);
  pre("late", "2026-07-21T00:00:02Z");
  const before = events();
  assert.deepStrictEqual(before.map(({ turn, measured }) => [turn, measured]), [
    [`t:${Date.parse("2026-07-21T00:00:00Z")}`, false], ["msg_parallel", true]
  ]);
  await stop();
  await stop();
  const stats = replay();
  assert.strictEqual(stats.totalTurns, 1);
  assert.strictEqual(stats.totalTokens, 8000);
  assert.strictEqual(stats.unmeasuredTurns, 0);
  assert.strictEqual(stats.unmeasuredTokens, 0);
  assert.deepStrictEqual(state().replayTools, []);
  assert.strictEqual(state().turn, null);
});

test("Stop matches missing and invalid hook tool IDs to the flushed call", async (t) => {
  for (const tool_use_id of [undefined, "bad id"]) {
    const { sandbox, input, append, stop, state, replay } = stopReplaySession(t);
    if (tool_use_id) append("msg_text", 4000, []);
    run(sandbox, { ...input, tool_use_id, transcript_path: tool_use_id ? input.transcript_path : undefined, tool_input: { ...input.tool_input, limit: 10 } });
    const call = { type: "tool_use", name: "Read", input: { limit: 10, ...input.tool_input } };
    append("msg_read", 8100, [{ ...call, id: "flushed" }]);
    append("msg_other", 8200, [{ ...call, id: "other", input: { file_path: "other" } }]);
    await stop();
    await stop();
    const stats = replay();
    assert.strictEqual(stats.totalTurns, tool_use_id ? 3 : 2);
    assert.strictEqual(stats.totalTokens, tool_use_id ? 20_300 : 16_300);
    assert.strictEqual(stats.unmeasuredTurns, 0);
    assert.deepStrictEqual(state().replayTools, []);
  }
});

test("Stop retries from the last successful audit append with the remaining replay keys", async (t) => {
  const { sandbox, input, append, stop, state, events } = stopReplaySession(t);
  for (const [id, day] of [["one", "21"], ["two", "22"]]) {
    run(sandbox, { ...input, tool_use_id: id }, { FUSION_TEST_NOW: `2026-07-${day}T00:00:00Z` });
  }
  const [, two] = events().map(({ turn }) => turn);
  append("msg_one", 100, [{ type: "tool_use", name: "Read", id: "one" }], "2026-07-23T00:00:00Z");
  append("msg_two", 200, [{ type: "tool_use", name: "Read", id: "two" }], "2026-07-24T00:00:00Z");
  const blocked = path.join(sandbox.auditDir, "events-2026-07-24.jsonl");
  fs.mkdirSync(blocked);
  await stop();
  fs.rmdirSync(blocked);
  assert.strictEqual(state().lastStopTurn, "msg_one");
  assert.deepStrictEqual(state().replayTools.map(({ key }) => key), [two]);
  await stop();
  await stop();
  assert.deepStrictEqual(events().filter(({ measured }) => measured).map(({ turn, tokens }) => [turn, tokens]), [["msg_one", 100], ["msg_two", 200]]);
  assert.strictEqual(state().lastStopTurn, "msg_two");
  assert.deepStrictEqual(state().replayTools, []);
});
