import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildModelCatalog, ensurePrivateHome } from "../plugins/opencode/scripts/lib/opencode-home.mjs";
import { createJobRecord, jobFilePath, sweepOpencodeRuns, writePrivateStateFile } from "../plugins/opencode/scripts/lib/state.mjs";
import { bundledCatalog, goModels, sandbox } from "./lib/opencode-harness.mjs";

test("catalog replaces the contract fields, removes incompatible metadata, and retains bundled instructions", () => {
  const catalog = buildModelCatalog(bundledCatalog, goModels);
  assert.equal(catalog.models.length, 2);
  for (const [index, model] of catalog.models.entries()) {
    const source = goModels[index];
    assert.equal(model.slug, source.id);
    assert.equal(model.display_name, source.name);
    assert.equal(model.description, `${source.name} through OpenCode Go.`);
    assert.equal(model.context_window, source.limit.context);
    assert.equal(model.max_context_window, source.limit.context);
    assert.equal(model.auto_compact_token_limit, null);
    assert.equal(model.apply_patch_tool_type, "freeform");
    assert.equal(model.web_search_tool_type, "text");
    assert.deepEqual(model.input_modalities, ["text"]);
    assert.deepEqual(model.truncation_policy, { mode: "tokens", limit: 10000 });
    for (const field of ["prefer_websockets", "use_responses_lite", "supports_parallel_tool_calls", "supports_reasoning_effort_updates", "support_verbosity", "supports_reasoning_summary_parameter", "supports_image_detail_original"]) assert.equal(model[field], false, field);
    assert.equal(model.default_reasoning_summary, "none");
    assert.equal(model.default_reasoning_level, "high");
    assert.deepEqual(model.supported_reasoning_levels.map((level) => level.effort), source.capabilities.reasoning.effort);
    for (const field of ["experimental_supported_tools", "service_tiers", "additional_speed_tiers"]) assert.deepEqual(model[field], []);
    for (const field of ["tool_mode", "multi_agent_version", "multi_agent_reasoning_effort", "available_in_plans", "comp_hash"]) assert.equal(Object.hasOwn(model, field), false, field);
    assert.equal(model.base_instructions, bundledCatalog.models[0].base_instructions);
  }
  assert.equal(bundledCatalog.models[0].prefer_websockets, true);
});

test("missing gpt-5.5 fails catalog preflight as setup", () => {
  for (const bundled of [null, {}, { models: {} }, { models: [{ slug: "gpt-5" }] }]) {
    assert.throws(() => buildModelCatalog(bundled, goModels), { failureKind: "setup", message: /gpt-5\.5/ });
  }
});

test("private Codex home writes the provider and shell exclusion, refreshes config, and regenerates catalog on version changes", (t) => {
  const box = sandbox(t);
  const invocations = [];
  const options = { dataDir: box.dataDir, bin: "fake-codex", codexVersion: "0.171.0", models: goModels, env: { PATH: "/test" }, run: (bin, args, opts) => {
    invocations.push({ bin, args, env: opts.env });
    return { status: 0, stdout: JSON.stringify(bundledCatalog) };
  } };
  const home = ensurePrivateHome(options);
  assert.equal(home.homeDir, path.join(box.dataDir, "codex-home"));
  assert.deepEqual(invocations[0].args, ["debug", "models", "--bundled"]);
  assert.equal(invocations[0].env.CODEX_HOME, home.homeDir);
  const configFile = path.join(home.homeDir, "config.toml");
  const config = fs.readFileSync(configFile, "utf8");
  assert.equal(config, [
    'model_provider = "opencode"', `model_catalog_json = ${JSON.stringify(home.catalogPath)}`, "",
    "[model_providers.opencode]", 'name = "OpenCode Go"', 'base_url = "https://opencode.ai/inference/go/v1"',
    'env_key = "OPENCODE_GO_API_KEY"', 'wire_api = "responses"', "", "[shell_environment_policy]", 'exclude = ["OPENCODE_*"]', ""
  ].join("\n"));
  fs.writeFileSync(configFile, "corrupted");
  ensurePrivateHome(options);
  assert.equal(invocations.length, 1);
  assert.equal(fs.readFileSync(configFile, "utf8"), config);
  ensurePrivateHome({ ...options, codexVersion: "0.172.0" });
  assert.equal(invocations.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home.homeDir, "catalog-version.json"), "utf8")).codexVersion, "0.172.0");
  ensurePrivateHome({ ...options, codexVersion: "0.172.0", models: goModels.slice(0, 1) });
  assert.equal(invocations.length, 3);
  assert.equal(fs.existsSync(path.join(home.homeDir, "auth.json")), false);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(home.homeDir).mode & 0o777, 0o700);
    for (const file of [configFile, home.catalogPath]) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

test("unusable bundled catalogs fail as setup", (t) => {
  const box = sandbox(t);
  for (const result of [{ status: 1 }, { error: new Error("unavailable") }, { status: 0, stdout: "bad json" }, { status: 0, stdout: '{"models":[]}' }]) {
    assert.throws(() => ensurePrivateHome({ dataDir: box.dataDir, bin: "fake", codexVersion: "0.171.0", models: goModels, env: {}, run: () => result }), { failureKind: "setup" });
  }
});

function saveOpencodeJob(box, id, fields = {}) {
  const file = jobFilePath(box.dataDir, box.cwd, id);
  writePrivateStateFile(file, JSON.stringify({
    ...createJobRecord({ id, cwd: box.cwd, mode: "consult", jobClass: "task", ...fields }),
    ...fields
  }));
}

function writeRollout(file, mtime) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "rollout\n");
  fs.utimesSync(file, mtime, mtime);
  return file;
}

test("the Codex home sweep expires old rollouts and preserves protected threads, recent files, and links", (t) => {
  const box = sandbox(t);
  const now = Date.UTC(2026, 1, 15);
  const dayMs = 24 * 60 * 60 * 1000;
  const old = new Date(now - 31 * dayMs);
  const recent = new Date(now - 2 * dayMs);
  const home = path.join(box.dataDir, "codex-home");
  const day = path.join(home, "sessions", "2026", "01", "15");
  const ids = {
    unprotected: "00000000-0000-0000-0000-000000000001",
    active: "00000000-0000-0000-0000-000000000002",
    resumed: "00000000-0000-0000-0000-000000000003",
    resumable: "00000000-0000-0000-0000-000000000004",
    recent: "00000000-0000-0000-0000-000000000005"
  };
  const files = {
    unprotected: writeRollout(path.join(day, `rollout-2026-01-15-${ids.unprotected}.jsonl`), old),
    compressed: writeRollout(path.join(day, `rollout-2026-01-15-${ids.unprotected}_abcdef12.jsonl.zst`), old),
    active: writeRollout(path.join(day, `rollout-2026-01-15-${ids.active}.jsonl`), old),
    resumed: writeRollout(path.join(day, `rollout-2026-01-15-${ids.resumed}.jsonl`), old),
    resumable: writeRollout(path.join(day, `rollout-2026-01-15-${ids.resumable}_abcdef12.jsonl.zst`), old),
    recentThread: writeRollout(path.join(day, `rollout-2026-01-15-${ids.recent}.jsonl`), old),
    recentFile: writeRollout(path.join(day, "rollout-2026-01-15-unreferenced.jsonl"), recent),
    other: writeRollout(path.join(day, "events.jsonl"), old)
  };
  const finishedOld = new Date(now - 40 * dayMs).toISOString();
  saveOpencodeJob(box, "active-job", { status: "running", sessionId: ids.active, createdAt: finishedOld });
  saveOpencodeJob(box, "queued-job", { status: "queued", request: { resumeSessionId: ids.resumed }, createdAt: finishedOld });
  saveOpencodeJob(box, "resumable-job", { status: "done", sessionId: ids.resumable, finishedAt: finishedOld, createdAt: finishedOld });
  saveOpencodeJob(box, "recent-job", { status: "error", sessionId: ids.recent, failureKind: "policy", finishedAt: new Date(now - dayMs).toISOString(), createdAt: finishedOld });
  saveOpencodeJob(box, "unprotected-job", { status: "done", sessionId: ids.unprotected, failureKind: "policy", finishedAt: finishedOld, createdAt: finishedOld });

  const outside = writeRollout(path.join(box.root, "outside-rollout.jsonl"), old);
  const rolloutLink = path.join(day, "rollout-2026-01-15-linked.jsonl");
  fs.symlinkSync(outside, rolloutLink);
  fs.lutimesSync(rolloutLink, old, old);
  const outsideDay = path.join(box.root, "outside-day");
  const outsideDayRollout = writeRollout(path.join(outsideDay, "rollout-2026-01-16-outside.jsonl"), old);
  fs.symlinkSync(outsideDay, path.join(home, "sessions", "2026", "01", "16"));
  const invalidLayout = writeRollout(path.join(home, "sessions", "2026", "13", "15", "rollout-2026-01-15-invalid.jsonl"), old);

  sweepOpencodeRuns(box.dataDir, now);
  for (const file of [files.unprotected, files.compressed]) assert.equal(fs.existsSync(file), false, file);
  for (const file of [files.active, files.resumed, files.resumable, files.recentThread, files.recentFile, files.other, invalidLayout]) assert.equal(fs.existsSync(file), true, file);
  assert.equal(fs.readlinkSync(rolloutLink), outside);
  assert.equal(fs.readFileSync(outside, "utf8"), "rollout\n");
  assert.equal(fs.readlinkSync(path.join(home, "sessions", "2026", "01", "16")), outsideDay);
  assert.equal(fs.readFileSync(outsideDayRollout, "utf8"), "rollout\n");

  const repeated = writeRollout(files.unprotected, old);
  sweepOpencodeRuns(box.dataDir, now + 60 * 1000);
  assert.equal(fs.existsSync(repeated), true);
  sweepOpencodeRuns(box.dataDir, now + 10 * 60 * 1000);
  assert.equal(fs.existsSync(repeated), false);
});

test("the Codex home sweep preserves the thread history database even when oversized and idle", (t) => {
  const mib = 1024 * 1024;
  const now = Date.UTC(2026, 1, 15);
  for (const [name, size, fields] of [
    ["small", 64 * mib],
    ["oversized", 64 * mib + 1],
    ["running", 64 * mib + 1, { status: "running" }],
    ["recent", 64 * mib + 1, { status: "done", sessionId: "00000000-0000-0000-0000-000000000001", finishedAt: new Date(now - 1000).toISOString() }]
  ]) {
    const box = sandbox(t);
    const home = path.join(box.dataDir, "codex-home");
    fs.mkdirSync(home, { recursive: true });
    const file = path.join(home, "thread_history_1.sqlite");
    fs.writeFileSync(file, "sqlite");
    fs.truncateSync(file, size);
    if (fields) saveOpencodeJob(box, `${name}-job`, { createdAt: new Date(now - 2000).toISOString(), ...fields });
    sweepOpencodeRuns(box.dataDir, now);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(box.dataDir, ".opencode-run-sweep.json"), "utf8")), { sweptAt: now });
    assert.equal(fs.statSync(file).size, size, name);
  }

  const box = sandbox(t);
  const home = path.join(box.dataDir, "codex-home");
  fs.mkdirSync(home, { recursive: true });
  const outside = path.join(box.root, "outside-thread-history.sqlite");
  fs.writeFileSync(outside, "sqlite");
  fs.truncateSync(outside, 64 * mib + 1);
  const link = path.join(home, "thread_history_1.sqlite");
  fs.symlinkSync(outside, link);
  sweepOpencodeRuns(box.dataDir, now);
  assert.equal(fs.readlinkSync(link), outside);
  assert.equal(fs.statSync(outside).size, 64 * mib + 1);
});
