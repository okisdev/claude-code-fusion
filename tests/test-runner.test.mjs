import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const runner = import.meta.resolve("./run.mjs");
const longDirectoryName = "a".repeat(100);
const spacedDirectoryName = "a b";

function spawnRunner(action, { cwd, tmpdir = fs.realpathSync("/tmp"), cleanupFailure = false, setup = "" }) {
  const source = `
    import childProcess from "node:child_process";
    import { EventEmitter } from "node:events";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";

    const { spawn } = childProcess;
    childProcess.spawn = (bin, args, options) => {
      const { TMPDIR, TMP, TEMP } = options.env;
      console.log(JSON.stringify([TMPDIR, TMP, TEMP]));
      const action = ${JSON.stringify(action)};
      if (action === null) {
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", null, "SIGUNKNOWN"));
        return child;
      }
      return spawn(bin, ["--eval", action], options);
    };
    if (${cleanupFailure}) {
      fs.rmSync = () => { throw new Error("simulated cleanup failure"); };
    }
    ${setup}
    syncBuiltinESMExports();
    await import(${JSON.stringify(runner)});
  `;
  return spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
    cwd,
    env: { ...process.env, TMPDIR: tmpdir },
    encoding: "utf8",
    timeout: 10_000
  });
}

function runRunner(t, action, { tempPath = "alias", cleanupFailure = false } = {}) {
  const fallback = fs.realpathSync("/tmp");
  const parent = fs.mkdtempSync(path.join(fallback, "runner-test-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  fs.symlinkSync(parent, path.join(parent, "alias"));
  fs.mkdirSync(path.join(parent, longDirectoryName));
  fs.mkdirSync(path.join(parent, spacedDirectoryName));

  const result = spawnRunner(action, { cwd: parent, tmpdir: path.join(parent, tempPath), cleanupFailure });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.ok(result.stdout, result.stderr);
  const [root, tmp, temp] = JSON.parse(result.stdout);
  assert.match(path.basename(root), /^fusion-test-[A-Za-z0-9]{6}$/);
  if (path.dirname(root) === fallback) {
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  }
  assert.equal(tmp, root);
  assert.equal(temp, root);
  return { status: result.status, stderr: result.stderr, root, parent, fallback };
}

for (const [description, action, expectedStatus] of [
  ["successful child", "process.exit(0)", 0],
  ["failing child", "process.exit(1)", 1],
  ["child terminated by SIGTERM", 'process.kill(process.pid, "SIGTERM")', 128 + constants.signals.SIGTERM],
  ["child terminated by an unknown signal", null, 1]
]) {
  test(`runner preserves the result of a ${description} and removes its temp root`, (t) => {
    const { status, stderr, root, parent } = runRunner(t, action);
    assert.equal(status, expectedStatus, stderr);
    assert.equal(stderr, "");
    assert.equal(path.dirname(root), parent);
    assert.equal(fs.existsSync(root), false);
  });
}

test("a lingering child does not keep the runner alive", (t) => {
  const repo = makeRepo(t);
  fs.mkdirSync(path.join(repo, "tests"));
  const pidFile = path.join(repo, "lingering-child.pid");
  fs.writeFileSync(path.join(repo, "tests", "lingering.test.mjs"), `
    import { spawn } from "node:child_process";
    import { once } from "node:events";
    import fs from "node:fs";
    import { test } from "node:test";
    const child = spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const spawned = once(child, "spawn");
    test("lingering child", async () => {
      await spawned;
      fs.writeFileSync(process.env.LINGERING_CHILD_PID_FILE, String(child.pid));
    });
  `);
  t.after(() => {
    if (!fs.existsSync(pidFile)) return;
    try {
      process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL");
    } catch {}
  });
  const env = { ...process.env, LINGERING_CHILD_PID_FILE: pidFile };
  delete env.NODE_TEST_CONTEXT;

  const result = spawnSync(process.execPath, [fileURLToPath(runner), "tests/lingering.test.mjs"], {
    cwd: repo,
    env,
    encoding: "utf8",
    timeout: 10_000
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(fs.existsSync(pidFile));
});

test("runner warns on stderr when cleanup fails and preserves a successful exit", (t) => {
  const { status, stderr, root } = runRunner(t, "process.exit(0)", { cleanupFailure: true });
  assert.equal(status, 0, stderr);
  assert.ok(stderr.includes(`Could not remove test temp directory ${root}`), stderr);
  assert.match(stderr, /simulated cleanup failure/);
  assert.equal(fs.existsSync(root), true);
});

for (const [description, tempPath] of [
  ["cannot resolve", "missing"],
  ["is too long for Unix sockets", longDirectoryName],
  ["contains a space", spacedDirectoryName]
]) {
  test(`runner falls back to /tmp when the configured temp directory ${description}`, (t) => {
    const { status, stderr, root, fallback } = runRunner(t, "process.exit(0)", { tempPath });
    assert.equal(status, 0, stderr);
    assert.equal(path.dirname(root), fallback);
    assert.equal(fs.existsSync(root), false);
  });
}

function makeRepo(t) {
  const repo = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "runner-repo-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo }).status, 0);
  fs.writeFileSync(path.join(repo, "source.mjs"), "export const value = 1;\n");
  return repo;
}

function passRecords(repo) {
  const dir = path.join(repo, ".git", "fusion-test-pass");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

test("a passing full run records the tree and a rerun on the same tree skips the suite", (t) => {
  const repo = makeRepo(t);
  const first = spawnRunner("process.exit(0)", { cwd: repo, tmpdir: fs.realpathSync("/tmp") });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(passRecords(repo).length, 1);
  const second = spawnRunner("process.exit(1)", { cwd: repo, tmpdir: fs.realpathSync("/tmp") });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already passed on this exact tree/);
});

test("a changed file misses the pass record and runs the suite", (t) => {
  const repo = makeRepo(t);
  assert.equal(spawnRunner("process.exit(0)", { cwd: repo, tmpdir: fs.realpathSync("/tmp") }).status, 0);
  fs.writeFileSync(path.join(repo, "source.mjs"), "export const value = 2;\n");
  const rerun = spawnRunner("process.exit(1)", { cwd: repo, tmpdir: fs.realpathSync("/tmp") });
  assert.equal(rerun.status, 1, rerun.stderr);
  assert.doesNotMatch(rerun.stdout, /already passed/);
  assert.equal(passRecords(repo).length, 1);
});

test("a failing full run records nothing", (t) => {
  const repo = makeRepo(t);
  assert.equal(spawnRunner("process.exit(1)", { cwd: repo, tmpdir: fs.realpathSync("/tmp") }).status, 1);
  assert.deepEqual(passRecords(repo), []);
});

for (const [description, setup, change] of [
  ["executable mode", (file) => fs.writeFileSync(file, "exit 0\n", { mode: 0o755 }), (file) => fs.chmodSync(file, 0o644)],
  ["symlink target", (file) => fs.symlinkSync("source.mjs", file), (file) => {
    fs.unlinkSync(file);
    fs.symlinkSync("./source.mjs", file);
  }]
]) {
  test(`a changed ${description} misses the pass record`, (t) => {
    const repo = makeRepo(t);
    const file = path.join(repo, "entry");
    setup(file);
    const first = spawnRunner("process.exit(0)", { cwd: repo });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(passRecords(repo).length, 1);
    change(file);
    const second = spawnRunner("process.exit(1)", { cwd: repo });
    assert.equal(second.status, 1, second.stderr);
    assert.doesNotMatch(second.stdout, /already passed/);
  });
}

test("file content cannot stand in for the next file's name in the tree key", (t) => {
  const repo = makeRepo(t);
  const file = path.join(repo, "a");
  fs.writeFileSync(file, "b\0payload");
  const first = spawnRunner("process.exit(0)", { cwd: repo });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(passRecords(repo).length, 1);
  fs.writeFileSync(file, "");
  fs.writeFileSync(path.join(repo, "b"), "payload");
  const second = spawnRunner("process.exit(1)", { cwd: repo });
  assert.equal(second.status, 1, second.stderr);
  assert.doesNotMatch(second.stdout, /already passed/);
});

test("a directory and a missing tracked file have different tree keys", (t) => {
  const repo = makeRepo(t);
  const file = path.join(repo, "source.mjs");
  assert.equal(spawnSync("git", ["add", "source.mjs"], { cwd: repo }).status, 0);
  fs.unlinkSync(file);
  const first = spawnRunner("process.exit(0)", { cwd: repo });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(passRecords(repo).length, 1);
  fs.mkdirSync(file);
  const second = spawnRunner("process.exit(1)", { cwd: repo });
  assert.equal(second.status, 1, second.stderr);
  assert.doesNotMatch(second.stdout, /already passed/);
});

test("runner prunes the oldest records and stale temp files despite a stat race", (t) => {
  const repo = makeRepo(t);
  const dir = path.join(repo, ".git", "fusion-test-pass");
  fs.mkdirSync(dir);
  const records = Array.from({ length: 22 }, (_, index) => String(index).padStart(64, "0"));
  const vanished = path.join(dir, records[10]);
  const old = Date.now() - 2 * 60 * 60 * 1000;
  for (const [index, record] of records.entries()) {
    const file = path.join(dir, record);
    const time = new Date(old + index * 1000);
    fs.writeFileSync(file, "");
    fs.utimesSync(file, time, time);
  }
  const stale = `.${records[0]}.123`;
  const fresh = `.${records[0]}.456`;
  fs.writeFileSync(path.join(dir, stale), "");
  fs.utimesSync(path.join(dir, stale), new Date(old), new Date(old));
  fs.writeFileSync(path.join(dir, fresh), "");

  const result = spawnRunner("process.exit(0)", { cwd: repo, setup: `
    const { statSync } = fs;
    fs.statSync = (file, ...args) => {
      if (file === ${JSON.stringify(vanished)}) fs.unlinkSync(file);
      return statSync(file, ...args);
    };
  ` });
  assert.equal(result.status, 0, result.stderr);
  const remaining = passRecords(repo);
  assert.equal(remaining.length, 21);
  assert.ok(remaining.includes(fresh));
  assert.ok(!remaining.includes(stale));
  assert.ok(!remaining.includes(records[0]));
  assert.ok(!remaining.includes(records[1]));
  assert.ok(!remaining.includes(records[10]));
  assert.ok(records.slice(2).filter((name) => name !== records[10]).every((name) => remaining.includes(name)));
});

test("a pass record disappearing during lookup does not fail the runner", (t) => {
  const repo = makeRepo(t);
  const first = spawnRunner("process.exit(0)", { cwd: repo });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(passRecords(repo).length, 1);
  const second = spawnRunner("process.exit(0)", { cwd: repo, setup: `
    const { utimesSync } = fs;
    fs.utimesSync = (file, ...args) => {
      fs.unlinkSync(file);
      return utimesSync(file, ...args);
    };
  ` });
  assert.equal(second.status, 0, second.stderr);
});

for (const [operation, expectedRecords] of [["mkdirSync", 0], ["writeFileSync", 0], ["renameSync", 0], ["readdirSync", 1]]) {
  test(`a cache failure in ${operation} preserves a passing exit`, (t) => {
    const repo = makeRepo(t);
    const dir = path.join(repo, ".git", "fusion-test-pass");
    const result = spawnRunner("process.exit(0)", { cwd: repo, setup: `
      const dir = ${JSON.stringify(dir)};
      const operation = ${JSON.stringify(operation)};
      const original = fs[operation];
      fs[operation] = (file, ...args) => {
        if (file === dir || file.startsWith(dir + "/")) {
          throw Object.assign(new Error("read only cache"), { code: "EROFS" });
        }
        return original(file, ...args);
      };
    ` });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(passRecords(repo).length, expectedRecords);
  });
}

for (const [attempt, description] of [[1, "before running the suite"], [2, "after a passing suite"]]) {
  test(`runner ignores a tree key failure ${description}`, (t) => {
    const repo = makeRepo(t);
    const result = spawnRunner("process.exit(0)", { cwd: repo, setup: `
      const { execFileSync } = childProcess;
      let listings = 0;
      childProcess.execFileSync = (bin, args, options) => {
        if (args[0] === "ls-files" && ++listings === ${attempt}) throw new Error("git ls-files failed");
        return execFileSync(bin, args, options);
      };
    ` });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout, result.stderr);
    assert.deepEqual(passRecords(repo), []);
  });
}

for (const [description, args, expected] of [
  ["name pattern and reporter values", ["--test-name-pattern", "runner", "--test-reporter", "spec"], "runner default"],
  ["a slash-delimited name pattern", ["--test-name-pattern", "/runner/"], "runner default"],
  ["an explicit path with a flag", ["--test-reporter=spec", "other/explicit.test.mjs"], "runner explicit"]
]) {
  test(`runner forwards ${description} and bypasses the pass cache`, (t) => {
    const repo = makeRepo(t);
    fs.mkdirSync(path.join(repo, "tests"));
    fs.mkdirSync(path.join(repo, "other"));
    fs.writeFileSync(path.join(repo, "tests", "default.test.mjs"), `
      import { test } from "node:test";
      test("runner default", () => {});
      test("excluded by the name pattern", () => { throw new Error("name pattern was not applied"); });
    `);
    fs.writeFileSync(path.join(repo, "other", "explicit.test.mjs"), 'import { test } from "node:test"; test("runner explicit", () => {});\n');
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = () => spawnSync(process.execPath, [fileURLToPath(runner), ...args], { cwd: repo, env, encoding: "utf8", timeout: 10_000 });
    const first = run();
    assert.equal(first.status, 0, first.stderr || first.stdout);
    assert.deepEqual(passRecords(repo), []);
    const full = spawnRunner("process.exit(0)", { cwd: repo });
    assert.equal(full.status, 0, full.stderr);
    assert.equal(passRecords(repo).length, 1);
    const second = run();
    assert.equal(second.status, 0, second.stderr || second.stdout);
    for (const { stdout } of [first, second]) {
      assert.ok(stdout.includes(expected), stdout);
      assert.ok(!stdout.includes(expected === "runner default" ? "runner explicit" : "runner default"), stdout);
    }
  });
}
