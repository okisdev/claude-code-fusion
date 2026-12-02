import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ignoredIncludes } from "./lib/worktree-include.mjs";

function configuredIdentity(root, key) {
  const result = spawnSync("git", ["config", "--get", key], { cwd: root, encoding: "utf8", stdio: "pipe" });
  return result.status === 0 && result.stdout.trim().length > 0;
}

function snapshotIdentity(root) {
  const name = configuredIdentity(root, "user.name");
  const email = configuredIdentity(root, "user.email");
  const env = {};
  if (!process.env.GIT_AUTHOR_NAME?.trim() && !name) env.GIT_AUTHOR_NAME = "fusion worktree";
  if (!process.env.GIT_AUTHOR_EMAIL?.trim() && !process.env.EMAIL?.trim() && !email) env.GIT_AUTHOR_EMAIL = "fusion@localhost";
  if (!process.env.GIT_COMMITTER_NAME?.trim() && !name) env.GIT_COMMITTER_NAME = "fusion worktree";
  if (!process.env.GIT_COMMITTER_EMAIL?.trim() && !process.env.EMAIL?.trim() && !email) env.GIT_COMMITTER_EMAIL = "fusion@localhost";
  return env;
}

function snapshotBase(root, git) {
  if (!git(root, "--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all")) return "HEAD";
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-worktree-index-"));
  try {
    const temporaryIndex = path.join(temporary, "index");
    const env = { ...process.env, GIT_INDEX_FILE: temporaryIndex };
    const indexed = (...args) => execFileSync("git", args, { cwd: root, env, stdio: "pipe", maxBuffer: Infinity }).toString().replace(/\n$/, "");
    const index = git(root, "rev-parse", "--path-format=absolute", "--git-path", "index");
    if (fs.existsSync(index)) {
      const { atime, mtime } = fs.statSync(index);
      fs.copyFileSync(index, temporaryIndex);
      fs.utimesSync(temporaryIndex, atime, mtime);
    } else indexed("read-tree", "--empty");
    indexed("add", "-A");
    const tree = indexed("write-tree");
    return execFileSync("git", ["commit-tree", tree, "-p", "HEAD", "-m", "worktree base snapshot"], {
      cwd: root, env: { ...process.env, ...snapshotIdentity(root) }, stdio: "pipe", maxBuffer: Infinity
    }).toString().replace(/\n$/, "");
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function main(args) {
  const [repo, topic] = args;
  if (args.length !== 2 || !repo || !topic) throw new Error("Usage: node create-worktree.mjs <repo root> <topic>");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe", maxBuffer: Infinity }).toString().replace(/\n$/, "");
  const root = git(repo, "rev-parse", "--show-toplevel");
  git(root, "check-ref-format", "--branch", topic);
  const directory = path.join(root, ".claude", "worktrees");
  const worktree = path.resolve(directory, topic);
  if (!worktree.startsWith(directory + path.sep)) throw new Error("Topic must name a path inside .claude/worktrees.");
  const includes = ignoredIncludes(root);
  const exclude = git(root, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
  const contents = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  if (!contents.split(/\r?\n/).includes("**/.claude/worktrees/")) {
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, `${contents && !contents.endsWith("\n") ? "\n" : ""}**/.claude/worktrees/\n`);
  }
  git(root, "worktree", "add", "-q", "-b", topic, worktree, snapshotBase(root, git));
  try {
    for (const file of includes) {
      const source = path.join(root, file);
      if (!fs.existsSync(source)) continue;
      const destination = path.join(worktree, file);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.symlinkSync(source, destination, fs.statSync(source).isDirectory() ? "dir" : "file");
    }
  } catch (error) {
    git(root, "worktree", "remove", "--force", worktree);
    git(root, "branch", "-D", topic);
    throw error;
  }
  console.log(worktree);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.stderr?.length ? error.stderr.toString().trimEnd() : error.message);
  process.exitCode = 1;
}
