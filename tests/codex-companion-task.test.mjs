import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createJobRecord } from "../plugins/codex/scripts/lib/state.mjs";
import { executionArgs, parseTaskHeader } from "../plugins/codex/scripts/codex-companion.mjs";
import { initializeGitRepository, rolloutTimeoutEnv, runGit, test } from "./lib/codex-companion-fixtures.mjs";
import { companion, envFor, jobEntries, jobRecords, makeSandbox, readArgs, repoRoot, runCompanion } from "./lib/codex-companion-harness.mjs";

test("fake Codex rejects unmodelled top level subcommands", () => {
  const result = spawnSync(process.execPath, [path.join(repoRoot, "tests", "fake-codex"), "doctor"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "error: subcommand not modelled by fake-codex: doctor\n");
});

test("task header parsing captures model and effort only from a pipe-separated header", () => {
  assert.deepEqual(
    parseTaskHeader("\n  lane: codex | MODEL: gpt-5.6-terra | Effort: xhigh | verification: node --test\nImplement the change."),
    { headerModel: "gpt-5.6-terra", headerEffort: "xhigh" }
  );
  assert.deepEqual(parseTaskHeader("Implement the change."), { headerModel: null, headerEffort: null });
  assert.deepEqual(parseTaskHeader("model: gpt-5.6-terra"), { headerModel: null, headerEffort: null });
  assert.deepEqual(parseTaskHeader("lane: codex | model: gpt-5.6-terra"), { headerModel: "gpt-5.6-terra", headerEffort: null });
  assert.deepEqual(parseTaskHeader("Environment note from the Codex companion: SwiftPM cannot nest its own sandbox-exec inside this sandbox, so run SwiftPM with --disable-sandbox, for example swift build --disable-sandbox and swift test --disable-sandbox.\n\nlane: codex | model: gpt-5.6-terra"), { headerModel: "gpt-5.6-terra", headerEffort: null });
});

test("task rejects an implicit cwd below a repository top level before creating a job", (t) => {
  const sandbox = makeSandbox(t);
  const subdirectory = path.join(sandbox.workDir, "apps", "api");
  fs.mkdirSync(subdirectory, { recursive: true });
  runGit(sandbox, ["init", "--quiet"]);

  const result = runCompanion(["task", "inspect the API"], { cwd: subdirectory, env: envFor(sandbox) });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /is inside repository/);
  assert.equal(jobRecords(sandbox).length, 0);
});

test("task accepts an explicit cwd below a repository top level", (t) => {
  const sandbox = makeSandbox(t);
  const subdirectory = path.join(sandbox.workDir, "apps", "api");
  fs.mkdirSync(subdirectory, { recursive: true });
  runGit(sandbox, ["init", "--quiet"]);

  const result = runCompanion(["task", "--cwd", ".", "inspect the API"], { cwd: subdirectory, env: envFor(sandbox) });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(jobRecords(sandbox)[0].diagnostics.some((diagnostic) => diagnostic.type === "warning"), false);
});

test("task preflight auto passes the Git bypass for consults and rejects writes outside Git", (t) => {
  const sandbox = makeSandbox(t);
  const subdirectory = path.join(sandbox.workDir, "apps", "api");
  fs.mkdirSync(subdirectory, { recursive: true });

  const consult = runCompanion(["task", "inspect the API"], { cwd: subdirectory, env: envFor(sandbox) });

  assert.equal(consult.status, 0, consult.stderr);
  assert.equal(consult.stderr, "");
  assert.ok(readArgs(sandbox).includes("--skip-git-repo-check"));
  assert.equal(jobRecords(sandbox)[0].request.skipGitRepoCheck, false);
  fs.rmSync(sandbox.argsFile);

  const write = runCompanion(["task", "--write", "implement the API"], { cwd: subdirectory, env: envFor(sandbox) });

  assert.equal(write.status, 1);
  assert.match(write.stderr, /--skip-git-repo-check/);
  assert.match(write.stderr, /failure: input/);
  assert.equal(fs.existsSync(sandbox.argsFile), false);
  assert.equal(jobRecords(sandbox).length, 1);
});

test("explicit cwd automatically bypasses the Git check for write tasks outside Git", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "--write", "--cwd", sandbox.workDir, "implement the API"], { cwd: sandbox.workDir, env: envFor(sandbox) });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(readArgs(sandbox).includes("--skip-git-repo-check"));
  assert.equal(jobRecords(sandbox)[0].request.skipGitRepoCheck, true);
  assert.equal(jobRecords(sandbox)[0].request.skipGitRepoCheckSource, "auto");
});

test("write tasks grant only existing toolchain cache directories", (t) => {
  const sandbox = makeSandbox(t);
  t.mock.method(os, "homedir", () => sandbox.homeDir);
  const directories = [
    ".gradle",
    "Library/Developer/Xcode/DerivedData",
    "Library/Caches/com.apple.dt.Xcode",
    "Library/Caches/org.swift.swiftpm",
    "Library/org.swift.swiftpm",
    ".cargo/registry",
    ".cargo/git"
  ].map((directory) => path.join(sandbox.homeDir, directory));
  for (const existing of [[], directories, directories.slice(1, -1)]) {
    for (const directory of directories) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
    for (const directory of existing) {
      fs.mkdirSync(directory, { recursive: true });
    }
    const args = executionArgs({
      cwd: sandbox.workDir,
      request: { transport: "task", write: true, skipGitRepoCheck: true }
    });
    assert.deepEqual(args.flatMap((value, index) => value === "--add-dir" ? [args[index + 1]] : []), existing);
    assert.ok(args.includes("workspace-write"));
    assert.ok(args.includes("sandbox_workspace_write.network_access=false"));
    for (const directory of directories.filter((directory) => !existing.includes(directory))) {
      assert.equal(fs.existsSync(directory), false);
    }
  }
});

test("read only task and review arguments ignore toolchain caches", (t) => {
  const sandbox = makeSandbox(t);
  t.mock.method(os, "homedir", () => sandbox.homeDir);
  for (const transport of ["task", "native-review"]) {
    const cache = path.join(sandbox.homeDir, ".gradle");
    fs.rmSync(cache, { recursive: true, force: true });
    const record = { cwd: sandbox.workDir, request: { transport } };
    const expected = executionArgs(record);
    fs.mkdirSync(cache);
    const args = executionArgs(record);
    assert.deepEqual(args, expected);
    assert.ok(args.includes("read-only"));
    assert.ok(!args.includes("--add-dir"));
  }
});

test("SwiftPM write tasks receive the sandbox instruction from cwd or repository root", (t) => {
  const note = "Environment note from the Codex companion: SwiftPM cannot nest its own sandbox-exec inside this sandbox, so run SwiftPM with --disable-sandbox, for example swift build --disable-sandbox and swift test --disable-sandbox.";
  for (const packageAtRoot of [false, true]) {
    const sandbox = makeSandbox(t);
    const cwd = packageAtRoot ? path.join(sandbox.workDir, "Sources", "App") : sandbox.workDir;
    fs.mkdirSync(cwd, { recursive: true });
    if (packageAtRoot) {
      initializeGitRepository(sandbox);
    }
    fs.writeFileSync(path.join(sandbox.workDir, "Package.swift"), "// swift-tools-version: 6.0\n");
    const result = runCompanion(["task", "--write", "--cwd", cwd, "build the package"], { cwd, env: envFor(sandbox) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), `${note}\n\nbuild the package`);
    const consult = runCompanion(["task", "--cwd", cwd, "inspect the package"], { cwd, env: envFor(sandbox) });
    assert.equal(consult.status, 0, consult.stderr);
    assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), "inspect the package");
  }
});

test("SwiftPM write tasks find packages between cwd and repository root", (t) => {
  const sandbox = makeSandbox(t);
  initializeGitRepository(sandbox);
  const packageRoot = path.join(sandbox.workDir, "Packages", "Foo");
  const cwd = path.join(packageRoot, "Sources", "App");
  const unrelatedCwd = path.join(sandbox.workDir, "Packages", "Bar", "Sources", "App");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(unrelatedCwd, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, "Package.swift"), "// swift-tools-version: 6.0\n");
  const note = "Environment note from the Codex companion: SwiftPM cannot nest its own sandbox-exec inside this sandbox, so run SwiftPM with --disable-sandbox, for example swift build --disable-sandbox and swift test --disable-sandbox.";

  const packageTask = runCompanion(["task", "--write", "--cwd", cwd, "build Foo"], { cwd, env: envFor(sandbox) });
  assert.equal(packageTask.status, 0, packageTask.stderr);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), `${note}\n\nbuild Foo`);

  const unrelatedTask = runCompanion(["task", "--write", "--cwd", unrelatedCwd, "build Bar"], { cwd: unrelatedCwd, env: envFor(sandbox) });
  assert.equal(unrelatedTask.status, 0, unrelatedTask.stderr);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), "build Bar");
});

test("SwiftPM detection checks only cwd outside a repository", (t) => {
  const sandbox = makeSandbox(t);
  fs.writeFileSync(path.join(sandbox.root, "Package.swift"), "// swift-tools-version: 6.0\n");
  const result = runCompanion(["task", "--write", "--cwd", sandbox.workDir, "build here"], { cwd: sandbox.workDir, env: envFor(sandbox) });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), "build here");
});

test("SwiftPM note is prepended only when a write task starts a thread", (t) => {
  const sandbox = makeSandbox(t);
  initializeGitRepository(sandbox);
  fs.writeFileSync(path.join(sandbox.workDir, "Package.swift"), "// swift-tools-version: 6.0\n");
  const env = envFor(sandbox, { FAKE_CODEX_THREAD_ID: "swift-thread" });
  const note = "Environment note from the Codex companion: SwiftPM cannot nest its own sandbox-exec inside this sandbox, so run SwiftPM with --disable-sandbox, for example swift build --disable-sandbox and swift test --disable-sandbox.";

  const first = runCompanion(["task", "--write", "start the package"], { cwd: sandbox.workDir, env });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), `${note}\n\nstart the package`);

  const explicit = runCompanion(["task", "--write", "--resume", "swift-thread", "continue explicitly"], { cwd: sandbox.workDir, env });
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), "continue explicitly");

  const latest = runCompanion(["task", "--write", "--resume-last", "continue latest"], { cwd: sandbox.workDir, env });
  assert.equal(latest.status, 0, latest.stderr);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), "continue latest");

  const fresh = runCompanion(["task", "--write", "--fresh", "start a fresh thread"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_CODEX_THREAD_ID: "swift-fresh-thread" })
  });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), `${note}\n\nstart a fresh thread`);
});

test("SwiftPM note is not repeated by the printed write resume command", (t) => {
  const sandbox = makeSandbox(t);
  initializeGitRepository(sandbox);
  fs.writeFileSync(path.join(sandbox.workDir, "Package.swift"), "// swift-tools-version: 6.0\n");
  const note = "Environment note from the Codex companion: SwiftPM cannot nest its own sandbox-exec inside this sandbox, so run SwiftPM with --disable-sandbox, for example swift build --disable-sandbox and swift test --disable-sandbox.";
  const timedOut = runCompanion(["task", "--json", "--write", "start before timeout"], {
    cwd: sandbox.workDir,
    env: rolloutTimeoutEnv(sandbox)
  });
  assert.equal(timedOut.status, 1, timedOut.stderr);
  assert.ok(timedOut.stdout, timedOut.stderr);
  const record = JSON.parse(timedOut.stdout);
  assert.equal(record.failureKind, "timeout");
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), `${note}\n\nstart before timeout`);
  assert.match(record.resumeCommand, / --write$/);

  const resumed = spawnSync("sh", ["-c", `${record.resumeCommand} 'continue after timeout'`], {
    cwd: sandbox.workDir,
    encoding: "utf8",
    env: envFor(sandbox),
    timeout: 60000
  });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), "continue after timeout");
});

test("task accepts an explicit repository top level from a subdirectory", (t) => {
  const sandbox = makeSandbox(t);
  const subdirectory = path.join(sandbox.workDir, "apps", "api");
  fs.mkdirSync(subdirectory, { recursive: true });
  runGit(sandbox, ["init", "--quiet"]);

  const workspaceRoot = fs.realpathSync(sandbox.workDir);
  const result = runCompanion(["task", "--cwd", workspaceRoot, "inspect the API"], { cwd: subdirectory, env: envFor(sandbox) });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(jobRecords(sandbox)[0].cwd, workspaceRoot);
  assert.equal(jobRecords(sandbox)[0].diagnostics.some((diagnostic) => diagnostic.type === "warning"), false);
});

test("review commands reject an implicit cwd below a repository top level before creating a job", (t) => {
  const sandbox = makeSandbox(t);
  const subdirectory = path.join(sandbox.workDir, "apps", "api");
  fs.mkdirSync(subdirectory, { recursive: true });
  runGit(sandbox, ["init", "--quiet"]);

  for (const command of ["review", "adversarial-review"]) {
    const result = runCompanion([command], { cwd: subdirectory, env: envFor(sandbox) });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /is inside repository/);
  }
  assert.equal(jobRecords(sandbox).length, 0);
});

test("job records capture the repository top level without requiring a Git repository", (t) => {
  const sandbox = makeSandbox(t);
  const repository = path.join(sandbox.root, "repository");
  const nonRepository = path.join(sandbox.root, "non-repository");
  fs.mkdirSync(repository);
  fs.mkdirSync(nonRepository);
  runGit(sandbox, ["init", "--quiet"], { cwd: repository });

  const repositoryRecord = createJobRecord({ cwd: repository, id: "repository-top-level" });
  const nonRepositoryRecord = createJobRecord({ cwd: nonRepository, id: "non-repository-top-level" });

  assert.equal(repositoryRecord.repositoryTopLevel, runGit(sandbox, ["rev-parse", "--show-toplevel"], { cwd: repository, encoding: "utf8" }).trim());
  assert.equal(nonRepositoryRecord.repositoryTopLevel, null);
});

test("task stays foreground by default and persists the complete terminal record", (t) => {
  const sandbox = makeSandbox(t);
  initializeGitRepository(sandbox);
  const env = envFor(sandbox);
  const result = runCompanion(["task", "--write --model gpt-test --effort max --web implement this safely"], {
    cwd: sandbox.workDir,
    env
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /state: done\n$/);
  assert.equal(result.stderr, "");
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8").trim(), "implement this safely");
  const args = readArgs(sandbox);
  assert.deepEqual(args.slice(0, 37), [
    "exec",
    "--strict-config",
    "--json",
    "--sandbox",
    "workspace-write",
    "--config",
    'approval_policy="never"',
    "--disable",
    "multi_agent",
    "--disable",
    "multi_agent_v2",
    "--disable",
    "sleep_tool",
    "--disable",
    "memories",
    "--disable",
    "goals",
    "--disable",
    "computer_use",
    "--disable",
    "browser_use",
    "--disable",
    "browser_use_external",
    "--disable",
    "in_app_browser",
    "--disable",
    "image_generation",
    "--disable",
    "apps",
    "--disable",
    "plugins",
    "--disable",
    "remote_plugin",
    "--config",
    "agents.enabled=false",
    "--model",
    "gpt-test"
  ]);
  assert.ok(args.includes('web_search="live"'));
  assert.ok(args.includes("sandbox_workspace_write.network_access=true"));
  assert.ok(args.includes("gpt-test"));
  assert.ok(args.includes('model_reasoning_effort="max"'));
  assert.ok(!args.includes("implement this safely"));
  const [entry] = jobEntries(sandbox);
  assert.equal(entry.record.background, false);
  assert.equal(entry.record.status, "done");
  assert.equal(entry.record.mode, "write");
  assert.equal(entry.record.request.network, true);
  assert.equal(entry.record.resultText, "Codex completed the task.");
  assert.equal(entry.record.resolvedModel, "gpt-test");
  assert.equal(entry.record.resolvedEffort, "max");
  assert.equal(entry.record.tokenUsageAvailability, "available");
  assert.equal(entry.record.codexVersion, "0.162.1");
  assert.equal(fs.statSync(entry.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(entry.file)).mode & 0o777, 0o700);
});

test("task records completed file changes", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "--json", "make two changes"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_CODEX_MODE: "file-changes" })
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).fileChangeCount, 2);
  assert.equal(jobRecords(sandbox)[0].fileChangeCount, 2);
});

test("read-only task disables web search and omits workspace network config", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox);
  const completed = runCompanion(["task", "inspect the code"], { cwd: sandbox.workDir, env });
  assert.equal(completed.status, 0, completed.stderr);
  const args = readArgs(sandbox);
  assert.ok(args.includes('web_search="disabled"'));
  assert.ok(!args.some((value) => value.startsWith("sandbox_workspace_write.network_access=")));
  assert.equal(jobRecords(sandbox).length, 1);
});

test("task rejects the removed --network option in both modes", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox);
  for (const args of [["--network inspect the code"], ["--write", "--network", "edit the code"]]) {
    const rejected = runCompanion(["task", ...args], { cwd: sandbox.workDir, env });
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /Unknown option --network\./);
    assert.match(rejected.stderr, /failure: input/);
  }
  assert.deepEqual(jobRecords(sandbox), []);
});

test("missing Codex CLI fails before a job is reserved", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, { CODEX_BIN: path.join(sandbox.root, "missing-codex") });
  const result = runCompanion(["task", "--json", "do work"], { cwd: sandbox.workDir, env });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const failure = JSON.parse(result.stderr);
  assert.equal(failure.status, "error");
  assert.equal(failure.failureKind, "missing_cli");
  assert.deepEqual(jobRecords(sandbox), []);
});

test("task rejects an outdated Codex CLI before execution", (t) => {
  const outdated = makeSandbox(t);
  const outdatedResult = runCompanion(["task", "--json", "do work"], {
    cwd: outdated.workDir,
    env: envFor(outdated, { FAKE_CODEX_VERSION: "0.153.4" })
  });
  assert.equal(outdatedResult.status, 1);
  assert.equal(outdatedResult.stdout, "");
  const outdatedFailure = JSON.parse(outdatedResult.stderr);
  assert.equal(outdatedFailure.status, "error");
  assert.equal(outdatedFailure.failureKind, "setup");
  assert.match(outdatedFailure.message, /Upgrade the Codex CLI to version 0\.154\.0 or later\./);
  assert.equal(fs.existsSync(outdated.argsFile), false);
  assert.deepEqual(jobRecords(outdated), []);

  const text = makeSandbox(t);
  const textResult = runCompanion(["task", "do work"], {
    cwd: text.workDir,
    env: envFor(text, { FAKE_CODEX_VERSION: "0.153.4" })
  });
  assert.equal(textResult.status, 1);
  assert.equal(textResult.stdout, "");
  assert.match(textResult.stderr, /Upgrade the Codex CLI to version 0\.154\.0 or later\./);
  assert.match(textResult.stderr, /failure: setup/);
  assert.equal(fs.existsSync(text.argsFile), false);
  assert.deepEqual(jobRecords(text), []);
});

test("task proceeds with tested, alpha hotfix, and newer Codex CLI versions", (t) => {
  for (const version of ["0.154.0", "0.154.1", "0.155.0-alpha.5.1", "0.155.0", "0.156.0", "0.157.1", "0.162.1", "0.169.0", "0.170.0", "0.171.0", "0.172.0", "0.173.0"]) {
    const sandbox = makeSandbox(t);
    const result = runCompanion(["task", "--json", "do work"], {
      cwd: sandbox.workDir,
      env: envFor(sandbox, { FAKE_CODEX_VERSION: version })
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readArgs(sandbox)[0], "exec");
  }
});

test("task and review reject the persistent reasoning effort before creating a job", (t) => {
  const sandbox = makeSandbox(t);
  const message = /persistent mode, which cannot run inside a bounded companion flight/;
  const task = runCompanion(["task", "--json", "--effort", "persistent", "do work"], { cwd: sandbox.workDir, env: envFor(sandbox) });
  assert.equal(task.status, 1);
  assert.equal(task.stdout, "");
  const failure = JSON.parse(task.stderr);
  assert.equal(failure.status, "error");
  assert.equal(failure.failureKind, "input");
  assert.match(failure.message, message);
  const review = runCompanion(["review", "--effort", "persistent"], { cwd: sandbox.workDir, env: envFor(sandbox) });
  assert.equal(review.status, 1);
  assert.match(review.stderr, message);
  assert.match(review.stderr, /failure: input/);
  assert.equal(fs.existsSync(sandbox.argsFile), false);
  assert.deepEqual(jobRecords(sandbox), []);
});

test("task forwards --skip-git-repo-check to Codex", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "--skip-git-repo-check", "inspect this directory"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(readArgs(sandbox).includes("--skip-git-repo-check"));
  assert.equal(jobRecords(sandbox)[0].request.skipGitRepoCheck, true);
});

test("trusted-directory failures store and render the skip-git remedy", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "inspect this directory"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, {
      FAKE_CODEX_MODE: "nonzero",
      FAKE_CODEX_STDERR: "Not inside a trusted directory and --skip-git-repo-check was not specified.\n"
    })
  });
  assert.equal(result.status, 1);
  const [record] = jobRecords(sandbox);
  assert.equal(record.status, "error");
  assert.match(record.errorMessage, /--skip-git-repo-check/);
  assert.match(result.stdout, /--skip-git-repo-check/);
});

test("plain native review uses target flags and focus switches to a read only task prompt", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox);
  const native = runCompanion(["review", "--base main"], { cwd: sandbox.workDir, env });
  assert.equal(native.status, 0, native.stderr);
  const nativeArgs = readArgs(sandbox);
  assert.ok(nativeArgs.includes("review"));
  assert.ok(!nativeArgs.some((value) => value.startsWith("sandbox_workspace_write.network_access=")));
  assert.deepEqual(nativeArgs.slice(-3), ["review", "--base", "main"]);
  assert.equal(fs.readFileSync(sandbox.stdinFile, "utf8"), "");
  const focused = runCompanion(["review", "--base main --focus concurrency safety"], { cwd: sandbox.workDir, env });
  assert.equal(focused.status, 0, focused.stderr);
  const focusedArgs = readArgs(sandbox);
  assert.ok(!focusedArgs.includes("review"));
  assert.ok(!focusedArgs.includes("--base"));
  assert.equal(focusedArgs[focusedArgs.indexOf("--sandbox") + 1], "read-only");
  assert.ok(!focusedArgs.some((value) => value.startsWith("sandbox_workspace_write.network_access=")));
  const prompt = fs.readFileSync(sandbox.stdinFile, "utf8");
  assert.match(prompt, /current branch compared with main/);
  assert.match(prompt, /concurrency safety/);
  assert.equal(jobRecords(sandbox)[1].request.transport, "focused-review");
});

test("review rejects output schemas because tested Codex review versions ignore them", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["review", "--json", "--output-schema", "schemas/verdict.json"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(result.status, 1);
  const error = JSON.parse(result.stderr);
  assert.equal(error.failureKind, "input");
  assert.match(error.message, /review ignores --output-schema on tested CLI versions/);
  assert.equal(fs.existsSync(sandbox.argsFile), false);
});

test("adversarial review is a normal read only task with the explicit review contract", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox);
  const result = runCompanion(["adversarial-review", "--scope working-tree --focus cancellation races"], {
    cwd: sandbox.workDir,
    env
  });
  assert.equal(result.status, 0, result.stderr);
  const args = readArgs(sandbox);
  assert.ok(!args.includes("review"));
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  const prompt = fs.readFileSync(sandbox.stdinFile, "utf8");
  assert.match(prompt, /strongest evidence that the reviewed change should not ship yet/);
  assert.match(prompt, /cancellation races/);
  const [record] = jobRecords(sandbox);
  assert.equal(record.request.transport, "adversarial-review");
  assert.equal(record.request.outputSchemaFile, path.join(repoRoot, "plugins", "codex", "schemas", "adversarial-review-verdict.schema.json"));
  assert.deepEqual(args.slice(args.indexOf("--output-schema"), args.indexOf("--output-schema") + 2), ["--output-schema", record.request.outputSchemaFile]);
});

test("setup verifies authentication and the tested Codex version interval", (t) => {
  const sandbox = makeSandbox(t);
  const ready = runCompanion(["setup", "--json"], { cwd: sandbox.workDir, env: envFor(sandbox, { FAKE_CODEX_VERSION: "0.154.0" }) });
  assert.equal(ready.status, 0, ready.stderr);
  const readyReport = JSON.parse(ready.stdout);
  assert.equal(readyReport.ready, true);
  assert.equal(readyReport.compatibility, "tested");
  assert.equal(readyReport.authenticated, true);
  for (const version of ["0.154.1", "0.155.0-alpha.5.1", "0.155.0", "0.156.0", "0.157.1", "0.162.1", "0.163.0", "0.169.0"]) {
    const alpha = runCompanion(["setup", "--json"], {
      cwd: sandbox.workDir,
      env: envFor(sandbox, { FAKE_CODEX_VERSION: version })
    });
    assert.equal(alpha.status, 0, alpha.stderr);
    const alphaReport = JSON.parse(alpha.stdout);
    assert.equal(alphaReport.ready, true);
    assert.equal(alphaReport.compatibility, "tested");
  }
  const redacted = runCompanion(["setup", "--json"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_CODEX_AUTH_DETAIL: "Logged in with api_key=sk-secretvalue123" })
  });
  assert.equal(redacted.status, 0, redacted.stderr);
  assert.doesNotMatch(JSON.stringify(JSON.parse(redacted.stdout)), /sk-secretvalue123/);
  const redactedVersion = runCompanion(["setup", "--json"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_CODEX_VERSION_OUTPUT: "codex-cli 0.162.1 access_token=secretversionvalue" })
  });
  assert.equal(redactedVersion.status, 0, redactedVersion.stderr);
  assert.doesNotMatch(JSON.stringify(JSON.parse(redactedVersion.stdout)), /secretversionvalue/);
  const signedOut = runCompanion(["setup", "--json"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { CODEX_API_KEY: "", FAKE_CODEX_AUTH: "false" })
  });
  assert.equal(signedOut.status, 1);
  assert.equal(JSON.parse(signedOut.stdout).authenticated, false);
  const apiKey = runCompanion(["setup", "--json"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { CODEX_API_KEY: "codex-test-key", FAKE_CODEX_AUTH: "false" })
  });
  assert.equal(apiKey.status, 0, apiKey.stderr);
  const apiKeyReport = JSON.parse(apiKey.stdout);
  assert.equal(apiKeyReport.authenticated, true);
  assert.equal(apiKeyReport.authenticationDetail, "authenticated via CODEX_API_KEY environment variable (login status reports logged out)");
  assert.equal(apiKeyReport.ready, true);
  assert.doesNotMatch(apiKey.stdout, /codex-test-key/);
  const unsupported = runCompanion(["setup", "--json"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_CODEX_VERSION: "0.173.0" })
  });
  assert.equal(unsupported.status, 1);
  const unsupportedReport = JSON.parse(unsupported.stdout);
  assert.equal(unsupportedReport.ready, false);
  assert.match(unsupportedReport.compatibility, /newer than the tested interval \(0\.154\.0 to before 0\.173\.0\)/);
  assert.match(unsupportedReport.nextSteps.join("\n"), /A verification pass is advised\./);
});

test("the companion module can be imported without executing its CLI", async () => {
  const module = await import(`${pathToFileURL(companion).href}?test=${Date.now()}`);
  assert.equal(typeof module.repairRunningRecordSync, "function");
  assert.equal(typeof module.refreshRunningJobRecord, "function");
  assert.equal(typeof module.runningRecordNeedsReconciliation, "function");
});
