import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { workerBudgetFailure } from "../plugins/fusion/scripts/lib/lifecycle/budget.mjs";
import { routingFixture } from "./lib/fusion-worker-lifecycle-fixtures.mjs";
import { injectedPeerDefaults } from "../plugins/fusion/scripts/lib/lifecycle/dispatch.mjs";
import { reopenWorkerContinuation } from "../plugins/fusion/scripts/lib/worker-state.mjs";

function codexDefaultsEnv(t, { pacing = 1, usedPercent = 60 } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-lifecycle-defaults-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const companion = path.join(directory, "codex-quota.mjs");
  const quota = {
    engine: "codex",
    available: true,
    observedAt: new Date().toISOString(),
    note: null,
    pools: [{ pool: "codex", costClass: "included", usedPercent, windowMinutes: 10080, pacing, resetsAt: null }]
  };
  fs.writeFileSync(companion, `if (process.argv.slice(2).join(" ") === "quota --json") process.stdout.write(${JSON.stringify(JSON.stringify(quota))});`);
  return { FUSION_DATA_DIR: directory, FUSION_MODEL_ROUTING: path.join(directory, "missing.json"), FUSION_CODEX_COMPANION: companion };
}

test("continued peer wrappers get a fresh wall clock and usage budget", () => {
  const at = "2026-09-27T01:00:00.000Z";
  const wallClockMs = 2_400_000;
  const prior = {
    agentType: "codex:codex-rescue",
    transportStatus: "done",
    startedAt: "2026-09-27T00:00:00.000Z",
    limits: { wallClockMs, stallMs: 600_000, maxTurns: 100, maxOutputTokens: 192_000, maxUncachedTokens: 960_000 },
    turns: 103,
    toolCalls: 9,
    usage: { inputTokens: 7, outputTokens: 195_000, uncachedTokens: 965_000 }
  };
  const reopened = reopenWorkerContinuation(prior, at);

  assert.deepStrictEqual(reopened.budgetBaseline, {
    at,
    turns: 103,
    outputTokens: 195_000,
    uncachedTokens: 965_000,
    toolCalls: 9,
    usage: { inputTokens: 7, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 195_000, totalTokens: 0, uncachedTokens: 965_000 }
  });
  assert.strictEqual(workerBudgetFailure(reopened, Date.parse(at)), null);
  assert.strictEqual(workerBudgetFailure(reopened, Date.parse(at) + wallClockMs - 1), null);
  assert.deepStrictEqual(workerBudgetFailure(reopened, Date.parse(at) + wallClockMs), { failureKind: "timeout", limitKind: "wall", reason: `wall clock budget reached (${wallClockMs}ms)` });
});

test("Grok injects the selected role's effort when roles share a model", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-lifecycle-defaults-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const env = { FUSION_MODEL_ROUTING: path.join(directory, "missing.json") };

  for (const [role, effort] of [["independence", "low"], ["live-web", "high"], ["burst", "low"]]) {
    const prompt = `grok-role: ${role}\ngoal: review`;
    assert.strictEqual(injectedPeerDefaults(prompt, "grok:grok-rescue", env)?.prompt, `--model grok-4.7-build-fast --effort ${effort} -- ${prompt}`);
    assert.strictEqual(injectedPeerDefaults(`--model grok-4.7-build-fast -- ${prompt}`, "grok:grok-rescue", env)?.prompt, `--effort ${effort} --model grok-4.7-build-fast -- ${prompt}`);
  }

  const otherModel = "--model grok-4.6 -- grok-role: independence";
  assert.strictEqual(injectedPeerDefaults(otherModel, "grok:grok-rescue", env)?.prompt, `--effort medium ${otherModel}`);
});

test("Codex quick and volume use their own efforts when both default to Sol", (t) => {
  const env = codexDefaultsEnv(t);

  for (const [role, effort] of [["quick", "high"], ["volume", "medium"]]) {
    const prompt = `lane: codex ${role}\ngoal: repair`;
    assert.strictEqual(injectedPeerDefaults(prompt, "codex:codex-rescue", env)?.prompt, `--model gpt-6.2-sol --effort ${effort} -- ${prompt}`);
    assert.strictEqual(injectedPeerDefaults(`--model gpt-6.2-sol -- ${prompt}`, "codex:codex-rescue", env)?.prompt, `--effort ${effort} --model gpt-6.2-sol -- ${prompt}`);
  }
});

test("roleless briefs use the engine's default role when it has one", (t) => {
  const env = codexDefaultsEnv(t);
  const prompt = "goal: repair";
  const codex = "codex:codex-rescue";

  assert.strictEqual(injectedPeerDefaults(prompt, codex, env)?.prompt, `--model gpt-6.2-sol --effort high -- ${prompt}`);
  assert.strictEqual(injectedPeerDefaults(prompt, "grok:grok-rescue", env), null);
  assert.strictEqual(injectedPeerDefaults(`--model custom -- ${prompt}`, codex, env)?.prompt, `--effort high --model custom -- ${prompt}`);
  assert.strictEqual(injectedPeerDefaults(`--model custom ${prompt}`, codex, env)?.prompt, `--effort high --model custom ${prompt}`);
  assert.strictEqual(injectedPeerDefaults(`--effort low -- ${prompt}`, codex, env)?.prompt, `--model gpt-6.2-sol --effort low -- ${prompt}`);
});

test("Codex dispatches lower effort and omit priority while the pool is over pace or near exhaustion", (t) => {
  const codex = "codex:codex-rescue";
  for (const [quota, state, effort] of [[{ pacing: 1.8 }, "over pace", "medium"], [{ usedPercent: 90 }, "near exhaustion", "medium"]]) {
    const env = codexDefaultsEnv(t, quota);
    for (const prompt of ["lane: codex quick\ngoal: repair", "goal: repair"]) {
      const injection = injectedPeerDefaults(prompt, codex, env);
      assert.strictEqual(injection?.prompt, `--model gpt-6.2-sol --effort ${effort} --service-tier none -- ${prompt}`);
      assert.ok(injection.context.includes(`codex quick lane default and --service-tier none while Codex is ${state}.`));
      assert.ok(injection.context.includes(`Lowered effort from high to medium because Codex is ${state}.`));
    }
    const prompt = "--model gpt-6.2-sol --effort high -- lane: codex quick";
    assert.strictEqual(injectedPeerDefaults(prompt, codex, env)?.prompt, `--service-tier none ${prompt}`);
  }
});

test("a user message naming Codex keeps the lane default effort on a hot pool", (t) => {
  const codex = "codex:codex-rescue";
  const env = codexDefaultsEnv(t, { usedPercent: 95 });
  for (const userText of ["直接使用 codex 不要因为快用完就转由其他的", "use Codex at full effort"]) {
    const injection = injectedPeerDefaults("lane: codex quick", codex, env, { userText });
    assert.strictEqual(injection?.prompt, "--model gpt-6.2-sol --effort high --service-tier none -- lane: codex quick", userText);
    assert.doesNotMatch(injection.context, /Lowered effort/);
  }
  assert.match(injectedPeerDefaults("lane: codex quick", codex, env, { userText: "codexify this" }).prompt, /--effort medium /);
});

test("over pace lowers a max lane default one notch and leaves medium at its floor", (t) => {
  const env = codexDefaultsEnv(t, { pacing: 1.8 });
  Object.assign(env, routingFixture({ root: env.FUSION_DATA_DIR }));
  const flagship = injectedPeerDefaults("lane: codex flagship", "codex:codex-rescue", env);
  assert.equal(flagship.prompt, "--model gpt-6-astra --effort xhigh --service-tier none -- lane: codex flagship");
  assert.match(flagship.context, /Lowered effort from max to xhigh/);
  const volume = injectedPeerDefaults("lane: codex volume", "codex:codex-rescue", env);
  assert.equal(volume.prompt, "--model gpt-6-luna --effort medium --service-tier none -- lane: codex volume");
  assert.doesNotMatch(volume.context, /Lowered effort/);
});

test("Codex dispatches keep the default tier at normal pacing and honor explicit priority over pace", (t) => {
  const codex = "codex:codex-rescue";
  const prompt = "lane: codex quick\ngoal: repair";
  const normal = codexDefaultsEnv(t, { pacing: 1.15 });
  assert.strictEqual(injectedPeerDefaults(prompt, codex, normal)?.prompt, `--model gpt-6.2-sol --effort high -- ${prompt}`);

  const overPace = codexDefaultsEnv(t, { pacing: 1.8 });
  for (const option of ["--service-tier priority", "--service-tier=priority"]) {
    const request = `${option} -- ${prompt}`;
    assert.strictEqual(injectedPeerDefaults(request, codex, overPace)?.prompt, `--model gpt-6.2-sol --effort medium ${request}`);
  }
});

test("Codex tier injection leaves direct calls and continuations untouched", (t) => {
  const codex = "codex:codex-rescue";
  const env = codexDefaultsEnv(t, { pacing: 1.8 });
  const prompt = "goal: repair";
  assert.strictEqual(injectedPeerDefaults(prompt, codex, env, { userText: "/codex:rescue repair" }), null);
  assert.strictEqual(injectedPeerDefaults(prompt, codex, env, { continuation: true }), null);

  const routedPrompt = `lane: codex quick\n${prompt}`;
  for (const context of [{ continuation: true }, { userText: "/codex:rescue repair" }]) {
    const injection = injectedPeerDefaults(routedPrompt, codex, env, context);
    assert.strictEqual(injection.prompt, `--model gpt-6.2-sol --effort high -- ${routedPrompt}`);
    assert.doesNotMatch(injection.context, /Lowered effort/);
  }
});

test("Cursor role fields with middle dot, comma, and semicolon separators get defaults", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-lifecycle-defaults-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const env = { FUSION_MODEL_ROUTING: path.join(directory, "missing.json") };

  for (const header of ["cursor · cursor-role: diversity · acceptance: cited lines", "cursor·cursor-role:diversity·acceptance: cited lines", "cursor, cursor-role: diversity, acceptance: cited lines", "cursor; cursor-role: diversity; acceptance: cited lines"]) {
    const prompt = `${header}\ngoal: consult`;
    assert.strictEqual(injectedPeerDefaults(prompt, "cursor:cursor-rescue", env)?.prompt, `--model muse-spark-1.3 --effort xhigh -- ${prompt}`);
  }
});
