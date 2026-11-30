import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { renderHookResult } from "../plugins/fusion/scripts/lib/lifecycle/output.mjs";
import { tagMessage } from "../plugins/fusion/scripts/lib/user-messages.mjs";
import { readPeerCapacityReservations } from "../plugins/fusion/scripts/lib/worker-state.mjs";
import { handleLifecycleHook } from "../plugins/fusion/scripts/worker-lifecycle.mjs";

async function dispatch(t, subagentType, prompt, toolName = "Agent") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fusion-readonly-brief-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const transcript = path.join(root, "parent.jsonl");
  fs.writeFileSync(transcript, JSON.stringify({ type: "user", message: { content: "Use Antigravity, Grok, or Codex." } }) + "\n");
  const env = {
    ...process.env,
    HOME: root,
    FUSION_WORKER_STATE_DIR: path.join(root, "workers"),
    FUSION_DATA_DIR: path.join(root, "data"),
    FUSION_MODEL_ROUTING: path.join(root, "missing-routing.json"),
    FUSION_CODEX_COMPANION: path.resolve(import.meta.dirname, "../plugins/codex/scripts/codex-companion.mjs"),
    TMPDIR: root,
    TMP: root,
    TEMP: root
  };
  const result = await handleLifecycleHook({
    hook_event_name: "PreToolUse",
    session_id: "session-1",
    tool_use_id: "tool-1",
    transcript_path: transcript,
    cwd: root,
    tool_name: toolName,
    tool_input: { subagent_type: subagentType, prompt }
  }, env);
  const stdout = renderHookResult(result, "PreToolUse");
  return { output: stdout ? JSON.parse(stdout).hookSpecificOutput : null, reservations: readPeerCapacityReservations(env) };
}

for (const [name, agent, prompt, toolName] of [
  ["write a report in acceptance", "agy:agy-rescue", "agy-role: independence\r\nacceptance: Write a report to /private/tmp/session/scratchpad/x.md."],
  ["write them in the header", "codex-rescue", "--model gpt-6.2-sol -- lane: codex quick | read only | Collect findings and write them to `~/scratchpad/x.md`", "Task"],
  ["a written report in acceptance", "grok:grok-rescue", "--web -- lane: grok live-web\n\nacceptance: a written report at /private/tmp/session/scratchpad/x.md"],
  ["a written report after a polite request", "grok:grok-rescue", "lane: grok live-web | acceptance: Please provide a written report at /tmp/x.md"],
  ["save the findings", "agy:agy-rescue", "agy-role: large-context | acceptance: Save the findings at '/tmp/my report.md'"],
  ["put the file with --write in the brief text", "codex:codex-rescue", "lane: codex quick | read-only | Put the file at ~/scratchpad/x.md and quote --write in the findings"],
  ["a positive request after a negative one", "grok:grok-rescue", "lane: grok live-web | acceptance: Do not write to /tmp/a; save the report to /tmp/b"]
]) {
  test("read only dispatch refuses " + name, async (t) => {
    const { output, reservations } = await dispatch(t, agent, prompt, toolName);
    assert.equal(output?.permissionDecision, "deny");
    assert.equal(output.permissionDecisionReason, tagMessage("worker-lifecycle.brief-validation-deny", "Read only peers cannot write files. Ask for the findings inline in the final answer and save them yourself."));
    assert.deepEqual(reservations, []);
  });
}

for (const [name, acceptance] of [
  ["do not write", "Do not write a report to /tmp/x.md. Return findings inline."],
  ["never write", "Never write them to ~/scratchpad/x.md"],
  ["coordinated negation", "Do not write or save a report to /tmp/x.md"],
  ["read paths", "Read /tmp/input.md and inspect the written report at ~/docs/report.md. Write the findings inline."],
  ["a source path after a writing instruction", "Write a summary based on the file at /tmp/input.md."],
  ["a source report to summarize", "Write a summary of the report at ~/docs/report.md."],
  ["a path in the brief body", "Return findings inline.\n\nContext quoted from another task: write a report to /tmp/x.md."]
]) {
  test("read only dispatch allows " + name, async (t) => {
    const { output, reservations } = await dispatch(t, "grok:grok-rescue", "lane: grok live-web | acceptance: " + acceptance);
    assert.notEqual(output?.permissionDecision, "deny");
    assert.equal(reservations.length, 1);
  });
}

test("leading --write exempts a peer brief", async (t) => {
  const { output, reservations } = await dispatch(t, "codex:codex-rescue", "--write -- lane: codex quick | read-only | acceptance: Write a report to /tmp/x.md");
  assert.equal(output?.permissionDecision, "allow");
  assert.match(output.updatedInput.prompt, /^fusion-staged-token: [a-f0-9]{48}\nmode: write$/);
  assert.equal(reservations.length, 1);
});

test("the gate requires a read only header or consult only role", async (t) => {
  const { output, reservations } = await dispatch(t, "agy:agy-rescue", "agy-role: burst | acceptance: Write a report to /tmp/x.md");
  assert.notEqual(output?.permissionDecision, "deny");
  assert.equal(reservations.length, 1);
});

test("Claude worker briefs can request a report file", async (t) => {
  const prompt = "fusion-brief: v1\ngoal: a read only review\nscope: staged notes\nacceptance: Write a report to /tmp/x.md\nclaude-fallback: claude-surface";
  const { output } = await dispatch(t, "fusion:claude-worker", prompt);
  assert.equal(output?.permissionDecision, "allow");
});
