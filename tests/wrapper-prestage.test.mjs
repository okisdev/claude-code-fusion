import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ENGINES, ENGINE_IDS, engineRoleFromBrief } from "../plugins/fusion/scripts/lib/engines.mjs";
import { briefArtifactPath, leadingCompanionOptions, releaseHostPeerCapacity, reserveHostPeerCapacity } from "../plugins/fusion/scripts/lib/lifecycle/dispatch.mjs";
import { readPeerCapacityReservations, readWorkerRecords, updateWorkerRecord, withPeerCapacityReservations } from "../plugins/fusion/scripts/lib/worker-state.mjs";
import { initCleanRepo } from "./lib/git-fixture.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const hook = path.join(repoRoot, "plugins/fusion/scripts/fusion-hook.mjs");
const lifecycle = path.join(repoRoot, "plugins/fusion/scripts/worker-lifecycle.mjs");
const engines = ENGINE_IDS;
const sessionId = "wrapper-prestage-session";
const quickOptions = "--model gpt-6.2-sol --effort high";

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wrapper-prestage-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const transcript = path.join(root, "parent.jsonl");
  fs.writeFileSync(transcript, "");
  const env = {
    ...process.env,
    HOME: path.join(root, "home"),
    FUSION_DATA_DIR: path.join(root, "fusion"),
    FUSION_WORKER_STATE_DIR: path.join(root, "workers"),
    FUSION_MODEL_ROUTING: path.join(root, "missing-routing.json"),
    CLAUDE_CODE_SESSION_ID: "inherited-session-must-not-own-transport",
    TMPDIR: root,
    TMP: root,
    TEMP: root
  };
  for (const engine of engines) {
    env[ENGINES[engine].companionEnv] = engine === "grok" ? path.join(import.meta.dirname, "fixtures", "healthy-grok-companion.mjs") : path.join(repoRoot, `plugins/${engine}/scripts/${engine}-companion.mjs`);
    env[ENGINES[engine].dataEnv] = path.join(root, engine);
  }
  return { root, transcript, env };
}

function event(box, engine, prompt, fields = {}) {
  return {
    hook_event_name: "PreToolUse",
    session_id: sessionId,
    tool_use_id: "launch-1",
    cwd: box.root,
    transcript_path: box.transcript,
    tool_name: "Agent",
    tool_input: { subagent_type: ENGINES[engine].rescueAgent, description: `${engine} package`, prompt },
    ...fields
  };
}

const largeHost = new URL("./lib/large-host.mjs", import.meta.url).href;

function runHook(box, input, preload = null, script = hook) {
  const result = spawnSync(process.execPath, ["--import", largeHost, ...(preload ? ["--import", preload] : []), script], {
    input: JSON.stringify(input), env: box.env, cwd: box.root, encoding: "utf8", timeout: 15000
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout ? JSON.parse(result.stdout) : null;
}

function start(box, engine, agentId = "roundtrip-peer") {
  return runHook(box, { hook_event_name: "SubagentStart", session_id: sessionId, transcript_path: box.transcript, agent_id: agentId, agent_type: ENGINES[engine].rescueAgent, cwd: box.root })?.hookSpecificOutput.additionalContext;
}

function fallbackPrefix(box, engine, expected, agentId) {
  assert.equal(start(box, engine, agentId), `Fusion companion option prefix (prepend these exact bytes in the transport file): ${JSON.stringify(expected)}`);
}

function stagedTransport(t, box, engine, output, mode) {
  const result = output?.hookSpecificOutput;
  assert.equal(result?.permissionDecision, "allow");
  const matched = start(box, engine)?.match(/^fusion-staged-token: ([a-f0-9]{48})\nmode: (write|read-only)$/);
  assert.ok(matched, JSON.stringify(output));
  assert.equal(matched[2], mode);
  const token = matched[1];
  const directory = path.join(box.root, `${engine}-companion-input-${token}`);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { token, directory, file: path.join(directory, "request") };
}

function consume(box, engine, token, owner = sessionId) {
  const moduleUrl = pathToFileURL(path.join(repoRoot, `plugins/${engine}/scripts/lib/raw-transport.mjs`)).href;
  const source = `
    const { configureRawTransport, consumeRawCommandTransport } = await import(process.argv[1]);
    configureRawTransport({ engineName: process.argv[2], sessionIdEnv: "CLAUDE_CODE_SESSION_ID", maxRawArgumentBytes: 5 * 1024 * 1024, makeError: (message, kind) => Object.assign(new Error(message), { failureKind: kind }) });
    process.stdout.write(consumeRawCommandTransport(process.argv[3]));
  `;
  return spawnSync(process.execPath, ["--input-type=module", "--eval", source, moduleUrl, engine, token], {
    env: { ...box.env, CLAUDE_CODE_SESSION_ID: owner }, encoding: "utf8", timeout: 10000
  });
}

function preload(box, source) {
  const file = path.join(box.root, "fault.mjs");
  fs.writeFileSync(file, `import fs from "node:fs";\nimport childProcess from "node:child_process";\nimport { syncBuiltinESMExports } from "node:module";\n${source}\nsyncBuiltinESMExports();\n`);
  return file;
}

for (const engine of engines) {
  for (const mode of ["write", "read-only"]) {
    test(`${engine} ${mode} stages and consumes exact bytes under the hook session`, (t) => {
      const box = sandbox(t);
      const header = `--model sample --effort high ${mode === "write" ? "--write " : ""}-- `;
      const prompt = `${header}lane: ${engine} ${engine === "codex" ? "quick" : "burst"} · ${mode}\r\n'quotes' "double" \\backslash \\n literal\n\`backticks\` $(touch ${path.join(box.root, "shell-ran")})\n多字节 🦊 café\n\n`;
      const input = event(box, engine, prompt);
      const output = runHook(box, input);
      const staged = stagedTransport(t, box, engine, output, mode);
      assert.equal(output.hookSpecificOutput.updatedInput, undefined);
      assert.equal(input.tool_input.prompt, prompt);
      assert.deepEqual(fs.readFileSync(staged.file), Buffer.from(prompt));
      assert.equal(fs.statSync(staged.file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(staged.directory).mode & 0o777, 0o700);
      const owner = JSON.parse(fs.readFileSync(path.join(staged.directory, "owner.json"), "utf8"));
      assert.equal(owner.sessionHash, createHash("sha256").update(sessionId).digest("hex"));
      const wrongOwner = consume(box, engine, staged.token, "another-session");
      assert.notEqual(wrongOwner.status, 0);
      assert.match(wrongOwner.stderr, /belongs to another Claude session/);
      assert.equal(fs.existsSync(staged.file), true);
      const consumed = consume(box, engine, staged.token);
      assert.equal(consumed.status, 0, consumed.stderr);
      assert.deepEqual(Buffer.from(consumed.stdout), Buffer.from(prompt));
      assert.equal(fs.existsSync(staged.directory), false);
      assert.notEqual(consume(box, engine, staged.token).status, 0);
      assert.equal(fs.existsSync(path.join(box.root, "shell-ran")), false);
      runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "roundtrip-peer" } });
      const [record] = readWorkerRecords(box.env);
      assert.equal(fs.readFileSync(record.briefFile, "utf8"), prompt);
      assert.equal(record.briefFile, briefArtifactPath(record, box.env));
      assert.equal(record.description, input.tool_input.description);
      assert.equal(record.packageType, mode === "write" ? "implementation" : "consult");
      assert.deepEqual(readPeerCapacityReservations(box.env), []);
      assert.equal(start(box, engine), undefined);
      runHook(box, { hook_event_name: "SubagentStop", session_id: sessionId, agent_id: "roundtrip-peer", agent_type: ENGINES[engine].rescueAgent, cwd: box.root, last_assistant_message: `done\njob: ${"a".repeat(32)}\nstate: done` }, null, lifecycle);
      assert.equal(readWorkerRecords(box.env)[0].peerEngine, engine);
      assert.equal(fs.readFileSync(record.briefFile, "utf8"), prompt);
    });
  }
}

test("only a deterministic leading mode stages an Agent request", (t) => {
  const box = sandbox(t);
  for (const prompt of [
    "please modify the parser",
    "please review this read-only consult",
    "--model sample -- modify the parser",
    "--model sample -- bounded task\nread-only consult",
    "--model sample -- bounded task with --write in its body",
    "fusion-staged-token: abc\nmode: write",
    `fusion-staged-token: ${"a".repeat(48)}\nmode: write\nextra data`
  ]) {
    const input = event(box, "codex", prompt);
    const output = runHook(box, input);
    const prefix = prompt.startsWith("--model sample --") ? "--effort high" : `${quickOptions} --`;
    fallbackPrefix(box, "codex", `${prefix} `);
    assert.notEqual(output?.hookSpecificOutput?.permissionDecision, "deny", prompt);
    runHook(box, { ...event(box, "codex", prompt), hook_event_name: "PostToolUse", tool_response: { status: "completed" } });
  }
  for (const [index, header] of ["-- read only", "-- READ-ONLY", "-- consult", "-- consultation", "lane: codex quick | read only"].entries()) {
    const input = event(box, "codex", `${header}\nmodify no files`, { tool_use_id: `read-${index}` });
    const output = runHook(box, input);
    if (header === "-- consultation") {
      fallbackPrefix(box, "codex", `${quickOptions} `);
    } else {
      const staged = stagedTransport(t, box, "codex", output, "read-only");
      assert.equal(consume(box, "codex", staged.token).status, 0);
    }
    runHook(box, { ...event(box, "codex", "unused", { tool_use_id: `read-${index}` }), hook_event_name: "PostToolUse", tool_response: { status: "completed" } });
  }
  const write = runHook(box, event(box, "codex", "--write -- read-only consult", { tool_use_id: "write-overrides-header" }));
  const staged = stagedTransport(t, box, "codex", write, "write");
  assert.equal(consume(box, "codex", staged.token).status, 0);
});

test("consult only routed roles prestage read only while write takes precedence", (t) => {
  const box = sandbox(t);
  const cases = [
    ["grok", "lane: grok live-web", true],
    ["grok", "lane: panel | grok-role: large-context", true],
    ["cursor", "lane: cursor diversity", true],
    ["devin", "lane: devin diversity", true],
    ["agy", "lane: agy independence", true],
    ["agy", "lane: panel | agy-role: large-context", true],
    ["codex", "lane: codex quick", false],
    ["grok", "lane: grok burst", false],
    ["cursor", "lane: cursor burst", false],
    ["devin", "lane: devin burst", false],
    ["agy", "lane: agy burst", false]
  ];
  for (const [index, [engine, header, consultOnly]] of cases.entries()) {
    for (const write of [false, true]) {
      const prompt = `--model sample --effort high ${write ? "--write " : ""}-- ${header}\ngoal: inspect the package`;
      const input = event(box, engine, prompt, { tool_use_id: `role-${index}-${write}` });
      const output = runHook(box, input);
      if (!consultOnly && !write) {
        assert.equal(output?.hookSpecificOutput?.updatedInput, undefined, prompt);
        assert.equal(start(box, engine), undefined);
      } else {
        const staged = stagedTransport(t, box, engine, output, write ? "write" : "read-only");
        assert.equal(fs.readFileSync(staged.file, "utf8"), prompt);
        assert.equal(consume(box, engine, staged.token).status, 0);
      }
      runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { status: "completed" } });
    }
  }
});

test("an operation review routing header stages the three line review form", (t) => {
  let box;
  for (const [engine, role] of [["devin", "diversity"], ["cursor", "diversity"], ["agy", "independence"]]) {
    box = sandbox(t);
    const prompt = `-- ${engine}-role: ${role} | operation: review | acceptance: findings cite file:line\nreview the working tree diff`;
    const input = event(box, engine, prompt, { tool_use_id: `review-${engine}` });
    const output = runHook(box, input);
    const result = output?.hookSpecificOutput;
    assert.equal(result?.permissionDecision, "allow", `${engine}: ${JSON.stringify(output)}`);
    const matched = start(box, engine)?.match(/^fusion-staged-token: ([a-f0-9]{48})\nmode: read-only\noperation: review$/);
    assert.ok(matched, `${engine}: ${JSON.stringify(output)}`);
    const file = path.join(box.root, `${engine}-companion-input-${matched[1]}`, "request");
    t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
    const stagedBytes = fs.readFileSync(file, "utf8");
    assert.ok(stagedBytes.endsWith(prompt), `${engine}: ${stagedBytes}`);
    const consumed = consume(box, engine, matched[1]);
    assert.equal(consumed.status, 0, consumed.stderr);
    assert.equal(consumed.stdout, stagedBytes);
    runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: `review-peer-${engine}` } });
  }
});

test("operation review forces read only staging while other headers keep the two line form", (t) => {
  let box;
  box = sandbox(t);
  const review = runHook(box, event(box, "devin", "--write -- devin-role: burst | operation: review\nreview the wave diff", { tool_use_id: "burst-review" }));
  const matched = start(box, "devin")?.match(/^fusion-staged-token: ([a-f0-9]{48})\nmode: read-only\noperation: review$/);
  assert.ok(matched, JSON.stringify(review));
  const file = path.join(box.root, `devin-companion-input-${matched[1]}`, "request");
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  assert.equal(consume(box, "devin", matched[1]).status, 0);
  runHook(box, { ...event(box, "devin", "unused", { tool_use_id: "burst-review" }), hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "burst-review-peer" } });
  for (const [index, header] of ["devin-role: diversity", "devin-role: diversity | operation: task", "devin-role: diversity | operation: reviewer"].entries()) {
    box = sandbox(t);
    const input = event(box, "devin", `-- ${header}\ninspect the package`, { tool_use_id: `header-${index}` });
    const staged = stagedTransport(t, box, "devin", runHook(box, input), "read-only");
    assert.equal(consume(box, "devin", staged.token).status, 0);
    runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: `header-peer-${index}` } });
  }
});

test("operation review headers stage the two line form for codex and grok", (t) => {
  const box = sandbox(t);
  for (const [engine, role] of [["codex", "quick"], ["grok", "independence"]]) {
    const prompt = `-- ${engine}-role: ${role} | operation: review | acceptance: findings cite file:line\nreview the working tree diff`;
    const input = event(box, engine, prompt, { tool_use_id: `review-two-line-${engine}` });
    const output = runHook(box, input);
    const staged = stagedTransport(t, box, engine, output, "read-only");
    assert.ok(fs.readFileSync(staged.file, "utf8").endsWith(prompt));
    assert.equal(consume(box, engine, staged.token).status, 0);
    runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: `review-two-line-${engine}` } });
  }
});

test("operation review is a header field separated from prose", (t) => {
  let box;
  for (const [index, header] of ["operation: review", "devin-role: diversity; operation: review", "devin-role: diversity, operation: review", "devin-role: diversity · operation: review"].entries()) {
    box = sandbox(t);
    const output = runHook(box, event(box, "devin", `-- ${header}\nreview the working tree diff`, { tool_use_id: `separator-${index}` }));
    const matched = start(box, "devin")?.match(/^fusion-staged-token: ([a-f0-9]{48})\nmode: read-only\noperation: review$/);
    assert.ok(matched, `${header}: ${JSON.stringify(output)}`);
    const file = path.join(box.root, `devin-companion-input-${matched[1]}`, "request");
    t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
    assert.equal(consume(box, "devin", matched[1]).status, 0);
    runHook(box, { ...event(box, "devin", "unused", { tool_use_id: `separator-${index}` }), hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: `separator-peer-${index}` } });
  }
  for (const [index, prompt] of [
    "--write -- goal: run the operation: review suite end to end\nscope: the diff",
    "--write -- devin-role: burst operation: review\nreview the wave diff",
    "--write -- devin-role: burst | reoperation: review\nreview the wave diff"
  ].entries()) {
    box = sandbox(t);
    const input = event(box, "devin", prompt, { tool_use_id: `prose-${index}` });
    const output = runHook(box, input);
    const staged = stagedTransport(t, box, "devin", output, "write");
    assert.ok(fs.readFileSync(staged.file, "utf8").endsWith(prompt), prompt);
    assert.equal(consume(box, "devin", staged.token).status, 0);
    runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: `prose-peer-${index}` } });
  }
});

test("the staged header is the first non blank brief line like role detection", (t) => {
  let box;
  box = sandbox(t);
  const review = runHook(box, event(box, "devin", "\n  \ndevin-role: diversity | operation: review\nreview the diff", { tool_use_id: "blank-header" }));
  const matched = start(box, "devin")?.match(/^fusion-staged-token: ([a-f0-9]{48})\nmode: read-only\noperation: review$/);
  assert.ok(matched, JSON.stringify(review));
  const file = path.join(box.root, `devin-companion-input-${matched[1]}`, "request");
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  assert.equal(consume(box, "devin", matched[1]).status, 0);
  runHook(box, { ...event(box, "devin", "unused", { tool_use_id: "blank-header" }), hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "blank-header-peer" } });
  box = sandbox(t);
  const consult = runHook(box, event(box, "codex", "-- \n\nread only\nmodify no files", { tool_use_id: "blank-consult" }));
  const staged = stagedTransport(t, box, "codex", consult, "read-only");
  assert.equal(consume(box, "codex", staged.token).status, 0);
  runHook(box, { ...event(box, "codex", "unused", { tool_use_id: "blank-consult" }), hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "blank-consult-peer" } });
  box = sandbox(t);
  const prose = runHook(box, event(box, "devin", "--write --\n\nreview the operation: review notes", { tool_use_id: "blank-prose" }));
  const proseStaged = stagedTransport(t, box, "devin", prose, "write");
  assert.equal(consume(box, "devin", proseStaged.token).status, 0);
  runHook(box, { ...event(box, "devin", "unused", { tool_use_id: "blank-prose" }), hook_event_name: "PostToolUse", tool_input: proseStaged.input, tool_response: { isAsync: true, agentId: "blank-prose-peer" } });
});

test("the review wrappers carry the staged review command rule", () => {
  for (const engine of ["devin", "cursor", "agy"]) {
    const file = `plugins/${engine}/agents/${engine}-rescue.md`;
    const content = fs.readFileSync(path.join(repoRoot, file), "utf8");
    assert.ok(content.includes("`operation: review`"), file);
    assert.ok(content.includes(`node "\${CLAUDE_PLUGIN_ROOT}/scripts/${engine}-companion.mjs" review --transport-background-shell --raw-args-token TOKEN`), file);
    assert.match(content, /instead of the task command/, file);
    assert.match(content, /same await-output loop/, file);
  }
});

test("leading write options stage without a brief separator", (t) => {
  const box = sandbox(t);
  for (const [index, prompt] of ["--write", "--write modify the parser", '--model "model with spaces" --write modify the parser'].entries()) {
    const input = event(box, "codex", prompt, { tool_use_id: `unseparated-${index}` });
    const output = runHook(box, input);
    const staged = stagedTransport(t, box, "codex", output, "write");
    const prefix = prompt.startsWith("--model") ? "--effort high" : quickOptions;
    assert.equal(consume(box, "codex", staged.token).stdout, `${prefix} ${prompt}`);
    runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { status: "completed" } });
  }
});

test("SendMessage continuations and Task launches deliver staged bytes at start", (t) => {
  const box = sandbox(t);
  const prompt = "--write -- read-only consult";
  const input = event(box, "codex", prompt);
  runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "peer-1" } });
  const continuation = { ...input, tool_name: "SendMessage", tool_input: { to: "peer-1", message: prompt } };
  const continued = runHook(box, continuation);
  assert.equal(continued?.hookSpecificOutput?.updatedInput, undefined);
  assert.notEqual(continued?.hookSpecificOutput?.permissionDecision, "deny");
  const token = start(box, "codex", "peer-1")?.match(/^fusion-staged-token: ([a-f0-9]{48})\nmode: write$/)?.[1];
  assert.ok(token);
  assert.equal(consume(box, "codex", token).stdout, prompt);
  const taskPrompt = `--cwd isolated-worktree ${prompt}`;
  const task = runHook(box, { ...input, tool_name: "Task", tool_use_id: "task-1", tool_input: { ...input.tool_input, prompt: taskPrompt } });
  const staged = stagedTransport(t, box, "codex", task, "write");
  const expected = `${quickOptions} ${taskPrompt}`;
  assert.equal(fs.readFileSync(staged.file, "utf8"), expected);
  assert.equal(consume(box, "codex", staged.token).status, 0);
  runHook(box, { ...input, tool_name: "Task", tool_use_id: "task-1", tool_input: { ...input.tool_input, prompt: taskPrompt }, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "task-peer-1" } });
  const record = readWorkerRecords(box.env).find((entry) => entry.agentId === "task-peer-1");
  assert.ok(record);
  assert.equal(fs.readFileSync(record.briefFile, "utf8"), expected);
});

test("auto mode sees the original Agent, Task, Explore and SendMessage inputs", (t) => {
  const box = sandbox(t);
  const peer = event(box, "codex", "--model custom --effort high --write -- first job");
  const worker = { subagent_type: "fusion:claude-worker", prompt: "fusion-brief: v1\ngoal: inspect\nscope: src/a.js\nacceptance: report findings\nclaude-fallback: privacy" };
  const pre = (input) => {
    const result = runHook(box, input)?.hookSpecificOutput;
    assert.notEqual(result?.permissionDecision, "deny", JSON.stringify(result));
    assert.equal(Object.hasOwn(result ?? {}, "updatedInput"), false);
    return result;
  };
  for (const tool of ["Agent", "Task"]) {
    pre({ ...peer, tool_name: tool, tool_use_id: `explore-${tool}`, tool_input: { subagent_type: "Explore", prompt: "inspect" } });
    assert.equal(pre({ ...peer, tool_name: tool, tool_use_id: `worker-${tool}`, tool_input: worker }).permissionDecision, "allow");
  }
  assert.equal(pre(peer).permissionDecision, "allow");
  runHook(box, { ...peer, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "late-start" } });
  const launch = start(box, "codex", "late-start");
  const token = launch?.match(/^fusion-staged-token: ([a-f0-9]{48})\nmode: write$/)?.[1];
  assert.ok(token);
  assert.equal(consume(box, "codex", token).stdout, peer.tool_input.prompt);
  const message = { ...peer, tool_name: "SendMessage", tool_use_id: "send-next", tool_input: { to: "late-start", message: "carry on" } };
  pre(message);
  const next = start(box, "codex", "late-start")?.match(/^fusion-staged-token: ([a-f0-9]{48})\nmode: write$/)?.[1];
  assert.ok(next && next !== token);
  assert.equal(consume(box, "codex", next).stdout, "--model custom --effort high --write -- carry on");
  assert.equal(start(box, "codex", "late-start"), undefined);
});

test("the configured start hook delivers to every qualified and bare rescue name", () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugins/fusion/hooks/hooks.json"), "utf8"));
  for (const { rescueAgent } of Object.values(ENGINES)) {
    for (const name of [rescueAgent, rescueAgent.split(":")[1]]) {
      const commands = hooks.SubagentStart.filter(({ matcher }) => new RegExp(matcher).test(name)).flatMap((group) => group.hooks);
      assert.equal(commands.length, 1, name);
      assert.match(commands[0].command, /scripts\/fusion-hook\.mjs/);
    }
  }
});

test("a failed launch or queued continuation discards its unused token", (t) => {
  const box = sandbox(t);
  const input = event(box, "codex", "--write -- try the job");
  runHook(box, input);
  const [{ stagedRequest }] = readPeerCapacityReservations(box.env);
  runHook(box, { ...input, hook_event_name: "PostToolUseFailure", error: "launch failed" });
  assert.deepEqual(readPeerCapacityReservations(box.env), []);
  assert.equal(fs.existsSync(path.join(box.root, `codex-companion-input-${stagedRequest.token}`)), false);
  runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "queued-peer" } });
  const send = { ...input, tool_use_id: "send-queued", tool_name: "SendMessage", tool_input: { to: "queued-peer", message: "--write -- later" } };
  runHook(box, send);
  const [pending] = readWorkerRecords(box.env)[0].pendingPeerMessages;
  const directory = path.join(box.root, `codex-companion-input-${pending.stagedRequest.token}`);
  assert.ok(fs.existsSync(directory));
  runHook(box, { ...send, hook_event_name: "PostToolUse", tool_response: { message: "Message queued" } });
  assert.equal(start(box, "codex", "queued-peer"), undefined);
  assert.equal(fs.existsSync(directory), false);
});

function userMessage(box, agentId, content) {
  const directory = path.join(box.root, sessionId, "subagents");
  fs.mkdirSync(directory, { recursive: true });
  const transcript = path.join(directory, `agent-${agentId}.jsonl`);
  fs.appendFileSync(transcript, JSON.stringify({ type: "user", message: { content } }) + "\n");
  return transcript;
}

test("a lone launch rejects conflicting metadata and a different initial prompt", (t) => {
  const box = sandbox(t);
  const input = event(box, "cursor", "--write -- launch B");
  runHook(box, input);
  const [reservation] = readPeerCapacityReservations(box.env);
  const other = userMessage(box, "resumed", input.tool_input.prompt);
  fs.writeFileSync(other.replace(".jsonl", ".meta.json"), JSON.stringify({ toolUseId: "launch-A" }));
  assert.equal(start(box, "cursor", "resumed"), undefined);
  userMessage(box, "different", "unrelated launch");
  assert.equal(start(box, "cursor", "different"), undefined);
  assert.deepEqual(readPeerCapacityReservations(box.env), [reservation]);
  userMessage(box, "right", input.tool_input.prompt);
  assert.equal(start(box, "cursor", "right"), `fusion-staged-token: ${reservation.stagedRequest.token}\nmode: write`);
});

test("a start before the request is saved leaves the reservation unbound", (t) => {
  const box = sandbox(t);
  const input = event(box, "cursor", "--write -- prepare B");
  reserveHostPeerCapacity(input, input.tool_input.subagent_type, box.env);
  const [empty] = readPeerCapacityReservations(box.env);
  assert.ok(empty);
  assert.equal(start(box, "cursor", "early"), undefined);
  assert.deepEqual(readPeerCapacityReservations(box.env), [empty]);
  runHook(box, input);
  const [ready] = readPeerCapacityReservations(box.env);
  assert.equal(start(box, "cursor", "early"), `fusion-staged-token: ${ready.stagedRequest.token}\nmode: write`);
});

test("resumes use the newest user message even with launch metadata and two staged follow-ups", (t) => {
  const box = sandbox(t);
  const input = event(box, "codex", "--write -- launch");
  runHook(box, input);
  const [{ stagedRequest }] = readPeerCapacityReservations(box.env);
  const transcript = userMessage(box, "peer", input.tool_input.prompt);
  fs.writeFileSync(transcript.replace(".jsonl", ".meta.json"), JSON.stringify({ toolUseId: input.tool_use_id }));
  const post = runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "peer" } });
  assert.doesNotMatch(post?.hookSpecificOutput?.additionalContext ?? "", /defaults were not applied/i);
  const [worker] = readWorkerRecords(box.env);
  assert.equal(worker.stagedRequest, undefined);
  assert.ok(worker.pendingPeerLaunch);
  assert.ok(worker.requestedModel);
  assert.equal(fs.existsSync(path.join(box.root, `codex-companion-input-${stagedRequest.token}`)), false);
  const send = (message, tool_use_id) => runHook(box, { ...input, tool_name: "SendMessage", tool_use_id, tool_input: { to: "peer", message } });
  const first = "--write -- first follow-up";
  const second = "--write -- second follow-up";
  send(first, "send-first");
  send(second, "send-second");
  const pending = readWorkerRecords(box.env)[0].pendingPeerMessages;
  assert.equal(start(box, "codex", "peer"), undefined);
  for (const [index, message] of [first, second].entries()) {
    userMessage(box, "peer", [{ type: "text", text: message }]);
    const { token } = pending[index].stagedRequest;
    assert.equal(start(box, "codex", "peer"), `fusion-staged-token: ${token}\nmode: write`);
    assert.equal(consume(box, "codex", token).stdout, message);
    assert.equal(start(box, "codex", "peer"), undefined);
  }
  assert.equal(readWorkerRecords(box.env)[0].pendingPeerMessages, undefined);
  send(first, "same-1");
  send(first, "same-2");
  const newest = readWorkerRecords(box.env)[0].pendingPeerMessages.at(-1);
  userMessage(box, "peer", first);
  assert.equal(start(box, "codex", "peer"), `fusion-staged-token: ${newest.stagedRequest.token}\nmode: write`);
});

test("a bound or terminal worker discards an undelivered launch from an older record", (t) => {
  const box = sandbox(t);
  const input = event(box, "cursor", "--write -- legacy launch");
  runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "legacy" } });
  const [worker] = readWorkerRecords(box.env);
  for (const transportStatus of ["running", "done"]) {
    runHook(box, input);
    const { stagedRequest } = releaseHostPeerCapacity(input, box.env);
    updateWorkerRecord(worker.taskId, box.env, (record) => ({ ...record, transportStatus, stagedRequest, optionPrefix: "--write " }));
    assert.equal(start(box, "cursor", "legacy"), undefined);
    const [current] = readWorkerRecords(box.env);
    assert.equal(current.stagedRequest, undefined);
    assert.equal(current.optionPrefix, undefined);
    assert.equal(fs.existsSync(path.join(box.root, `cursor-companion-input-${stagedRequest.token}`)), false);
  }
});

test("a downstream denial and a failed SendMessage each release their continuation", (t) => {
  const box = sandbox(t);
  const input = event(box, "codex", "--write -- initial");
  runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "peer" } });
  const [worker] = readWorkerRecords(box.env);
  updateWorkerRecord(worker.taskId, box.env, (record) => ({ ...record, transportStatus: "done", finishedAt: new Date().toISOString() }));
  const send = { ...input, tool_name: "SendMessage", tool_use_id: "send", tool_input: { to: "peer", message: "--write -- continue" } };
  const deny = preload(box, `
    const { registerHooks } = await import("node:module");
    registerHooks({ load(url, context, next) {
      if (url.endsWith("/inline-delegation-guard.mjs")) return { format: "module", shortCircuit: true, source: 'export function handleInlineDelegationHook() { return {decision:"deny", reason:"test guard denial"}; }' };
      return next(url, context);
    } });
  `);
  assert.equal(runHook(box, send, deny).hookSpecificOutput.permissionDecisionReason, "test guard denial");
  for (const failure of [null, { hook_event_name: "PostToolUseFailure" }, { hook_event_name: "PostToolUse", tool_response: { is_error: true } }]) {
    if (failure) {
      runHook(box, send);
      assert.equal(readWorkerRecords(box.env)[0].pendingPeerMessages.length, 1);
      runHook(box, { ...send, ...failure });
    }
    const [current] = readWorkerRecords(box.env);
    assert.equal(current.pendingPeerMessages, undefined);
    assert.equal(current.continuationRequestedAt, undefined);
    assert.equal(current.transportStatus, "done");
    assert.deepEqual(readPeerCapacityReservations(box.env), []);
    assert.equal(fs.readdirSync(box.root).some((name) => name.includes("-companion-input-")), false);
  }
  runHook(box, send);
  userMessage(box, "peer", send.tool_input.message);
  assert.match(start(box, "codex", "peer"), /^fusion-staged-token: /);
});

test("release reports an undelivered option prefix, and an async launch clears its claims only when the wrapper stops unclaimed", (t) => {
  for (const response of [{ status: "completed" }, { isAsync: true, agentId: "peer" }]) {
    const box = sandbox(t);
    const input = event(box, "codex", "inspect the parser");
    const pre = runHook(box, input);
    assert.match(pre.hookSpecificOutput.additionalContext, /Filled /);
    const [reservation] = readPeerCapacityReservations(box.env);
    assert.ok(reservation.optionPrefix);
    assert.equal(reservation.stagedRequest, null);
    const post = runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: response });
    assert.deepEqual(readPeerCapacityReservations(box.env), []);
    if (!response.isAsync) {
      assert.match(post.hookSpecificOutput.additionalContext, /defaults were not applied/i);
      continue;
    }
    assert.doesNotMatch(post?.hookSpecificOutput?.additionalContext ?? "", /defaults were not applied/i);
    assert.ok(readWorkerRecords(box.env)[0].requestedModel);
    runHook(box, { hook_event_name: "SubagentStop", session_id: sessionId, agent_id: "peer", agent_type: ENGINES.codex.rescueAgent, cwd: box.root, last_assistant_message: "done" });
    const [record] = readWorkerRecords(box.env);
    assert.equal(record.pendingPeerLaunch, undefined);
    assert.equal(record.requestedModel, null);
    assert.equal(record.billingPool, null);
  }
});

test("a resume released before its SubagentStart keeps its claims until the wrapper stops unclaimed", (t) => {
  const box = sandbox(t);
  const input = event(box, "codex", "--write -- launch");
  runHook(box, input);
  const token = start(box, "codex", "peer").match(/^fusion-staged-token: ([a-f0-9]{48})/)[1];
  assert.equal(consume(box, "codex", token).status, 0);
  const launch = runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "peer" } });
  assert.doesNotMatch(launch?.hookSpecificOutput?.additionalContext ?? "", /defaults were not applied/i);
  assert.ok(readWorkerRecords(box.env)[0].requestedModel);
  const send = { ...input, tool_name: "SendMessage", tool_use_id: "resume", tool_input: { to: "peer", message: "continue" } };
  runHook(box, send);
  const [pending] = readWorkerRecords(box.env)[0].pendingPeerMessages;
  assert.ok(pending.optionPrefix.includes("--write"));
  const post = runHook(box, { ...send, hook_event_name: "PostToolUse", tool_response: { resumedAgentId: "peer" } });
  assert.doesNotMatch(post?.hookSpecificOutput?.additionalContext ?? "", /defaults were not applied/i);
  assert.ok(readWorkerRecords(box.env)[0].requestedModel);
  assert.equal(readWorkerRecords(box.env)[0].pendingPeerMessages.length, 1);
  runHook(box, { hook_event_name: "SubagentStop", session_id: sessionId, agent_id: "peer", agent_type: ENGINES.codex.rescueAgent, cwd: box.root, last_assistant_message: "done" });
  const [current] = readWorkerRecords(box.env);
  assert.equal(current.pendingPeerMessages, undefined);
  assert.equal(current.requestedModel, null);
  assert.equal(current.billingPool, null);
});

test("parallel peer starts use their own reservation for registry aliases and identical prompts", (t) => {
  const box = sandbox(t);
  const directory = path.join(path.dirname(box.transcript), sessionId, "subagents");
  fs.mkdirSync(directory, { recursive: true });
  const prompt = "--write -- same brief";
  for (const tool_use_id of ["first", "second"]) {
    runHook(box, event(box, "cursor", prompt, { tool_use_id }));
  }
  const reservations = readPeerCapacityReservations(box.env);
  const startPeer = (id) => runHook(box, { hook_event_name: "SubagentStart", session_id: sessionId, transcript_path: box.transcript, agent_id: id, agent_type: ENGINES.cursor.rescueAgent.split(":")[1], cwd: box.root });
  assert.equal(startPeer("ambiguous"), null);
  for (const id of ["second", "first"]) {
    fs.writeFileSync(path.join(directory, `agent-${id}.meta.json`), JSON.stringify({ toolUseId: id }));
    const { token } = reservations.find((record) => record.toolUseId === id).stagedRequest;
    assert.equal(startPeer(id)?.hookSpecificOutput.additionalContext, `fusion-staged-token: ${token}\nmode: write`);
    assert.equal(startPeer(id), null);
    assert.equal(consume(box, "cursor", token).stdout, prompt);
  }
});

test("parallel same-engine requests without tool use ids retain their own briefs", (t) => {
  const box = sandbox(t);
  const inputs = ["first brief", "second brief"].map((brief, index) => event(box, "codex", `--cwd worktree-${index} --write -- ${brief}`, { tool_use_id: undefined }));
  for (const input of inputs) {
    const output = runHook(box, input);
    assert.notEqual(output?.hookSpecificOutput?.permissionDecision, "deny");
    assert.equal(output?.hookSpecificOutput?.updatedInput, undefined);
    fallbackPrefix(box, "codex", `${quickOptions} `, `unstaged-peer-${inputs.indexOf(input)}`);
  }
  assert.equal(fs.readdirSync(box.root).some((name) => name.includes("-companion-input-")), false);
  assert.ok(readPeerCapacityReservations(box.env).every((entry) => !entry.stagedRequest));
  for (const [index, input] of inputs.entries()) {
    runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: `unstaged-peer-${index}` } });
  }
  const records = readWorkerRecords(box.env);
  assert.equal(records.length, inputs.length);
  for (const [index, input] of inputs.entries()) {
    const record = records.find((entry) => entry.agentId === `unstaged-peer-${index}`);
    assert.ok(record);
    assert.equal(fs.readFileSync(record.briefFile, "utf8"), `${quickOptions} ${input.tool_input.prompt}`);
  }
  assert.deepEqual(readPeerCapacityReservations(box.env), []);
});

for (const fault of ["no companion", "spawn error", "spawn throw", "invalid JSON", "bad token", "bad token type", "bad file", "write error", "create exit", "reservation write error", "discard error"]) {
  test(`staging falls back and cleans up after ${fault}`, (t) => {
    const box = sandbox(t);
    const createArgsFile = path.join(box.root, "create-args.json");
    const source = `
      const fault = ${JSON.stringify(fault)};
      const originalSpawn = childProcess.spawnSync;
      const originalWrite = fs.writeFileSync;
      const originalRename = fs.renameSync;
      if (fault === "no companion") {
        const originalStat = fs.statSync;
        const originalExists = fs.existsSync;
        fs.statSync = (file, ...args) => { if (String(file).endsWith("codex-companion.mjs")) throw new Error("unavailable"); return originalStat(file, ...args); };
        fs.existsSync = (file) => String(file).endsWith("codex-companion.mjs") ? false : originalExists(file);
      }
      fs.writeFileSync = (file, ...args) => {
        if (["write error", "discard error"].includes(fault) && String(file).endsWith("/request")) throw new Error("write failed");
        return originalWrite(file, ...args);
      };
      let created = false;
      fs.renameSync = (...args) => {
        if (created && fault === "reservation write error" && String(args[1]).endsWith("peer-capacity-reservations.json")) throw new Error("reservation write failed");
        return originalRename(...args);
      };
      childProcess.spawnSync = (command, args, options) => {
        if (args?.[1] === "transport-create") {
          originalWrite(${JSON.stringify(createArgsFile)}, JSON.stringify(args));
          if (fault === "spawn throw") throw new Error("spawn failed");
          if (fault === "spawn error") return { error: new Error("spawn failed"), stdout: "", status: null };
          const result = originalSpawn(command, args, options);
          if (result.status !== 0) return result;
          created = true;
          const transport = JSON.parse(result.stdout);
          originalWrite(${JSON.stringify(path.join(box.root, "created.json"))}, JSON.stringify(transport));
          if (fault === "invalid JSON") return { ...result, stdout: "invalid JSON " + result.stdout };
          if (fault === "bad token") return { ...result, stdout: JSON.stringify({ ...transport, token: "INVALID" }) };
          if (fault === "bad token type") return { ...result, stdout: JSON.stringify({ ...transport, token: [transport.token] }) };
          if (fault === "bad file") return { ...result, stdout: JSON.stringify({ ...transport, file: "relative/request" }) };
          if (fault === "create exit") return { ...result, status: 1 };
          return result;
        }
        if (args?.[1] === "transport-discard") {
          originalWrite(${JSON.stringify(path.join(box.root, "discard.json"))}, JSON.stringify(args));
          const result = originalSpawn(command, args, options);
          if (fault === "discard error") throw new Error("discard failed after cleanup");
          return result;
        }
        return originalSpawn(command, args, options);
      };
    `;
    const input = event(box, "codex", "--write -- preserve this request exactly\n'字节' `code` $(literal)");
    const output = runHook(box, input, preload(box, source));
    assert.notEqual(output?.hookSpecificOutput?.permissionDecision, "deny");
    fallbackPrefix(box, "codex", `${quickOptions} `);
    assert.equal(readPeerCapacityReservations(box.env)[0].stagedRequest, undefined);
    const createdFile = path.join(box.root, "created.json");
    assert.equal(fs.existsSync(createArgsFile), fault !== "no companion");
    if (fault !== "no companion") {
      assert.deepEqual(JSON.parse(fs.readFileSync(createArgsFile, "utf8")), [box.env[ENGINES.codex.companionEnv], "transport-create"]);
    }
    assert.equal(fs.existsSync(createdFile), !["no companion", "spawn error", "spawn throw"].includes(fault));
    if (fs.existsSync(createdFile)) {
      const created = JSON.parse(fs.readFileSync(createdFile, "utf8"));
      assert.equal(fs.existsSync(path.dirname(created.file)), false);
      const args = JSON.parse(fs.readFileSync(path.join(box.root, "discard.json"), "utf8"));
      assert.deepEqual(args.slice(1), ["transport-discard", "--raw-args-token", created.token]);
    }
  });
}

test("staged bytes and late brief artifacts retain injected defaults and parent context", (t) => {
  const box = sandbox(t);
  const routing = path.join(box.root, "routing.json");
  fs.writeFileSync(routing, JSON.stringify({
    schemaVersion: 1,
    updatedAt: "2026-01-01T00:00:00.000Z",
    costProfile: "test",
    models: [{ id: "gpt-6.1-sol", lane: "codex", intelligence: 5, taste: 5, cost: 5 }],
    defaults: { codex: { quick: { model: "gpt-6.1-sol", effort: "xhigh" } } }
  }));
  box.env.FUSION_MODEL_ROUTING = routing;
  fs.writeFileSync(box.transcript, `${JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 1000, cache_read_input_tokens: 299000 } } })}\n`);
  const prompt = "--cwd 'isolated worktree' --write -- lane: codex quick · write\ngoal: fix quotes ' \" `code` $(literal) 多字节\nverification: node --test\n";
  const input = event(box, "codex", prompt);
  const output = runHook(box, input);
  const staged = stagedTransport(t, box, "codex", output, "write");
  const expected = `--model gpt-6.1-sol --effort xhigh ${prompt}`;
  assert.equal(fs.readFileSync(staged.file, "utf8"), expected);
  assert.match(output.hookSpecificOutput.additionalContext, /lane default/);
  assert.match(output.systemMessage, /main loop context is 300k tokens/);
  assert.equal(engineRoleFromBrief("codex", expected.slice(expected.indexOf("lane:"))), "quick");
  assert.equal(consume(box, "codex", staged.token).stdout, expected);
  runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "peer-1" } });
  const [record] = readWorkerRecords(box.env);
  assert.ok(record);
  assert.equal(record.description, "codex package");
  assert.equal(record.agentType, ENGINES.codex.rescueAgent);
  assert.equal(record.packageType, "implementation");
  assert.equal(record.companionCwd, path.join(box.root, "isolated worktree"));
  assert.equal(record.parentTranscriptPath, box.transcript);
  assert.equal(record.parentTranscriptBytesAtDispatch, fs.statSync(box.transcript).size);
  assert.equal(record.parentContextTokensAtDispatch, 300000);
  assert.equal(record.briefFile, briefArtifactPath(record, box.env));
  assert.equal(fs.readFileSync(record.briefFile, "utf8"), expected);
  assert.deepEqual(readPeerCapacityReservations(box.env), []);
  runHook(box, { hook_event_name: "SubagentStop", session_id: sessionId, agent_id: "peer-1", agent_type: ENGINES.codex.rescueAgent, cwd: box.root, last_assistant_message: "terminated early due to an API error" }, null, lifecycle);
  const stop = runHook(box, { hook_event_name: "Stop", session_id: sessionId, cwd: box.root }, null, lifecycle);
  assert.match(JSON.stringify(stop), /redispatch/);
  assert.ok(JSON.stringify(stop).includes(record.briefFile));
  assert.equal(fs.readFileSync(record.briefFile, "utf8"), expected);
});

test("read-only Codex wrappers share a checkout with writers across reservation and worker handoff", (t) => {
  const box = sandbox(t);
  const reader = event(box, "codex", "-- lane: codex quick · read-only", { session_id: "reader" });
  const writer = event(box, "codex", "--write -- edit the parser");
  assert.equal(runHook(box, reader).hookSpecificOutput.permissionDecision, "allow");
  assert.equal(runHook(box, writer).hookSpecificOutput.permissionDecision, "allow");
  runHook(box, { ...reader, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "reading" } });
  runHook(box, { ...writer, hook_event_name: "PostToolUse", tool_response: { status: "completed" } });
  assert.equal(runHook(box, writer).hookSpecificOutput.permissionDecision, "allow");
  const otherReader = event(box, "codex", "-- lane: codex quick · read-only", { session_id: "second-reader" });
  const allowed = runHook(box, otherReader).hookSpecificOutput;
  assert.equal(allowed.permissionDecision, "allow");
  assert.equal(allowed.updatedInput, undefined);
  assert.ok(readPeerCapacityReservations(box.env).every((entry) => entry.companionCwd === box.root));
});

test("a contended Codex write delivers one isolated cwd and a merge command", (t) => {
  const box = sandbox(t);
  const repo = path.join(box.root, "main tree");
  fs.mkdirSync(repo);
  initCleanRepo(repo);
  const held = event(box, "codex", "--write -- first edit", { cwd: repo, session_id: "holder" });
  runHook(box, held);
  const prompt = "--cwd='.' --write -- lane: codex flagship · write\nupdate app.mjs and keep --cwd verbatim here.\n";
  const input = event(box, "codex", prompt, { cwd: repo });
  const output = runHook(box, input);
  const reservation = readPeerCapacityReservations(box.env).find((entry) => entry.sessionId === sessionId);
  const worktree = reservation.companionCwd;
  assert.equal(path.dirname(worktree), path.join(repo, ".claude", "worktrees"));
  assert.equal(fs.readFileSync(path.join(worktree, "app.mjs"), "utf8"), fs.readFileSync(path.join(repo, "app.mjs"), "utf8"));
  assert.equal(output.hookSpecificOutput.updatedInput, undefined);
  assert.ok(output.hookSpecificOutput.additionalContext.includes(`After verification, merge it from ${repo} with node '${path.join(repoRoot, "plugins/fusion/scripts/merge-worktree.mjs")}' '${worktree}'`));
  const replay = runHook(box, input);
  assert.equal(replay.hookSpecificOutput.additionalContext, output.hookSpecificOutput.additionalContext);
  const staged = stagedTransport(t, box, "codex", output, "write");
  assert.equal(consume(box, "codex", staged.token).stdout, `--model gpt-6.2-astra --effort xhigh ${prompt.replace("--cwd='.'", `--cwd "${worktree}"`)}`);
  runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "roundtrip-peer" } });
  const [worker] = readWorkerRecords(box.env);
  assert.equal(worker.taskId, path.basename(worktree));
  assert.equal(worker.companionCwd, worktree);

  const unsafe = event(box, "codex", `--write -- update "${repo}/app.mjs"`, { cwd: repo, tool_use_id: "main-path" });
  const rejected = runHook(box, unsafe).hookSpecificOutput;
  assert.equal(rejected.permissionDecision, "deny");
  assert.match(rejected.permissionDecisionReason, /main checkout/);
  assert.deepEqual(fs.readdirSync(path.dirname(worktree)), [path.basename(worktree)]);

  updateWorkerRecord(worker.taskId, box.env, (current) => ({ ...current, transportStatus: "done", finishedAt: new Date().toISOString() }));
  const followup = "--effort max -- check the second edit";
  const continued = runHook(box, { ...input, tool_name: "SendMessage", tool_use_id: "followup", tool_input: { to: worker.agentId, message: followup } });
  assert.match(continued.hookSpecificOutput.additionalContext, /started fresh/);
  assert.equal(continued.hookSpecificOutput.updatedInput, undefined);
  const fresh = stagedTransport(t, box, "codex", continued, "write");
  assert.equal(consume(box, "codex", fresh.token).stdout, `--model gpt-6.2-astra --write --fresh --cwd "${worktree}" ${followup}`);
});

function contendedCheckout(t) {
  const box = sandbox(t);
  const repo = path.join(box.root, "repo");
  fs.mkdirSync(repo);
  initCleanRepo(repo);
  const held = event(box, "codex", "--write -- first edit", { cwd: repo, session_id: "holder" });
  assert.equal(runHook(box, held).hookSpecificOutput.permissionDecision, "allow");
  const input = event(box, "codex", "--write Update --cwd /repo handling", { cwd: repo });
  return { box, repo, input };
}

function assertReleasedCheckout(repo) {
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  assert.equal(git("branch", "--format=%(refname:short)"), "main\n");
  assert.deepEqual(git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")), [`worktree ${repo}`]);
  assert.deepEqual(fs.readdirSync(path.join(repo, ".claude/worktrees")), []);
}

test("boolean companion flags end at the brief and isolation preserves option shaped prose", (t) => {
  const body = "Update --cwd /repo handling";
  for (const flag of ["--write", "--fresh", "--background", "--transport-default-write", "--resume-last"]) {
    const { options, brief } = leadingCompanionOptions(`${flag} ${body}`);
    assert.deepEqual(options, [flag]);
    assert.equal(brief, body);
  }
  const { box, repo, input } = contendedCheckout(t);
  const output = runHook(box, input);
  const { worktree } = readPeerCapacityReservations(box.env).find((entry) => entry.sessionId === sessionId);
  assert.equal(path.dirname(worktree), path.join(repo, ".claude/worktrees"));
  assert.equal(output.hookSpecificOutput.updatedInput, undefined);
  const staged = stagedTransport(t, box, "codex", output, "write");
  assert.equal(consume(box, "codex", staged.token).stdout, `${quickOptions} --cwd ${worktree} --write ${body}`);
  const reader = event(box, "codex", "--write=false Explain --write handling", { cwd: repo, tool_use_id: "reader" });
  assert.equal(runHook(box, reader).hookSpecificOutput.permissionDecision, "allow");
  runHook(box, { ...reader, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "reader" } });
  assert.equal(readWorkerRecords(box.env).find((worker) => worker.agentId === "reader").mode, "consult");
});

for (const fault of ["reservation write", "missing reservation", "prestage throws", "prestage returns null", "guard denial", "PostToolUseFailure"]) {
  test(`an isolated dispatch removes its worktree and branch on ${fault}`, (t) => {
    const { box, repo, input } = contendedCheckout(t);
    const before = readPeerCapacityReservations(box.env);
    const created = path.join(box.root, "created-worktree");
    const source = String.raw`
      const fault = ${JSON.stringify(fault)};
      const exec = childProcess.execFileSync;
      childProcess.execFileSync = (command, args, options) => {
        const result = exec(command, args, options);
        if (command === "git" && args[0] === "worktree" && args[1] === "add") {
          fs.writeFileSync(${JSON.stringify(created)}, args.at(-2));
          if (fault === "missing reservation") fs.writeFileSync(${JSON.stringify(path.join(box.env.FUSION_DATA_DIR, "peer-capacity-reservations.json"))}, ${JSON.stringify(JSON.stringify(before))});
        }
        return result;
      };
      const rename = fs.renameSync;
      fs.renameSync = (source, dest) => {
        if (dest.endsWith("peer-capacity-reservations.json") && fault === "reservation write" && fs.existsSync(${JSON.stringify(created)}) && fs.readFileSync(source, "utf8").includes('"worktree":')) throw new Error("reservation write failed");
        return rename(source, dest);
      };
      const { registerHooks } = await import("node:module");
      registerHooks({ load(url, context, next) {
        if (url.endsWith("/inline-delegation-guard.mjs") && fault === "guard denial") return { format: "module", shortCircuit: true, source: 'export function handleInlineDelegationHook() { return {decision:"deny", reason:"guard denial"}; }' };
        const loaded = next(url, context);
        if (url.endsWith("/lifecycle/dispatch.mjs") && fault.startsWith("prestage ")) {
          const statement = fault === "prestage throws" ? 'throw new Error("staging failed");' : 'return null;';
          return { ...loaded, source: String(loaded.source).replace(/(function prestagePeerPrompt\([^)]*\) \{)/, "$1 " + statement) };
        }
        return loaded;
      }});
    `;
    const pre = runHook(box, input, preload(box, source)).hookSpecificOutput;
    assert.ok(fs.existsSync(created));
    const worktree = fs.readFileSync(created, "utf8");
    if (fault === "PostToolUseFailure") {
      assert.equal(pre.permissionDecision, "allow");
      fs.writeFileSync(path.join(worktree, "untracked"), "partial launch");
      runHook(box, { ...input, hook_event_name: fault });
    } else {
      assert.equal(pre.permissionDecision, "deny");
    }
    assert.equal(fs.existsSync(worktree), false);
    assertReleasedCheckout(repo);
    assert.deepEqual(readPeerCapacityReservations(box.env), before);
  });
}

test("Agent and Task resume options keep their original checkout", (t) => {
  const { box, repo, input } = contendedCheckout(t);
  const before = readPeerCapacityReservations(box.env);
  for (const tool_name of ["Agent", "Task"]) {
    for (const option of ["--resume thread", "--resume=thread", "--resume-last"]) {
      const output = runHook(box, { ...input, tool_name, tool_input: { ...input.tool_input, prompt: `${option} --write -- continue` } }).hookSpecificOutput;
      assert.equal(output.permissionDecision, "deny");
      assert.match(output.permissionDecisionReason, /must stay in its current checkout/);
      assert.equal(output.updatedInput, undefined);
    }
  }
  assert.deepEqual(readPeerCapacityReservations(box.env), before);
  assert.equal(fs.existsSync(path.join(repo, ".claude/worktrees")), false);
});

test("expired reservations reclaim a creation interrupted before or after checkout", (t) => {
  for (const checkpoint of ["before branch", "after branch", "after checkout"]) {
    const { box, repo, input } = contendedCheckout(t);
    const fault = preload(box, `
      const exec = childProcess.execFileSync;
      childProcess.execFileSync = (command, args, options) => {
        const branch = command === "git" && args[0] === "branch";
        const checkout = command === "git" && args[0] === "worktree" && args[1] === "add";
        if (branch && ${checkpoint === "before branch"}) process.exit(0);
        const result = exec(command, args, options);
        if (branch && ${checkpoint === "after branch"} || checkout && ${checkpoint === "after checkout"}) process.exit(0);
        return result;
      };
    `);
    assert.equal(runHook(box, input, fault), null);
    const reservation = readPeerCapacityReservations(box.env).find((entry) => entry.sessionId === sessionId);
    assert.equal(reservation.worktree, path.join(repo, ".claude/worktrees", reservation.launchTaskId));
    const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(Boolean(git("branch", "--list", reservation.launchTaskId)), checkpoint !== "before branch");
    assert.equal(fs.existsSync(reservation.worktree), checkpoint === "after checkout");
    withPeerCapacityReservations(box.env, (entries) => {
      const stale = entries.find((entry) => entry.key === reservation.key);
      stale.at = 0;
      if (checkpoint === "after checkout") delete stale.worktree;
    });
    runHook(box, event(box, "codex", "--write=false read", { cwd: repo, tool_use_id: "next" }));
    assert.equal(fs.existsSync(reservation.worktree), false);
    assert.equal(git("branch", "--list", reservation.launchTaskId), "");
    assert.ok(!git("worktree", "list", "--porcelain").includes(reservation.worktree));
    assert.ok(!readPeerCapacityReservations(box.env).some((entry) => entry.key === reservation.key));
  }
});

test("foreground release and expiry preserve only worktrees claimed at SubagentStart", (t) => {
  for (const release of ["foreground", "expiry"]) {
    for (const claimed of [false, true]) {
      const { box, repo, input } = contendedCheckout(t);
      const allowed = runHook(box, input).hookSpecificOutput;
      assert.equal(allowed.permissionDecision, "allow");
      const { worktree, stagedRequest } = readPeerCapacityReservations(box.env).find((entry) => entry.sessionId === sessionId);
      if (claimed) assert.ok(start(box, "codex").includes(stagedRequest.token));
      if (release === "foreground") {
        runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { status: "completed" } });
      } else {
        withPeerCapacityReservations(box.env, (entries) => { entries.find((entry) => entry.sessionId === sessionId).at = 0; });
        runHook(box, event(box, "codex", "--write=false read", { cwd: repo, tool_use_id: "next" }));
      }
      assert.equal(fs.existsSync(worktree), claimed);
      assert.equal(consume(box, "codex", stagedRequest.token).status === 0, claimed);
      if (claimed) assert.equal(execFileSync("git", ["branch", "--show-current"], { cwd: worktree, encoding: "utf8" }).trim(), path.basename(worktree));
      else assertReleasedCheckout(repo);
    }
  }
});

test("an async handoff keeps its worktree for a late SubagentStart", (t) => {
  const { box, input } = contendedCheckout(t);
  runHook(box, input);
  const { worktree } = readPeerCapacityReservations(box.env).find((entry) => entry.sessionId === sessionId);
  runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { toolUseResult: { status: "async_launched", agentId: "late" } } });
  assert.ok(fs.existsSync(worktree));
  const token = start(box, "codex", "late").match(/^fusion-staged-token: ([a-f0-9]{48})/)[1];
  assert.ok(consume(box, "codex", token).stdout.includes(`--cwd ${worktree}`));
});

test("a failed reservation update releases its slot even when Git cleanup fails", (t) => {
  const { box, input } = contendedCheckout(t);
  const before = readPeerCapacityReservations(box.env);
  const fault = preload(box, `
    let created = false;
    const exec = childProcess.execFileSync;
    childProcess.execFileSync = (command, args, options) => {
      if (command === "git" && args[0] === "worktree" && args[1] === "remove") throw new Error("cleanup failed");
      const result = exec(command, args, options);
      if (command === "git" && args[0] === "worktree" && args[1] === "add") created = true;
      return result;
    };
    const rename = fs.renameSync;
    fs.renameSync = (source, dest) => {
      if (created && dest.endsWith("peer-capacity-reservations.json")) {
        created = false;
        throw new Error("reservation update failed");
      }
      return rename(source, dest);
    };
  `);
  assert.equal(runHook(box, input, fault).hookSpecificOutput.permissionDecision, "deny");
  assert.match(fs.readFileSync(path.join(box.env.FUSION_DATA_DIR, "worker-lifecycle-errors.jsonl"), "utf8"), /cleanup failed/);
  assert.deepEqual(readPeerCapacityReservations(box.env), before);
});

test("a resume keeps its occupied cwd and failed fresh SendMessage dispatches remove isolation", (t) => {
  const { box, repo, input } = contendedCheckout(t);
  runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "peer" } });
  const [worker] = readWorkerRecords(box.env);
  updateWorkerRecord(worker.taskId, box.env, (record) => ({ ...record, transportStatus: "done", finishedAt: new Date().toISOString() }));
  const send = { ...input, tool_name: "SendMessage", tool_use_id: "followup", tool_input: { to: "peer", message: "--resume=session --write -- continue" } };
  const denied = runHook(box, send).hookSpecificOutput;
  assert.equal(denied.permissionDecision, "deny");
  assert.match(denied.permissionDecisionReason, /writer/);
  assert.equal(fs.existsSync(path.join(repo, ".claude/worktrees")), false);
  const before = readPeerCapacityReservations(box.env);
  send.tool_input.message = "--fresh --write -- continue";
  for (const failure of [{ hook_event_name: "PostToolUseFailure" }, { hook_event_name: "PostToolUse", tool_response: { success: false } }]) {
    assert.equal(runHook(box, send).hookSpecificOutput.permissionDecision, "allow");
    const { worktree } = readPeerCapacityReservations(box.env).find((entry) => entry.taskId === worker.taskId);
    assert.ok(fs.existsSync(worktree));
    const retry = { ...send, tool_input: { ...send.tool_input, message: "--resume session --write -- continue" } };
    assert.equal(runHook(box, retry).hookSpecificOutput.permissionDecision, "deny");
    assert.ok(fs.existsSync(worktree));
    runHook(box, { ...send, ...failure });
    assertReleasedCheckout(repo);
    assert.deepEqual(readPeerCapacityReservations(box.env), before);
    assert.equal(readWorkerRecords(box.env)[0].pendingPeerMessages, undefined);
  }
});

test("failure after SubagentStart preserves the worktree delivered to a writer", (t) => {
  for (const continuation of [false, true]) {
    const { box, input } = contendedCheckout(t);
    let launch = input;
    if (continuation) {
      runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "roundtrip-peer" } });
      const [worker] = readWorkerRecords(box.env);
      updateWorkerRecord(worker.taskId, box.env, (record) => ({ ...record, transportStatus: "done", finishedAt: new Date().toISOString() }));
      launch = { ...input, tool_name: "SendMessage", tool_use_id: "followup", tool_input: { to: "roundtrip-peer", message: "--fresh --write -- continue" } };
    }
    const output = runHook(box, launch);
    const { worktree } = readPeerCapacityReservations(box.env).find((entry) => entry.sessionId === sessionId);
    const staged = stagedTransport(t, box, "codex", output, "write");
    assert.equal(consume(box, "codex", staged.token).status, 0);
    const edit = path.join(worktree, "result");
    fs.writeFileSync(edit, "write completed");
    runHook(box, { ...launch, hook_event_name: "PostToolUseFailure" });
    assert.equal(fs.readFileSync(edit, "utf8"), "write completed");
    assert.equal(execFileSync("git", ["branch", "--show-current"], { cwd: worktree, encoding: "utf8" }).trimEnd(), path.basename(worktree));
    if (continuation) assert.equal(readWorkerRecords(box.env)[0].companionCwd, worktree);
  }
});

test("failed worktree creation releases only the new reservation", (t) => {
  const box = sandbox(t);
  const repo = path.join(box.root, "unborn");
  fs.mkdirSync(repo);
  const init = spawnSync("git", ["init", "-q"], { cwd: repo, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const held = event(box, "codex", "--write -- first edit", { cwd: repo });
  assert.equal(runHook(box, held).hookSpecificOutput.permissionDecision, "allow");
  const before = readPeerCapacityReservations(box.env);
  const next = event(box, "codex", "--write -- second edit", { cwd: repo, tool_use_id: "second" });
  const denied = runHook(box, next).hookSpecificOutput;
  assert.equal(denied.permissionDecision, "deny");
  assert.match(denied.permissionDecisionReason, /Could not dispatch to an isolated worktree/);
  assert.deepEqual(readPeerCapacityReservations(box.env), before);
});

test("over pace Codex dispatches prestage the service tier override", (t) => {
  const box = sandbox(t);
  box.env.CODEX_HOME = path.join(box.root, "codex-home");
  const sessions = path.join(box.env.CODEX_HOME, "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const observedAt = Math.floor(Date.now() / 1000);
  const primary = { used_percent: 79, window_minutes: 10080, resets_at: observedAt + 5 * 24 * 60 * 60 };
  fs.writeFileSync(path.join(sessions, "rollout-quota.jsonl"), `${JSON.stringify({
    timestamp: new Date(observedAt * 1000).toISOString(),
    type: "event_msg",
    payload: { type: "token_count", rate_limits: { plan_type: "pro", primary } }
  })}\n`);

  const prompt = "--write -- lane: codex flagship · write\ngoal: repair\n";
  const output = runHook(box, event(box, "codex", prompt));
  const staged = stagedTransport(t, box, "codex", output, "write");
  const expected = `--model gpt-6.2-astra --effort high --service-tier none ${prompt}`;
  assert.match(output.hookSpecificOutput.additionalContext, /Lowered effort from xhigh to high because Codex is over pace/);
  assert.equal(fs.readFileSync(staged.file, "utf8"), expected);
  assert.equal(readPeerCapacityReservations(box.env)[0].originalPrompt, expected);
  assert.equal(consume(box, "codex", staged.token).stdout, expected);
  runHook(box, { ...event(box, "codex", prompt), hook_event_name: "PostToolUse", tool_response: { status: "completed" } });
  const explicit = `--effort=xhigh ${prompt}`;
  const kept = runHook(box, event(box, "codex", explicit));
  const stagedExplicit = stagedTransport(t, box, "codex", kept, "write");
  assert.equal(consume(box, "codex", stagedExplicit.token).stdout, `--model gpt-6.2-astra --service-tier none ${explicit}`);
  assert.doesNotMatch(kept.hookSpecificOutput.additionalContext, /Lowered effort/);
});

test("over pace quick Codex dispatches stage on Codex at a lower effort", (t) => {
  const box = sandbox(t);
  box.env.CURSOR_AGENT_BIN = fileURLToPath(new URL("./fake-devin", import.meta.url));
  box.env.DEVIN_BIN = box.env.CURSOR_AGENT_BIN;
  box.env.CODEX_HOME = path.join(box.root, "codex-home");
  const sessions = path.join(box.env.CODEX_HOME, "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const observedAt = Math.floor(Date.now() / 1000);
  const primary = { used_percent: 79, window_minutes: 10080, resets_at: observedAt + 5 * 24 * 60 * 60 };
  fs.writeFileSync(path.join(sessions, "rollout-quota.jsonl"), `${JSON.stringify({
    timestamp: new Date(observedAt * 1000).toISOString(),
    type: "event_msg",
    payload: { type: "token_count", rate_limits: { plan_type: "pro", primary } }
  })}\n`);
  const prompt = "--write -- lane: codex quick · write\ngoal: repair\n";
  const output = runHook(box, event(box, "codex", prompt));
  assert.equal(output.hookSpecificOutput.permissionDecision, "allow");
  const staged = stagedTransport(t, box, "codex", output, "write");
  assert.equal(consume(box, "codex", staged.token).stdout, `--model gpt-6.2-sol --effort medium --service-tier none ${prompt}`);
});

test("large flagship writes stage transport", (t) => {
  const box = sandbox(t);
  const output = runHook(box, event(box, "codex", `--write --model gpt-6-astra -- ${"x".repeat(3000)}`));
  assert.equal(output.hookSpecificOutput.permissionDecision, "allow");
  assert.equal(readPeerCapacityReservations(box.env).length, 1);
  assert.equal(fs.readdirSync(box.root).some((name) => name.includes("-companion-input-")), true);
});

test("an async launch released before its SubagentStart still delivers its staged request and keeps its claims", (t) => {
  const box = sandbox(t);
  const input = event(box, "devin", "-- devin-role: diversity | acceptance: exact marker line\nReply with the marker.");
  runHook(box, input);
  const transcript = userMessage(box, "late-peer", input.tool_input.prompt);
  fs.writeFileSync(transcript.replace(".jsonl", ".meta.json"), JSON.stringify({ toolUseId: input.tool_use_id }));
  const post = runHook(box, { ...input, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "late-peer" } });
  assert.doesNotMatch(post?.hookSpecificOutput?.additionalContext ?? "", /defaults were not applied/i);
  const context = start(box, "devin", "late-peer");
  assert.match(context, /^fusion-staged-token: [a-f0-9]{48}\nmode: read-only$/);
  const [record] = readWorkerRecords(box.env);
  assert.equal(record.pendingPeerLaunch, undefined);
  assert.ok(record.requestedModel);
});
