import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const keptPassRecords = 20;
const passTempMaxAge = 60 * 60 * 1000;
const passTempName = /^\.[a-f0-9]{64}\.\d+$/;
const pathValueOptions = new Set([
  "-r", "--require", "--import", "--loader", "--experimental-loader",
  "--config-file", "--experimental-config-file", "--env-file", "--env-file-if-exists",
  "--test-coverage-exclude", "--test-coverage-include", "--test-global-setup",
  "--test-name-pattern", "--test-reporter", "--test-reporter-destination",
  "--test-rerun-failures", "--test-shard", "--test-skip-pattern"
]);

function git(args, encoding = "utf8") {
  return execFileSync("git", args, { encoding, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
}

function treeKey() {
  try {
    const files = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], "buffer").toString("latin1").split("\0").filter(Boolean).sort();
    const hash = createHash("sha256").update(`${process.version}\0${process.platform}\0${process.arch}\0`);
    for (const name of new Set(files)) {
      const file = Buffer.from(name, "latin1");
      let stats;
      try {
        stats = lstatSync(file, { throwIfNoEntry: false });
      } catch (error) {
        if (error.code !== "ENOTDIR") throw error;
      }
      let type = "missing";
      let content = "";
      if (stats?.isSymbolicLink()) {
        type = "symlink";
        content = readlinkSync(file, { encoding: "buffer" });
      } else if (stats?.isFile()) {
        type = "file";
        content = readFileSync(file);
      } else if (stats) {
        type = stats.isDirectory() ? "directory" : "special";
      }
      hash.update(`${file.length}\0${type}\0${stats?.mode ?? 0}\0${content.length}\0`).update(file).update(content);
    }
    return hash.digest("hex");
  } catch {
    return null;
  }
}

function passRecordDir() {
  try {
    return join(resolve(git(["rev-parse", "--git-common-dir"]).trim()), "fusion-test-pass");
  } catch {
    return null;
  }
}

function removePassFile(file) {
  try {
    rmSync(file, { force: true });
  } catch {}
}

function recordPass(dir, key) {
  const temp = join(dir, `.${key}.${process.pid}`);
  let names;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(temp, `${new Date().toISOString()}\n`);
    renameSync(temp, join(dir, key));
    names = readdirSync(dir);
  } catch {
    removePassFile(temp);
    return;
  }
  const records = [];
  const staleBefore = Date.now() - passTempMaxAge;
  for (const name of names) {
    const file = join(dir, name);
    try {
      if (!name.startsWith(".")) {
        records.push({ file, mtime: statSync(file).mtimeMs });
      } else if (passTempName.test(name) && statSync(file).mtimeMs < staleBefore) {
        removePassFile(file);
      }
    } catch {}
  }
  records.sort((a, b) => b.mtime - a.mtime);
  for (const { file } of records.slice(keptPassRecords)) removePassFile(file);
}

function hasTestPath(args) {
  let options = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (options && arg.startsWith("-")) {
      if (arg === "--") options = false;
      if (pathValueOptions.has(arg)) i++;
    } else if (/[/*]|\.m?js$/.test(arg)) {
      return true;
    }
  }
  return false;
}

const extra = process.argv.slice(2);
const passDir = extra.length === 0 ? passRecordDir() : null;
const key = passDir ? treeKey() : null;
if (key && existsSync(join(passDir, key))) {
  const now = new Date();
  try {
    utimesSync(join(passDir, key), now, now);
  } catch {}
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
  const args = ["--test", "--test-force-exit", "--test-timeout=300000", ...extra, ...(hasTestPath(extra) ? [] : ["tests/*.test.mjs"])];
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
