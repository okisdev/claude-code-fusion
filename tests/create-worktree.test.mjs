import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { createWorktree } from "../plugins/fusion/scripts/create-worktree.mjs";
import { gitIsolation } from "./lib/git-fixture.mjs";

const scripts = path.resolve(import.meta.dirname, "../plugins/fusion/scripts");

function fixture(t, patterns) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "create-worktree-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = path.join(root, "main tree");
  fs.mkdirSync(main);
  const env = { ...process.env, ...gitIsolation(root) };
  const git = (...args) => execFileSync("git", args, { cwd: main, env, encoding: "utf8", stdio: "pipe" });
  const write = (file, contents = "artifact\n") => {
    const destination = path.join(main, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, contents);
  };
  git("init", "-q", "-b", "main");
  write("source", "base\n");
  write("native/Tracked.framework/header", "tracked\n");
  git("add", "-A");
  write(".gitignore", "native/\n*.a\ncache/\n");
  if (patterns !== undefined) write(".worktreeinclude", patterns);
  git("add", "-A");
  git("commit", "-qm", "base");
  const create = (topic = "peer", status = 0) => {
    const result = spawnSync(process.execPath, [path.join(scripts, "create-worktree.mjs"), main, topic], { env, encoding: "utf8" });
    assert.equal(result.status, status, result.stderr + result.stdout);
    return result;
  };
  return { main, env, git, write, create };
}

test("creates a branch from HEAD without an include file and excludes worktrees once", (t) => {
  const { main, git, write, create } = fixture(t);
  const exclude = path.join(main, ".git/info/exclude");
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.writeFileSync(exclude, "# existing rule\nlocal-only");
  write("cache/generated.bin", "ignored\n");
  for (const topic of ["peer", "second"]) {
    const worktree = path.join(main, ".claude/worktrees", topic);
    assert.equal(create(topic).stdout, worktree + "\n");
    assert.equal(git("-C", worktree, "rev-parse", "HEAD"), git("rev-parse", "HEAD"));
    assert.equal(git("-C", worktree, "branch", "--show-current"), topic + "\n");
    assert.equal(fs.readFileSync(path.join(worktree, "source"), "utf8"), "base\n");
    assert.equal(fs.existsSync(path.join(worktree, "cache/generated.bin")), false);
  }
  assert.equal(fs.readFileSync(exclude, "utf8"), "# existing rule\nlocal-only\n**/.claude/worktrees/\n");
  assert.equal(git("status", "--porcelain"), "");
});

test("dispatch hooks give a contended worktree lock fifteen seconds within their twenty second budget", (t) => {
  const { main } = fixture(t);
  const { hooks } = JSON.parse(fs.readFileSync(path.resolve(scripts, "../hooks/hooks.json"), "utf8"));
  for (const tool of ["Agent", "Task", "SendMessage"]) {
    const matches = hooks.PreToolUse.filter(({ matcher }) => new RegExp(matcher).test(tool)).flatMap((group) => group.hooks);
    assert.deepEqual(matches.map((hook) => hook.timeout), [20], tool);
  }
  const lock = path.join(main, ".git/fusion/create-worktree.lock");
  fs.mkdirSync(path.dirname(lock));
  fs.writeFileSync(lock, String(process.pid));
  const start = Date.now();
  let waited = 0;
  t.mock.method(Date, "now", () => start + waited);
  t.mock.method(Atomics, "wait", (_array, _index, _value, timeout) => { waited += timeout; });
  assert.throws(() => createWorktree(main, "waiting"), { code: "ETIMEDOUT" });
  assert.equal(waited, 15_000);
});

test("concurrent creations share the repository exclusion and register both branches", async (t) => {
  const { main, env, git } = fixture(t);
  const topics = ["first", "second"];
  const results = await Promise.all(topics.map((topic) => promisify(execFile)(process.execPath, [path.join(scripts, "create-worktree.mjs"), main, topic], { env })));
  for (const [index, { stdout }] of results.entries()) {
    const worktree = path.join(main, ".claude/worktrees", topics[index]);
    assert.equal(stdout.trimEnd(), worktree);
    assert.equal(git("-C", worktree, "branch", "--show-current").trimEnd(), topics[index]);
  }
  const rules = fs.readFileSync(path.join(main, ".git/info/exclude"), "utf8").split("\n");
  assert.equal(rules.filter((rule) => rule === "**/.claude/worktrees/").length, 1);
});

test("snapshots dirty tracked and untracked changes without touching the main checkout", (t) => {
  const { git, write, create } = fixture(t);
  write("source", "dirty\n");
  write("loose.txt", "untracked\n");
  write("cache/generated.bin", "ignored\n");
  const head = git("rev-parse", "HEAD");
  const status = git("status", "--porcelain");
  const index = git("rev-parse", "--path-format=absolute", "--git-path", "index").trimEnd();
  const before = fs.readFileSync(index);
  assert.equal(status, " M source\n?? loose.txt\n");

  const peer = create().stdout.trimEnd();
  assert.notEqual(git("-C", peer, "rev-parse", "HEAD"), head);
  assert.equal(git("-C", peer, "rev-parse", "HEAD^"), head);
  assert.equal(git("-C", peer, "log", "-1", "--format=%s"), "worktree base snapshot\n");
  assert.equal(git("-C", peer, "log", "-1", "--format=%an <%ae>"), "Test <test@example.com>\n");
  assert.equal(git("-C", peer, "log", "-1", "--format=%cn <%ce>"), "Test <test@example.com>\n");
  assert.equal(fs.readFileSync(path.join(peer, "source"), "utf8"), "dirty\n");
  assert.equal(fs.readFileSync(path.join(peer, "loose.txt"), "utf8"), "untracked\n");
  assert.equal(fs.existsSync(path.join(peer, "cache/generated.bin")), false);
  assert.deepEqual(fs.readFileSync(index), before);
  assert.equal(git("status", "--porcelain"), status);
});

test("keeps a cached removal of an ignored file out of the snapshot", (t) => {
  const { main, git, write, create } = fixture(t);
  write("cache/generated.bin", "ignored\n");
  git("add", "-f", "cache/generated.bin");
  git("commit", "-qm", "track generated");
  git("rm", "--cached", "cache/generated.bin");
  const status = git("status", "--porcelain");
  assert.equal(status, "D  cache/generated.bin\n");

  const peer = create().stdout.trimEnd();
  assert.equal(fs.existsSync(path.join(peer, "cache/generated.bin")), false);
  assert.equal(fs.readFileSync(path.join(main, "cache/generated.bin"), "utf8"), "ignored\n");
  assert.equal(git("status", "--porcelain"), status);
});

test("snapshots with a fixed commit identity when none is configured", (t) => {
  const { main, env, git, write, create } = fixture(t);
  write("source", "dirty\n");
  const home = path.join(path.dirname(main), "empty-home");
  fs.mkdirSync(home);
  const config = path.join(home, "gitconfig");
  fs.writeFileSync(config, "");
  for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) delete env[key];
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, "config"),
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1"
  });

  const peer = create().stdout.trimEnd();
  assert.equal(fs.readFileSync(path.join(peer, "source"), "utf8"), "dirty\n");
  assert.equal(git("-C", peer, "log", "-1", "--format=%an <%ae>"), "fusion worktree <fusion@localhost>\n");
  assert.equal(git("-C", peer, "log", "-1", "--format=%cn <%ce>"), "fusion worktree <fusion@localhost>\n");
});

test("links only ignored existing matches with Git patterns, comments, escapes and negation", (t) => {
  const { main, write, create } = fixture(t, "# artifacts\r\n/native/**/*.framework/\r\n/native/**/*.a\r\n!native/**/skip.a\r\n*.a\r\n!skip.a\r\n\\#generated.a\r\nmissing/\r\nordinary.txt\r\nsource\r\n");
  for (const file of ["native/Prebuilt.framework/binary", "native/deep/lib.a", "native/deep/skip.a", "native/unselected.txt", "lib space.a", "skip.a", "#generated.a", "ordinary.txt"]) write(file);
  const peer = create().stdout.trimEnd();
  for (const file of ["native/Prebuilt.framework", "native/deep/lib.a", "lib space.a", "#generated.a"]) {
    const destination = path.join(peer, file);
    assert.equal(fs.lstatSync(destination).isSymbolicLink(), true, file);
    assert.equal(fs.readlinkSync(destination), path.join(main, file));
  }
  for (const file of ["native/deep/skip.a", "native/unselected.txt", "skip.a", "missing"]) {
    assert.equal(fs.existsSync(path.join(peer, file)), false, file);
  }
  assert.equal(fs.lstatSync(path.join(peer, "ordinary.txt")).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(peer, "ordinary.txt"), "utf8"), "artifact\n");
  for (const file of ["source", "native/Tracked.framework", "native/Tracked.framework/header"]) {
    assert.equal(fs.lstatSync(path.join(peer, file)).isSymbolicLink(), false, file);
  }
});

test("selects ignored files inside an included directory without linking ordinary siblings", (t) => {
  const { write, create } = fixture(t, "assets/\n");
  write("assets/native.a");
  write("assets/ordinary.txt");
  const peer = create().stdout.trimEnd();
  assert.equal(fs.lstatSync(path.join(peer, "assets/native.a")).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(peer, "assets")).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(path.join(peer, "assets/ordinary.txt")).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(peer, "assets/ordinary.txt"), "utf8"), "artifact\n");
});

test("links the matching file when every file in its parent matches a glob", (t) => {
  const { write, create } = fixture(t, "*.a\n");
  write("assets/lib.a");
  const peer = create().stdout.trimEnd();
  assert.equal(fs.lstatSync(path.join(peer, "assets")).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(path.join(peer, "assets/lib.a")).isSymbolicLink(), true);
});

test("links an ignored directory without copying it or replacing tracked descendants", (t) => {
  const { main, write, create } = fixture(t, "native/\ncache/\n");
  write("native/Tracked.framework/generated.a");
  write("native/Prebuilt.framework/binary");
  write("cache/generated/binding");
  fs.mkdirSync(path.join(main, "cache/empty"));
  const peer = create().stdout.trimEnd();
  assert.equal(fs.lstatSync(path.join(peer, "cache")).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(path.join(peer, "cache")), path.join(main, "cache"));
  assert.equal(fs.lstatSync(path.join(peer, "native/Tracked.framework")).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(path.join(peer, "native/Tracked.framework/generated.a")).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(peer, "native/Prebuilt.framework")).isSymbolicLink(), true);
});

test("reports invalid topics and existing branches without replacing their worktrees", (t) => {
  const { main, git, create } = fixture(t);
  assert.match(create("../escape", 1).stderr, /valid branch|inside .claude\/worktrees/i);
  const peer = create().stdout.trimEnd();
  assert.match(create("peer", 1).stderr, /already exists/i);
  assert.equal(fs.readFileSync(path.join(peer, "source"), "utf8"), "base\n");
  assert.equal(git("branch", "--show-current"), "main\n");
  assert.equal(fs.existsSync(path.join(main, ".claude/escape")), false);
});

test("a failing checkout hook rolls back the registered worktree and new branch", (t) => {
  const { main, git, create } = fixture(t);
  const hooks = path.join(main, ".git", "test-hooks");
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, "post-checkout"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  git("config", "core.hooksPath", hooks);
  create("failed", 1);
  assert.equal(fs.existsSync(path.join(main, ".claude/worktrees/failed")), false);
  assert.equal(git("branch", "--list", "failed"), "");
  assert.equal(git("worktree", "list", "--porcelain").split("worktree ").length, 2);
});

test("includes ignored files under .claude without linking worktrees into themselves", (t) => {
  const { main, write, create } = fixture(t, ".claude/\n");
  write(".claude/local.a");
  for (const topic of ["peer", "second"]) {
    const peer = create(topic).stdout.trimEnd();
    assert.equal(fs.lstatSync(path.join(peer, ".claude/local.a")).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(peer, ".claude/worktrees")), false);
  }
  assert.equal(fs.lstatSync(path.join(main, ".claude/worktrees")).isSymbolicLink(), false);
});

test("merges edits while keeping included directory and forced staged file links out of the patch", (t) => {
  const { main, env, git, write, create } = fixture(t, "native/\n*.a\n");
  write("native/Prebuilt.framework/binary");
  write("lib.a");
  const peer = create().stdout.trimEnd();
  fs.writeFileSync(path.join(peer, "source"), "peer\n");
  git("-C", peer, "add", "-f", "lib.a", "native/Prebuilt.framework");
  const result = spawnSync(process.execPath, [path.join(scripts, "merge-worktree.mjs"), peer], { cwd: main, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "merged source\n");
  assert.equal(fs.readFileSync(path.join(main, "source"), "utf8"), "peer\n");
  assert.equal(git("status", "--porcelain"), " M source\n");
  assert.equal(fs.lstatSync(path.join(peer, "native/Prebuilt.framework")).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(main, "native/Prebuilt.framework/binary"), "utf8"), "artifact\n");
});
