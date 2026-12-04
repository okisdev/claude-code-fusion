import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { messageTag, tagMessage } from "../plugins/fusion/scripts/lib/user-messages.mjs";
import { withClaudeQuotaFailure } from "../plugins/fusion/scripts/lib/lifecycle/collection.mjs";
import {
  createWorkerRecord,
  readWorkerSessionState,
  readPeerCapacityReservations,
  readWorkerRecords,
  updateWorkerRecord,
} from "../plugins/fusion/scripts/lib/worker-state.mjs";
import { engineInfraDenial, validateWorkerBrief } from "../plugins/fusion/scripts/lib/lifecycle/dispatch.mjs";
import { workerLimits } from "../plugins/fusion/scripts/lib/lifecycle/budget.mjs";
import {
  brief,
  collectorPrompt,
  dispatch,
  envFor,
  handbackWorker,
  record,
  repoRoot,
  routingFixture,
  run,
  sandbox,
  stop,
} from "./lib/fusion-worker-lifecycle-fixtures.mjs";

test("a tracked launch cap refusal settles infrastructure failure before Stop", (t) => {
  const box = sandbox(t);
  const workerDispatch = dispatch(box);
  run(box, workerDispatch);
  const refusal = run(box, {
    ...workerDispatch,
    hook_event_name: "PostToolUseFailure",
    tool_name: "Task",
    tool_response: { is_error: true, content: "Concurrent subagent limit reached. You can run 20 subagents at once." }
  }, { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "7" });
  assert.strictEqual(JSON.parse(refusal.stdout).hookSpecificOutput.additionalContext, tagMessage("worker-lifecycle.launch-cap-advisory", "The harness refused this launch: at most 7 subagents run at once (CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, default 20) and 0 Fusion tasks are in flight in this session. Relaunch after a completion notification instead of retrying now."));
  const settled = record(box);
  assert.strictEqual(settled.transportStatus, "failed");
  assert.strictEqual(settled.failureKind, "launch");
  assert.strictEqual(settled.acceptance, "rejected");
  assert.strictEqual(settled.acceptanceSource, "lifecycle");
  assert.strictEqual(settled.acceptanceReason, "launch refused by the concurrent subagent cap; nothing ran");
  assert.ok(settled.acceptanceRecordedAt);
  assert.strictEqual(settled.infraFailure, true);
  assert.strictEqual(stop(box).stdout, "");
});

test("launch cap refusals without a tracked dispatch still report the session count and default cap", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box));
  for (const configuredCap of ["0", "7oops"]) {
    const refusal = run(box, {
      hook_event_name: "PostToolUseFailure",
      session_id: "session-1",
      cwd: box.cwd,
      tool_use_id: "untracked",
      tool_name: "Agent",
      tool_input: { subagent_type: "other:agent" },
      error: "Concurrent subagent limit reached"
    }, { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: configuredCap });
    assert.strictEqual(JSON.parse(refusal.stdout).hookSpecificOutput.additionalContext, tagMessage("worker-lifecycle.launch-cap-advisory", "The harness refused this launch: at most 20 subagents run at once (CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, default 20) and 1 Fusion tasks are in flight in this session. Relaunch after a completion notification instead of retrying now."));
  }
  assert.strictEqual(record(box).transportStatus, "dispatching");
});

test("brief sizing hints scale dispatch limits", (t) => {
  const cases = [
    ["SMALL", { wallClockMs: 1_200_000, stallMs: 300_000, maxTurns: 50, maxOutputTokens: 96_000, maxUncachedTokens: 480_000 }],
    ["StAnDaRd", { wallClockMs: 2_400_000, stallMs: 600_000, maxTurns: 100, maxOutputTokens: 192_000, maxUncachedTokens: 960_000 }],
    ["large", { wallClockMs: 4_800_000, stallMs: 1_200_000, maxTurns: 200, maxOutputTokens: 384_000, maxUncachedTokens: 1_920_000 }]
  ];

  for (const [sizing, limits] of cases) {
    const box = sandbox(t);
    const launch = run(box, dispatch(box, { prompt: `${brief()}sizing: ${sizing}\n` }));
    assert.strictEqual(JSON.parse(launch.stdout).hookSpecificOutput.permissionDecision, "allow");
    assert.deepStrictEqual(record(box).limits, limits);
  }
});

test("brief sizing validation rejects invalid and repeated values", () => {
  const invalid = validateWorkerBrief(`${brief()}sizing: extra-large\n`, "fusion:claude-worker");
  assert.strictEqual(invalid.ok, false);
  assert.match(invalid.reason, /small.*standard.*large/);

  const repeated = validateWorkerBrief(`${brief()}sizing: small\nsizing: large\n`, "fusion:claude-worker");
  assert.strictEqual(repeated.ok, false);
  assert.match(repeated.reason, /may appear once/);
});

test("brief validation reports every missing envelope line with a copyable template", () => {
  const empty = validateWorkerBrief("implement the task", "fusion:claude-worker");
  assert.strictEqual(empty.ok, false);
  assert.match(empty.reason, /missing required lines: goal:, verification: or acceptance:\./);
  assert.match(empty.reason, /\n\ngoal: <task goal>\nverification: <check or acceptance criterion>$/);
  const partial = validateWorkerBrief("fusion-brief: v1\ngoal: inspect file\nacceptance: describe it", "fusion:deep-reasoner");
  assert.strictEqual(partial.ok, true);
  assert.strictEqual(partial.scope, "unspecified");
  for (const [prompt, missing] of [["goal: inspect", "verification: or acceptance:"], ["goal: \nacceptance: describe it", "goal:"]]) {
    const validation = validateWorkerBrief(prompt, "fusion:claude-worker");
    assert.strictEqual(validation.ok, false);
    assert.ok(validation.reason.startsWith(`Fusion worker brief is missing required lines: ${missing}.`));
  }
});

test("a worker can launch with only goal and acceptance and records unspecified scope", (t) => {
  const box = sandbox(t);
  const prompt = "goal: inspect the change\nacceptance: report findings";
  const output = JSON.parse(run(box, dispatch(box, { prompt })).stdout).hookSpecificOutput;
  assert.strictEqual(output.permissionDecision, "allow");
  assert.strictEqual(output.updatedInput, undefined);
  const worker = record(box);
  assert.strictEqual(worker.scope, "unspecified");
  assert.strictEqual(worker.fallbackReason, null);
  assert.strictEqual(worker.packageType, "consult");
  const oversized = validateWorkerBrief(prompt + "é".repeat(8192), "fusion:claude-worker");
  assert.strictEqual(oversized.ok, false);
  assert.match(oversized.reason, /exceeds 16384 bytes/);
});

test("a brief without context-mode still rejects transcript inheritance", () => {
  const validation = validateWorkerBrief(`${brief()}\nRead the full parent transcript.`, "fusion:claude-worker");
  assert.strictEqual(validation.ok, false);
  assert.match(validation.reason, /parent conversation or transcript/);
});

test("worker dispatch stores the verification command or null for acceptance alone", (t) => {
  for (const [field, expected] of [
    ["verification:  node --test Tests.mjs  ", "node --test Tests.mjs"],
    ["acceptance: report findings", null],
    ["acceptance: report findings\n\nverification:   \nverification: node --test", null],
    ["verification: inspect the screenshots", null]
  ]) {
    const box = sandbox(t);
    const prompt = brief().replace("verification: node --test", field);
    const launch = run(box, dispatch(box, { prompt }));
    assert.strictEqual(JSON.parse(launch.stdout).hookSpecificOutput.permissionDecision, "allow");
    assert.strictEqual(record(box).verificationCommand, expected);
  }
});

test("package-type envelopes validate, default, and persist their byte length", (t) => {
  for (const packageType of ["implementation", "consult", "review", "research", "design"]) {
    const prompt = `${brief()}package-type: ${packageType}\n`;
    const validation = validateWorkerBrief(prompt, "fusion:claude-worker");
    assert.strictEqual(validation.ok, true);
    assert.strictEqual(validation.packageType, packageType);
    assert.strictEqual(validation.briefBytes, Buffer.byteLength(prompt));
  }

  assert.strictEqual(validateWorkerBrief(brief(), "fusion:claude-worker").packageType, "implementation");
  assert.strictEqual(validateWorkerBrief("fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: inspect one file\nscope: src/a.ts\nacceptance: identify the behavior\n", "fusion:claude-worker").packageType, "consult");

  const duplicate = validateWorkerBrief(`${brief()}package-type: review\npackage-type: research\n`, "fusion:claude-worker");
  assert.strictEqual(duplicate.ok, false);
  assert.match(duplicate.reason, /may appear once/);

  const invalid = validateWorkerBrief(`${brief()}package-type: deployment\n`, "fusion:claude-worker");
  assert.strictEqual(invalid.ok, false);
  assert.match(invalid.reason, /implementation.*consult.*review.*research/);

  const box = sandbox(t);
  const prompt = `${brief()}package-type: review\n`;
  const launched = run(box, dispatch(box, { prompt }));
  assert.strictEqual(JSON.parse(launched.stdout).hookSpecificOutput.permissionDecision, "allow");
  assert.strictEqual(record(box).packageType, "review");
  assert.strictEqual(record(box).briefBytes, Buffer.byteLength(prompt));

  const peerCases = [
    ["rescue prompt --write", "implementation"],
    ["rescue prompt --transport-default-write", "implementation"],
    ["rescue prompt --write\npackage-type: review", "review"],
    ["bounded peer consult", "consult"],
    ["rescue prompt -- --write", "consult"]
  ];
  for (const [peerPrompt, packageType] of peerCases) {
    const peer = sandbox(t);
    const peerDispatch = dispatch(peer, { subagent_type: "codex:codex-rescue", prompt: peerPrompt });
    run(peer, peerDispatch);
    run(peer, {
      ...peerDispatch,
      hook_event_name: "PostToolUse",
      tool_response: { isAsync: true, status: "async_launched", agentId: `peer-package-${packageType}` }
    });
    assert.strictEqual(record(peer).packageType, packageType);
  }
});

test("verification manifest advisories identify missing suites and stay silent for complete verification", (t) => {
  const incomplete = sandbox(t);
  const prompt = "fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: update plugins/fusion/scripts/worker-lifecycle.mjs\nscope: plugins/fusion/scripts/worker-lifecycle.mjs\nverification: node --test tests/fusion-worker-lifecycle*.test.mjs\n";
  const launched = JSON.parse(run(incomplete, dispatch(incomplete, { prompt })).stdout).hookSpecificOutput;
  assert.strictEqual(launched.permissionDecision, "allow");
  assert.match(launched.additionalContext, /Verification advisory/);
  assert.match(launched.additionalContext, /tests\/agent-budget-consistency\.test\.mjs/);
  assert.match(launched.additionalContext, /tests\/codex-wrapper-contract\.test\.mjs/);
  assert.strictEqual(launched.additionalContext.match(/Verification advisory/g).length, 1);

  const complete = sandbox(t);
  const completePrompt = `${prompt.trimEnd()} tests/agent-budget-consistency.test.mjs tests/codex-wrapper-contract.test.mjs\n`;
  const completeLaunch = JSON.parse(run(complete, dispatch(complete, { prompt: completePrompt })).stdout).hookSpecificOutput;
  assert.strictEqual(completeLaunch.permissionDecision, "allow");
  assert.strictEqual(completeLaunch.additionalContext, undefined);
});

test("verification manifest failures are silent and the environment override supplies requirements", (t) => {
  const missing = sandbox(t);
  const prompt = "fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: update plugins/fusion/scripts/worker-lifecycle.mjs\nscope: plugins/fusion/scripts/worker-lifecycle.mjs\nverification: node --test\n";
  const missingLaunch = JSON.parse(run(missing, dispatch(missing, { prompt }), { FUSION_VERIFICATION_MANIFEST: path.join(missing.root, "missing-manifest.json") }).stdout).hookSpecificOutput;
  assert.strictEqual(missingLaunch.permissionDecision, "allow");
  assert.strictEqual(missingLaunch.additionalContext, undefined);

  const overridden = sandbox(t);
  const manifest = path.join(overridden.root, "verification-manifest.json");
  fs.writeFileSync(manifest, JSON.stringify([{ paths: ["src/custom.mjs"], suites: ["tests/custom.test.mjs"] }]));
  const overridePrompt = "fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: update src/custom.mjs\nscope: src/custom.mjs\nverification: node --test\n";
  const overrideLaunch = JSON.parse(run(overridden, dispatch(overridden, { prompt: overridePrompt }), { FUSION_VERIFICATION_MANIFEST: manifest }).stdout).hookSpecificOutput;
  assert.strictEqual(overrideLaunch.permissionDecision, "allow");
  assert.match(overrideLaunch.additionalContext, /tests\/custom\.test\.mjs/);
});

test("oversized briefs without sizing advise a large package and combine with verification coverage", (t) => {
  const sizing = sandbox(t);
  const oversizedPrompt = `${brief()}${"x".repeat(8_193)}\n`;
  const sizingLaunch = JSON.parse(run(sizing, dispatch(sizing, { prompt: oversizedPrompt })).stdout).hookSpecificOutput;
  assert.strictEqual(sizingLaunch.permissionDecision, "allow");
  assert.match(sizingLaunch.additionalContext, /Sizing advisory/);
  assert.match(sizingLaunch.additionalContext, /sizing: large/);
  assert.match(sizingLaunch.additionalContext, /split the package/);

  const combined = sandbox(t);
  const combinedPrompt = `fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: update plugins/fusion/scripts/worker-lifecycle.mjs\nscope: plugins/fusion/scripts/worker-lifecycle.mjs\nverification: node --test tests/fusion-worker-lifecycle*.test.mjs\n${"x".repeat(8_193)}\n`;
  const combinedLaunch = JSON.parse(run(combined, dispatch(combined, { prompt: combinedPrompt })).stdout).hookSpecificOutput;
  assert.strictEqual(combinedLaunch.permissionDecision, "allow");
  assert.match(combinedLaunch.additionalContext, /Verification advisory/);
  assert.match(combinedLaunch.additionalContext, /Sizing advisory/);
  assert.strictEqual(combinedLaunch.additionalContext.match(/Verification advisory/g).length, 1);
});

function completePeer(box, payload) {
  run(box, { ...payload, hook_event_name: "PostToolUse", tool_response: { status: "completed", content: [{ type: "text", text: "done" }] } });
}

test("parent context advisory fires once at 250k and once at 800k across peer dispatches", (t) => {
  const box = sandbox(t);
  const usage = (tokens) => fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 1000, cache_read_input_tokens: tokens - 1500, cache_creation_input_tokens: 500 } } })}\n`);
  usage(250000);
  fs.appendFileSync(box.transcript, JSON.stringify({ type: "api-request-blob", data: "x".repeat(600_000) }) + "\n");
  const atThreshold = run(box, dispatch(box));
  assert.match(JSON.parse(atThreshold.stdout).systemMessage, /main loop context is 250k tokens/);
  assert.strictEqual(JSON.parse(atThreshold.stdout).hookSpecificOutput.additionalContext, undefined);
  assert.strictEqual(readWorkerRecords(envFor(box))[0].parentContextTokensAtDispatch, 250000);

  usage(601000);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "assistant", isSidechain: true, message: { usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })}\n`);
  fs.appendFileSync(box.transcript, [
    { type: "user", message: { content: "<command-message>codex:rescue</command-message>\n<command-name>/codex:rescue</command-name>\n<command-args>repair</command-args>" } },
    { type: "user", isMeta: true, message: { content: [{ type: "text", text: "Run the Codex rescue workflow." }] } }
  ].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  const peer = run(box, { ...dispatch(box), tool_use_id: "peer-1", tool_input: { subagent_type: "codex:codex-rescue", prompt: "plain peer brief" } });
  completePeer(box, { ...dispatch(box), tool_use_id: "peer-1", tool_input: { subagent_type: "codex:codex-rescue", prompt: "plain peer brief" } });
  assert.strictEqual(peer.stdout, "");
  assert.strictEqual(readWorkerSessionState("session-1", envFor(box)).parentContextAdvisorySent, true);

  const repeated = run(box, { ...dispatch(box), tool_use_id: "peer-2", tool_input: { subagent_type: "codex:codex-rescue", prompt: "lane: codex quick\ngoal: repair" } }, routingFixture(box));
  completePeer(box, { ...dispatch(box), tool_use_id: "peer-2", tool_input: { subagent_type: "codex:codex-rescue", prompt: "lane: codex quick\ngoal: repair" } });
  assert.match(JSON.parse(repeated.stdout).hookSpecificOutput.additionalContext, /lane default/);
  assert.strictEqual(JSON.parse(repeated.stdout).systemMessage, undefined);

  usage(299999);
  const compacted = run(box, { ...dispatch(box), tool_use_id: "tool-2" });
  assert.strictEqual(JSON.parse(compacted.stdout).systemMessage, undefined);
  assert.strictEqual(readWorkerSessionState("session-1", envFor(box)).parentContextAdvisorySent, true);

  usage(601000);
  const injected = run(box, { ...dispatch(box), tool_use_id: "peer-3", tool_input: { subagent_type: "codex:codex-rescue", prompt: "lane: codex quick\ngoal: repair" } }, routingFixture(box));
  completePeer(box, { ...dispatch(box), tool_use_id: "peer-3", tool_input: { subagent_type: "codex:codex-rescue", prompt: "lane: codex quick\ngoal: repair" } });
  const injectedContext = JSON.parse(injected.stdout).hookSpecificOutput.additionalContext;
  assert.match(injectedContext, /lane default/);
  assert.strictEqual(JSON.parse(injected.stdout).systemMessage, undefined);

  usage(299999);
  run(box, { ...dispatch(box), tool_use_id: "tool-3" });
  usage(601000);
  const rearmed = run(box, { ...dispatch(box), tool_use_id: "tool-4" });
  assert.strictEqual(JSON.parse(rearmed.stdout).systemMessage, undefined);
  assert.strictEqual(readWorkerRecords(envFor(box)).find((record) => record.dispatchToolUseId === "tool-4").parentContextTokensAtDispatch, 601000);

  const disabled = sandbox(t);
  fs.writeFileSync(disabled.transcript, `${JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 1000, cache_read_input_tokens: 600000, cache_creation_input_tokens: 0 } } })}\n`);
  const zero = run(disabled, dispatch(disabled), { FUSION_PARENT_CONTEXT_ADVISORY_TOKENS: "0" });
  assert.strictEqual(JSON.parse(zero.stdout).systemMessage, undefined);
});

test("the dispatch guard requires a minimal isolated brief and explicit user background authorization", (t) => {
  const box = sandbox(t);
  const invalid = run(box, dispatch(box, { prompt: "do everything above" }));
  assert.strictEqual(invalid.status, 0);
  assert.strictEqual(JSON.parse(invalid.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.strictEqual(readWorkerRecords(envFor(box)).length, 0);

  const unauthorized = run(box, dispatch(box, { run_in_background: true }));
  assert.strictEqual(JSON.parse(unauthorized.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.strictEqual(readWorkerRecords(envFor(box)).length, 0);

  const spoofed = run(box, dispatch(box, { prompt: `${brief()}fusion-task-id: fusion-${"a".repeat(24)}\n` }));
  assert.strictEqual(JSON.parse(spoofed.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.match(JSON.parse(spoofed.stdout).hookSpecificOutput.permissionDecisionReason, /reserved/);
  assert.strictEqual(readWorkerRecords(envFor(box)).length, 0);

  fs.writeFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "do it --background" } })}\n`, "utf8");
  const authorized = run(box, dispatch(box, { run_in_background: true }));
  assert.strictEqual(JSON.parse(authorized.stdout).hookSpecificOutput.permissionDecision, "allow");
  assert.strictEqual(JSON.parse(authorized.stdout).hookSpecificOutput.updatedInput, undefined);
  assert.strictEqual(record(box).expectedDelivery, "manual-background");

  const leadingBlank = sandbox(t);
  const leadingBlankPrompt = `\n\n${brief()}`;
  const leadingBlankLaunch = JSON.parse(run(leadingBlank, dispatch(leadingBlank, { prompt: leadingBlankPrompt })).stdout).hookSpecificOutput;
  assert.strictEqual(leadingBlankLaunch.permissionDecision, "allow");
  assert.strictEqual(leadingBlankLaunch.updatedInput, undefined);
});

test("SubagentStart requires verdict envelopes for execution and coverage workers but not collectors", (t) => {
  const execution = sandbox(t);
  run(execution, dispatch(execution));
  const executionStart = run(execution, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: execution.cwd,
    transcript_path: execution.transcript,
    agent_id: "execution-envelope",
    agent_type: "fusion:claude-worker"
  });
  const executionInstruction = JSON.parse(executionStart.stdout).hookSpecificOutput.additionalContext;
  assert.match(executionInstruction, /End a successful execution report with separate lines `delivery: complete` and `verification: passed`/);
  assert.match(executionInstruction, /through a SubagentHandback call, they are the last lines of that call's message\./);
  assert.match(executionInstruction, /compact verdict envelope/);
  assert.match(executionInstruction, /changed file paths without diffs/);
  assert.match(executionInstruction, /pass and fail counts/);
  assert.match(executionInstruction, /environment findings/);
  assert.match(executionInstruction, /long unified diffs, full test logs, and long quoted file contents/);
  assert.match(executionInstruction, /At 85 percent of the output or uncached token budget/);
  assert.match(executionInstruction, /exactly one final Write of the deliverable is permitted/);
  assert.match(executionInstruction, /Write your deliverable artifact to a file early, before deep work, and keep updating it; your final message names its path, and a budget death must still leave a readable artifact\./);
  assert.ok(executionInstruction.endsWith(messageTag("worker-lifecycle.subagent-start-context")));

  const coverage = sandbox(t);
  run(coverage, dispatch(coverage, {
    subagent_type: "fusion:trivial-worker",
    prompt: "fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: inspect one file\nscope: src/a.ts\nacceptance: identify the behavior\n"
  }));
  const coverageStart = run(coverage, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: coverage.cwd,
    transcript_path: coverage.transcript,
    agent_id: "coverage-envelope",
    agent_type: "fusion:trivial-worker"
  });
  const coverageInstruction = JSON.parse(coverageStart.stdout).hookSpecificOutput.additionalContext;
  assert.match(coverageInstruction, /End the completed analysis with separate lines `delivery: complete` and `coverage: complete`/);
  assert.match(coverageInstruction, /compact verdict envelope/);
  assert.match(coverageInstruction, /Write your deliverable artifact to a file early, before deep work, and keep updating it; your final message names its path, and a budget death must still leave a readable artifact\./);

  const collector = sandbox(t);
  const peerJobId = "a".repeat(32);
  run(collector, dispatch(collector, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("codex", peerJobId) }));
  const collectorStart = run(collector, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: collector.cwd,
    transcript_path: collector.transcript,
    agent_id: "collector-envelope",
    agent_type: "fusion:job-collector"
  });
  const collectorInstruction = JSON.parse(collectorStart.stdout).hookSpecificOutput.additionalContext;
  assert.match(collectorInstruction, /Return the collector command output exactly, including its terminal `collector:` marker/);
  assert.doesNotMatch(collectorInstruction, /compact verdict envelope|changed file paths without diffs/);
  assert.doesNotMatch(collectorInstruction, /Write your deliverable artifact to a file early/);
});

test("claude-worker shares the fast worker lifecycle tier and hook matchers", (t) => {
  const box = sandbox(t);
  const launch = run(box, dispatch(box, { subagent_type: "fusion:claude-worker" }));
  assert.strictEqual(JSON.parse(launch.stdout).hookSpecificOutput.permissionDecision, "allow");
  assert.strictEqual(record(box).agentType, "fusion:claude-worker");
  assert.deepStrictEqual(record(box).limits, workerLimits("fusion:claude-worker", envFor(box)));

  const started = run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "claude-worker-start",
    agent_type: "fusion:claude-worker"
  });
  assert.match(JSON.parse(started.stdout).hookSpecificOutput.additionalContext, /Write your deliverable artifact to a file early/);

  const hooks = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugins", "fusion", "hooks", "hooks.json"), "utf8")).hooks;
  for (const event of ["SubagentStart", "SubagentStop"]) {
    assert.ok(hooks[event].some((group) => new RegExp(group.matcher).test("fusion:claude-worker")), event);
    assert.ok(hooks[event].some((group) => new RegExp(group.matcher).test("fusion:claude-worker")), event);
  }
  const compactCommand = hooks.SessionStart.find((group) => group.matcher === "compact")?.hooks?.[0]?.command;
  assert.match(compactCommand, /node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/session-start\.mjs" --compact$/);
  const compactEcho = /echo '([^']+)'/.exec(compactCommand)?.[1];
  assert.ok(compactEcho?.endsWith(messageTag("session.compact-reposture")));
});

test("parallel same-type workers correlate by harness tool use ids even when they start out of order", (t) => {
  const box = sandbox(t);
  const firstDispatch = dispatch(box);
  firstDispatch.tool_use_id = "tool-first";
  firstDispatch.tool_input.description = "first";
  const secondDispatch = dispatch(box);
  secondDispatch.tool_use_id = "tool-second";
  secondDispatch.tool_input.description = "second";
  for (const input of [firstDispatch, secondDispatch]) {
    assert.strictEqual(JSON.parse(run(box, input).stdout).hookSpecificOutput.permissionDecision, "allow");
  }
  const firstPrompt = firstDispatch.tool_input.prompt;
  const secondPrompt = secondDispatch.tool_input.prompt;
  const directory = path.join(path.dirname(box.transcript), "session-1", "subagents");
  const firstTranscript = path.join(directory, "agent-agent-first.jsonl");
  const secondTranscript = path.join(directory, "agent-agent-second.jsonl");
  fs.mkdirSync(path.dirname(firstTranscript), { recursive: true });
  fs.writeFileSync(path.join(directory, "agent-agent-second.meta.json"), JSON.stringify({ toolUseId: secondDispatch.tool_use_id }));
  fs.writeFileSync(firstTranscript, `${JSON.stringify({ type: "user", message: { content: firstPrompt } })}\n`, "utf8");
  fs.writeFileSync(secondTranscript, `${JSON.stringify({ type: "user", message: { content: secondPrompt } })}\n`, "utf8");

  for (const agentId of ["agent-second", "agent-first"]) {
    run(box, {
      hook_event_name: "SubagentStart",
      session_id: "session-1",
      cwd: box.cwd,
      transcript_path: box.transcript,

      agent_id: agentId,
      agent_type: "fusion:claude-worker"
    });
  }

  const byDispatch = new Map(readWorkerRecords(envFor(box)).map((worker) => [worker.dispatchToolUseId, worker]));
  assert.strictEqual(byDispatch.get("tool-first").agentId, "agent-first");
  assert.strictEqual(byDispatch.get("tool-second").agentId, "agent-second");
});

test("parallel workers match the first user prompt when the harness metadata is missing", (t) => {
  const box = sandbox(t);
  const other = dispatch(box);
  const target = dispatch(box, { prompt: brief().replace("src/a.ts", "src/b.ts") });
  target.tool_use_id = "tool-b";
  for (const input of [other, target]) run(box, input);
  const directory = path.join(path.dirname(box.transcript), "session-1", "subagents");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "agent-worker-b.jsonl"), [
    { type: "system" },
    { type: "user", message: { content: [{ type: "text", text: target.tool_input.prompt }] } },
    { type: "user", message: { content: other.tool_input.prompt } }
  ].map((entry) => JSON.stringify(entry)).join("\n"));
  const started = run(box, { hook_event_name: "SubagentStart", session_id: "session-1", transcript_path: box.transcript, agent_id: "worker-b", agent_type: "claude-worker" });
  const records = readWorkerRecords(envFor(box));
  const matched = records.find((record) => record.dispatchToolUseId === "tool-b");
  assert.ok(JSON.parse(started.stdout).hookSpecificOutput.additionalContext.includes(matched.taskId));
  assert.strictEqual(matched.agentId, "worker-b");
  assert.strictEqual(records.find((record) => record !== matched).agentId, null);
});

test("an async launch receipt persists its transcript path and starts the worker budget", (t) => {
  const box = sandbox(t);
  const outputFile = path.join(box.root, "tasks", "launch-receipt.output");
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.writeFileSync(outputFile, "", "utf8");
  run(box, dispatch(box));
  const launch = run(box, {
    ...dispatch(box),
    hook_event_name: "PostToolUse",
    tool_response: {
      isAsync: true,
      status: "async_launched",
      agentId: "launch-receipt",
      content: `task started\noutput_file: ${outputFile}\n`
    }
  });
  assert.strictEqual(launch.status, 0, launch.stderr);
  const launched = record(box);
  assert.strictEqual(launched.transcriptPath, outputFile);
  assert.strictEqual(launched.outputFile, null);
  assert.ok(Number.isFinite(Date.parse(launched.startedAt)));
});

test("Fusion peer dispatches fill missing routing options without changing explicit choices", (t) => {
  const box = sandbox(t);
  const routing = routingFixture(box);
  const cases = [
    ["codex:codex-rescue", "lane: codex quick\ngoal: repair", "--model gpt-6-sol --effort high -- lane: codex quick\ngoal: repair", "Filled --model gpt-6-sol --effort high"],
    ["codex:codex-rescue", "lane: codex volume\ngoal: repair", "--model gpt-6-luna --effort medium -- lane: codex volume\ngoal: repair", "Filled --model gpt-6-luna --effort medium"],
    ["codex:codex-rescue", "lane: codex flagship\ngoal: repair", "--model gpt-6-astra --effort max -- lane: codex flagship\ngoal: repair", "Filled --model gpt-6-astra --effort max"],
    ["codex:codex-rescue", "lane: codex other\ngoal: repair", "--model gpt-6-sol --effort high -- lane: codex other\ngoal: repair", "Filled --model gpt-6-sol --effort high"],
    ["codex:codex-rescue", "lane: codex\ngoal: repair", "--model gpt-6-sol --effort high -- lane: codex\ngoal: repair", "Filled --model gpt-6-sol --effort high"],
    ["codex:codex-rescue", "--model gpt-6-luna -- lane: codex volume\ngoal: repair", "--effort medium --model gpt-6-luna -- lane: codex volume\ngoal: repair", "Filled --effort medium"],
    ["codex:codex-rescue", "--model custom -- lane: codex quick", "--effort high --model custom -- lane: codex quick", "Filled --effort high"],
    ["codex:codex-rescue", "--model 'gpt-6-luna' -- lane: codex volume", "--effort medium --model 'gpt-6-luna' -- lane: codex volume", "Filled --effort medium"],
    ["codex:codex-rescue", "--cwd=\"/tmp/My Project\" --notes='a b' -- lane: codex volume", "--model gpt-6-luna --effort medium --cwd=\"/tmp/My Project\" --notes='a b' -- lane: codex volume", "Filled --model gpt-6-luna --effort medium"],
    ["grok:grok-rescue", "lane: grok; grok-role: independence\ngoal: review", "--model grok-4.7 --effort xhigh -- lane: grok; grok-role: independence\ngoal: review", "Filled --model grok-4.7 --effort xhigh"],
    ["grok:grok-rescue", "route | grok-role: burst\ngoal: help", "--model grok-4.7-build-fast --effort low -- route | grok-role: burst\ngoal: help", "Filled --model grok-4.7-build-fast --effort low"],
    ["grok:grok-rescue", "grok-role: burst\ngoal: help", "--model grok-4.7-build-fast --effort low -- grok-role: burst\ngoal: help", "Filled --model grok-4.7-build-fast --effort low"]
  ];
  for (const [agentType, prompt, expected, notice] of cases) {
    const result = run(box, dispatch(box, { subagent_type: agentType, prompt }), routing);
    assert.strictEqual(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    assert.strictEqual(output.permissionDecision, "allow");
    assert.strictEqual(readPeerCapacityReservations(envFor(box)).find((entry) => entry.agentType === agentType).originalPrompt, expected);
    assert.match(output.additionalContext, new RegExp(notice));
    assert.ok(output.additionalContext.endsWith(messageTag("worker-lifecycle.lane-default-injection")));
    run(box, { ...dispatch(box, { subagent_type: agentType, prompt }), hook_event_name: "PostToolUse", tool_response: { status: "completed" } });
  }
  fs.writeFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "/codex:rescue repair" } })}\n`, "utf8");
  for (const [agentType, prompt] of [
    ["codex:codex-rescue", "--model gpt-6-astra --effort max -- lane: codex flagship"],
    ["codex:codex-rescue", "goal: direct user request\n-- model is prose"],
    ["grok:grok-rescue", "Please debug grok-role: burst handling"],
    ["grok:grok-rescue", "grok-role: unknown\ngoal: review"],
    ["grok:grok-rescue", `${Array.from({ length: 12 }, (_, index) => index === 0 ? "lane: grok" : `header-${index}: value`).join("\n")}\ngrok-role: independence`]
  ]) {
    assert.strictEqual(run(box, dispatch(box, { subagent_type: agentType, prompt }), routing).stdout, "");
  }
});

test("roleless Codex dispatches use quick defaults unless the latest user message invokes Codex", (t) => {
  const box = sandbox(t);
  const routing = routingFixture(box);
  const prompt = "goal: repair";
  for (const messages of [
    ["Repair the issue."],
    ["/codex:rescue check the issue", "Repair the issue from that /codex:rescue report."]
  ]) {
    fs.writeFileSync(box.transcript, messages.map((content) => `${JSON.stringify({ type: "user", message: { content } })}\n`).join(""), "utf8");
    const result = run(box, dispatch(box, { subagent_type: "codex:codex-rescue", prompt }), routing);
    assert.strictEqual(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    assert.strictEqual(output.permissionDecision, "allow");
    assert.strictEqual(readPeerCapacityReservations(envFor(box))[0].originalPrompt, `--model gpt-6-sol --effort high -- ${prompt}`);
    assert.match(output.additionalContext, /codex quick lane default/);
    run(box, { ...dispatch(box, { subagent_type: "codex:codex-rescue", prompt }), hook_event_name: "PostToolUse", tool_response: { status: "completed" } });
  }
});

test("Cursor dispatches fill role defaults and preserve explicit model choices", (t) => {
  const box = sandbox(t);
  const routing = routingFixture(box);
  for (const [agentType, prompt, expected, staged] of [
    ["cursor:cursor-rescue", "lane: cursor diversity | goal: consult", "--model muse-spark-1.3 --effort xhigh -- lane: cursor diversity | goal: consult", true],
    ["cursor-rescue", "cursor-role: diversity\ngoal: consult", "--model muse-spark-1.3 --effort xhigh -- cursor-role: diversity\ngoal: consult", true],
    ["cursor:cursor-rescue", "lane: cursor burst\ngoal: implement", "--model composer-2.5 --effort default -- lane: cursor burst\ngoal: implement"],
    ["cursor:cursor-rescue", "--model composer-2.5-fast -- lane: cursor diversity", "--effort xhigh --model composer-2.5-fast -- lane: cursor diversity", true],
    ["cursor:cursor-rescue", "--model composer-2.5 -- lane: cursor diversity", "--effort default --model composer-2.5 -- lane: cursor diversity", true]
  ]) {
    const result = run(box, dispatch(box, { subagent_type: agentType, prompt }), routing);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(JSON.parse(result.stdout).hookSpecificOutput.updatedInput, undefined);
    const reservation = readPeerCapacityReservations(envFor(box)).find((entry) => entry.agentType === agentType);
    if (staged) {
      const { token, mode } = reservation.stagedRequest;
      assert.strictEqual(mode, "read-only");
      assert.ok(token);
      const file = path.join(box.root, `cursor-companion-input-${token}`, "request");
      assert.strictEqual(fs.readFileSync(file, "utf8"), expected);
      const discarded = spawnSync(process.execPath, [path.join(repoRoot, "plugins/cursor/scripts/cursor-companion.mjs"), "transport-discard", "--raw-args-token", token], { encoding: "utf8", env: { ...envFor(box), CLAUDE_CODE_SESSION_ID: "session-1" } });
      assert.strictEqual(discarded.status, 0, discarded.stderr);
      assert.strictEqual(fs.existsSync(file), false);
    } else {
      assert.strictEqual(reservation.originalPrompt, expected);
    }
    run(box, { ...dispatch(box, { subagent_type: agentType, prompt }), hook_event_name: "PostToolUse", tool_response: { status: "completed" } });
  }
  for (const prompt of ["goal: consult", "lane: cursor\ngoal: consult", "cursor-role: unknown\ngoal: consult"]) {
    assert.strictEqual(run(box, dispatch(box, { subagent_type: "cursor:cursor-rescue", prompt }), routing).stdout, "");
  }
});

test("peer wrapper Agents reject runtime background mode while the managed review runner remains exempt", (t) => {
  const box = sandbox(t);
  for (const subagentType of ["codex:codex-rescue", "grok:grok-rescue"]) {
    const payload = dispatch(box, { subagent_type: subagentType, prompt: "bounded peer brief", run_in_background: true });
    const result = run(box, payload);
    assert.strictEqual(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, "deny");
    assert.match(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason, /foreground delivery/);
  }
  const managed = run(box, dispatch(box, { subagent_type: "grok:grok-review-runner", prompt: "review", run_in_background: true }));
  assert.strictEqual(managed.stdout, "");
  assert.strictEqual(readWorkerRecords(envFor(box)).length, 0);
});

test("unavailable private worker state blocks dispatch and Stop and adds context to worker reads", (t) => {
  const box = sandbox(t);
  fs.writeFileSync(box.state, "not a directory", "utf8");
  const denied = run(box, dispatch(box));
  assert.strictEqual(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.match(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecisionReason, /state is unavailable/);

  const blocked = run(box, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    background_tasks: []
  });
  assert.strictEqual(JSON.parse(blocked.stdout).decision, "block");
  assert.match(JSON.parse(blocked.stdout).reason, /state is unavailable/);

  const corruptBox = sandbox(t);
  fs.mkdirSync(path.join(corruptBox.state, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(corruptBox.state, "jobs", "corrupt.json"), "{", "utf8");
  const corrupt = run(corruptBox, {
    hook_event_name: "Stop",
    session_id: "session-1",
    cwd: corruptBox.cwd,
    transcript_path: corruptBox.transcript,
    background_tasks: []
  });
  assert.strictEqual(JSON.parse(corrupt.stdout).decision, "block");
  assert.match(JSON.parse(corrupt.stdout).reason, /state is unavailable/);

  const corruptWorkerTool = run(corruptBox, {
    hook_event_name: "PreToolUse",
    session_id: "session-1",
    cwd: corruptBox.cwd,
    transcript_path: corruptBox.transcript,
    agent_id: "agent-corrupt",
    agent_type: "fusion:claude-worker",
    tool_name: "Read",
    tool_input: { file_path: "src/a.ts" }
  });
  const read = JSON.parse(corruptWorkerTool.stdout).hookSpecificOutput;
  assert.strictEqual(read.permissionDecision, undefined);
  assert.match(read.additionalContext, /^Fusion lifecycle state is unavailable\.[^\r\n]+$/);
});

test("an acceptance brief uses the analysis completion contract", (t) => {
  const box = sandbox(t);
  run(box, dispatch(box, {
    subagent_type: "fusion:trivial-worker",
    prompt: "fusion-brief: v1\nclaude-fallback: claude-surface\ngoal: inspect one file\nscope: src/a.ts\nacceptance: identify the behavior\n"
  }));
  assert.strictEqual(record(box).completionContract, "coverage");
  run(box, {
    hook_event_name: "SubagentStart",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "analysis-1",
    agent_type: "fusion:trivial-worker"
  });
  const stopped = run(box, {
    hook_event_name: "SubagentStop",
    session_id: "session-1",
    cwd: box.cwd,
    transcript_path: box.transcript,
    agent_id: "analysis-1",
    agent_type: "fusion:trivial-worker",
    stop_hook_active: false,
    last_assistant_message: "analysis result\ndelivery: complete\ncoverage: complete"
  });
  assert.strictEqual(stopped.stdout, "");
  assert.strictEqual(record(box).transportStatus, "done");
});

test("peer transport dispatches record the transport completion contract", (t) => {
  for (const agentType of ["codex:codex-rescue", "grok:grok-rescue"]) {
    const box = sandbox(t);
    const peerDispatch = dispatch(box, { subagent_type: agentType, prompt: "bounded peer brief" });
    run(box, peerDispatch);
    run(box, {
      ...peerDispatch,
      hook_event_name: "PostToolUse",
      tool_response: { isAsync: true, status: "async_launched", agentId: "transport-contract-" + agentType }
    });
    assert.strictEqual(record(box).completionContract, "transport");
  }
});

test("job collector dispatch requires and persists one closed peer identity", (t) => {
  const box = sandbox(t);
  const invalid = run(box, dispatch(box, { subagent_type: "fusion:job-collector", prompt: `engine: codex\nengine: grok\njob: ${"a".repeat(32)}\n` }));
  assert.strictEqual(JSON.parse(invalid.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.strictEqual(readWorkerRecords(envFor(box)).length, 0);

  const peerJobId = "b".repeat(32);
  const valid = run(box, dispatch(box, { subagent_type: "fusion:job-collector", prompt: collectorPrompt("codex", peerJobId) }));
  assert.strictEqual(JSON.parse(valid.stdout).hookSpecificOutput.permissionDecision, "allow");
  assert.strictEqual(record(box).expectedPeerEngine, "codex");
  assert.strictEqual(record(box).expectedPeerJobId, peerJobId);
});

test("hooks configuration wires lifecycle events through an executable shell command", () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugins", "fusion", "hooks", "hooks.json"), "utf8")).hooks;
  for (const event of ["PreToolUse", "PostToolUse", "PostToolUseFailure", "SubagentStart", "SubagentStop", "Stop", "SessionEnd"]) {
    const handlers = hooks[event].flatMap((group) => group.hooks).filter((hook) => hook.command?.includes("worker-lifecycle.mjs"));
    assert.ok(handlers.length > 0, event);
    assert.ok(handlers.every((handler) => handler.command === 'command -v node >/dev/null 2>&1 || exit 0; node "${CLAUDE_PLUGIN_ROOT}/scripts/worker-lifecycle.mjs"'));
  }
  const dispatchHandlers = hooks.PostToolUse.flatMap((group) => group.hooks.map((hook) => ({ matcher: group.matcher, command: hook.command }))).filter((hook) => hook.command?.includes("fusion-hook.mjs"));
  assert.deepStrictEqual(dispatchHandlers, [
    { matcher: "^(Agent|Task|Bash|SendMessage)$", command: 'command -v node >/dev/null 2>&1 || exit 0; node "${CLAUDE_PLUGIN_ROOT}/scripts/fusion-hook.mjs"' },
    { matcher: "^(Edit|Write|NotebookEdit|MultiEdit)$", command: 'command -v node >/dev/null 2>&1 || exit 0; node "${CLAUDE_PLUGIN_ROOT}/scripts/fusion-hook.mjs"' }
  ]);
});

test("peer wrapper launches are denied while the host runs its peer capacity", (t) => {
  const box = sandbox(t);
  const capacity = Math.max(2, Math.floor(os.totalmem() / (3 * 1024 ** 3)));
  for (let index = 0; index < capacity; index += 1) {
    createWorkerRecord({ taskId: `fusion-host-peer-${index}`, sessionId: `other-session-${index % 2}`, agentType: "codex:codex-rescue", workspaceRoot: box.workDir ?? box.root, limits: { stallMs: 600_000 } }, envFor(box));
  }
  const denied = JSON.parse(run(box, dispatch(box, { subagent_type: "grok:grok-rescue", prompt: "bounded peer brief" })).stdout).hookSpecificOutput;
  assert.strictEqual(denied.permissionDecision, "deny");
  assert.match(denied.permissionDecisionReason, /Host peer capacity reached/);
  assert.ok(denied.permissionDecisionReason.endsWith(messageTag("worker-lifecycle.host-capacity-deny")));
  updateWorkerRecord("fusion-host-peer-0", envFor(box), (record) => ({ ...record, transportStatus: "done" }));
  const allowed = run(box, dispatch(box, { subagent_type: "grok:grok-rescue", prompt: "bounded peer brief" })).stdout;
  assert.ok(!allowed || JSON.parse(allowed).hookSpecificOutput.permissionDecision !== "deny");
});

test("Codex dispatch records retain the effective quoted or relative cwd after prestaging", (t) => {
  for (const argument of ["--cwd 'work tree'", '--cwd="work tree"', ""]) {
    const box = sandbox(t);
    const payload = dispatch(box, { subagent_type: "codex:codex-rescue", prompt: `${argument} --write -- bounded package` });
    const worktree = path.join(box.cwd, "work tree");
    fs.mkdirSync(worktree);
    run(box, payload);
    run(box, { ...payload, hook_event_name: "PostToolUse", tool_response: { isAsync: true, agentId: "cwd-wrapper" } });
    assert.strictEqual(record(box).companionCwd, argument ? worktree : box.cwd);
    assert.strictEqual(record(box).workspaceRoot, box.cwd);
  }
});

test("Codex write sizing warns from 3 KB while other briefs retain the 8 KiB threshold", (t) => {
  for (const [agentType, options, bytes, warning] of [
    ["codex:codex-rescue", "--write -- ", 2999, false],
    ["codex-rescue", "--write -- ", 3000, true],
    ["codex:codex-rescue", "--write -- sizing: large\n", 7000, true],
    ["codex:codex-rescue", "-- consult mentions --write\n", 7000, false],
    ["grok:grok-rescue", "--write -- ", 7000, false],
    ["grok:grok-rescue", "--write -- ", 8193, true]
  ]) {
    const box = sandbox(t);
    const prompt = options + "x".repeat(bytes - Buffer.byteLength(options));
    const result = run(box, dispatch(box, { subagent_type: agentType, prompt }));
    assert.strictEqual(result.status, 0, result.stderr);
    const output = result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
    assert.notStrictEqual(output?.permissionDecision, "deny");
    assert.strictEqual(/Sizing advisory/.test(output?.additionalContext ?? ""), warning, `${agentType} ${bytes}`);
    if (warning && agentType.startsWith("codex")) {
      assert.match(output.additionalContext, /20%.*24%.*59%.*3%/);
      assert.match(output.additionalContext, /Split this package into briefs under 3 KB/);
    }
  }
});

test("Codex writes at max effort get an effort advisory", (t) => {
  for (const [options, warning] of [["--write --effort max -- ", true], ["--write --effort=max -- ", true], ["--write --effort xhigh -- ", false], ["--effort max -- ", false]]) {
    const box = sandbox(t);
    const result = run(box, dispatch(box, { subagent_type: "codex:codex-rescue", prompt: `${options}small package` }));
    assert.strictEqual(result.status, 0, result.stderr);
    const output = result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
    assert.strictEqual(/Effort advisory: Codex writes at --effort max/.test(output?.additionalContext ?? ""), warning, options);
  }
});

test("failed Claude usage notifications stop the next same-agent dispatch before launch", (t) => {
  const box = sandbox(t);
  const workerTranscript = handbackWorker(box, "quota-worker", "coverage", "fusion:deep-reasoner");
  const reset = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
  const message = `You've hit your Fable limit · resets ${reset}`;
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: message }] } })}\n`);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "<task-notification><task-id>quota-worker</task-id><status>failed</status><summary>task_failed</summary></task-notification>" } })}\n`);
  const denied = run(box, { ...dispatch(box, { subagent_type: "fusion:deep-reasoner" }), tool_use_id: "quota-retry" });
  assert.strictEqual(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.match(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecisionReason, /Fable usage limit until .*; rerun with model: opus to use Opus 5\.5 meanwhile/);
  const failed = record(box);
  assert.strictEqual(failed.failureKind, "quota");
  assert.strictEqual(failed.infraFailure, true);
  assert.strictEqual(failed.quotaModelFamily, "fable");
  assert.strictEqual(failed.quotaResetAt, reset);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "use fusion:deep-reasoner" } })}\n`);
  const bypassed = run(box, { ...dispatch(box, { subagent_type: "fusion:deep-reasoner" }), tool_use_id: "quota-user-retry" });
  assert.strictEqual(JSON.parse(bypassed.stdout).hookSpecificOutput.permissionDecision, "allow");
});

test("Claude quota notifications admit an explicit different model family for the same agent", (t) => {
  const box = sandbox(t);
  const workerTranscript = handbackWorker(box, "quota-worker", "coverage", "fusion:deep-reasoner");
  const reset = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(workerTranscript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `You've hit your Fable limit · resets ${reset}` }] } })}\n`);
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: "<task-notification><task-id>quota-worker</task-id><status>failed</status><summary>task_failed</summary></task-notification>" } })}\n`);
  for (const model of ["fable", "claude-fable-5-1"]) {
    const denied = run(box, { ...dispatch(box, { subagent_type: "deep-reasoner", model }), tool_use_id: `retry-${model}` });
    assert.strictEqual(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  }
  const fallback = run(box, { ...dispatch(box, { subagent_type: "deep-reasoner", model: "opus" }), tool_use_id: "quota-opus-retry" });
  const output = JSON.parse(fallback.stdout).hookSpecificOutput;
  assert.strictEqual(output.permissionDecision, "allow");
  assert.strictEqual(output.updatedInput, undefined);
  const workers = readWorkerRecords(envFor(box));
  assert.strictEqual(workers.length, 2);
  assert.strictEqual(workers.find((worker) => worker.dispatchToolUseId === "quota-opus-retry").requestedModel, "opus");
});

test("Claude usage reset parsing supports dates, clock times, and the one hour fallback", () => {
  const now = "2026-11-18T10:00:00.000Z";
  const worker = { agentType: "fusion:deep-reasoner", failureKind: "task_failed" };
  for (const [suffix, reset] of [
    [" · resets Nov 21", new Date(2026, 10, 21).toISOString()],
    [" · resets Jan 2", new Date(2027, 0, 2).toISOString()],
    [" · resets 3pm (Asia/Taipei)", "2026-11-19T07:00:00.000Z"],
    [" · resets 12:30pm (UTC)", "2026-11-18T12:30:00.000Z"],
    [" · resets Nov 21 at 12am (Asia/Taipei)", "2026-11-20T16:00:00.000Z"],
    [" · resets Nov 21, 2026 at 12:30pm (UTC)", "2026-11-21T12:30:00.000Z"],
    [" · resets Jan 2 at 1am (Asia/Taipei)", "2027-01-01T17:00:00.000Z"],
    [" · resets eventually", "2026-11-18T11:00:00.000Z"],
    ["", "2026-11-18T11:00:00.000Z"]
  ]) {
    const classified = withClaudeQuotaFailure(worker, `You've hit your Fable limit${suffix}`, now);
    assert.strictEqual(classified.failureKind, "quota");
    assert.strictEqual(classified.infraFailure, true);
    assert.strictEqual(classified.quotaModelFamily, "fable");
    assert.strictEqual(classified.quotaResetAt, reset);
  }
  assert.strictEqual(withClaudeQuotaFailure(worker, "ordinary task failure", now), worker);
  assert.strictEqual(withClaudeQuotaFailure(worker, "The report quotes this error: You've hit your limit", now), worker);
  assert.strictEqual(withClaudeQuotaFailure({ ...worker, startedAt: "2026-11-17T14:49:00.000Z", lastLivenessAt: "2026-11-17T14:50:00.000Z" }, "You've hit your Fable limit", now).quotaResetAt, "2026-11-17T15:50:00.000Z");
  assert.strictEqual(withClaudeQuotaFailure({ ...worker, startedAt: "2026-11-18T09:00:00.000Z", lastLivenessAt: "2026-11-18T10:00:00.000Z" }, "You've hit your Fable limit · resets Nov 21", "2026-11-22T00:00:00.000Z").quotaResetAt, new Date(2026, 10, 21).toISOString());
  const peer = { agentType: "codex:codex-rescue" };
  assert.strictEqual(withClaudeQuotaFailure(peer, "You've hit your limit", now), peer);
});

test("Claude quota records identify the limited family from the error or dispatched model", () => {
  const now = "2026-11-18T10:00:00.000Z";
  const worker = { agentType: "fusion:deep-reasoner" };
  assert.strictEqual(withClaudeQuotaFailure({ ...worker, resolvedModel: "claude-opus-5-5" }, "Usage limit reached", now).quotaModelFamily, "opus");
  assert.strictEqual(withClaudeQuotaFailure({ ...worker, requestedModel: "sonnet" }, "You've hit your limit", now).quotaModelFamily, "sonnet");
  assert.strictEqual(withClaudeQuotaFailure({ ...worker, requestedModel: "fable", resolvedModel: "claude-opus-5-5" }, "Usage limit exceeded", now).quotaModelFamily, "opus");
  assert.strictEqual(withClaudeQuotaFailure({ ...worker, resolvedModel: "claude-opus-5-5" }, "You've hit your Fable limit", now).quotaModelFamily, "fable");
  assert.strictEqual(withClaudeQuotaFailure(worker, "You've hit your limit", now).quotaModelFamily, null);
});

test("Claude quota detection accepts mid-line API errors only from harness fields", () => {
  const now = "2026-11-17T00:00:00.000Z";
  const worker = { agentType: "fusion:deep-reasoner" };
  const evidence = "Analysis: the fixture contains API error: You've hit your Fable limit · resets Nov 21 at 12am (Asia/Taipei)\ndelivery: complete\ncoverage: complete";
  assert.strictEqual(withClaudeQuotaFailure(worker, evidence, now), worker);
  const reported = { ...worker, finalText: evidence };
  assert.strictEqual(withClaudeQuotaFailure(reported, null, now), reported);
  const summary = "Agent \"X\" failed: Agent terminated early due to an API error: You've hit your Fable limit · resets Nov 21 at 12am (Asia/Taipei) (error type rate_limit, HTTP 429, ...)";
  for (const field of ["notificationSummary", "statusDetail"]) {
    const classified = withClaudeQuotaFailure({ ...worker, [field]: summary }, evidence, now);
    assert.strictEqual(classified.failureKind, "quota");
    assert.strictEqual(classified.quotaModelFamily, "fable");
    assert.strictEqual(classified.quotaResetAt, "2026-11-20T16:00:00.000Z");
  }
  for (const message of ["You've hit your Fable limit", "error: You've hit your Fable limit", "report\nYou've hit your Fable limit"]) {
    assert.strictEqual(withClaudeQuotaFailure(worker, message, now).failureKind, "quota");
    assert.strictEqual(withClaudeQuotaFailure({ ...worker, finalText: message }, null, now).failureKind, "quota");
  }
});

test("Claude dated quota resets retain recently elapsed times and roll across the year", (t) => {
  for (const [reference, resetText, expected] of [
    ["2026-11-21T00:00:01Z", "Nov 21 at 12am (UTC)", "2026-11-21T00:00:00.000Z"],
    ["2026-11-21T00:00:01Z", "Nov 21", new Date(2026, 10, 21).toISOString()],
    ["2026-11-28T00:00:00Z", "Nov 21 at 12am (UTC)", "2026-11-21T00:00:00.000Z"],
    ["2026-12-30T00:00:00Z", "Jan 2 at 12am (UTC)", "2027-01-02T00:00:00.000Z"],
    ["2026-12-30T00:00:00Z", "Jan 2", new Date(2027, 0, 2).toISOString()],
    ["2026-11-21T00:00:01Z", "12am (UTC)", "2026-11-22T00:00:00.000Z"]
  ]) {
    const box = sandbox(t);
    const worker = createWorkerRecord({ taskId: `fusion-${"e".repeat(24)}`, sessionId: "session-1", agentType: "fusion:deep-reasoner", workspaceRoot: box.cwd }, envFor(box));
    const failed = withClaudeQuotaFailure({ ...worker, transportStatus: "failed", finishedAt: reference }, `You've hit your Fable limit · resets ${resetText}`, reference);
    assert.strictEqual(failed.quotaResetAt, expected, resetText);
    updateWorkerRecord(worker.taskId, envFor(box), () => failed);
    const denied = engineInfraDenial("session-1", "fusion:deep-reasoner", "", envFor(box), Date.parse(reference), "", "fable");
    if (Date.parse(expected) <= Date.parse(reference)) assert.strictEqual(denied, null);
    else assert.match(denied, /usage limit until/);
  }
});

test("Claude quota resets choose the next occurrence of a repeated local time", () => {
  const worker = { agentType: "fusion:deep-reasoner" };
  for (const resetText of ["Nov 1, 2026 at 1:30am (America/New_York)", "Nov 1 at 1:30am (America/New_York)"]) {
    for (const [reference, expected] of [
      ["2026-11-01T05:00:00Z", "2026-11-01T05:30:00.000Z"],
      ["2026-11-01T05:30:00Z", "2026-11-01T06:30:00.000Z"],
      ["2026-11-01T05:45:00Z", "2026-11-01T06:30:00.000Z"],
      ["2026-11-01T06:30:00Z", "2026-11-01T06:30:00.000Z"],
      ["2026-11-01T06:45:00Z", "2026-11-01T06:30:00.000Z"]
    ]) {
      const classified = withClaudeQuotaFailure(worker, `You've hit your Fable limit · resets ${resetText}`, reference);
      assert.strictEqual(classified.quotaResetAt, expected, `${resetText}: ${reference}`);
    }
  }
});

test("Claude harness quota summaries preserve model family and dated reset times", (t) => {
  const now = "2026-11-17T10:00:00.000Z";
  for (const [phrase, modelFields, family, clock, reset] of [
    ["Fable", { resolvedModel: "claude-opus-5-5" }, "fable", "12am", "2026-11-20T16:00:00.000Z"],
    ["weekly", { resolvedModel: "claude-fable-5-2" }, "fable", "1am", "2026-11-20T17:00:00.000Z"],
    ["weekly", { requestedModel: "opus" }, "opus", "1am", "2026-11-20T17:00:00.000Z"]
  ]) {
    const box = sandbox(t);
    const summary = `Agent "Design self-hosted image registry" failed: Agent terminated early due to an API error: You've hit your ${phrase} limit · resets Nov 21 at ${clock} (Asia/Taipei) (error type rate_limit, HTTP 429, request id req_x, model sent to the API: claude-fable-5-2)`;
    const worker = createWorkerRecord({ taskId: `fusion-${"e".repeat(24)}`, sessionId: "session-1", agentType: "fusion:deep-reasoner", workspaceRoot: box.cwd }, envFor(box));
    const failed = withClaudeQuotaFailure({ ...worker, ...modelFields, transportStatus: "failed", finishedAt: now, notificationSummary: summary }, null, now);
    assert.strictEqual(failed.failureKind, "quota");
    assert.strictEqual(failed.quotaModelFamily, family);
    assert.strictEqual(failed.quotaResetAt, reset);
    assert.strictEqual(failed.quotaResetText, `Nov 21 at ${clock} (Asia/Taipei)`);
    updateWorkerRecord(worker.taskId, envFor(box), () => failed);
    assert.match(engineInfraDenial("session-1", "fusion:deep-reasoner", "", envFor(box), Date.parse(reset) - 1, "", family), /usage limit until/);
    assert.strictEqual(engineInfraDenial("session-1", "fusion:deep-reasoner", "", envFor(box), Date.parse(reset), "", family), null);
  }
  const worker = { agentType: "fusion:deep-reasoner" };
  for (const prose of ["the cache hit your limit check", "The report quotes this error: You've hit your limit", "We investigated why You've hit your Fable limit appears."]) {
    assert.strictEqual(withClaudeQuotaFailure(worker, prose, now), worker);
  }
});

test("failed Claude harness quota notifications block the next same-family dispatch", (t) => {
  const box = sandbox(t);
  const workerTranscript = handbackWorker(box, "harness-quota", "coverage", "fusion:deep-reasoner");
  fs.writeFileSync(workerTranscript, "");
  const resetDate = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Taipei", month: "short", day: "numeric" }).format(Date.now() + 3 * 24 * 60 * 60 * 1000);
  const summary = `Agent "Design self-hosted image registry" failed: Agent terminated early due to an API error: You've hit your Fable limit · resets ${resetDate} at 12am (Asia/Taipei) (error type rate_limit, HTTP 429, request id req_x, model sent to the API: claude-fable-5-2)`;
  fs.appendFileSync(box.transcript, `${JSON.stringify({ type: "user", message: { content: `<task-notification><task-id>harness-quota</task-id><status>failed</status><summary>${summary}</summary></task-notification>` } })}\n`);
  const denied = run(box, { ...dispatch(box, { subagent_type: "fusion:deep-reasoner", model: "fable" }), tool_use_id: "harness-quota-retry" });
  assert.strictEqual(denied.status, 0, denied.stderr);
  assert.strictEqual(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.strictEqual(record(box).failureKind, "quota");
  assert.strictEqual(record(box).quotaModelFamily, "fable");
  assert.ok(Date.parse(record(box).quotaResetAt) > Date.now());
});
