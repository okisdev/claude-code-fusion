import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { createTransport, initializeGitRepository, runGit, seedTerminalJob, test } from "./lib/codex-companion-fixtures.mjs";
import { companion, envFor, jobEntries, jobRecords, makeSandbox, readArgs, repoRoot, runCompanion, waitFor } from "./lib/codex-companion-harness.mjs";

test("task resolves an output schema, forwards it, and records parsed structured output", (t) => {
  const sandbox = makeSandbox(t);
  const schemaDirectory = path.join(sandbox.workDir, "schemas");
  const schema = path.join(schemaDirectory, "verdict.json");
  fs.mkdirSync(schemaDirectory);
  fs.writeFileSync(schema, JSON.stringify({ type: "object" }));
  const resolvedSchema = fs.realpathSync.native(schema);
  const result = runCompanion(["task", "--json", "--output-schema", "schemas/verdict.json", "return a verdict"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_CODEX_JSON_OBJECT_MESSAGE: "true" })
  });
  assert.equal(result.status, 0, result.stderr);
  const record = JSON.parse(result.stdout);
  assert.equal(record.request.outputSchemaFile, resolvedSchema);
  assert.equal(record.resultText, '{"verdict":"pass","findings":[]}');
  assert.deepEqual(record.structuredOutput, { verdict: "pass", findings: [] });
  assert.equal(record.structuredOutputError, null);
  const args = readArgs(sandbox);
  const schemaIndex = args.indexOf("--output-schema");
  assert.equal(args[schemaIndex + 1], resolvedSchema);
  assert.equal(jobRecords(sandbox)[0].request.outputSchemaFile, resolvedSchema);
});

test("task retains a non-JSON agent message and records the structured parsing error", (t) => {
  const sandbox = makeSandbox(t);
  const schema = path.join(sandbox.workDir, "verdict.json");
  fs.writeFileSync(schema, JSON.stringify({ type: "object" }));
  const result = runCompanion(["task", "--json", "--output-schema", schema, "return a verdict"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 0, result.stderr);
  const record = JSON.parse(result.stdout);
  assert.equal(record.resultText, "Codex completed the task.");
  assert.equal(record.structuredOutput, null);
  assert.match(record.structuredOutputError, /^Codex final response is not valid JSON:/);
});

test("task rejects missing, nonregular, oversized, and invalid output schemas before execution", (t) => {
  const sandbox = makeSandbox(t);
  const cases = [
    { path: "missing.json", message: /does not exist/ },
    { path: "schemas", message: /not a regular file/ },
    { path: "oversized.json", message: /exceeds the 256 KiB limit/ },
    { path: "invalid.json", message: /must contain valid JSON/ }
  ];
  fs.mkdirSync(path.join(sandbox.workDir, "schemas"));
  fs.writeFileSync(path.join(sandbox.workDir, "oversized.json"), "x".repeat(256 * 1024 + 1));
  fs.writeFileSync(path.join(sandbox.workDir, "invalid.json"), "{not-json}");
  for (const entry of cases) {
    const result = runCompanion(["task", "--output-schema", entry.path, "return a verdict"], {
      cwd: sandbox.workDir,
      env: envFor(sandbox)
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, entry.message);
  }
  assert.equal(fs.existsSync(sandbox.argsFile), false);
});

test("option shaped text after a task prompt cannot enable background or change execution settings", (t) => {
  const sandbox = makeSandbox(t);
  const prompt = "Fix support for --background --cwd /tmp/other --network";
  const result = runCompanion(["task", prompt], { cwd: sandbox.workDir, env: envFor(sandbox) });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), prompt);
  const [record] = jobRecords(sandbox);
  assert.equal(record.background, false);
  assert.equal(record.cwd, fs.realpathSync(sandbox.workDir));
  assert.equal(record.mode, "consult");
  assert.equal(record.request.network, false);
});

test("single raw task arguments preserve prompt whitespace byte for byte", (t) => {
  const sandbox = makeSandbox(t);
  initializeGitRepository(sandbox);
  const env = envFor(sandbox);
  const prompt = String.raw`preserve  repeated spaces
	indentation, "quotes", and \d+`;
  const result = runCompanion(["task", `--model gpt-test --write ${prompt}`], { cwd: sandbox.workDir, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), prompt);
  const [record] = jobRecords(sandbox);
  assert.equal(record.mode, "write");
  assert.equal(record.request.model, "gpt-test");
});

test("structured raw transport preserves shell syntax without evaluating it", (t) => {
  const sandbox = makeSandbox(t);
  initializeGitRepository(sandbox);
  const markerOne = path.join(sandbox.root, "command-substitution-ran");
  const markerTwo = path.join(sandbox.root, "backtick-ran");
  const prompt = `  inspect $(touch ${markerOne}) and !\`touch ${markerTwo}\`\nEOF\n'outer \"inner\nkeep \\\\ exactly  `;
  const transport = createTransport(sandbox, `--write -- ${prompt}`);
  const result = runCompanion(["task", "--raw-args-token", transport.token], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), prompt);
  assert.equal(fs.existsSync(markerOne), false);
  assert.equal(fs.existsSync(markerTwo), false);
  assert.equal(fs.existsSync(transport.file), false);
  assert.equal(fs.existsSync(path.dirname(transport.file)), false);
});

test("an empty raw task request reaches prompt validation and removes the verified transport", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox);
  const created = runCompanion(["transport-create"], { cwd: sandbox.workDir, env });
  assert.equal(created.status, 0, created.stderr);
  const transport = JSON.parse(created.stdout);
  const ownerFile = path.join(path.dirname(transport.file), "owner.json");

  const result = runCompanion(["task", "--raw-args-token", transport.token], { cwd: sandbox.workDir, env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Provide a Codex task prompt or --prompt-file\./);
  assert.equal(jobRecords(sandbox).length, 0);
  assert.equal(fs.existsSync(transport.file), false);
  assert.equal(fs.existsSync(ownerFile), false);
  assert.equal(fs.existsSync(path.dirname(transport.file)), false);
});

test("a staged Fusion worktree request selects the Codex cwd and workspace root", (t) => {
  const sandbox = makeSandbox(t);
  const sibling = path.join(sandbox.root, "sibling worktree");
  runGit(sandbox, ["init", "-q"]);
  runGit(sandbox, ["-c", "user.email=fusion-test@example.com", "-c", "user.name=fusion-test", "commit", "--allow-empty", "-q", "-m", "init"]);
  runGit(sandbox, ["worktree", "add", "-q", "-b", "fusion-sibling", sibling]);
  const prompt = "Implement the isolated package and run its verification.";
  const transport = createTransport(sandbox, `--write --cwd ${JSON.stringify(sibling)} -- ${prompt}`);
  const result = runCompanion(["task", "--transport-default-write", "--raw-args-token", transport.token], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), prompt);
  const [record] = jobRecords(sandbox);
  const canonicalSibling = fs.realpathSync(sibling);
  assert.equal(record.mode, "write");
  assert.equal(record.cwd, canonicalSibling);
  assert.equal(record.workspaceRoot, canonicalSibling);
  assert.equal(fs.existsSync(transport.file), false);
});

test("a staged request rejects cwd outside the opaque raw prompt", (t) => {
  const sandbox = makeSandbox(t);
  const transport = createTransport(sandbox, "--write -- implement the package");
  const result = runCompanion(["task", "--transport-default-write", "--cwd", sandbox.workDir, "--raw-args-token", transport.token], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Raw command transport options must not be combined with normal arguments\./);
  assert.equal(jobRecords(sandbox).length, 0);
  const discarded = runCompanion(["transport-discard", "--raw-args-token", transport.token], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(discarded.status, 0, discarded.stderr);
  assert.equal(fs.existsSync(transport.file), false);
});

test("raw transport discard removes an unused private transport", (t) => {
  const sandbox = makeSandbox(t);
  const transport = createTransport(sandbox, "unused");
  const discarded = runCompanion(["transport-discard", "--raw-args-token", transport.token], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(discarded.status, 0, discarded.stderr);
  assert.equal(discarded.stdout, "");
  assert.equal(fs.existsSync(transport.file), false);
  assert.equal(fs.existsSync(path.dirname(transport.file)), false);
});

test("raw transport discard removes an unwritten private transport silently", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox);
  const created = runCompanion(["transport-create"], { cwd: sandbox.workDir, env });
  assert.equal(created.status, 0, created.stderr);
  const transport = JSON.parse(created.stdout);
  const ownerFile = path.join(path.dirname(transport.file), "owner.json");
  assert.equal(fs.readFileSync(transport.file, "utf8"), "");

  const discarded = runCompanion(["transport-discard", "--raw-args-token", transport.token], {
    cwd: sandbox.workDir,
    env
  });
  assert.equal(discarded.status, 0, discarded.stderr);
  assert.equal(discarded.stdout, "");
  assert.equal(discarded.stderr, "");
  assert.equal(fs.existsSync(transport.file), false);
  assert.equal(fs.existsSync(ownerFile), false);
  assert.equal(fs.existsSync(path.dirname(transport.file)), false);
});

test("raw transport rejects another Claude session and removes the verified transport", (t) => {
  const sandbox = makeSandbox(t);
  const transport = createTransport(sandbox, "private request", envFor(sandbox, { CLAUDE_CODE_SESSION_ID: "session-a" }));
  const result = runCompanion(["task", "--raw-args-token", transport.token], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { CLAUDE_CODE_SESSION_ID: "session-b" })
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /belongs to another Claude session/);
  assert.equal(jobRecords(sandbox).length, 0);
  assert.equal(fs.existsSync(transport.file), false);
  assert.equal(fs.existsSync(transport.ownerFile), false);
  assert.equal(fs.existsSync(path.dirname(transport.file)), false);
});

test("raw transport rejects expired input and removes the verified transport", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox);
  const transport = createTransport(sandbox, "expired private request", env);
  const owner = JSON.parse(fs.readFileSync(transport.ownerFile, "utf8"));
  fs.writeFileSync(transport.ownerFile, `${JSON.stringify({ ...owner, createdAt: Date.now() - 2 * 60 * 60 * 1000 })}\n`, { mode: 0o600 });
  const result = runCompanion(["task", "--raw-args-token", transport.token], {
    cwd: sandbox.workDir,
    env
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /transport has expired/);
  assert.equal(jobRecords(sandbox).length, 0);
  assert.equal(fs.existsSync(transport.file), false);
  assert.equal(fs.existsSync(transport.ownerFile), false);
  assert.equal(fs.existsSync(path.dirname(transport.file)), false);
});

test("programmatic stdin ingress preserves opaque raw arguments without a staging file", (t) => {
  const sandbox = makeSandbox(t);
  initializeGitRepository(sandbox);
  const marker = path.join(sandbox.root, "stdin-command-substitution-ran");
  const prompt = `  inspect $(touch ${marker})\nkeep quotes ' " and \\ exactly  `;
  const result = runCompanion(["task", "--transport-default-write", "--request-stdin"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox),
    input: `-- ${prompt}`
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), prompt);
  assert.equal(fs.existsSync(marker), false);
  const [record] = jobRecords(sandbox);
  assert.equal(record.mode, "write");
  assert.equal(record.request.ingress, "stdin");
});

test("stdin ingress cannot be mixed with argv request bytes", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "--request-stdin", "unexpected"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox),
    input: "request"
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must not be combined/);
  assert.equal(jobRecords(sandbox).length, 0);
});

test("session end removes unused transports owned by that Claude session", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox);
  const transport = createTransport(sandbox, "sensitive request", env);
  const result = runCompanion(["session-end"], {
    cwd: sandbox.workDir,
    env,
    input: JSON.stringify({ session_id: "claude-session-1" })
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(transport.file), false);
  assert.equal(fs.existsSync(transport.ownerFile), false);
  assert.equal(fs.existsSync(path.dirname(transport.file)), false);
});

test("transport allocation prunes verified inputs older than the retention window", (t) => {
  const sandbox = makeSandbox(t);
  const stale = createTransport(sandbox, "stale sensitive request", envFor(sandbox, { CLAUDE_CODE_SESSION_ID: "session-a" }));
  const owner = JSON.parse(fs.readFileSync(stale.ownerFile, "utf8"));
  fs.writeFileSync(stale.ownerFile, `${JSON.stringify({ ...owner, createdAt: Date.now() - 2 * 60 * 60 * 1000 })}\n`, { mode: 0o600 });
  const fresh = createTransport(sandbox, "fresh request", envFor(sandbox, { CLAUDE_CODE_SESSION_ID: "session-b" }));
  assert.equal(fs.existsSync(stale.file), false);
  assert.equal(fs.existsSync(stale.ownerFile), false);
  assert.equal(fs.existsSync(path.dirname(stale.file)), false);
  const discarded = runCompanion(["transport-discard", "--raw-args-token", fresh.token], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { CLAUDE_CODE_SESSION_ID: "session-b" })
  });
  assert.equal(discarded.status, 0, discarded.stderr);
});

test("rescue transport write defaults remain overridable by raw arguments", (t) => {
  const sandbox = makeSandbox(t);
  initializeGitRepository(sandbox);
  const defaulted = createTransport(sandbox, "modify the file");
  const writeResult = runCompanion(["task", "--transport-default-write", "--raw-args-token", defaulted.token], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(writeResult.status, 0, writeResult.stderr);
  assert.ok(readArgs(sandbox).includes("sandbox_workspace_write.network_access=true"));
  const overridden = createTransport(sandbox, "--write=false inspect only");
  const consultResult = runCompanion(["task", "--transport-default-write", "--raw-args-token", overridden.token], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(consultResult.status, 0, consultResult.stderr);
  assert.ok(!readArgs(sandbox).some((value) => value.startsWith("sandbox_workspace_write.network_access=")));
  assert.deepEqual(jobRecords(sandbox).map((record) => record.mode), ["write", "consult"]);
});

test("raw transport removes verified oversized input without reading it", (t) => {
  const sandbox = makeSandbox(t);
  const transport = createTransport(sandbox, "");
  fs.truncateSync(transport.file, 5 * 1024 * 1024);
  const result = runCompanion(["task", "--raw-args-token", transport.token], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Raw command arguments exceeded/);
  assert.equal(fs.existsSync(transport.file), false);
  assert.equal(fs.existsSync(path.dirname(transport.file)), false);
});

test("raw transport removes an owned regular input after rejecting widened permissions", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX mode bits are unavailable on Windows.");
    return;
  }
  const sandbox = makeSandbox(t);
  const transport = createTransport(sandbox, "private request");
  fs.chmodSync(transport.file, 0o644);
  const result = runCompanion(["task", "--raw-args-token", transport.token], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /transport file is not private/);
  assert.equal(fs.existsSync(transport.file), false);
  assert.equal(fs.existsSync(path.dirname(transport.file)), false);
});

test("raw transport never follows or cleans an unverified directory symlink", (t) => {
  const sandbox = makeSandbox(t);
  const token = randomBytes(24).toString("hex");
  const target = path.join(sandbox.root, "target");
  const targetFile = path.join(target, "request");
  const transportDirectory = path.join(sandbox.tmpDir, `codex-companion-input-${token}`);
  fs.mkdirSync(target);
  fs.writeFileSync(targetFile, "do not delete", "utf8");
  try {
    fs.symlinkSync(target, transportDirectory, "dir");
    const result = runCompanion(["task", "--raw-args-token", token], {
      cwd: sandbox.workDir,
      env: envFor(sandbox)
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /transport directory is invalid/);
    assert.equal(fs.readFileSync(targetFile, "utf8"), "do not delete");
    assert.equal(fs.lstatSync(transportDirectory).isSymbolicLink(), true);
  } finally {
    fs.unlinkSync(transportDirectory);
  }
});

test("Codex slash skills never interpolate raw arguments into shell source", () => {
  const skillNames = ["adversarial-review", "cancel", "history", "rescue", "result", "review", "setup", "status", "task"];
  for (const name of skillNames) {
    const content = fs.readFileSync(path.join(repoRoot, "plugins", "codex", "skills", name, "SKILL.md"), "utf8");
    assert.equal(content.match(/\$ARGUMENTS/g)?.length, 1);
    assert.match(content, /\n\$ARGUMENTS\n?$/);
    assert.doesNotMatch(content, /<<-?\s*['"]?[A-Za-z_]/);
    for (const shellBlock of content.matchAll(/```(?:bash|sh|zsh)\s*\n([\s\S]*?)```/g)) {
      assert.doesNotMatch(shellBlock[1], /\$ARGUMENTS/);
    }
    for (const inlineExecution of content.matchAll(/!`([^`]*)`/g)) {
      assert.doesNotMatch(inlineExecution[1], /\$ARGUMENTS/);
    }
    assert.doesNotMatch(content, /(?:node|bash|sh|zsh)[^\n]*\$ARGUMENTS/);
  }
});

test("explicit background launch returns a durable receipt and result wait collects it", async (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, { FAKE_CODEX_DELAY_MS: "2000" });
  const launched = runCompanion(["task", "--background do work"], { cwd: sandbox.workDir, env });
  assert.equal(launched.status, 0, launched.stderr);
  assert.match(launched.stdout, /started in the background/);
  assert.match(launched.stdout, /state: running\n$/);
  const [running] = jobRecords(sandbox);
  assert.equal(running.status, "running");
  assert.equal(running.background, true);
  assert.equal(running.delivery, "manual");
  assert.ok(launched.stdout.includes(`node "${companion}" watch --job ${running.id}`));
  assert.ok(running.launchApprovedAt);
  assert.equal(running.launchAbortRequestedAt, null);
  assert.ok(Number.isInteger(running.pid));
  const collected = runCompanion(["result", running.id, "--wait", "--wait-timeout-ms", "3000", "--cwd", sandbox.workDir], {
    cwd: sandbox.workDir,
    env,
    timeout: 5000
  });
  assert.equal(collected.status, 0, collected.stderr);
  assert.match(collected.stdout, /Codex completed the task/);
  assert.match(collected.stdout, /state: done\n$/);
  const delivered = await waitFor(() => jobRecords(sandbox)[0]?.status === "done" ? jobRecords(sandbox)[0] : null);
  assert.ok(delivered.deliveryCollectedAt);
});

test("managed background delivery remains pending until result collection", async (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, {
    CODEX_COMPANION_BACKGROUND_DELIVERY: "managed",
    FAKE_CODEX_DELAY_MS: "100"
  });
  const launched = runCompanion(["task", "--background managed work"], { cwd: sandbox.workDir, env });
  assert.equal(launched.status, 0, launched.stderr);
  assert.match(launched.stdout, /delivery: managed/);
  assert.doesNotMatch(launched.stdout, /watch --job/);
  const completed = await waitFor(() => {
    const record = jobRecords(sandbox)[0];
    return record?.status === "done" ? record : null;
  });
  assert.equal(completed.delivery, "managed");
  assert.equal(completed.deliveryCollectedAt, null);
  const collected = runCompanion(["result", completed.id, "--cwd", sandbox.workDir], { cwd: sandbox.workDir, env });
  assert.equal(collected.status, 0, collected.stderr);
  assert.ok(jobRecords(sandbox)[0].deliveryCollectedAt);
});

test("tight history quotas retain a completed background review until result collects it", async (t) => {
  for (const maxRecords of [0, 1]) {
    const sandbox = makeSandbox(t);
    const env = envFor(sandbox, {
      CODEX_COMPANION_HISTORY_MAX_BYTES: String(16 * 1024 * 1024),
      CODEX_COMPANION_HISTORY_MAX_RECORDS: String(maxRecords),
      FAKE_CODEX_DELAY_MS: "100"
    });
    if (maxRecords === 1) {
      const seed = runCompanion(["task", "retained resume head"], { cwd: sandbox.workDir, env });
      assert.equal(seed.status, 0, seed.stderr);
    }
    const launchReview = async () => {
      const before = new Set(jobEntries(sandbox).map((entry) => entry.record.id));
      const launched = runCompanion(["review", "--background"], { cwd: sandbox.workDir, env });
      assert.equal(launched.status, 0, launched.stderr);
      const review = jobEntries(sandbox).find((entry) => entry.record.jobClass === "review" && !before.has(entry.record.id));
      assert.ok(review);
      return waitFor(() => {
        const entry = jobEntries(sandbox).find((candidate) => candidate.record.id === review.record.id);
        return entry?.record.status === "done" ? entry : null;
      });
    };
    const first = await launchReview();
    const second = await launchReview();
    assert.strictEqual(fs.existsSync(first.file), true);
    assert.strictEqual(fs.existsSync(second.file), true);

    for (const completed of [first, second]) {
      const collected = runCompanion(["result", completed.record.id], { cwd: sandbox.workDir, env });
      assert.equal(collected.status, 0, collected.stderr);
      assert.match(collected.stdout, /state: done\n$/);
      assert.strictEqual(fs.existsSync(completed.file), true);
      assert.strictEqual(JSON.parse(fs.readFileSync(completed.file, "utf8")).artifactsPruned, true);
    }
  }
});

test("result wait leaves a live background job running when its bounded wait expires", async (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, { FAKE_CODEX_MODE: "hang" });
  const launched = runCompanion(["task", "--background keep running"], { cwd: sandbox.workDir, env });
  assert.equal(launched.status, 0, launched.stderr);
  const record = await waitFor(() => {
    const candidate = jobRecords(sandbox)[0];
    return candidate?.codexPid ? candidate : null;
  });
  const waiting = runCompanion(["result", record.id, "--wait", "--wait-timeout-ms", "20", "--cwd", sandbox.workDir], {
    cwd: sandbox.workDir,
    env
  });
  assert.equal(waiting.status, 0, waiting.stderr);
  assert.match(waiting.stdout, /state: running\n$/);
  assert.equal(jobRecords(sandbox)[0].status, "running");
  const cancelled = runCompanion(["cancel", record.id, "--cwd", sandbox.workDir], { cwd: sandbox.workDir, env });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.match(cancelled.stdout, /state: cancelled/);
});

test("a stdout write error leaves a terminal result uncollected", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox);
  const id = "e".repeat(32);
  const now = new Date().toISOString();
  seedTerminalJob(sandbox, { id, status: "done", resultText: "finished work", createdAt: now, finishedAt: now });
  const preload = path.join(sandbox.root, "fail-stdout.cjs");
  fs.writeFileSync(preload, `const original = process.stdout.write;\nprocess.stdout.write = function (chunk, encoding, callback) {\n  const done = typeof encoding === "function" ? encoding : callback;\n  if (String(chunk).includes("state: done")) { queueMicrotask(() => done(new Error("simulated stdout write error"))); return false; }\n  return original.call(this, chunk, encoding, callback);\n};\n`);
  const failed = spawnSync(process.execPath, ["--require", preload, companion, "result", id], { cwd: sandbox.workDir, env, encoding: "utf8" });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /simulated stdout write error/);
  assert.equal(jobRecords(sandbox)[0].collectedAt ?? null, null);
  const delivered = runCompanion(["result", id], { cwd: sandbox.workDir, env });
  assert.equal(delivered.status, 0, delivered.stderr);
  assert.match(delivered.stdout, /state: done\n$/);
  assert.ok(jobRecords(sandbox)[0].collectedAt);
});
