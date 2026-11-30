import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createJobRecord, generateJobId, grokPaths, jobFilePath, writePrivateStateFile } from "../plugins/grok/scripts/lib/state.mjs";
import { validateResumeSession, resolveLastSessionJob } from "../plugins/grok/scripts/lib/companion/session.mjs";
import { getProcessIdentity } from "../plugins/grok/scripts/lib/process-identity.mjs";
import { initFixtureRepo } from "./lib/git-fixture.mjs";

import {
  envFor,
  fakeGrok,
  flagValues,
  grokCompanionCapabilities,
  jobFileFor,
  jobRecords,
  killGroups,
  makeSandbox,
  processInspectionAvailable,
  readInvocations,
  repoRoot,
  runCompanion,
} from "./lib/companion-harness.mjs";

const { buildGrokArgs, processGroupAlive, resolveGrokCapabilities, runGrok, terminateExitedLeaderProcessGroup } = await import(
  path.join(repoRoot, "plugins", "grok", "scripts", "lib", "grok-exec.mjs")
);
const { consumeTaskStructuredResult, evaluateReviewResult } = await import(
  path.join(repoRoot, "plugins", "grok", "scripts", "lib", "companion", "review.mjs")
);
const { compareVersion, parseVersion, supportedVersion } = await import("../plugins/grok/scripts/lib/companion/version.mjs");

const requiredCapabilityProbes = [
  ["--prompt-file", "--prompt-file=/dev/null"],
  ["--output-format", "--output-format=json"],
  ["--sandbox", "--sandbox=strict"],
  ["--tools", "--tools=read_file"],
  ["--disallowed-tools", "--disallowed-tools=Agent"],
  ["--deny", "--deny=x"],
  ["--max-turns", "--max-turns=1"],
  ["--no-auto-update", "--no-auto-update"],
  ["--permission-mode", "--permission-mode=default"],
  ["--allow", "--allow=x"],
  ["--always-approve", "--always-approve"],
  ["--disable-web-search", "--disable-web-search"],
  ["--json-schema", "--json-schema={}"],
  ["--no-wait-for-background", "--no-wait-for-background"]
];

test("capability probes accept every required flag hidden from help", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, {
    FAKE_GROK_HIDDEN_CAPABILITIES: requiredCapabilityProbes.map(([flag]) => flag).join(",")
  });
  delete env.GROK_COMPANION_CAPABILITIES;

  const first = resolveGrokCapabilities(env.GROK_BIN, env);
  const second = resolveGrokCapabilities(env.GROK_BIN, env);

  for (const [flag] of requiredCapabilityProbes) {
    assert.equal(first.has(flag), true, flag);
  }
  assert.strictEqual(second, first);
  assert.deepEqual(readInvocations(sandbox.argsFile), [
    ["--help"],
    ...requiredCapabilityProbes.map(([, probeFlag]) => [probeFlag, "--help"])
  ]);
});

test("removed capabilities are rejected by probes and fail managed-run setup", (t) => {
  const sandbox = makeSandbox(t);
  const isolatedBin = path.join(sandbox.root, "fake-grok-removed-capability");
  fs.symlinkSync(fakeGrok, isolatedBin);
  const env = envFor(sandbox, {
    GROK_BIN: isolatedBin,
    FAKE_GROK_REMOVED_CAPABILITIES: "--no-auto-update"
  });
  delete env.GROK_COMPANION_CAPABILITIES;

  const capabilities = resolveGrokCapabilities(isolatedBin, env);
  assert.equal(capabilities.has("--no-auto-update"), false);
  assert.throws(
    () => runGrok(directOptions(sandbox, "ok", { env })),
    (error) => error?.failureKind === "setup" && /--no-auto-update/.test(error.message)
  );
  assert.deepEqual(readInvocations(sandbox.argsFile), [
    ["--help"],
    ["--no-auto-update", "--help"]
  ]);
});

test("fake Grok reports the 1.0.77 version format and supports an output override", () => {
  const defaultVersion = spawnSync(process.execPath, [fakeGrok, "--version"], { encoding: "utf8", env: {} });
  assert.equal(defaultVersion.status, 0, defaultVersion.stderr);
  assert.equal(defaultVersion.stdout, "grok 1.0.77 (0123456789ab)\n");

  const overriddenVersion = spawnSync(process.execPath, [fakeGrok, "--version"], {
    encoding: "utf8",
    env: { FAKE_GROK_VERSION_OUTPUT: "grok 1.0.1 (abcdef012345)" }
  });
  assert.equal(overriddenVersion.status, 0, overriddenVersion.stderr);
  assert.equal(overriddenVersion.stdout, "grok 1.0.1 (abcdef012345)\n");
});

test("managed runs reject Grok versions below the tested interval before model launch", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "inspect the repository"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_GROK_VERSION_OUTPUT: "grok 1.0.13 (abcdef012345)" })
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Grok CLI version 1\.0\.13 is unsupported\. Upgrade Grok to version 1\.0\.14 or later\./);
  assert.match(result.stderr, /^failure: setup$/m);
  assert.deepEqual(readInvocations(sandbox.argsFile), [["--version"]]);
  const records = jobRecords(sandbox.dataDir);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "error");
  assert.equal(records[0].failureKind, "setup");
  assert.equal(records[0].grokVersion, "1.0.13");
});

test("version comparison orders prereleases before releases and ignores build metadata", () => {
  const ordered = ["1.0.88-alpha", "1.0.88-alpha.1", "1.0.88-alpha.2", "1.0.88-alpha.10", "1.0.88-beta", "1.0.88-rc.1", "1.0.88"];
  for (let index = 1; index < ordered.length; index += 1) {
    const left = parseVersion(ordered[index - 1]);
    const right = parseVersion(ordered[index]);
    assert.equal(compareVersion(left, right), -1, ordered[index]);
    assert.equal(compareVersion(right, left), 1, ordered[index]);
  }
  assert.equal(compareVersion(parseVersion("1.0.88-rc.1+build.2"), parseVersion("1.0.88-rc.1")), 0);
  assert.equal(compareVersion(parseVersion("1.0.88+build.2"), [1, 0, 88]), 0);
  assert.equal(supportedVersion("1.0.14-rc.1"), false);
  assert.equal(supportedVersion("1.0.14"), true);
});

test("exited leader cleanup with no identity signals only the original process group", async () => {
  const calls = [];
  let alive = true;
  const cleaned = await terminateExitedLeaderProcessGroup(424242, null, {
    graceMs: 5,
    pollMs: 1,
    kill(target, signal) {
      calls.push([target, signal]);
      assert.equal(target, -424242);
      if (signal === "SIGTERM") {
        alive = false;
        return;
      }
      if (signal === 0 && alive) {
        return;
      }
      const error = new Error("missing process group");
      error.code = "ESRCH";
      throw error;
    }
  });
  assert.equal(cleaned, true);
  assert.deepEqual(calls, [[-424242, 0], [-424242, "SIGTERM"], [-424242, 0]]);
});

test("exited leader cleanup does not signal a reused pid group", async () => {
  const identity = getProcessIdentity(process.pid);
  assert.ok(identity);
  const calls = [];
  const cleaned = await terminateExitedLeaderProcessGroup(process.pid, { ...identity, commandHash: `${identity.commandHash}replaced` }, {
    graceMs: 5,
    pollMs: 1,
    kill(target, signal) {
      calls.push([target, signal]);
      if (target === -process.pid && signal === 0) {
        return;
      }
      throw new Error("unexpected signal");
    }
  });
  assert.equal(cleaned, false);
  assert.deepEqual(calls, [[-process.pid, 0], [-process.pid, 0]]);
});

const bridgeEnvironmentKeys = [
  "GROK_CLAUDE_SKILLS_ENABLED",
  "GROK_CLAUDE_RULES_ENABLED",
  "GROK_CLAUDE_AGENTS_ENABLED",
  "GROK_CLAUDE_MCPS_ENABLED",
  "GROK_CLAUDE_HOOKS_ENABLED",
  "GROK_CLAUDE_SESSIONS_ENABLED",
  "GROK_CURSOR_SKILLS_ENABLED",
  "GROK_CURSOR_RULES_ENABLED",
  "GROK_CURSOR_AGENTS_ENABLED",
  "GROK_CURSOR_MCPS_ENABLED",
  "GROK_CURSOR_HOOKS_ENABLED",
  "GROK_CURSOR_SESSIONS_ENABLED",
  "GROK_CODEX_SKILLS_ENABLED",
  "GROK_CODEX_RULES_ENABLED",
  "GROK_CODEX_AGENTS_ENABLED",
  "GROK_CODEX_MCPS_ENABLED",
  "GROK_CODEX_HOOKS_ENABLED",
  "GROK_CODEX_SESSIONS_ENABLED",
];

function directOptions(sandbox, mode, extra = {}) {
  const briefFile = path.join(sandbox.root, `${mode}-brief.md`);
  fs.writeFileSync(briefFile, "exercise the upstream contract\n", "utf8");
  return {
    briefFile,
    mode: "consult",
    cwd: sandbox.workDir,
    logFile: path.join(sandbox.root, `${mode}.log`),
    timeoutMs: 10000,
    env: envFor(sandbox, { FAKE_GROK_MODE: mode }),
    ...extra,
  };
}

function sandboxStartupOptions(sandbox, mode, extraEnv) {
  const env = envFor(sandbox, { FAKE_GROK_MODE: mode, ...extraEnv });
  const options = directOptions(sandbox, mode, { env });
  let pid = null;
  sandbox.registerCleanup(() => killGroups(pid));
  if (mode === "sandbox-no-event") {
    return {
      ...options,
      onSpawn(spawnedPid) {
        pid = spawnedPid;
      },
    };
  }

  const readyFile = path.join(sandbox.root, "sandbox-ready");
  const wait = new Int32Array(new SharedArrayBuffer(4));
  return {
    ...options,
    env: { ...options.env, FAKE_GROK_SANDBOX_READY_FILE: readyFile },
    onSpawn(spawnedPid) {
      pid = spawnedPid;
      const waitMs = Math.min(options.timeoutMs, Number(env.GROK_COMPANION_SANDBOX_HANDSHAKE_MS) || 2000);
      const deadline = performance.now() + waitMs;
      while (!fs.existsSync(readyFile) && performance.now() < deadline) {
        Atomics.wait(wait, 0, 0, Math.min(10, Math.max(1, deadline - performance.now())));
      }
      assert.ok(fs.existsSync(readyFile), `Fake Grok did not publish its sandbox event within ${waitMs}ms.`);
    },
  };
}

test("managed runs disable Agent while fixed tool allowlists keep x_search out", () => {
  const env = { GROK_COMPANION_CAPABILITIES: grokCompanionCapabilities };
  const toolSurfaces = {
    consult: "read_file,grep,list_dir",
    write: "read_file,grep,list_dir,search_replace,run_terminal_cmd",
  };
  for (const mode of Object.keys(toolSurfaces)) {
    const argv = buildGrokArgs({ briefFile: "/tmp/grok-brief.md", mode, timeoutMs: 90000, web: false, env });
    assert.ok(argv.includes("--no-subagents"), mode);
    assert.deepEqual(
      flagValues(argv, "--disallowed-tools"),
      ["Agent,search_tool,use_tool,ask_user_question"],
      mode
    );
    assert.equal(flagValues(argv, "--disallowed-tools").join(",").includes("x_search"), false, mode);
    assert.deepEqual(flagValues(argv, "--tools"), [toolSurfaces[mode]], mode);
    assert.ok(argv.includes("--no-wait-for-background"), mode);

    const webArgv = buildGrokArgs({ briefFile: "/tmp/grok-brief.md", mode, timeoutMs: 90000, web: true, env });
    assert.deepEqual(
      flagValues(webArgv, "--disallowed-tools"),
      ["Agent,search_tool,use_tool,ask_user_question"],
      mode
    );
    assert.deepEqual(flagValues(webArgv, "--tools"), [`${toolSurfaces[mode]},web_search,web_fetch`], mode);
    assert.equal(webArgv.includes("--disable-web-search"), false, mode);
  }
});

test("task forwards a requested JSON schema without requiring it for ordinary text", () => {
  const schema = JSON.stringify({ type: "object", required: ["status"] });
  const withSchema = buildGrokArgs({
    briefFile: "/tmp/grok-brief.md",
    mode: "consult",
    timeoutMs: 90000,
    jsonSchema: schema,
    env: { GROK_COMPANION_CAPABILITIES: grokCompanionCapabilities }
  });
  assert.deepEqual(flagValues(withSchema, "--json-schema"), [schema]);

  const capabilities = new Set(grokCompanionCapabilities.split(",").filter((flag) => flag !== "--json-schema"));
  const withoutSchema = buildGrokArgs({
    briefFile: "/tmp/grok-brief.md",
    mode: "consult",
    timeoutMs: 90000,
    capabilities,
    env: { GROK_COMPANION_CAPABILITIES: capabilities }
  });
  assert.doesNotMatch(withoutSchema.join(" "), /--json-schema/);
});

test("task schema requests fail preflight when structured output support is missing", (t) => {
  const sandbox = makeSandbox(t);
  const capabilities = grokCompanionCapabilities
    .split(",")
    .filter((capability) => capability !== "--json-schema")
    .join(",");
  const result = runCompanion(["task", "--json-schema", "{}", "complete the task"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { GROK_COMPANION_CAPABILITIES: capabilities })
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--json-schema/);
  assert.deepEqual(readInvocations(sandbox.argsFile), [["--version"]]);
});

for (const requiredCapability of ["--prompt-file", "--output-format", "--sandbox", "--tools", "--disallowed-tools", "--deny", "--max-turns", "--no-auto-update", "--permission-mode", "--allow", "--disable-web-search"]) {
  test(`consult fails closed before launch when Grok lacks ${requiredCapability}`, (t) => {
    const sandbox = makeSandbox(t);
    const capabilities = grokCompanionCapabilities
      .split(",")
      .filter((capability) => capability !== requiredCapability)
      .join(",");
    const result = runCompanion(["task", "inspect the repository"], {
      cwd: sandbox.workDir,
      env: envFor(sandbox, { GROK_COMPANION_CAPABILITIES: capabilities }),
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(requiredCapability));
    assert.deepEqual(readInvocations(sandbox.argsFile), [["--version"]]);
  });
}

test("write mode fails closed before launch without always-approve support", (t) => {
  const sandbox = makeSandbox(t);
  const capabilities = grokCompanionCapabilities
    .split(",")
    .filter((capability) => capability !== "--always-approve")
    .join(",");
  const result = runCompanion(["task", "--write", "implement the bounded change"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { GROK_COMPANION_CAPABILITIES: capabilities })
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--always-approve/);
  assert.deepEqual(readInvocations(sandbox.argsFile), [["--version"]]);
});

test("managed runs fail closed when Grok cannot skip background work", (t) => {
  const sandbox = makeSandbox(t);
  const capabilities = grokCompanionCapabilities
    .split(",")
    .filter((capability) => capability !== "--no-wait-for-background")
    .join(",");
  const result = runCompanion(["task", "inspect the repository"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { GROK_COMPANION_CAPABILITIES: capabilities }),
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--no-wait-for-background/);
  assert.deepEqual(readInvocations(sandbox.argsFile), [["--version"]]);
});

function writeFreshAuth(sandbox) {
  const file = path.join(sandbox.root, "grok-home", "auth.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "fixture");
  return file;
}

test("setup reports the injected capability verdict without an extra help probe", (t) => {
  const sandbox = makeSandbox(t);
  writeFreshAuth(sandbox);
  const result = runCompanion(["setup", "--json"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox),
  });

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ready, true);
  assert.equal(report.writeReady, true);
  assert.equal(report.hostEnvironment.writeReady, true);
  assert.equal(report.compatibility, "tested");
  assert.deepEqual(report.nextSteps, []);
  assert.equal(report.capabilities.ready, true);
  assert.equal(report.capabilities.flags["--tools"], true);
  assert.equal(report.doctorCommand.available, true);
  assert.equal(report.shellEnvironmentPolicy.available, true);
  assert.equal(report.shellEnvironmentPolicy.present, false);
  assert.deepEqual(readInvocations(sandbox.argsFile), [["--version"], ["doctor", "--help"]]);
});

test("setup, probes and managed tasks use the user's config without plugin and hook tables", async (t) => {
  const sandbox = makeSandbox(t);
  const log = path.join(sandbox.root, "homes.jsonl");
  const env = envFor(sandbox, { FAKE_GROK_HOME_LOG: log, GROK_CONFIG: '{"plugins":{"enabled":["alpha"]}}' });
  delete env.GROK_HOME;
  delete env.GROK_COMPANION_CAPABILITIES;
  const userHome = path.join(env.HOME, ".grok");
  const home = grokPaths(env).home;
  const auth = path.join(userHome, "auth.json");
  fs.mkdirSync(path.join(userHome, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(userHome, "hooks", "local.json"), "{}");
  fs.writeFileSync(auth, "fixture");
  env.GROK_CONFIG_PATH = path.join(userHome, "config.toml");
  const models = "# User defaults\r\n[models] # direct tasks\r\ndefault  = 'grok-test'\r\ndefault_reasoning_effort = 'high'\r\n\r\n";
  const sandboxConfig = '[sandbox]\nprofile = "workspace"\n';
  const policy = '[shell_environment_policy]\r\nexclude = [\r\n  "SECRET_*", # private\r\n]\r\ninclude_only = ["PATH"]';
  fs.writeFileSync(env.GROK_CONFIG_PATH, models
    + '[plugins]\nenabled = ["alpha"]\n[plugins."alpha.beta"]\nactive = true\n'
    + '[[plugins.registry]] # local\npath = "/local"\n'
    + sandboxConfig + "[hooks]\nenabled = true\n[hooks.start]\ncommand = 'local'\n" + policy);
  const run = (args) => {
    const result = runCompanion(args, { cwd: sandbox.workDir, env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const report = JSON.parse(run(["setup", "--json"]));
  assert.deepEqual(report.privateHome, { path: home, ready: true, userPluginsAndHooksExcluded: true });
  assert.deepEqual(report.nextSteps, []);
  assert.ok(run(["setup"]).includes(`${home} (user plugins and hooks excluded)`));
  env.FAKE_GROK_VERIFY_RESUME = "1";
  env.FAKE_GROK_RESOLVED_MODEL = "grok-test";
  const options = directOptions(sandbox, "ok", { env });
  const first = await runGrok(options);
  assert.equal(first.exitCode, 0, first.errorMessage);
  const resume = { ...options, resumeSessionId: first.sessionId };
  const resumed = await runGrok(resume);
  assert.equal(resumed.exitCode, 0, resumed.errorMessage);
  assert.equal(resumed.resolvedModel, "grok-test");
  const calls = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
  for (const { args, ...paths } of calls) {
    if (args.includes("--version")) {
      assert.notEqual(paths.GROK_HOME, home);
      assert.equal(fs.existsSync(paths.GROK_HOME), false);
    } else {
      const expected = args.includes("--sandbox") ? { GROK_HOME: home } : { GROK_HOME: home, GROK_AUTH_PATH: auth };
      assert.deepEqual(paths, expected, args.join(" "));
    }
  }
  assert.ok(calls.some(({ args }) => args.includes("--help")));
  assert.ok(calls.some(({ args }) => args.includes("--sandbox")));
  assert.ok(fs.lstatSync(home).isDirectory());
  assert.deepEqual(fs.readdirSync(path.join(home, "hooks")), []);
  assert.deepEqual(fs.readdirSync(path.join(userHome, "hooks")), ["local.json"]);
  const configFile = path.join(home, "config.toml");
  assert.deepEqual(fs.readFileSync(configFile), Buffer.from(models + sandboxConfig + policy));
  assert.ok(calls.filter(({ args }) => args.includes("--sandbox")).every(({ args }) => !args.includes("-m")));
  assert.deepEqual(fs.readFileSync(path.join(home, "auth.json")), fs.readFileSync(auth));
  assert.equal(fs.existsSync(path.join(userHome, "sessions")), false);
  fs.renameSync(path.join(home, "sessions"), path.join(userHome, "sessions"));
  const missing = await runGrok(resume);
  assert.notEqual(missing.exitCode, 0);
  assert.match(missing.stderrTail, /Missing Grok session/);
  fs.unlinkSync(env.GROK_CONFIG_PATH);
  run(["setup"]);
  assert.equal(fs.readFileSync(configFile, "utf8"), "");
});

test("private config removes complete top-level hook and plugin values and keeps unrelated keys", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox);
  fs.mkdirSync(env.GROK_HOME, { recursive: true });
  const defaults = 'models.default = "grok-test"\nplugins_extra = true\n';
  const unrelated = "[[hooks_archive]]\nhooks = '''example\n[plugins]\n'''\n";
  fs.writeFileSync(path.join(env.GROK_HOME, "config.toml"), defaults
    + "'hooks' = [\n  ['one'], # nested\n]\nplugins.enabled = ['alpha']\n" + unrelated);
  const setup = runCompanion(["setup", "--json"], { cwd: sandbox.workDir, env });
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(JSON.parse(setup.stdout).privateHome.ready, true);
  assert.deepEqual(fs.readFileSync(path.join(grokPaths(envFor(sandbox)).home, "config.toml")), Buffer.from(defaults + unrelated));
});

test("a linked private Grok home fails setup without altering the user home", (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox);
  fs.mkdirSync(env.GROK_HOME, { recursive: true });
  const config = path.join(env.GROK_HOME, "config.toml");
  fs.writeFileSync(config, '[plugins]\nenabled = ["alpha"]\n');
  fs.mkdirSync(path.join(sandbox.dataDir, "homes"));
  fs.symlinkSync(env.GROK_HOME, grokPaths(env).home, "dir");
  const setup = runCompanion(["setup", "--json"], { cwd: sandbox.workDir, env });
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(JSON.parse(setup.stdout).ready, false);
  assert.throws(() => runGrok(directOptions(sandbox, "ok", { env })),
    (error) => error.failureKind === "setup" && /real directory/.test(error.message));
  assert.equal(fs.readFileSync(config, "utf8"), '[plugins]\nenabled = ["alpha"]\n');
  assert.equal(readInvocations(sandbox.argsFile).some((args) => args.includes("--sandbox")), false);
});

test("setup accepts newer Grok builds with a warning and rejects older or unparseable builds", (t) => {
  const newerSandbox = makeSandbox(t);
  writeFreshAuth(newerSandbox);
  const newer = runCompanion(["setup", "--json"], {
    cwd: newerSandbox.workDir,
    env: envFor(newerSandbox, { FAKE_GROK_VERSION_OUTPUT: "grok 1.0.93 (abcdef012345)" })
  });
  assert.equal(newer.status, 0, newer.stderr);
  const newerReport = JSON.parse(newer.stdout);
  assert.equal(newerReport.ready, true);
  assert.equal(newerReport.compatibility, "newer than the tested interval (1.0.14 to before 1.0.93)");
  assert.deepEqual(newerReport.nextSteps, ["Grok CLI version 1.0.93 is newer than the tested interval (1.0.14 to before 1.0.93); run a verification pass."]);

  const newerRendered = runCompanion(["setup"], {
    cwd: newerSandbox.workDir,
    env: envFor(newerSandbox, { FAKE_GROK_VERSION_OUTPUT: "grok 1.0.93 (abcdef012345)" })
  });
  assert.equal(newerRendered.status, 0, newerRendered.stderr);
  assert.match(newerRendered.stdout, /- compatibility: newer than the tested interval \(1\.0\.14 to before 1\.0\.93\)/);
  assert.match(newerRendered.stdout, /^- Grok CLI version 1\.0\.93 is newer than the tested interval \(1\.0\.14 to before 1\.0\.93\); run a verification pass\.$/m);

  const olderSandbox = makeSandbox(t);
  writeFreshAuth(olderSandbox);
  const older = runCompanion(["setup", "--json"], {
    cwd: olderSandbox.workDir,
    env: envFor(olderSandbox, { FAKE_GROK_VERSION_OUTPUT: "grok 1.0.13 (abcdef012345)" })
  });
  assert.equal(older.status, 0, older.stderr);
  const olderReport = JSON.parse(older.stdout);
  assert.equal(olderReport.ready, false);
  assert.equal(olderReport.compatibility, "outside the tested interval (1.0.14 to before 1.0.93)");
  assert.deepEqual(olderReport.nextSteps, ["Use a Grok CLI version in the tested interval (1.0.14 to before 1.0.93)."]);

  const unparseableSandbox = makeSandbox(t);
  writeFreshAuth(unparseableSandbox);
  const unparseable = runCompanion(["setup", "--json"], {
    cwd: unparseableSandbox.workDir,
    env: envFor(unparseableSandbox, { FAKE_GROK_MODE: "unparseable-version" })
  });
  assert.equal(unparseable.status, 0, unparseable.stderr);
  assert.equal(JSON.parse(unparseable.stdout).ready, false);
});

test("setup reports the private shell policy and rejects malformed source config", (t) => {
  const sandbox = makeSandbox(t);
  const configPath = path.join(sandbox.root, "grok-home", "config.toml");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, "[shell_environment_policy]\ninclude_only = [\"PATH\"]\n", "utf8");

  const present = runCompanion(["setup", "--json"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(present.status, 0, present.stderr);
  const presentReport = JSON.parse(present.stdout);
  assert.equal(presentReport.ready, true);
  assert.equal(presentReport.shellEnvironmentPolicy.available, true);
  assert.equal(presentReport.shellEnvironmentPolicy.present, true);
  assert.match(presentReport.shellEnvironmentPolicy.detail, /table is present/i);
  assert.match(presentReport.shellEnvironmentPolicy.detail, /Presence does not prove the policy restricts the write-run shell environment\./);

  fs.writeFileSync(configPath, "[shell_environment_policy\n", "utf8");
  const unparseable = runCompanion(["setup", "--json"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });
  assert.equal(unparseable.status, 0, unparseable.stderr);
  const unparseableReport = JSON.parse(unparseable.stdout);
  assert.equal(unparseableReport.ready, false);
  assert.equal(unparseableReport.shellEnvironmentPolicy.available, false);
  assert.equal(unparseableReport.shellEnvironmentPolicy.present, false);
});

async function listenUnixSocket(t, socket) {
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => {
      server.off("error", reject);
      resolve();
    });
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
}

test("managed write runs refuse an undenied runtime socket before spawning Grok", async (t) => {
  const sandbox = makeSandbox(t);
  const socket = path.join(sandbox.root, "orbstack", "docker.sock");
  await listenUnixSocket(t, socket);
  const env = envFor(sandbox, { GROK_COMPANION_UNDENIED_SOCKET_CANDIDATES: socket });
  let launchCalled = false;

  assert.throws(
    () => runGrok(directOptions(sandbox, "ok", {
      mode: "write",
      env,
      launchProcess: () => { launchCalled = true; }
    })),
    (error) => {
      assert.equal(error.failureKind, "sandbox");
      assert.ok(error.message.includes(socket));
      assert.match(error.message, /may remain reachable from Grok's macOS strict sandbox even when listed in deny_paths/);
      assert.match(error.message, /write shell could drive that container engine and write outside the workspace/);
      assert.match(error.message, /Stop the container engine/);
      assert.doesNotMatch(error.message, /orb stop/);
      assert.match(error.message, /route writes to another lane/);
      assert.doesNotMatch(error.message, /downgrade/i);
      return true;
    }
  );
  assert.equal(launchCalled, false);
  assert.deepEqual(readInvocations(sandbox.argsFile), []);
});

test("managed consult runs proceed with an undenied runtime socket", async (t) => {
  const sandbox = makeSandbox(t);
  const socket = path.join(sandbox.root, "orbstack", "docker.sock");
  await listenUnixSocket(t, socket);
  const env = envFor(sandbox, { GROK_COMPANION_UNDENIED_SOCKET_CANDIDATES: socket, FAKE_GROK_MODE: "ok" });

  const result = await runGrok(directOptions(sandbox, "ok", { env }));
  assert.equal(result.exitCode, 0);
  assert.equal(result.securityFailureKind, null);
  assert.equal(readInvocations(sandbox.argsFile).length, 1);
});

test("1.0.88 companion consult and review accept symlinks to covered socket targets", async (t) => {
  if (!processInspectionAvailable()) {
    t.skip("process inspection unavailable in this environment");
    return;
  }
  for (const mode of ["task", "review"]) {
    const sandbox = makeSandbox(t);
    if (mode === "review") initFixtureRepo(sandbox.workDir);
    const env = envFor(sandbox, {
      FAKE_GROK_MODE: mode === "review" ? "review-structured-multiple" : "ok",
      FAKE_GROK_VERSION_OUTPUT: "grok 1.0.88 (abcdef012345)"
    });
    const socket = path.join(env.HOME, ".orbstack/run/docker.sock");
    fs.mkdirSync(path.dirname(socket), { recursive: true });
    fs.writeFileSync(socket, "socket fixture");
    const endpoint = path.join(sandbox.root, "docker.sock");
    fs.symlinkSync(socket, endpoint);
    env.GROK_COMPANION_RUNTIME_SOCKET_CANDIDATES = endpoint;
    const result = runCompanion([mode, "--json", ...(mode === "task" ? ["inspect the workspace"] : [])], { cwd: sandbox.workDir, env });
    assert.equal(result.status, 0, result.stderr);
    const [record] = jobRecords(sandbox.dataDir);
    assert.equal(record.status, "done");
    assert.equal(record.grokVersion, "1.0.88");
    assert.equal(readInvocations(sandbox.argsFile).filter((args) => args.includes("--prompt-file")).length, 1);
    if (mode === "review") {
      assert.equal(record.structuredOutput.verdict, "needs-attention");
      assert.equal(record.structuredOutput.findings.length, 1);
      assert.equal(record.structuredOutputError, null);
    }
  }
});

test("1.0.88 multi-document text uses the final structuredOutput for tasks and reviews", async (t) => {
  for (const mode of ["task", "review"]) {
    const sandbox = makeSandbox(t);
    const result = await runGrok(directOptions(sandbox, `${mode}-structured-multiple`, {
      grokVersion: "1.0.88",
      jsonSchema: { type: "object" },
      env: envFor(sandbox, { FAKE_GROK_MODE: `${mode}-structured-multiple`, FAKE_GROK_VERSION_OUTPUT: "grok 1.0.88 (abcdef012345)" })
    }));
    assert.equal(result.exitCode, 0);
    assert.equal(result.parseError, null);
    const documents = result.text.split("\n\n").map((document) => JSON.parse(document));
    assert.equal(documents.length, 2);
    assert.notDeepEqual(documents[0], documents[1]);
    assert.deepEqual(result.structuredOutput, documents.at(-1));
    const parsed = mode === "task" ? consumeTaskStructuredResult(result, true) : evaluateReviewResult(result);
    assert.equal(parsed.valid, true, parsed.error);
    assert.deepEqual(parsed.value, documents.at(-1));
    const events = fs.readFileSync(path.join(grokPaths(envFor(sandbox)).home, "sessions", "sandbox-events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const applied = events.find((event) => event.event_type === "ProfileApplied");
    assert.equal(applied.platform, "macos/seatbelt");
    assert.ok(applied.deny_paths.some((endpoint) => endpoint.endsWith("/.orbstack/run/docker.sock")));
  }
});

test("setup reports write readiness for an undenied OrbStack socket", async (t) => {
  const sandbox = makeSandbox(t);
  writeFreshAuth(sandbox);
  const socket = path.join(sandbox.root, "orbstack", "docker.sock");
  const env = envFor(sandbox, { GROK_COMPANION_UNDENIED_SOCKET_CANDIDATES: socket });
  const withoutSocket = runCompanion(["setup", "--json"], { cwd: sandbox.workDir, env });
  assert.equal(withoutSocket.status, 0, withoutSocket.stderr);
  const withoutSocketReport = JSON.parse(withoutSocket.stdout);
  assert.equal(withoutSocketReport.ready, true);
  assert.equal(withoutSocketReport.writeReady, true);
  assert.equal(withoutSocketReport.hostEnvironment.writeReady, true);
  assert.deepEqual(withoutSocketReport.hostEnvironment.undeniedRuntimeSockets, []);
  assert.deepEqual(withoutSocketReport.nextSteps, []);

  await listenUnixSocket(t, socket);

  const result = runCompanion(["setup", "--json"], { cwd: sandbox.workDir, env });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ready, true);
  assert.equal(report.writeReady, false);
  assert.equal(report.hostEnvironment.writeReady, false);
  assert.deepEqual(report.hostEnvironment.undeniedRuntimeSockets, [socket]);
  assert.ok(report.hostEnvironment.detail.includes(socket));
  assert.match(report.hostEnvironment.detail, /write runs are refused/);
  assert.match(report.hostEnvironment.remedy, /write runs are refused/);
  assert.match(report.hostEnvironment.remedy, /Stop the container engine/);
  assert.doesNotMatch(report.hostEnvironment.remedy, /orb stop/);
  assert.match(report.hostEnvironment.remedy, /route writes to another lane/);
  assert.deepEqual(report.nextSteps, [report.hostEnvironment.remedy]);

  const rendered = runCompanion(["setup"], { cwd: sandbox.workDir, env });
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(rendered.stdout, /host environment: consult ready, write runs refused/);
  assert.ok(rendered.stdout.includes(report.hostEnvironment.detail));
  assert.ok(rendered.stdout.includes(report.hostEnvironment.remedy));
});

test("setup reports grok doctor as unavailable when the subcommand is missing", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["setup", "--json"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_GROK_DOCTOR_UNAVAILABLE: "1" }),
  });

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.doctorCommand.available, false);
  assert.equal(report.ready, true);
  assert.deepEqual(readInvocations(sandbox.argsFile), [["--version"], ["doctor", "--help"]]);

  const rendered = runCompanion(["setup"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_GROK_DOCTOR_UNAVAILABLE: "1" }),
  });
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(rendered.stdout, /grok doctor: not available/);
});

for (const mode of ["consult", "write", "review"]) {
  test(`${mode} child environment removes inherited Grok controls and disables implicit context bridges`, async (t) => {
    const sandbox = makeSandbox(t);
    if (mode === "review") {
      initFixtureRepo(sandbox.workDir);
    }
    const enabledBridges = Object.fromEntries(bridgeEnvironmentKeys.map((key) => [key, "true"]));
    const parentEnv = {
      ...enabledBridges,
      CLAUDE_CODE_SESSION_ID: "claude-session-secret",
      CLAUDE_CODE_PRIVATE_TOKEN: "claude-code-secret",
      CLAUDE_PLUGIN_ROOT: "/private/plugin/root",
      CLAUDE_PLUGIN_PRIVATE_TOKEN: "claude-plugin-secret",
      ANTHROPIC_API_KEY: "anthropic-secret",
      CODEX_API_KEY: "codex-secret",
      OPENAI_API_KEY: "openai-secret",
      XAI_API_KEY: "xai-test-auth",
      DATABASE_URL: "postgres://user:password@db.example.test/app",
      REDIS_URL: "redis://user:password@redis.example.test/0",
      SENTRY_DSN: "https://public:secret@sentry.example.test/1",
      SSH_AUTH_SOCK: "/private/ssh-agent.sock",
      GROK_CLAUDE_MARKER_OVERRIDE: "marker-secret",
      _GROK_CLAUDE_MARKER_OVERRIDE: "private-marker-secret",
      GROK_MEMORY: "1",
      GROK_SUBAGENTS: "1",
      GROK_MANAGED_MCPS_ENABLED: "true",
      GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED: "true",
      GROK_WEB_FETCH: "1",
      GROK_TEST_VERSION: "9.9.9",
      GROK_SANDBOX: "inherited-sandbox",
      GROK_LEADER_SOCKET: "/tmp/inherited-leader.sock",
      GROK_AUTO_WAKE: "1",
      GROK_TURN_SUMMARY: "true",
      GROK_FILE_ACCELERATION: "true",
      GROK_FILE_ACCELERATION_ROUTES: "inherited-routes",
      GROK_SANDBOX_MODE: "inherited-mode",
      GROK_ARTIFACTS_BIND_REMOUNT: "inherited-remount",
      GROK_CURSOR_WORKER_API_BASE: "https://worker.example.test",
      GROK_CURSOR_WORKER_COMMAND: "inherited-worker",
      GROK_SUBAGENTS_MAX_DEPTH: "99",
      GROK_WEB_FETCH_PROXY: "http://proxy.example.test",
      GROK_WEB_FETCH_ALLOW_LOCAL: "1",
      GROK_COMPANION_CONTINUITY_POLICY: "claude-session",
      RUST_LOG: "off",
    };
    const envFile = path.join(sandbox.root, `${mode}-child-env.json`);
    const env = envFor(sandbox, { ...parentEnv, FAKE_GROK_ENV_FILE: envFile, FAKE_GROK_MODE: mode === "review" ? "review-ok" : "ok" });
    if (mode === "review") {
      const result = runCompanion(["review", "--json"], { cwd: sandbox.workDir, env });
      assert.equal(result.status, 0, result.stderr);
    } else {
      const result = await runGrok(directOptions(sandbox, "ok", { mode, env }));
      assert.equal(result.exitCode, 0, result.errorMessage);
    }
    const childEnv = JSON.parse(fs.readFileSync(envFile, "utf8"));
    assert.ok(!Object.keys(childEnv).some((key) => key.startsWith("CLAUDE_CODE_")));
    assert.ok(!Object.keys(childEnv).some((key) => key.startsWith("CLAUDE_PLUGIN_")));
    for (const key of ["ANTHROPIC_API_KEY", "CODEX_API_KEY", "OPENAI_API_KEY", "DATABASE_URL", "REDIS_URL", "SENTRY_DSN", "SSH_AUTH_SOCK", "GROK_CLAUDE_MARKER_OVERRIDE", "_GROK_CLAUDE_MARKER_OVERRIDE"]) {
      assert.equal(childEnv[key], undefined, key);
    }
    assert.equal(childEnv.XAI_API_KEY, "xai-test-auth");
    assert.equal(childEnv.GROK_DISABLE_AUTOUPDATER, "1");
    assert.equal(childEnv.GROK_MANAGED_MCPS_ENABLED, "false");
    assert.equal(childEnv.GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED, "false");
    assert.equal(childEnv.GROK_WEB_FETCH, "0");
    assert.equal(childEnv.GROK_MEMORY, "0");
    assert.equal(childEnv.GROK_SUBAGENTS, "0");
    assert.equal(childEnv.GROK_AUTO_WAKE, "false");
    assert.equal(childEnv.GROK_TURN_SUMMARY, "false");
    assert.equal(childEnv.GROK_FILE_ACCELERATION, "false");
    for (const key of ["GROK_TEST_VERSION", "GROK_SANDBOX", "GROK_LEADER_SOCKET", "GROK_FILE_ACCELERATION_ROUTES", "GROK_SANDBOX_MODE", "GROK_ARTIFACTS_BIND_REMOUNT", "GROK_CURSOR_WORKER_API_BASE", "GROK_CURSOR_WORKER_COMMAND", "GROK_SUBAGENTS_MAX_DEPTH", "GROK_WEB_FETCH_PROXY", "GROK_WEB_FETCH_ALLOW_LOCAL"]) {
      assert.equal(childEnv[key], undefined, key);
    }
    assert.equal(childEnv.GROK_COMPANION_CONTINUITY_POLICY, undefined);
    assert.equal(childEnv.RUST_LOG, "xai_grok_agent::builder=debug,xai_grok_sandbox=warn,xai_grok_shell::session::acp_session::turn=warn");
    assert.equal(path.isAbsolute(childEnv.TMPDIR), true);
    assert.equal(path.dirname(childEnv.TMPDIR), fs.realpathSync(mode === "review" ? env.TMPDIR : os.tmpdir()));
    assert.match(path.basename(childEnv.TMPDIR), /^grok-companion-run-/);
    assert.equal(fs.existsSync(childEnv.TMPDIR), false);
    for (const key of bridgeEnvironmentKeys) {
      assert.equal(childEnv[key], "false", key);
    }
  });
}

test("web-enabled managed runs enable Grok web fetch for the child", async (t) => {
  const sandbox = makeSandbox(t);
  const envFile = path.join(sandbox.root, "web-child-env.json");
  const env = envFor(sandbox, {
    GROK_WEB_FETCH: "0",
    FAKE_GROK_ENV_FILE: envFile,
    FAKE_GROK_MODE: "ok"
  });
  const result = await runGrok(directOptions(sandbox, "ok", { env, web: true }));

  assert.equal(result.exitCode, 0);
  const childEnv = JSON.parse(fs.readFileSync(envFile, "utf8"));
  assert.equal(childEnv.GROK_WEB_FETCH, "1");
});

test("explicit task memory overrides inherited Grok memory only for that child", async (t) => {
  const sandbox = makeSandbox(t);
  const envFile = path.join(sandbox.root, "memory-child-env.json");
  const env = envFor(sandbox, {
    GROK_MEMORY: "0",
    FAKE_GROK_ENV_FILE: envFile,
    FAKE_GROK_MODE: "ok",
  });
  const result = await runGrok(directOptions(sandbox, "ok", { env, memory: true }));

  assert.equal(result.exitCode, 0);
  const childEnv = JSON.parse(fs.readFileSync(envFile, "utf8"));
  assert.equal(childEnv.GROK_MEMORY, "1");
});

for (const [mode, warning] of [
  ["sandbox-unsupported-warning", "Sandbox not supported on this platform, continuing without sandbox"],
  ["sandbox-built-without-enforce-warning", "Sandbox enforcement unavailable (built without 'enforce' feature)"],
  ["tool-allowlist-warning", "tools allowlist had unmappable entries; keeping full grok toolset"],
  ["tool-disallowed-warning", "disallowedTools entry matched nothing"],
]) {
  test(`the ${mode} warning terminates Grok before unsafe activity`, async (t) => {
    const sandbox = makeSandbox(t);
    const sentinel = path.join(sandbox.root, `${mode}.sentinel`);
    const result = await runGrok(directOptions(sandbox, mode, {
      env: envFor(sandbox, {
        FAKE_GROK_MODE: mode,
        FAKE_GROK_SANDBOX_SENTINEL: sentinel,
      }),
    }));

    assert.notEqual(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.match(result.errorMessage, new RegExp(warning.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
    assert.equal(fs.existsSync(sentinel), false);
  });
}

test("the upstream auth retry warning stops a strict run as an auth failure", async (t) => {
  const sandbox = makeSandbox(t);
  const sentinel = path.join(sandbox.root, "auth-retry-loop.sentinel");
  const result = await runGrok(directOptions(sandbox, "auth-retry-loop", {
    env: envFor(sandbox, {
      FAKE_GROK_MODE: "auth-retry-loop",
      FAKE_GROK_SANDBOX_SENTINEL: sentinel,
    }),
  }));

  assert.notEqual(result.exitCode, 0);
  assert.equal(result.securityFailureKind, "auth");
  assert.match(result.errorMessage, /re-authentication retry loop/);
  assert.match(result.errorMessage, /`grok -p ok`/);
  assert.doesNotMatch(result.errorMessage, /\u001b\[/);
  assert.equal(fs.existsSync(sentinel), false);
});

test("companion persistence classifies tool policy enforcement failures", (t) => {
  const sandbox = makeSandbox(t);
  const result = runCompanion(["task", "inspect the repository"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox, { FAKE_GROK_MODE: "tool-allowlist-warning" })
  });

  assert.notEqual(result.status, 0);
  const [record] = jobRecords(sandbox.dataDir);
  assert.equal(record.failureKind, "policy");
  assert.match(record.errorMessage, /tool policy enforcement failed/i);
});

test("an unmatched disallowed tool warning fails a managed run closed", async (t) => {
  const sandbox = makeSandbox(t);
  const grokBin = path.join(sandbox.root, "fake-grok-with-unmatched-disallow.cjs");
  fs.writeFileSync(
    grokBin,
    `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const result = spawnSync(process.execPath, [${JSON.stringify(fakeGrok)}, "--disallowed-tools", "unmodeled_tool", ...process.argv.slice(2)], { stdio: "inherit", env: process.env });
process.exit(result.status ?? 1);
`,
    { mode: 0o755 }
  );

  const result = await runGrok(directOptions(sandbox, "ok", {
    env: envFor(sandbox, {
      GROK_BIN: grokBin,
      FAKE_GROK_MODE: "ok"
    })
  }));

  assert.equal(result.securityFailureKind, "policy");
  assert.match(result.stderrTail, /WARN disallowedTools entry matched nothing agent=grok-test tool=unmodeled_tool/);
  assert.match(result.stderrTail, /tools allowlist applied/);
  assert.match(result.errorMessage, /tool policy enforcement failed/i);
});

test("sandbox startup failure never receives the managed prompt", async (t) => {
  const sandbox = makeSandbox(t);
  const stdinFile = path.join(sandbox.root, "sandbox-failure-stdin.txt");
  const result = await runGrok(directOptions(sandbox, "sandbox-warning", {
    env: envFor(sandbox, {
      FAKE_GROK_MODE: "sandbox-warning",
      FAKE_GROK_STDIN_FILE: stdinFile,
    }),
  }));

  assert.equal(result.securityFailureKind, "sandbox");
  assert.match(result.errorMessage, /sandbox enforcement failed/i);
  assert.equal(fs.existsSync(stdinFile), false);
});

for (const mode of [
  "sandbox-event-wrong-profile",
  "sandbox-event-wrong-workspace",
  "sandbox-event-unenforced",
  "sandbox-event-wrong-network",
  "sandbox-event-missing-tmpdir",
  "sandbox-no-event",
]) {
  test(`${mode} fails closed before prompt delivery`, async (t) => {
    const sandbox = makeSandbox(t);
    const stdinFile = path.join(sandbox.root, `${mode}-stdin.txt`);
    const result = await runGrok(sandboxStartupOptions(sandbox, mode, {
      FAKE_GROK_STDIN_FILE: stdinFile,
      GROK_COMPANION_SANDBOX_HANDSHAKE_MS: "2000",
    }));

    assert.equal(result.securityFailureKind, "sandbox");
    assert.match(result.errorMessage, /sandbox enforcement failed/i);
    assert.equal(
      result.stderrTail.includes("Fake Grok timed out waiting for the managed prompt."),
      false,
      "The sandbox rejection did not terminate Fake Grok before its bounded prompt wait expired."
    );
    if (mode === "sandbox-event-wrong-network") {
      assert.match(result.errorMessage, /unexpected sandbox network restrictions/i);
    }
    assert.equal(fs.existsSync(stdinFile), false);
  });
}

test("sandbox event log rotation fails closed before prompt delivery", async (t) => {
  const sandbox = makeSandbox(t);
  const grokHome = grokPaths(envFor(sandbox)).home;
  const eventFile = path.join(grokHome, "sessions", "sandbox-events.jsonl");
  const stdinFile = path.join(sandbox.root, "sandbox-rotation-stdin.txt");
  fs.mkdirSync(path.dirname(eventFile), { recursive: true });
  fs.writeFileSync(eventFile, `${JSON.stringify({ event_type: "ProfileApplied" })}\n`, "utf8");

  const result = await runGrok(sandboxStartupOptions(sandbox, "sandbox-log-rotate", {
    FAKE_GROK_STDIN_FILE: stdinFile,
  }));

  assert.equal(result.securityFailureKind, "sandbox");
  assert.match(result.errorMessage, /rotated during startup/i);
  assert.equal(
    result.stderrTail.includes("Fake Grok timed out waiting for the managed prompt."),
    false,
    "The sandbox rejection did not terminate Fake Grok before its bounded prompt wait expired."
  );
  assert.equal(fs.existsSync(stdinFile), false);
});

test("sandbox event log truncation fails closed before prompt delivery", async (t) => {
  const sandbox = makeSandbox(t);
  const grokHome = grokPaths(envFor(sandbox)).home;
  const eventFile = path.join(grokHome, "sessions", "sandbox-events.jsonl");
  const stdinFile = path.join(sandbox.root, "sandbox-truncation-stdin.txt");
  fs.mkdirSync(path.dirname(eventFile), { recursive: true });
  fs.writeFileSync(eventFile, `${JSON.stringify({ event_type: "ProfileApplied", padding: "x".repeat(1024) })}\n`, "utf8");

  const result = await runGrok(sandboxStartupOptions(sandbox, "sandbox-log-truncate", {
    FAKE_GROK_STDIN_FILE: stdinFile,
  }));

  assert.equal(result.securityFailureKind, "sandbox");
  assert.match(result.errorMessage, /truncated(?: or rewritten)? during startup/i);
  assert.equal(
    result.stderrTail.includes("Fake Grok timed out waiting for the managed prompt."),
    false,
    "The sandbox rejection did not terminate Fake Grok before its bounded prompt wait expired."
  );
  assert.equal(fs.existsSync(stdinFile), false);
});

test("parallel runs in one workspace bind sandbox evidence to their private TMPDIR", async (t) => {
  const sandbox = makeSandbox(t);
  const grokHome = path.join(sandbox.root, "shared-grok-home");
  const sharedEnv = {
    GROK_HOME: grokHome,
    FAKE_GROK_SANDBOX_EVENT_DELAY_MS: "2000"
  };
  const [first, second] = await Promise.all([
    runGrok(directOptions(sandbox, "parallel-first", {
      env: envFor(sandbox, { ...sharedEnv, FAKE_GROK_MODE: "ok" }),
      logFile: path.join(sandbox.root, "parallel-first.log")
    })),
    runGrok(directOptions(sandbox, "parallel-second", {
      env: envFor(sandbox, { ...sharedEnv, FAKE_GROK_MODE: "ok" }),
      logFile: path.join(sandbox.root, "parallel-second.log")
    }))
  ]);

  for (const result of [first, second]) {
    assert.equal(result.exitCode, 0);
    assert.equal(result.securityFailureKind, null);
    assert.equal(result.parseError, null);
  }
});

test("another parallel run's sandbox failure cannot poison valid startup evidence", async (t) => {
  const sandbox = makeSandbox(t);
  const grokHome = path.join(sandbox.root, "shared-failure-grok-home");
  const sharedEnv = {
    GROK_HOME: grokHome,
    FAKE_GROK_SANDBOX_EVENT_DELAY_MS: "2000"
  };
  const [failed, valid] = await Promise.all([
    runGrok(directOptions(sandbox, "parallel-failed", {
      env: envFor(sandbox, { ...sharedEnv, FAKE_GROK_MODE: "sandbox-warning" }),
      logFile: path.join(sandbox.root, "parallel-failed.log")
    })),
    runGrok(directOptions(sandbox, "parallel-valid", {
      env: envFor(sandbox, { ...sharedEnv, FAKE_GROK_MODE: "ok" }),
      logFile: path.join(sandbox.root, "parallel-valid.log")
    }))
  ]);

  assert.equal(failed.securityFailureKind, "sandbox");
  assert.equal(valid.exitCode, 0);
  assert.equal(valid.securityFailureKind, null);
});

test("a managed run fails when Grok does not confirm the tool allowlist", async (t) => {
  const sandbox = makeSandbox(t);
  const stdinFile = path.join(sandbox.root, "unverified-policy-stdin.txt");
  const options = directOptions(sandbox, "tool-policy-no-evidence", {
    env: envFor(sandbox, {
      FAKE_GROK_MODE: "tool-policy-no-evidence",
      FAKE_GROK_STDIN_FILE: stdinFile,
    }),
  });
  const expectedPrompt = fs.readFileSync(options.briefFile, "utf8");
  const result = await runGrok(options);

  assert.equal(fs.readFileSync(stdinFile, "utf8"), expectedPrompt);
  assert.equal(result.securityFailureKind, "policy");
  assert.match(result.errorMessage, /without confirming that the requested tool allowlist was applied/i);
});

test("a JSON envelope larger than the in-memory stdout window remains parseable", async (t) => {
  const sandbox = makeSandbox(t);
  const result = await runGrok(directOptions(sandbox, "large-stdout-json"));

  assert.equal(result.exitCode, 0);
  assert.equal(result.parseError, null);
  assert.equal(result.requestId, "req-large-stdout");
  assert.ok(result.text.length > 1024 * 1024);
  assert.ok(result.text.startsWith("large-output-begins:"));
  assert.ok(result.text.endsWith(":large-output-ends"));
});

test("a successful Grok exit cleans residual processes from its owned process group", async (t) => {
  const sandbox = makeSandbox(t);
  const pidFile = path.join(sandbox.root, "residual-process-group.json");
  const result = await runGrok(directOptions(sandbox, "residual-process-group", {
    env: envFor(sandbox, {
      FAKE_GROK_MODE: "residual-process-group",
      FAKE_GROK_DESCENDANT_PID_FILE: pidFile
    })
  }));

  assert.equal(result.exitCode, 0);
  const { leader, descendant } = JSON.parse(fs.readFileSync(pidFile, "utf8"));
  assert.equal(processGroupAlive(leader), false);
  assert.throws(() => process.kill(descendant, 0));
});

test("complete headless metrics survive execution, JSON delivery, and job persistence", async (t) => {
  const directSandbox = makeSandbox(t);
  const direct = await runGrok(directOptions(directSandbox, "metrics-complete"));
  assert.equal(direct.requestId, "req-metrics-complete");
  assert.equal(direct.numTurns, 3);
  assert.equal(direct.totalCostUsd, 0.012);
  assert.equal(direct.totalCostUsdTicks, 120000000);
  assert.equal(direct.costIsPartial, false);
  assert.equal(direct.usageIsIncomplete, false);
  assert.equal(Object.hasOwn(direct, "modelUsageIsIncomplete"), false);
  assert.equal(direct.structuredOutput.status, "completed");
  assert.equal(direct.structuredOutputError, null);

  const companionSandbox = makeSandbox(t);
  const companionResult = runCompanion(["task", "--json", "record complete metrics"], {
    cwd: companionSandbox.workDir,
    env: envFor(companionSandbox, { FAKE_GROK_MODE: "metrics-complete" }),
  });
  assert.equal(companionResult.status, 0, companionResult.stderr);
  const payload = JSON.parse(companionResult.stdout);
  const [record] = jobRecords(companionSandbox.dataDir);
  for (const result of [payload, record]) {
    assert.equal(result.requestId, "req-metrics-complete");
    assert.equal(result.numTurns, 3);
    assert.equal(result.totalCostUsd, 0.012);
    assert.equal(result.totalCostUsdTicks, 120000000);
    assert.equal(result.costIsPartial, false);
    assert.equal(result.modelUsageIsIncomplete, false);
    assert.equal(result.structuredOutput.status, "completed");
    assert.equal(result.structuredOutputError, null);
  }

  const statsJson = runCompanion(["stats", "--json"], {
    cwd: companionSandbox.workDir,
    env: envFor(companionSandbox),
  });
  assert.equal(statsJson.status, 0, statsJson.stderr);
  assert.deepEqual(JSON.parse(statsJson.stdout).headlessMetrics, {
    turnsReportedJobs: 1,
    totalTurns: 3,
    exactCostJobs: 1,
    partialCostJobs: 0,
    unreportedCostJobs: 0,
    totalCostUsd: 0.012,
    totalCostUsdTicks: 120000000,
  });

  const statsMarkdown = runCompanion(["stats"], {
    cwd: companionSandbox.workDir,
    env: envFor(companionSandbox),
  });
  assert.equal(statsMarkdown.status, 0, statsMarkdown.stderr);
  assert.match(statsMarkdown.stdout, /Turn count coverage: 1\/1 jobs/);
  assert.match(statsMarkdown.stdout, /Observed turns: 3/);
  assert.match(statsMarkdown.stdout, /Exact cost coverage: 1 exact, 0 partial, 0 unreported/);
  assert.match(statsMarkdown.stdout, /Observed exact cost: \$0\.012/);
  assert.match(statsMarkdown.stdout, /Observed exact cost ticks: 120000000/);
});

test("cache creation input tokens are accepted and retained from an envelope", async (t) => {
  const directSandbox = makeSandbox(t);
  const direct = await runGrok(directOptions(directSandbox, "usage-cache-creation"));
  assert.equal(direct.exitCode, 0);
  assert.equal(direct.parseError, null);
  assert.deepEqual(direct.usage, {
    input_tokens: 120,
    cache_read_input_tokens: 30,
    cache_creation_input_tokens: 10,
    output_tokens: 20,
    reasoning_tokens: 5,
    total_tokens: 180
  });

  const companionSandbox = makeSandbox(t);
  const result = runCompanion(["task", "--json", "retain cache creation usage"], {
    cwd: companionSandbox.workDir,
    env: envFor(companionSandbox, { FAKE_GROK_MODE: "usage-cache-creation" })
  });
  assert.equal(result.status, 0, result.stderr);
  const [record] = jobRecords(companionSandbox.dataDir);
  assert.equal(record.usage.cache_creation_input_tokens, 10);
});

for (const [mode, message] of [
  ["metrics-fractional-turns", "invalid num_turns"],
  ["metrics-lone-cost", "only one member"],
  ["metrics-inconsistent-cost", "inconsistent USD and tick"],
  ["metrics-incomplete-cost", "exact total cost pair for incomplete usage"]
]) {
  test(`${mode} is rejected as malformed transport metrics`, async (t) => {
    const sandbox = makeSandbox(t);
    const result = await runGrok(directOptions(sandbox, mode));
    assert.equal(result.exitCode, 0);
    assert.match(result.parseError, new RegExp(message, "i"));
    assert.equal(result.totalCostUsd, null);
    assert.equal(result.totalCostUsdTicks, null);
  });
}

for (const [mode, message] of [
  ["metrics-usage-array", "invalid usage object"],
  ["metrics-negative-token", "invalid usage.output_tokens"],
  ["metrics-fractional-token", "invalid usage.output_tokens"],
  ["metrics-unsafe-token", "invalid usage.input_tokens"],
  ["metrics-conflicting-flags", "conflicting aliases for usage_is_incomplete"],
  ["metrics-conflicting-token-aliases", "invalid usage.output_tokens"],
  ["metrics-reasoning-exceeds-output", "reasoning_tokens greater than usage.output_tokens"],
  ["metrics-malformed-model", "invalid counters for modelUsage"]
]) {
  test(`${mode} cannot retain an exact cost from malformed spend evidence`, async (t) => {
    const sandbox = makeSandbox(t);
    const result = await runGrok(directOptions(sandbox, mode));
    assert.equal(result.exitCode, 0);
    assert.match(result.parseError, new RegExp(message, "i"));
    assert.equal(result.totalCostUsd, null);
    assert.equal(result.totalCostUsdTicks, null);
  });
}

test("long cwd session metadata resolves through the upstream .cwd layout", (t) => {
  const sandbox = makeSandbox(t);
  const availableDirectoryBytes = 254 - Buffer.byteLength(sandbox.workDir) - Buffer.byteLength(path.sep);
  assert.ok(availableDirectoryBytes > 0);
  let longCwd = path.join(sandbox.workDir, "!".repeat(Math.min(100, availableDirectoryBytes)));
  fs.mkdirSync(longCwd, { recursive: true });
  longCwd = fs.realpathSync(longCwd);
  const encodedLongCwd = encodeURIComponent(longCwd).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  assert.ok(Buffer.byteLength(longCwd) < 255);
  assert.ok(Buffer.byteLength(encodedLongCwd) > 255);

  const grokHome = grokPaths(envFor(sandbox)).home;
  const result = runCompanion(["task", "--json", "resolve long cwd metadata"], {
    cwd: longCwd,
    env: envFor(sandbox, {
      FAKE_GROK_RESOLVED_MODEL: "grok-long-cwd",
      FAKE_GROK_RESOLVED_EFFORT: "high",
    }),
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.resolvedModel, "grok-long-cwd");
  assert.equal(payload.resolvedEffort, "high");
  const cwdDirectories = fs.readdirSync(path.join(grokHome, "sessions"));
  const metadataDirectory = cwdDirectories.find((entry) => fs.existsSync(path.join(grokHome, "sessions", entry, ".cwd")));
  assert.ok(metadataDirectory);
  assert.equal(fs.readFileSync(path.join(grokHome, "sessions", metadataDirectory, ".cwd"), "utf8"), longCwd);
  const [record] = jobRecords(sandbox.dataDir);
  assert.equal(record.resolvedModel, "grok-long-cwd");
  assert.equal(record.resolvedEffort, "high");
});

test("short cwd session metadata uses the upstream URL encoding safe set", (t) => {
  const sandbox = makeSandbox(t);
  const specialCwdPath = path.join(sandbox.workDir, "special !'()*");
  fs.mkdirSync(specialCwdPath, { recursive: true });
  const specialCwd = fs.realpathSync(specialCwdPath);
  const grokHome = grokPaths(envFor(sandbox)).home;
  const result = runCompanion(["task", "--json", "resolve special cwd metadata"], {
    cwd: specialCwd,
    env: envFor(sandbox, {
      FAKE_GROK_RESOLVED_MODEL: "grok-special-cwd",
      FAKE_GROK_RESOLVED_EFFORT: "high",
    }),
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.resolvedModel, "grok-special-cwd");
  assert.equal(payload.resolvedEffort, "high");
  const encodedCwd = encodeURIComponent(specialCwd).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  assert.ok(fs.existsSync(path.join(grokHome, "sessions", encodedCwd)));
});

test("session metadata never falls back to a unique record from the wrong cwd", (t) => {
  const sandbox = makeSandbox(t);
  let longCwd = sandbox.workDir;
  for (let index = 0; index < 5; index += 1) {
    longCwd = path.join(longCwd, `${index}-${"wrong-cwd-check".repeat(6)}`);
  }
  fs.mkdirSync(longCwd, { recursive: true });
  longCwd = fs.realpathSync(longCwd);
  const grokHome = grokPaths(envFor(sandbox)).home;
  const sessionId = "11111111-1111-7111-8111-111111111111";
  const wrongDirectory = path.join(grokHome, "sessions", "one-unrelated-candidate");
  fs.mkdirSync(path.join(wrongDirectory, sessionId), { recursive: true });
  fs.writeFileSync(path.join(wrongDirectory, ".cwd"), path.join(sandbox.root, "another-workspace"), "utf8");
  fs.writeFileSync(path.join(wrongDirectory, sessionId, "summary.json"), JSON.stringify({
    current_model_id: "wrong-model",
    reasoning_effort: "wrong-effort"
  }), "utf8");

  const result = runCompanion(["task", "--json", "do not use wrong cwd metadata"], {
    cwd: longCwd,
    env: envFor(sandbox)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.resolvedModel, null);
  assert.equal(payload.resolvedEffort, null);
});

test("short cwd session lookup does not scan unrelated workspace directories", (t) => {
  const sandbox = makeSandbox(t);
  const grokHome = grokPaths(envFor(sandbox)).home;
  const sessionId = "11111111-1111-7111-8111-111111111111";
  const unrelatedDirectory = path.join(grokHome, "sessions", "unrelated-candidate");
  fs.mkdirSync(path.join(unrelatedDirectory, sessionId), { recursive: true });
  fs.writeFileSync(path.join(unrelatedDirectory, ".cwd"), fs.realpathSync(sandbox.workDir), "utf8");
  fs.writeFileSync(path.join(unrelatedDirectory, sessionId, "summary.json"), JSON.stringify({
    current_model_id: "scanned-model",
    reasoning_effort: "scanned-effort"
  }), "utf8");

  const result = runCompanion(["task", "--json", "use only the exact session directory"], {
    cwd: sandbox.workDir,
    env: envFor(sandbox)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.resolvedModel, null);
  assert.equal(payload.resolvedEffort, null);
});

test("a rejected private home never reaches the Grok version process", (t) => {
  const sandbox = makeSandbox(t);
  const log = path.join(sandbox.root, "homes.jsonl");
  const home = grokPaths(envFor(sandbox)).home;
  const env = envFor(sandbox, { FAKE_GROK_HOME_LOG: log });
  fs.mkdirSync(path.join(home, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(home, "hooks", "untrusted.json"), "{}");
  const setup = runCompanion(["setup", "--json"], { cwd: sandbox.workDir, env });
  assert.equal(setup.status, 0, setup.stderr);
  const report = JSON.parse(setup.stdout);
  assert.equal(report.privateHome.ready, false);
  assert.equal(report.grok.available, true);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(calls.map((call) => call.args), [["--version"]]);
  assert.notEqual(calls[0].GROK_HOME, home);
  assert.notEqual(calls[0].GROK_HOME, env.GROK_HOME);
  assert.equal(fs.existsSync(calls[0].GROK_HOME), false);
});

test("pre-isolation tasks remain in history and are excluded from every resume path", (t) => {
  const sandbox = makeSandbox(t);
  const options = { cwd: sandbox.workDir, env: envFor(sandbox, {
    CLAUDE_CODE_SESSION_ID: "owner", GROK_COMPANION_CONTINUITY_POLICY: "claude-session"
  }) };
  const first = runCompanion(["task", "first task"], options);
  assert.equal(first.status, 0, first.stderr);
  const [legacy] = jobRecords(sandbox.dataDir);
  assert.equal(legacy.profileKey, grokPaths(options.env).profileKey);
  legacy.sessionHome = "home";
  delete legacy.profileKey;
  fs.writeFileSync(jobFileFor(sandbox.dataDir, legacy.id), JSON.stringify(legacy));
  const history = runCompanion(["history", "--json"], options);
  assert.equal(history.status, 0, history.stderr);
  assert.equal(JSON.parse(history.stdout).jobs[0].resumable, false);
  const explicit = runCompanion(["task", "--resume", legacy.sessionId], options);
  assert.notEqual(explicit.status, 0);
  assert.match(explicit.stderr, /^failure: input$/m);
  assert.match(explicit.stderr, /pre-isolation sessions cannot resume in the private home/i);
  const last = runCompanion(["task", "--resume-last"], options);
  assert.notEqual(last.status, 0);
  assert.match(last.stderr, /^failure: input$/m);
  const fresh = runCompanion(["task", "second task"], options);
  assert.equal(fresh.status, 0, fresh.stderr);
  const calls = readInvocations(sandbox.argsFile).filter((args) => args.includes("--sandbox"));
  assert.equal(calls.length, 2);
  assert.ok(calls.every((args) => !args.includes("-r")));
  const record = jobRecords(sandbox.dataDir).find((record) => record.id !== legacy.id);
  assert.equal(record.request.continuityPolicy, "claude-session");
  assert.equal(record.request.resumeReason, null);
});

test("credential profiles isolate private sessions and all task resume paths", (t) => {
  const sandbox = makeSandbox(t);
  const primary = envFor(sandbox, { CLAUDE_CODE_SESSION_ID: "owner", GROK_COMPANION_CONTINUITY_POLICY: "claude-session",
    FAKE_GROK_RESOLVED_MODEL: "model-a", FAKE_GROK_VERIFY_RESUME: "1" });
  const source = path.join(sandbox.root, "second-login");
  fs.writeFileSync(source, "second profile");
  const secondary = { ...primary, GROK_AUTH_PATH: source, FAKE_GROK_RESOLVED_MODEL: "model-b" };
  const run = (env, ...args) => runCompanion(args, { cwd: sandbox.workDir, env });
  const first = run(primary, "task", "--json", "first task");
  assert.equal(first.status, 0, first.stderr);
  const a = jobRecords(sandbox.dataDir)[0];
  assert.equal(a.profileKey, grokPaths(primary).profileKey);
  for (const args of [["--resume", a.sessionId], ["--resume-last"]]) {
    const rejected = run(secondary, "task", ...args);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /^failure: input$/m);
  }
  const history = run(secondary, "history", "--json");
  assert.equal(JSON.parse(history.stdout).jobs[0].resumable, false);
  const second = run(secondary, "task", "--json", "second task");
  assert.equal(second.status, 0, second.stderr);
  const b = jobRecords(sandbox.dataDir).find((job) => job.id !== a.id);
  assert.equal(b.profileKey, grokPaths(secondary).profileKey);
  assert.notEqual(b.profileKey, a.profileKey);
  assert.equal(b.request.resumeReason, null);
  for (const [env, sourceJob] of [[primary, a], [secondary, b]]) {
    const next = run(env, "task", "--resume-last", "--json");
    assert.equal(next.status, 0, next.stderr);
    const job = jobRecords(sandbox.dataDir).find((entry) => entry.id === JSON.parse(next.stdout).jobId);
    assert.equal(job.request.resumeSourceJobId, sourceJob.id);
    assert.equal(job.resolvedModel, env.FAKE_GROK_RESOLVED_MODEL);
  }
});

test("session ownership follows the canonical home and login even when two profiles return the same UUID", async (t) => {
  const sandbox = makeSandbox(t);
  const env = envFor(sandbox, { FAKE_GROK_RESOLVED_MODEL: "primary-model" });
  fs.mkdirSync(env.GROK_HOME);
  const homeAlias = path.join(sandbox.root, "home-link");
  fs.symlinkSync(env.GROK_HOME, homeAlias);
  const login = path.join(env.GROK_HOME, "auth.json");
  const alias = path.join(sandbox.root, "profile-link");
  fs.writeFileSync(login, "primary");
  fs.symlinkSync(login, alias);
  const primary = grokPaths(env);
  assert.deepEqual(grokPaths({ ...env, GROK_HOME: homeAlias, GROK_AUTH_PATH: alias }), primary);
  assert.notEqual(grokPaths({ ...env, GROK_HOME: sandbox.workDir, GROK_AUTH_PATH: alias }).profileKey, primary.profileKey);

  const override = path.join(sandbox.root, "other-login");
  fs.writeFileSync(override, "secondary");
  const otherEnv = { ...env, GROK_AUTH_PATH: override, FAKE_GROK_RESOLVED_MODEL: "other-model" };
  const secondary = grokPaths(otherEnv);
  assert.notEqual(primary.home, secondary.home);
  let sessionId;
  for (const [profileEnv, profile] of [[env, primary], [otherEnv, secondary]]) {
    const result = await runGrok(directOptions(sandbox, "ok", { env: profileEnv, memory: profile === secondary }));
    assert.equal(result.exitCode, 0, result.errorMessage);
    assert.equal(result.resolvedModel, profileEnv.FAKE_GROK_RESOLVED_MODEL);
    const record = createJobRecord({
      id: generateJobId(), profileKey: profile.profileKey, cwd: sandbox.workDir, jobClass: "task",
      mode: "consult", status: "done", sessionId: result.sessionId, claudeSessionId: "owner",
      request: { sandboxProfile: "strict", memory: profile === secondary }
    });
    writePrivateStateFile(jobFilePath(sandbox.dataDir, sandbox.workDir, record.id), JSON.stringify(record));
    if (profile === primary) {
      sessionId = result.sessionId;
      assert.throws(() => validateResumeSession(sandbox.dataDir, sandbox.workDir, sessionId, "consult", false, secondary.profileKey),
        { failureKind: "input", message: /different credential profile/ });
      assert.equal(resolveLastSessionJob(sandbox.dataDir, sandbox.workDir, "owner", "consult", false,
        { profileKey: secondary.profileKey, optional: true, doneOnly: true }), null);
    }
    assert.equal(result.sessionId, sessionId);
  }
  for (const profile of [primary, secondary]) {
    const memory = profile === secondary;
    assert.equal(validateResumeSession(sandbox.dataDir, sandbox.workDir, sessionId, "consult", memory, profile.profileKey).profileKey, profile.profileKey);
    assert.equal(resolveLastSessionJob(sandbox.dataDir, sandbox.workDir, "owner", "consult", memory, { profileKey: profile.profileKey }).profileKey, profile.profileKey);
    const history = runCompanion(["history", "--json"], { cwd: sandbox.workDir, env: memory ? otherEnv : env });
    assert.equal(history.status, 0, history.stderr);
    assert.deepEqual(JSON.parse(history.stdout).jobs.filter((job) => job.resumable).map((job) => job.memoryEnabled), [memory]);
  }
});
