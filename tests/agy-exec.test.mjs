import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { agyQuotaResetsAt, agyResultNotice, buildAgyChildEnv, classifyAgyFailure, compareAgyVersion, OPERATING_LIMITS_NOTE, probeAgyVersion, redactCredentialValue, resolveAgyBin, runAgy, TESTED_AGY_INTERVAL, toolsForMode } from "../plugins/agy/scripts/lib/agy-exec.mjs";
import { manualTimer } from "./lib/manual-timer.mjs";

const bin = path.resolve("tests/fake-agy");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-exec-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return root;
}

async function fakeRun(t, scenario, { env: extraEnv, ...options } = {}, timers) {
  const root = fixture(t);
  const logFile = path.join(root, "run.log");
  const env = { ...process.env, FAKE_AGY_SCENARIO: scenario, FAKE_AGY_LOG: logFile, ...extraEnv };
  const result = await runAgy({ bin, cwd: root, env, geminiDir: root, brief: "private brief\n", timeoutMs: 2000, exitGraceMs: 75, killGraceMs: 75, mode: "consult", ...options }, timers);
  return { result, log: JSON.parse(fs.readFileSync(logFile, "utf8")), root };
}

function selections({ stage }) {
  return stage === "model" ? [{ configId: "model", value: "gemini-4-neon" }] : [{ configId: "thought_level", value: "xhigh" }];
}

async function waitFor(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(predicate(), "Condition did not become true");
}

function processGone(pid) {
  try {
    process.kill(pid, 0);
    return process.platform === "linux" && fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[2] === "Z";
  } catch (error) {
    if (error.code === "ESRCH" || error.code === "ENOENT") return true;
    throw error;
  }
}

test("binary resolution parses the bare version and resolves PATH", (t) => {
  const root = fixture(t);
  fs.symlinkSync(bin, path.join(root, "agy"));
  const env = { ...process.env, PATH: `${root}${path.delimiter}${process.env.PATH}` };
  assert.equal(resolveAgyBin({}), "agy");
  assert.equal(resolveAgyBin({ AGY_BIN: ` ${bin} ` }), bin);
  assert.deepEqual(probeAgyVersion(resolveAgyBin(env), env), { version: "1.5.12", buildPath: fs.realpathSync(bin) });
  assert.throws(() => probeAgyVersion("/missing/agy"), (error) => error.failureKind === "missing_cli");
  for (const version of ["agy 1.5.12", "unknown", "1.5", "1.5.12 extra"]) {
    fs.writeFileSync(path.join(root, ".fake-agy-version.json"), JSON.stringify({ version }));
    assert.throws(() => probeAgyVersion(bin, { ...process.env, HOME: root }), (error) => error.failureKind === "setup");
  }
  assert.deepEqual(TESTED_AGY_INTERVAL, { floor: "1.5", ceiling: "1.6" });
  for (const [version, expected] of [["1.4.99", -1], ["1.5.0", 0], ["1.5.12", 1]]) assert.equal(compareAgyVersion(version, "1.5"), expected);
  assert.equal(compareAgyVersion("1.6.0", "1.6"), 0);
});

test("version probe promptly reports a missing shebang interpreter", (t) => {
  const root = fixture(t);
  const fake = path.join(root, "agy");
  fs.writeFileSync(fake, `#!${path.join(root, "missing-interpreter")}\n`, { mode: 0o755 });
  const started = performance.now();
  assert.throws(() => probeAgyVersion(fake), { code: "ENOENT", failureKind: "missing_cli" });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 5_000, `Version probe took ${elapsed}ms`);
});

test("version probe drops parent API credentials and preserves allowed environment", (t) => {
  const root = fixture(t);
  const logFile = path.join(root, "probe.json");
  fs.writeFileSync(path.join(root, ".fake-agy-version.json"), JSON.stringify({ logFile }));
  const env = { ...process.env, HOME: root, GEMINI_API_KEY: "parent-secret" };
  assert.equal(probeAgyVersion(bin, env).version, "1.5.12");
  assert.deepEqual(JSON.parse(fs.readFileSync(logFile, "utf8")), { home: root, path: env.PATH });
  assert.equal(env.GEMINI_API_KEY, "parent-secret");
});

test("tools follow the contract for consult, review, and write", () => {
  const read = ["read_file", "search_web", "run_command", "update_steps"];
  const write = [...read, "edit_file", "write_file"];
  assert.deepEqual(toolsForMode("consult"), read);
  assert.deepEqual(toolsForMode("review"), read);
  assert.deepEqual(toolsForMode("write"), write);
  toolsForMode("consult").push("webfetch");
  assert.deepEqual(toolsForMode("consult"), read);
  assert.throws(() => toolsForMode("unknown"), /Invalid Antigravity mode/);
});

test("success records exact usage, agent version, isolated flags, and handshake", async (t) => {
  const { result, log, root } = await fakeRun(t, "success");
  assert.equal(classifyAgyFailure(result), null);
  assert.equal(result.sessionId, "a0123456-789a-4bcd-8ef0-123456789abc");
  assert.equal(result.agentVersion, "1.5.12");
  assert.equal(result.resultText, "fake result");
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(result.usage, { totalTokens: 11914, inputTokens: 11875, outputTokens: 39, cachedReadTokens: 11552, thoughtTokens: 12, cachedWriteTokens: 0 });
  assert.deepEqual(result.appliedOptions, { mode: "default", model: "gemini-4-neon", thought_level: "high" });
  assert.equal(result.toolCalls, 2);
  assert.equal(log.cwd, fs.realpathSync(root));
  assert.equal(log.stdinEnded, true);
  assert.deepEqual(log.argv, ["acp", "--disable-telemetry", "--include-default-customizations=false", "--sandbox", "--gemini-dir", root, "--app-data-dir", "agy"]);
  assert.deepEqual(log.messages.map((message) => message.method), ["initialize", "session/new", "session/set_mode", "session/set_config_option", "session/set_config_option", "session/prompt"]);
  assert.deepEqual(log.messages[0].params, { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
  assert.deepEqual(log.messages[1].params, { cwd: root, mcpServers: [] });
  assert.deepEqual(log.messages[2].params, { sessionId: result.sessionId, modeId: "default" });
  assert.equal(log.messages.at(-1).params.prompt[0].text, `${OPERATING_LIMITS_NOTE}\n\nprivate brief\n`);
});

test("usage preserves absent and additional keys", async (t) => {
  const absent = await fakeRun(t, "no_cache_usage");
  assert.equal(Object.hasOwn(absent.result.usage, "cachedReadTokens"), false);
  assert.equal((await fakeRun(t, "extra_usage")).result.usage.vendorTokens, 7);
});

test("usage includes separately reported cache tokens in inputTokens", async (t) => {
  const { result } = await fakeRun(t, "separate_cache_usage");
  assert.deepEqual(result.usage, { totalTokens: 199159, inputTokens: 153100, outputTokens: 46059, cachedReadTokens: 108911, cachedWriteTokens: 0, thoughtTokens: 41861 });
});

test("the browser blocker leads the child PATH", async (t) => {
  const { log, root } = await fakeRun(t, "success");
  assert.equal(log.firstPathEntry, path.join(root, "bin"));
});

test("resume excludes replay text, checks allowed replay tools, and retains the session model", async (t) => {
  const { result, log } = await fakeRun(t, "success", { resumeSessionId: "b0123456-789a-4bcd-8ef0-123456789abc", env: { FAKE_AGY_CURRENT_MODEL: "gemini-4-argon" } });
  assert.equal(classifyAgyFailure(result), null);
  assert.equal(result.resultText, "fake result");
  assert.equal(result.appliedOptions.model, "gemini-4-argon");
  assert.equal(result.toolCalls, 3);
  assert.equal(log.messages[1].method, "session/load");
});

test("resume enforces tool policy before prompting throughout session load", async (t) => {
  for (const scenario of ["replay_forbidden_tool", "replay_forbidden_update", "replay_bypass", "replay_forbidden_after_load"]) {
    const { result, log } = await fakeRun(t, scenario, { resumeSessionId: "b0123456-789a-4bcd-8ef0-123456789abc" });
    assert.equal(classifyAgyFailure(result), "policy", scenario);
    assert.equal(result.timedOut, false, scenario);
    assert.equal(log.messages.some((message) => message.method === "session/prompt"), false, scenario);
    assert.equal(result.resultText, "", scenario);
  }
});

test("selection errors preserve input or setup and abort before prompting", async (t) => {
  for (const stage of ["model", "effort"]) {
    for (const failureKind of ["input", "setup"]) {
      const { result, log } = await fakeRun(t, "success", { resolveSelection: (selection) => {
        if (selection.stage !== stage) return selections(selection);
        throw Object.assign(new Error("Selection unavailable"), { failureKind });
      } });
      assert.deepEqual(result.selectionError, { failureKind, message: "Selection unavailable" });
      assert.equal(classifyAgyFailure(result), failureKind);
      assert.equal(log.messages.some((message) => message.method === "session/prompt"), false);
      assert.equal(log.stdinEnded, true);
      assert.equal(result.timedOut, false);
    }
  }
});

test("each configured value must be acknowledged before proceeding", async (t) => {
  for (const configId of ["mode", "model", "thought_level"]) {
    const { result, log } = await fakeRun(t, "success", { env: { FAKE_AGY_MISMATCH_CONFIG: configId }, resolveSelection: ({ stage }) => {
      if (stage === "model" && configId === "model") return [{ configId: "model", value: "gemini-4-argon" }];
      return selections({ stage });
    } });
    assert.equal(classifyAgyFailure(result), "setup", configId);
    assert.match(result.setupError, /did not apply/);
    if (configId !== "mode") assert.equal(Object.hasOwn(result.appliedOptions, configId), false);
    assert.equal(log.messages.at(-1).params.configId, configId === "mode" ? "model" : configId);
    assert.equal(log.stdinEnded, true);
  }
});

test("invalid set values retain the RPC error and fail setup without prompting", async (t) => {
  const { result, log } = await fakeRun(t, "success", { resolveSelection: () => [{ configId: "model", value: "x" }] });
  assert.equal(classifyAgyFailure(result), "setup");
  assert.deepEqual(result.rpcError, { method: "session/set_config_option", code: -32602, message: "Invalid params", data: "Invalid value 'x' for config option 'model'" });
  assert.equal(result.setupError, "Invalid value 'x' for config option 'model'");
  assert.deepEqual(result.appliedOptions, { mode: "default" });
  assert.equal(log.messages.at(-1).params.configId, "model");
  const mode = await fakeRun(t, "success", { mode: "write", env: { FAKE_AGY_REJECT_CONFIG: "mode" } });
  assert.equal(classifyAgyFailure(mode.result), "setup");
  assert.equal(mode.log.messages.some((message) => message.method === "session/prompt"), false);
});

test("the operating limits note precedes the brief and names the allowlist in every mode", async (t) => {
  for (const mode of ["consult", "review", "write"]) {
    const { log } = await fakeRun(t, "success", { mode });
    assert.equal(log.messages.at(-1).params.prompt[0].text, `${OPERATING_LIMITS_NOTE}\n\nprivate brief\n`, mode);
  }
  for (const program of ["ls", "pwd", "cat", "head", "tail", "wc", "stat", "grep", "rg", "find", "git"]) {
    assert.ok(OPERATING_LIMITS_NOTE.includes(program), program);
  }
});

function refuseBin(t, refusals) {
  const root = fixture(t);
  const bin = path.join(root, "agy");
  fs.writeFileSync(bin, `#!/usr/bin/env node
import readline from "node:readline";
const refusals = ${JSON.stringify(refusals)};
const session = "a0123456-789a-4bcd-8ef0-123456789abc";
const emit = (event) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...event }) + "\\n");
let promptId;
let index = 0;
const request = () => emit({ id: index, method: "session/request_permission", params: { sessionId: session, toolCall: refusals[index], options: [{ optionId: "deny", kind: "reject_once" }] } });
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const message = JSON.parse(line);
  if (!message.method) {
    index += 1;
    if (index < refusals.length) request();
    else emit({ id: promptId, result: { stopReason: "end_turn", usage: {} } });
    return;
  }
  if (message.method === "initialize") return emit({ id: message.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity", version: "1.5.12" } } });
  if (message.method === "session/new") return emit({ id: message.id, result: { sessionId: session, configOptions: [] } });
  if (message.method === "session/set_mode") return emit({ id: message.id, result: {} });
  if (message.method === "session/prompt") {
    promptId = message.id;
    if (index === refusals.length) return emit({ id: promptId, result: { stopReason: "end_turn", usage: {} } });
    return request();
  }
  emit({ id: message.id, error: { code: -32601, message: "Method not found" } });
});
input.on("close", () => process.exit(0));
`, { mode: 0o755 });
  return { root, bin };
}

test("refused permission requests record tool and truncated command, capped at five", async (t) => {
  const long = `rm ${"xx ".repeat(80)}`;
  const { root, bin: fake } = refuseBin(t, [
    { name: "run_command", rawInput: { CommandLine: long } },
    { name: "read_file", rawInput: {} },
    { name: "edit_file" },
    { name: "run_command", rawInput: { CommandLine: "touch f0" } },
    { name: "run_command", rawInput: { CommandLine: "touch f1" } },
    { name: "run_command", rawInput: { CommandLine: "touch f2" } },
    { name: "run_command", rawInput: { CommandLine: "touch f3" } }
  ]);
  const result = await runAgy({ bin: fake, cwd: root, env: process.env, geminiDir: root, brief: "b", timeoutMs: 5000, exitGraceMs: 75, killGraceMs: 75, mode: "consult", resolveSelection: async () => [] });
  assert.equal(result.permissionsAllowed, 0);
  assert.equal(result.permissionsRejected, 7);
  assert.equal(result.refusedPermissions.length, 5);
  assert.deepEqual(result.refusedPermissions[0], { tool: "run_command", command: long.slice(0, 200), reason: "program rm is not allowed" });
  assert.deepEqual(result.refusedPermissions[1], { tool: "read_file", command: null, reason: "path outside readable area" });
  assert.deepEqual(result.refusedPermissions[2], { tool: "edit_file", command: null, reason: "tool edit_file is not allowed" });
  assert.deepEqual(result.refusedPermissions[4], { tool: "run_command", command: "touch f1", reason: "program touch is not allowed" });
  assert.equal(classifyAgyFailure(result), "permission");
});

test("refused permission commands record credential shaped values redacted", async (t) => {
  const secret = "s3cr3t-token-value";
  for (const [command, expected] of [
    [`curl --token ${secret} https://example.invalid`, "curl --token [redacted] https://example.invalid"],
    [`curl --token=${secret} https://example.invalid`, "curl --token=[redacted] https://example.invalid"],
    [`env TOKEN=${secret} curl https://example.invalid`, "env TOKEN=[redacted] curl https://example.invalid"],
    [`curl -H 'Authorization: Bearer ${secret}'`, "curl -H 'Authorization: Bearer [redacted]'"],
    [`curl -H 'Authorization: Bearer ${secret}' --api-key ${secret}`, "curl -H 'Authorization: Bearer [redacted]' --api-key [redacted]"],
    [`echo ${"a1b2c3d4".repeat(4)}`, "echo [redacted]"],
    [`echo ${"deadbee1".repeat(3)} suffix`, "echo [redacted] suffix"],
    [`echo /Users/me/GitHub/macie2/${"a1b2c3d4".repeat(5)}/status.txt`, "echo /Users/me/GitHub/macie2/[redacted]/status.txt"]
  ]) {
    const { result } = await fakeRun(t, "permission_write", { env: { FAKE_AGY_COMMAND: command } });
    assert.equal(result.refusedPermissions[0].command, expected, command);
    assert.equal(typeof result.refusedPermissions[0].reason, "string", command);
    assert.ok(!JSON.stringify(result.refusedPermissions).includes(secret), command);
  }
});

test("redactCredentialValue masks every credential form and stays idempotent", () => {
  for (const [input, expected] of [
    ["--token abc", "--token [redacted]"],
    ["--token=abc", "--token=[redacted]"],
    ["--token 'a b c'", "--token [redacted]"],
    ["TOKEN=abc", "TOKEN=[redacted]"],
    ["token: abc", "token: [redacted]"],
    ["--api-key abc", "--api-key [redacted]"],
    ["X-Api-Key: abc", "X-Api-Key: [redacted]"],
    ["--secret xyz", "--secret [redacted]"],
    ["password=hunter2", "password=[redacted]"],
    ["--auth xyz", "--auth [redacted]"],
    ["Authorization: Bearer abc", "Authorization: Bearer [redacted]"],
    ["Bearer abc", "Bearer [redacted]"],
    ["--bearer abc", "--bearer [redacted]"],
    [`run ${"a1b2c3d4".repeat(4)}`, "run [redacted]"],
    [`run ${"0123456789abcdef01234567"}`, "run [redacted]"],
    [`run ghp_${"a1b2c3d4e5f6".repeat(3)}`, "run [redacted]"],
    [`run ${"a1b2c3d4".repeat(5)}`, "run [redacted]"],
    [`run ${"deadbeef".repeat(3)}`, `run ${"deadbeef".repeat(3)}`],
    [`run ${"12345678".repeat(3)}`, `run ${"12345678".repeat(3)}`],
    ["git -C /Users/me/GitHub/macie status --short", "git -C /Users/me/GitHub/macie status --short"],
    ["git -C /Users/me/GitHub/macie2/src status --short", "git -C /Users/me/GitHub/macie2/src status --short"],
    ["git -C /Users/me/GitHub/redesign-paper-s-apple-apps-with-the-upd status --short", "git -C /Users/me/GitHub/redesign-paper-s-apple-apps-with-the-upd status --short"],
    ["run shorttoken123 here", "run shorttoken123 here"]
  ]) {
    assert.equal(redactCredentialValue(input), expected, input);
    assert.equal(redactCredentialValue(expected), expected, input);
  }
});

test("permission selection uses kind, counts decisions, and cancels without reject", async (t) => {
  for (const [scenario, allowed, optionId, refused] of [
    ["permission", true, "approval", []],
    ["permission_write", false, "denial", [{ tool: "run_command", command: "touch outside", reason: "program touch is not allowed" }]],
    ["permission_read", false, "denial", [{ tool: "read_file", command: "git status --short", reason: "path outside readable area" }]],
    ["permission_edit", false, "denial", [{ tool: "edit_file", command: "git status --short", reason: "tool edit_file is not allowed" }]],
    ["permission_no_allow", false, "denial", [{ tool: "run_command", command: "git status --short", reason: "no allow option was offered" }]],
    ["permission_no_reject", false, null, [{ tool: "run_command", command: "touch x", reason: "program touch is not allowed" }]]
  ]) {
    const { result, log } = await fakeRun(t, scenario, { env: scenario === "permission_no_reject" ? { FAKE_AGY_COMMAND: "touch x" } : {} });
    assert.equal(classifyAgyFailure(result), null, scenario);
    assert.equal(result.permissionsAllowed, allowed ? 1 : 0, scenario);
    assert.equal(result.permissionsRejected, allowed ? 0 : 1, scenario);
    assert.deepEqual(result.refusedPermissions, refused, scenario);
    assert.deepEqual(log.messages.at(-1), { jsonrpc: "2.0", id: 0, result: { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } } }, scenario);
    assert.equal(result.resultText, allowed ? "before permission allowed" : "before permission");
  }
});

test("read_file outside the workspace is allowed unless the resolved path is sensitive", async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agy-read-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const home = path.join(outside, "home");
  fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
  fs.mkdirSync(path.join(home, ".cargo", "registry"), { recursive: true });
  fs.writeFileSync(path.join(home, ".ssh", "id_ed25519"), "secret");
  fs.writeFileSync(path.join(home, ".netrc"), "secret");
  fs.writeFileSync(path.join(home, ".cargo", "registry", "lib.rs"), "source");
  fs.writeFileSync(path.join(outside, "review.diff"), "diff");
  fs.symlinkSync(path.join(home, ".ssh", "id_ed25519"), path.join(outside, "linked.diff"));
  const vault = path.join(outside, "vault");
  fs.mkdirSync(vault);
  fs.writeFileSync(path.join(vault, "credentials"), "secret");
  fs.symlinkSync(vault, path.join(home, ".aws"));
  fs.writeFileSync(path.join(outside, "netrc-target"), "secret");
  fs.rmSync(path.join(home, ".netrc"));
  fs.symlinkSync(path.join(outside, "netrc-target"), path.join(home, ".netrc"));
  for (const [label, target, allowed] of [
    ["scratchpad file", path.join(outside, "review.diff"), true],
    ["dependency source", path.join(home, ".cargo", "registry", "lib.rs"), true],
    ["sensitive directory", path.join(home, ".ssh", "id_ed25519"), false],
    ["sensitive file", path.join(home, ".netrc"), false],
    ["symlink into a sensitive directory", path.join(outside, "linked.diff"), false],
    ["target of a symlinked sensitive directory", path.join(vault, "credentials"), false],
    ["target of a symlinked sensitive file", path.join(outside, "netrc-target"), false],
    ["missing file", path.join(outside, "missing.diff"), true],
    ["relative path", "review.diff", false]
  ]) {
    const { result, log } = await fakeRun(t, "permission_read", { realHome: home, env: { FAKE_AGY_READ_PATH: target } });
    assert.equal(result.permissionsAllowed, allowed ? 1 : 0, label);
    assert.equal(result.permissionsRejected, allowed ? 0 : 1, label);
    assert.deepEqual(log.messages.at(-1).result, { outcome: { outcome: "selected", optionId: allowed ? "approval" : "denial" } }, label);
  }
});

test("refused read_file requests record the redacted path and reason", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-read-refusal-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const target = path.join(home, ".ssh", "missing-key");
  const { result } = await fakeRun(t, "permission_read", { realHome: home, env: { FAKE_AGY_READ_PATH: target } });
  assert.deepEqual(result.refusedPermissions, [{ tool: "read_file", command: null, path: target, reason: "path outside readable area" }]);
});

test("other agent requests receive method-not-found errors", async (t) => {
  const { result, log } = await fakeRun(t, "unknown_request");
  assert.equal(classifyAgyFailure(result), null);
  assert.deepEqual(log.messages.at(-1), { jsonrpc: "2.0", id: "client-request", error: { code: -32601, message: "Method not found" } });
});

test("an empty refused turn continues once in the same session", async (t) => {
  const secret = "s3cr3t-token-value";
  const { result, log } = await fakeRun(t, "permission_continue", { env: { FAKE_AGY_COMMAND: `file --token ${secret} README.md` } });
  const prompts = log.messages.filter((message) => message.method === "session/prompt");
  assert.deepEqual(prompts.map(({ params }) => params.sessionId), [result.sessionId, result.sessionId]);
  assert.deepEqual(log.messages.filter((message) => ["session/new", "session/load"].includes(message.method)).map(({ method }) => method), ["session/new"]);
  const followUp = prompts[1].params.prompt[0].text;
  assert.match(followUp, /file --token \[redacted\] README\.md \(program file is not allowed\)/);
  assert.match(followUp, /read_file and allowed commands/);
  assert.ok(!followUp.includes(secret));
  assert.equal(result.resultText, "fake result");
  assert.equal(classifyAgyFailure(result), null);
  assert.equal(result.permissionsRejected, 1);
  assert.deepEqual(result.usage, { totalTokens: 211073, inputTokens: 164975, outputTokens: 46098, cachedReadTokens: 120463, cachedWriteTokens: 0, thoughtTokens: 41873 });
  assert.equal(result.usageIsIncomplete, false);
});

test("permission refusals without result text after the continuation fail even after a successful end_turn", async (t) => {
  const { result, log } = await fakeRun(t, "permission_whitespace");
  assert.equal(result.exitCode, 0);
  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.permissionsRejected, 1);
  assert.equal(result.resultText.trim(), "");
  assert.equal(classifyAgyFailure(result), "permission");
  assert.equal(log.messages.filter(({ method }) => method === "session/prompt").length, 2);
});

test("a first turn that ends on a refusal before any progress is continued once", async (t) => {
  const { result, log } = await fakeRun(t, "permission_empty");
  assert.equal(result.resultText.trim(), "");
  assert.equal(result.refusedCommandContinuationCount, 1);
  assert.equal(classifyAgyFailure(result), "permission");
  assert.equal(log.messages.filter(({ method }) => method === "session/prompt").length, 2);
});

test("an empty turn without a refusal does not trigger a continuation", async (t) => {
  const { result, log } = await fakeRun(t, "empty_turn");
  assert.equal(result.resultText, "");
  assert.equal(result.permissionsRejected, 0);
  assert.equal(log.messages.filter(({ method }) => method === "session/prompt").length, 1);
});

test("refusal continuations stop after three attempts and sum usage across every turn", async (t) => {
  const { result, log } = await fakeRun(t, "permission_continue_repeat");
  assert.equal(log.messages.filter(({ method }) => method === "session/prompt").length, 4);
  assert.equal(result.refusedCommandContinuation, true);
  assert.equal(result.refusedCommandContinuationCount, 3);
  assert.equal(result.permissionsAllowed, 4);
  assert.equal(result.permissionsRejected, 4);
  assert.equal(classifyAgyFailure(result), "permission");
  assert.equal(result.usage.totalTokens, 47656);
  assert.equal(result.usage.inputTokens, 47500);
  assert.equal(result.usage.outputTokens, 156);
  assert.equal(result.usageIsIncomplete, false);
});

test("a continuation without fresh progress is not continued again", async (t) => {
  const { result, log } = await fakeRun(t, "permission_continue_stall");
  assert.equal(log.messages.filter(({ method }) => method === "session/prompt").length, 2);
  assert.equal(result.refusedCommandContinuationCount, 1);
  assert.equal(result.toolCalls, 2);
  assert.equal(result.permissionsRejected, 2);
  assert.equal(classifyAgyFailure(result), "permission");
});

test("a completed auto-approved tool counts as continuation progress", async (t) => {
  const { result, log } = await fakeRun(t, "permission_continue_auto_progress");
  assert.equal(log.messages.filter(({ method }) => method === "session/prompt").length, 3);
  assert.equal(result.refusedCommandContinuationCount, 2);
  assert.equal(result.permissionsRejected, 2);
  assert.equal(result.resultText, "fake result");
  assert.equal(classifyAgyFailure(result), null);
});

test("approved git directory and glob forms use the active workspace", async (t) => {
  for (const command of ["git -C . show ed1f54c", "git -C . diff c943403..HEAD", "git ls-files *MessageGroupedParts*"]) {
    const { result, log } = await fakeRun(t, "permission", { env: { FAKE_AGY_COMMAND: command } });
    assert.equal(result.permissionsAllowed, 1, command);
    assert.equal(result.permissionsRejected, 0, command);
    assert.equal(log.messages.at(-1).result.outcome.optionId, "approval", command);
  }
});

test("permission requests approve bounded find and git status in the job workspace", async (t) => {
  const cwd = fixture(t);
  fs.mkdirSync(path.join(cwd, "apps/web/.legacy/app"), { recursive: true });
  for (const command of ["find apps/web/.legacy/app -maxdepth 4 -type f", `git -C '${cwd}' status --short`]) {
    const { result } = await fakeRun(t, "permission", { cwd, env: { FAKE_AGY_COMMAND: command } });
    assert.equal(classifyAgyFailure(result), null, command);
    assert.equal(result.permissionsAllowed, 1, command);
    assert.equal(result.permissionsRejected, 0, command);
    assert.equal(result.stopReason, "end_turn", command);
  }
});

test("forbidden tools terminate before initialization, during updates, and after the result", async (t) => {
  for (const scenario of ["forbidden_before_init", "forbidden_tool", "forbidden_update", "forbidden_after_result"]) {
    let pid;
    const { result } = await fakeRun(t, scenario, { onSpawn: (child) => { pid = child.pid; } });
    assert.ok(result.policyViolation, scenario);
    assert.equal(classifyAgyFailure(result), "policy", scenario);
    assert.equal(result.timedOut, false, scenario);
    assert.throws(() => process.kill(-pid, 0), (error) => error.code === "ESRCH");
  }
});

test("search_web tool calls remain allowed in consult mode", async (t) => {
  const { result } = await fakeRun(t, "web_search");
  assert.equal(result.policyViolation, null);
  assert.equal(classifyAgyFailure(result), null);
});

test("update_steps lets the turn finish in every mode", async (t) => {
  for (const mode of ["consult", "review", "write"]) {
    const { result } = await fakeRun(t, "update_steps", { mode });
    assert.equal(classifyAgyFailure(result), null, mode);
    assert.equal(result.toolCalls, 3, mode);
    assert.equal(result.resultText, "fake result", mode);
    assert.equal(result.stopReason, "end_turn", mode);
  }
});

test("file writes are refused in consult and review and accepted with accept-edits mode", async (t) => {
  for (const mode of ["consult", "review", "write"]) {
    const { result, log } = await fakeRun(t, "write_tool", { mode });
    assert.equal(classifyAgyFailure(result), mode === "write" ? null : "policy", mode);
    assert.equal(log.messages[2].params.modeId, mode === "write" ? "accept-edits" : "default");
  }
});

for (const [scenario, kind] of [
  ["auth_required", "auth"], ["quota", "quota"], ["capacity", "rate_limited"], ["unavailable", "rate_limited"], ["http503", "rate_limited"],
  ["rate_limit", "rate_limited"], ["network", "network"], ["language_server", "setup"], ["refusal", "refused"],
  ["rpc_error", "error"], ["initialize_error", "error"], ["bad_protocol_version", "setup"],
  ["garbage", "protocol"], ["non_object", "protocol"], ["unknown_id", "protocol"], ["missing_session", "protocol"],
  ["no_result", "protocol"], ["no_result_nonzero", "protocol"], ["malformed_response", "protocol"],
  ["malformed_error", "protocol"], ["missing_stop_reason", "protocol"], ["missing_tool", "protocol"], ["oversized_line", "protocol"],
  ["unexpected_signal", "process"]
]) {
  test(`${scenario} classifies as ${kind}`, async (t) => {
    const { result, log } = await fakeRun(t, scenario);
    assert.equal(classifyAgyFailure(result), kind);
    assert.equal(result.timedOut, false);
    if (scenario === "bad_protocol_version") {
      assert.ok(result.setupError);
      assert.deepEqual(log.messages.map((message) => message.method), ["initialize"]);
    }
    if (scenario === "rpc_error") assert.deepEqual(result.rpcError, { method: "session/prompt", code: -32000, message: "Internal server error" });
    if (scenario === "initialize_error") assert.equal(result.rpcError.method, "initialize");
    if (kind === "protocol") assert.ok(result.protocolError);
    if (scenario === "missing_tool") assert.match(result.protocolError, /^Tool call missing tool name or id \(tool_call update, status none, fields sessionUpdate,toolCallId\)$/);
  });
}

test("timeout sends session/cancel before closing stdin and reaps the group", async (t) => {
  let pid;
  const { result, log } = await fakeRun(t, "hang", { timeoutMs: 5000, onSpawn: (child) => { pid = child.pid; } });
  assert.equal(result.timedOut, true);
  assert.equal(classifyAgyFailure(result), "timeout");
  assert.deepEqual(log.messages.at(-1), { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "a0123456-789a-4bcd-8ef0-123456789abc" } });
  assert.equal(log.stdinEnded, true);
  const reapDeadline = Date.now() + 20000;
  while (Date.now() < reapDeadline && (() => { try { process.kill(-pid, 0); return true; } catch { return false; } })()) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.throws(() => process.kill(-pid, 0), (error) => error.code === "ESRCH");
});

test("timeout before a session exists sends no cancellation notification", async (t) => {
  const { result, log } = await fakeRun(t, "slow_init", { timeoutMs: 500 });
  assert.equal(classifyAgyFailure(result), "timeout");
  assert.equal(result.sessionId, null);
  assert.deepEqual(log.messages.map((message) => message.method), ["initialize"]);
});

test("abort cancels an active prompt and exposes the spawned child to the owner", async (t) => {
  const root = fixture(t);
  const promptFile = path.join(root, "prompt");
  const controller = new AbortController();
  let child;
  let launches = 0;
  const running = fakeRun(t, "hang", { env: { FAKE_AGY_PROMPT_FILE: promptFile }, signal: controller.signal,
    launchProcess: (launch) => { launches += 1; return launch(); }, onSpawn: (spawned) => { child = spawned; } });
  t.after(() => controller.abort());
  await waitFor(() => fs.existsSync(promptFile));
  controller.abort();
  const { result, log } = await running;
  assert.equal(launches, 1);
  assert.equal(child.spawnargs[1], "acp");
  assert.equal(result.cancelled, true);
  assert.equal(result.timedOut, false);
  assert.equal(classifyAgyFailure(result), "cancelled");
  assert.equal(log.messages.at(-1).method, "session/cancel");
  assert.throws(() => process.kill(-child.pid, 0), (error) => error.code === "ESRCH");
});

test("an already aborted signal settles without starting the protocol", async () => {
  const controller = new AbortController();
  controller.abort();
  let pid;
  const result = await runAgy({ bin, geminiDir: process.cwd(), cwd: process.cwd(), env: process.env, mode: "consult", signal: controller.signal, killGraceMs: 75, onSpawn: (child) => { pid = child.pid; } });
  assert.equal(classifyAgyFailure(result), "cancelled");
  assert.equal(result.sessionId, null);
  assert.throws(() => process.kill(-pid, 0), (error) => error.code === "ESRCH");
});

test("cancellation while resolving selection cannot send a later prompt", async (t) => {
  const controller = new AbortController();
  const { result, log } = await fakeRun(t, "success", { signal: controller.signal, resolveSelection: async () => {
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    return [{ configId: "model", value: "gemini-4-neon" }];
  } });
  assert.equal(classifyAgyFailure(result), "cancelled");
  assert.equal(log.messages.at(-1).method, "session/cancel");
  assert.equal(log.messages.some((message) => message.method === "session/prompt"), false);
});

test("late close escalates to SIGKILL while retaining a successful prompt result", async (t) => {
  let pid;
  const { result, log } = await fakeRun(t, "late_close", { onSpawn: (child) => { pid = child.pid; } });
  assert.equal(result.lateClose, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.signal, "SIGKILL");
  assert.equal(result.stopReason, "end_turn");
  assert.equal(classifyAgyFailure(result), null);
  assert.equal(log.stdinEnded, true);
  assert.ok(log.signals.includes("SIGTERM"));
  assert.throws(() => process.kill(-pid, 0), (error) => error.code === "ESRCH");
});

test("terminal setup errors receive exit grace and keep their classification", async (t) => {
  const { result, log } = await fakeRun(t, "terminal_late_close", { env: { FAKE_AGY_MISMATCH_CONFIG: "mode" } });
  assert.equal(classifyAgyFailure(result), "setup");
  assert.equal(result.lateClose, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.signal, "SIGKILL");
  assert.equal(log.stdinEnded, true);
  assert.equal(log.messages.at(-1).params.configId, "model");
});

test("a prompt result clears the run deadline during exit grace", async (t) => {
  const timers = manualTimer();
  const timeoutMs = 250;
  const exitGraceMs = 1000;
  let deadlineFired;
  const { result } = await fakeRun(t, "success", {
    timeoutMs,
    exitGraceMs,
    onSpawn(child) {
      child.stdin.once("finish", () => { deadlineFired = timers.fire(timeoutMs); });
    }
  }, timers);
  assert.ok(timers.scheduled.includes(timeoutMs));
  assert.ok(timers.scheduled.includes(exitGraceMs));
  assert.equal(deadlineFired, false);
  assert.equal(result.timedOut, false);
  assert.equal(result.lateClose, false);
  assert.equal(classifyAgyFailure(result), null);
});

test("stdout and stderr retain multibyte text across chunks", async (t) => {
  const { result } = await fakeRun(t, "split_utf8");
  assert.equal(result.resultText, "é 中文");
  assert.equal(result.stderrTail, "é\n");
  assert.equal(classifyAgyFailure(result), null);
});

test("stderr is a bounded 64 KiB UTF-8 tail", async (t) => {
  const { result } = await fakeRun(t, "stderr_tail");
  assert.ok(Buffer.byteLength(result.stderrTail) <= 64 * 1024);
  assert.ok(Buffer.byteLength(result.stderrTail) >= 64 * 1024 - 3);
  assert.ok(result.stderrTail.endsWith("tail\n"));
  assert.doesNotMatch(result.stderrTail, /�/);
  assert.equal(classifyAgyFailure(result), null);
});

test("the final response is drained without a trailing newline", async (t) => {
  const { result } = await fakeRun(t, "no_final_newline");
  assert.equal(classifyAgyFailure(result), null);
  assert.equal(result.stopReason, "end_turn");
});

test("a detached descendant holding stdout cannot stall completion", async (t) => {
  const root = fixture(t);
  const pidFile = path.join(root, "escaped.pid");
  let pid;
  t.after(() => { if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} } });
  const start = Date.now();
  const { result } = await fakeRun(t, "escape_stdio", { env: { FAKE_AGY_HELPER_PID_FILE: pidFile }, timeoutMs: 10000 });
  pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.equal(classifyAgyFailure(result), null);
  assert.equal(result.timedOut, false);
  assert.equal(result.lateClose, false);
  assert.ok(Date.now() - start < 4000);
});

test("leader exit reaps descendants including ones that ignore SIGTERM", async (t) => {
  for (const scenario of ["spawn_helper", "resistant_group"]) {
    const root = fixture(t);
    const pidFile = path.join(root, "helper.pid");
    let pid;
    t.after(() => { if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} } });
    const { result } = await fakeRun(t, scenario, { env: { FAKE_AGY_HELPER_PID_FILE: pidFile } });
    pid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.equal(classifyAgyFailure(result), null, scenario);
    await waitFor(() => processGone(pid));
  }
});

test("spawn failures are reported for both asynchronous and synchronous launch errors", async () => {
  const missing = await runAgy({ bin: "/missing/agy", geminiDir: process.cwd(), cwd: process.cwd(), env: process.env, brief: "", timeoutMs: 1000, mode: "consult" });
  assert.equal(classifyAgyFailure(missing), "missing_cli");
  for (const code of ["ENOENT", "EACCES", "ENOEXEC"]) {
    const result = await runAgy({ bin, mode: "consult", launchProcess: () => { throw Object.assign(new Error("Cannot spawn"), { code }); } });
    assert.equal(classifyAgyFailure(result), "missing_cli");
    assert.equal(result.spawnError.code, code);
  }
});

test("failure table uses RPC data, keeps diagnostic stderr separate, and ignores exit status as success evidence", async (t) => {
  for (const [kind, messages] of [
    ["auth", ["Authentication required", "UNAUTHENTICATED", "Please log in", "Please sign in to view available models", "not logged in", "unauthorized", "HTTP 401", "HTTP 403"]],
    ["quota", ["quota", "usage limit", "weekly limit", "credits", "RESOURCE_EXHAUSTED: quota", "HTTP 402"]],
    ["rate_limited", ["rate limit", "too many requests", "HTTP 429", "No capacity available", "UNAVAILABLE", "HTTP 503"]],
    ["network", ["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "DNS failure", "fetch failed"]],
    ["setup", ["language server failed to start", "Failed to start language server"]]
  ]) for (const message of messages) {
    assert.equal(classifyAgyFailure({ stderrTail: message, protocolError: "Exit before prompt result" }), kind, message);
    assert.equal(classifyAgyFailure({ rpcError: { code: -32000, message: "Error", data: { detail: message } } }), kind, message);
  }
  assert.equal(classifyAgyFailure({ exitCode: 0 }), "protocol");
  assert.equal(classifyAgyFailure({ exitCode: 7, resultSeen: true, stopReason: "end_turn" }), null);
  assert.equal(classifyAgyFailure((await fakeRun(t, "nonzero_success")).result), null);
  assert.equal(classifyAgyFailure((await fakeRun(t, "network_after_result")).result), null);
});

for (const scenario of ["bypass_update", "bypass_update_no_name"]) {
  test(`${scenario} terminates as policy once a bypassed command completes`, async (t) => {
    for (const [label, env] of [["boolean true", {}], ["string true", { FAKE_AGY_BYPASS_VALUE: "string" }], ["numeric one", { FAKE_AGY_BYPASS_VALUE: "number" }]]) {
      const { result } = await fakeRun(t, scenario, { env });
      assert.equal(classifyAgyFailure(result), "policy", label);
      assert.equal(result.policyViolation.bypassSandbox, true, label);
    }
  });
}

test("an announced sandbox bypass is refused at permission time without ending the job", async (t) => {
  const announced = await fakeRun(t, "bypass");
  assert.equal(classifyAgyFailure(announced.result), null);
  for (const [label, env] of [["boolean true", {}], ["string true", { FAKE_AGY_BYPASS_VALUE: "string" }], ["numeric one", { FAKE_AGY_BYPASS_VALUE: "number" }]]) {
    const requested = await fakeRun(t, "permission_bypass", { env });
    assert.equal(classifyAgyFailure(requested.result), null, label);
    assert.equal(requested.result.permissionsAllowed, 0, label);
    assert.equal(requested.result.permissionsRejected, 1, label);
    assert.equal(requested.result.refusedPermissions[0].reason, "sandbox bypass is not allowed", label);
    const response = requested.log.messages.find((message) => message.id === 0 && message.result);
    assert.equal(response.result.outcome.optionId, "denial", label);
  }
});
for (const scenario of ["drift_model", "drift_mode"]) {
  test(`${scenario} fails setup before prompting`, async (t) => {
    const { result, log } = await fakeRun(t, scenario);
    assert.equal(classifyAgyFailure(result), "setup");
    assert.equal(log.messages.some((message) => message.method === "session/prompt"), false);
  });
}

test("a launch wrapper that throws after spawning kills the child", async (t) => {
  const root = fixture(t);
  let pid;
  const result = await runAgy({ bin, geminiDir: root, cwd: root, env: { ...process.env, FAKE_AGY_SCENARIO: "hang", FAKE_AGY_LOG: path.join(root, "run.log") }, brief: "brief", timeoutMs: 2000, exitGraceMs: 75, killGraceMs: 75, mode: "consult",
    launchProcess: (launch) => {
      pid = launch().pid;
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    } });
  assert.equal(result.spawnError.code, "ENOSPC");
  await waitFor(() => processGone(pid));
});

for (const name of ["invoke_subagent", "define_subagent", "manage_subagents", "manage_task", "run_workflow", "schedule", "send_message", "swarm", "ask_question", "mcp_list_servers", "mcp_external", "new_tool"]) {
  test(`forbidden tool ${name} fails closed`, async (t) => {
    const { result } = await fakeRun(t, "forbidden_tool", { env: { FAKE_AGY_FORBIDDEN_TOOL: name } });
    assert.equal(classifyAgyFailure(result), "policy");
    assert.equal(result.policyViolation.tool, name);
  });
}

test("an unexpected signal before the prompt result is a process failure", async (t) => {
  const { result } = await fakeRun(t, "early_signal");
  assert.equal(classifyAgyFailure(result), "process");
});

test("permission checks refuse unsafe commands in every mode and allow sandboxed reads", async (t) => {
  for (const mode of ["consult", "review", "write"]) {
    for (const command of ["find . -delete", "git branch --delete", "rg --pre=evil text", "pwd; touch x"]) {
      const { result } = await fakeRun(t, "permission", { mode, env: { FAKE_AGY_COMMAND: command } });
      assert.equal(classifyAgyFailure(result), null);
      assert.equal(result.permissionsRejected, 1);
      assert.equal(result.permissionsAllowed, 0);
    }
    const { result } = await fakeRun(t, "permission", { mode, env: { FAKE_AGY_COMMAND: "find . -type f" } });
    assert.equal(result.permissionsAllowed, 1);
  }
});

test("an in band quota notice as the final line fails as quota", () => {
  const base = { resultSeen: true, sessionReady: true, stopReason: "end_turn", permissionsRejected: 0 };
  assert.equal(classifyAgyFailure({ ...base, resultText: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h47m9s.\n" }), "quota");
  assert.equal(classifyAgyFailure({ ...base, resultText: "Partial findings.\n⚠ Individual quota reached. Resets in 1h." }), "quota");
  assert.equal(classifyAgyFailure({ ...base, resultText: "The quota reached its limit in the old code path." }), null);
});

test("an in band service notice as the final line fails by status", () => {
  const base = { exitCode: 0, resultSeen: true, sessionReady: true, stopReason: "end_turn" };
  for (const [status, code, kind] of [
    ["UNAUTHENTICATED", 401, "auth"],
    ["PERMISSION_DENIED", 403, "auth"],
    ["FAILED_PRECONDITION", 400, "auth"],
    ["RESOURCE_EXHAUSTED", 429, "quota"],
    ["UNAVAILABLE", 503, "rate_limited"],
    ["INTERNAL", 500, "error"]
  ]) {
    const resultText = `Partial answer.\n⚠ ${status} (code ${code}): Service error.\n \t\n`;
    assert.equal(classifyAgyFailure({ ...base, resultText }), kind, status);
  }
});

test("service notices keep established failure precedence", () => {
  const base = { resultSeen: true, sessionReady: true, stopReason: "end_turn", resultText: "⚠ UNAVAILABLE (code 503): Try again later." };
  for (const [fields, kind] of [
    [{ cancelled: true }, "cancelled"],
    [{ policyViolation: { tool: "forbidden" } }, "policy"],
    [{ timedOut: true }, "timeout"],
    [{ setupError: "setup failed" }, "setup"],
    [{ rpcError: { message: "Authentication required" } }, "auth"],
    [{ rpcError: { message: "Internal server error" } }, "error"],
    [{ protocolError: "Malformed response" }, "protocol"]
  ]) assert.equal(classifyAgyFailure({ ...base, ...fields }), kind);
});

test("ordinary answers can mention service notices", () => {
  const base = { resultSeen: true, sessionReady: true, stopReason: "end_turn" };
  for (const resultText of [
    "The ⚠ symbol marks warnings.",
    "Check whether FAILED_PRECONDITION is handled.",
    "Example: ⚠ FAILED_PRECONDITION (code 400): Request failed.",
    "Example:\n⚠ FAILED_PRECONDITION (code 400): Request failed.\nThe request can be retried."
  ]) assert.equal(classifyAgyFailure({ ...base, resultText }), null, resultText);
});

test("region blocks classify as region in notices and transport errors", () => {
  const base = { resultSeen: true, sessionReady: true, stopReason: "end_turn", permissionsRejected: 0 };
  const notice = "⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.";
  assert.equal(classifyAgyFailure({ ...base, resultText: notice }), "region");
  assert.deepEqual(agyResultNotice({ resultText: notice }), { kind: "region", message: "Antigravity refused this network location (region block); route its egress through a supported region." });
  for (const outcome of [
    { stderrTail: "not available in your country", protocolError: "Exit before prompt result" },
    { rpcError: { code: 400, message: "User location is not supported for the API use." } }
  ]) assert.equal(classifyAgyFailure(outcome), "region");
});

test("an in band quota notice records when the quota resets", () => {
  const now = Date.parse("2026-11-26T11:23:15.000Z");
  assert.equal(agyQuotaResetsAt({ resultText: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 38m46s.\n" }, now), "2026-11-26T12:02:01.000Z");
  assert.equal(agyQuotaResetsAt({ resultText: "Partial findings.\n⚠ Individual quota reached. Resets in 1d2h." }, now), "2026-11-27T13:23:15.000Z");
  assert.equal(agyQuotaResetsAt({ resultText: "⚠ Individual quota reached." }, now), null);
  assert.equal(agyQuotaResetsAt({ resultText: "Resets in 5m, quota reached." }, now), null);
  assert.equal(agyQuotaResetsAt({ resultText: "⚠ Individual quota reached. Resets in 1h 38m 46s." }, now), "2026-11-26T13:02:01.000Z");
  assert.equal(agyQuotaResetsAt({ resultText: "⚠ Individual quota reached. Resets in 500ms." }, now), null);
  assert.equal(agyQuotaResetsAt({ resultText: "⚠ Individual quota reached. Resets in 99999999999d." }, now), null);
});
