import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const keptPassRecords = 20;

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
}

function treeKey() {
  const files = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean).sort();
  const hash = createHash("sha256").update(`${process.version}\0${process.platform}\0${process.arch}\0`);
  for (const file of new Set(files)) {
    hash.update(`${file}\0`);
    try {
      hash.update(readFileSync(file));
    } catch {
      hash.update("\0missing\0");
    }
  }
  return hash.digest("hex");
}

function passRecordDir() {
  try {
    return join(resolve(git(["rev-parse", "--git-common-dir"]).trim()), "fusion-test-pass");
  } catch {
    return null;
  }
}

function recordPass(dir, key) {
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.${key}.${process.pid}`);
  writeFileSync(temp, `${new Date().toISOString()}\n`);
  renameSync(temp, join(dir, key));
  const records = readdirSync(dir).filter((name) => !name.startsWith(".")).map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
  for (const { name } of records.slice(keptPassRecords)) rmSync(join(dir, name), { force: true });
}

const extra = process.argv.slice(2);
const passDir = extra.length === 0 ? passRecordDir() : null;
const key = passDir ? treeKey() : null;
if (key && existsSync(join(passDir, key))) {
  const now = new Date();
  utimesSync(join(passDir, key), now, now);
  console.log(`The full suite already passed on this exact tree (${key.slice(0, 12)}). Run npm test -- tests/*.test.mjs to run it again.`);
  process.exit(0);
}

const rootPrefix = "fusion-test-";
const longestSocketPath = `${rootPrefix}XXXXXX/grok-plugin-test-XXXXXX/orbstack/docker.sock`;
const maxSocketPathBytes = process.platform === "linux" ? 107 : 103;
const shellSafePath = /^[A-Za-z0-9_./-]+$/;
let parent;
try {
  parent = realpathSync(tmpdir());
} catch {}
if (!parent || !shellSafePath.test(parent) || Buffer.byteLength(join(parent, longestSocketPath)) > maxSocketPathBytes) {
  parent = realpathSync("/tmp");
}
if (!shellSafePath.test(parent)) {
  throw new Error(`The test temp directory must have a shell-safe path: ${parent}`);
}

const root = mkdtempSync(join(parent, rootPrefix));
try {
  const files = extra.filter((arg) => !arg.startsWith("-"));
  const args = ["--test", "--test-timeout=300000", ...(files.length ? [] : ["tests/*.test.mjs"]), ...extra];
  const child = spawn(process.execPath, args, {
    env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root },
    stdio: "inherit"
  });
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) {
    process.on(signal, () => child.kill(signal));
  }
  const [status, signal] = await once(child, "exit");
  const signalNumber = constants.signals[signal];
  process.exitCode = status ?? (typeof signalNumber === "number" ? 128 + signalNumber : 1);
  if (status === 0 && key && treeKey() === key) recordPass(passDir, key);
} finally {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    console.warn(`Could not remove test temp directory ${root}: ${error.message}`);
  }
}
