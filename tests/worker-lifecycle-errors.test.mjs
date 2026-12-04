import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { dispatch, envFor, run, sandbox } from "./lib/fusion-worker-lifecycle-fixtures.mjs";

test("lifecycle exceptions deny launches and messages, allow TaskStop and ordinary tools, block stopping once, and log every error", (t) => {
  const box = sandbox(t);
  const jobs = path.join(box.state, "jobs");
  fs.mkdirSync(jobs, { recursive: true });
  fs.writeFileSync(path.join(jobs, "broken.json"), "{");
  const launch = dispatch(box);
  const worker = { agent_type: "fusion:claude-worker", agent_id: "worker" };
  const events = [
    launch,
    { ...launch, tool_name: "Task" },
    { ...launch, tool_name: "SendMessage", tool_input: { to: "worker" } },
    { ...launch, tool_name: "TaskStop", tool_input: { task_id: "worker" } },
    { ...launch, ...worker, tool_name: "Grep", tool_input: { pattern: "needle" } },
    { ...launch, hook_event_name: "Stop", tool_name: undefined },
    { ...launch, hook_event_name: "Stop", tool_name: undefined, stop_hook_active: true },
    { ...launch, ...worker, hook_event_name: "SubagentStop", tool_name: undefined },
    { ...launch, ...worker, hook_event_name: "SubagentStop", tool_name: undefined, stop_hook_active: true }
  ];
  for (const event of events) {
    const result = run(box, event);
    assert.equal(result.status, 0, result.stderr);
    if (event.stop_hook_active) {
      assert.equal(result.stdout, "");
      continue;
    }
    const output = JSON.parse(result.stdout);
    if (["Grep", "TaskStop"].includes(event.tool_name)) {
      assert.equal(output.hookSpecificOutput.permissionDecision, undefined);
      assert.match(output.hookSpecificOutput.additionalContext, /^Fusion lifecycle state is unavailable\.[^\r\n]+$/);
    } else if (event.tool_name) {
      assert.equal(output.hookSpecificOutput.permissionDecision, "deny");
      assert.match(output.hookSpecificOutput.permissionDecisionReason, /state is unavailable/);
    } else {
      assert.equal(output.decision, "block");
      assert.match(output.reason, /state is unavailable/);
    }
  }
  const log = path.join(envFor(box).FUSION_DATA_DIR, "worker-lifecycle-errors.jsonl");
  const entries = fs.readFileSync(log, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(entries.map((e) => [e.event, e.tool]), events.map((e) => [e.hook_event_name, e.tool_name ?? null]));
  for (const entry of entries) {
    assert.match(entry.message, /broken\.json is unreadable/);
    assert.ok(entry.stack.includes(entry.message));
    assert.match(entry.stack, /\n\s+at /);
  }
});

test("an unwritable diagnostic path preserves the lifecycle decision", (t) => {
  const box = sandbox(t);
  fs.writeFileSync(box.state, "unavailable");
  const launch = dispatch(box);
  for (const input of [launch, { ...launch, agent_type: "fusion:claude-worker", agent_id: "worker", tool_name: "Grep" }]) {
    const result = run(box, input, { FUSION_DATA_DIR: box.state });
    assert.equal(result.status, 0, result.stderr);
    const hook = JSON.parse(result.stdout).hookSpecificOutput;
    assert.equal(hook.permissionDecision, input.tool_name === "Agent" ? "deny" : undefined);
    assert.match(hook.additionalContext ?? hook.permissionDecisionReason, /state is unavailable/);
  }
});
