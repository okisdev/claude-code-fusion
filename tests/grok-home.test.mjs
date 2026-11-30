import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildGrokArgs } from "../plugins/grok/scripts/lib/grok-exec.mjs";
import { createJobRecord, ensurePrivateDataDir, jobFilePath, writePrivateStateFile } from "../plugins/grok/scripts/lib/state.mjs";

const MIB = 1024 * 1024;

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "grok-home-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "workspace");
  fs.mkdirSync(cwd);
  return { root, dataDir, cwd };
}

function saveRecord(box, id, fields = {}) {
  const record = {
    ...createJobRecord({ id, cwd: box.cwd, mode: "consult", jobClass: "task", ...fields }),
    ...fields
  };
  writePrivateStateFile(jobFilePath(box.dataDir, box.cwd, id), JSON.stringify(record));
}

function writeSession(home, id, mtime, workspace = "") {
  const directory = path.join(home, "sessions", workspace, id);
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "updates.jsonl");
  fs.writeFileSync(file, "update\n");
  fs.utimesSync(file, mtime, mtime);
  fs.utimesSync(directory, mtime, mtime);
  return directory;
}

function writeSparseLog(file, size, tail) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const descriptor = fs.openSync(file, "w", 0o600);
  fs.writeSync(descriptor, "prefix", 0);
  fs.writeSync(descriptor, "tail", size - 8 * MIB);
  const bytes = Buffer.from(tail);
  fs.writeSync(descriptor, bytes, 0, bytes.length, size - bytes.length);
  fs.ftruncateSync(descriptor, size);
  fs.closeSync(descriptor);
}

test("the Grok home sweep expires sessions, preserves protected sessions and links, and bounds the unified log", (t) => {
  const box = fixture(t);
  const profile = "0123456789abcdef";
  const home = path.join(box.dataDir, "homes", profile);
  const workspace = encodeURIComponent(box.cwd);
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const old = new Date(now - 31 * dayMs);
  const recent = new Date(now - 2 * dayMs);
  const finishedOld = new Date(now - 40 * dayMs).toISOString();
  const ids = {
    old: "00000000-0000-0000-0000-000000000001",
    active: "00000000-0000-0000-0000-000000000002",
    resumed: "00000000-0000-0000-0000-000000000003",
    resumable: "00000000-0000-0000-0000-000000000004",
    recent: "00000000-0000-0000-0000-000000000005",
    linked: "00000000-0000-0000-0000-000000000006",
    later: "00000000-0000-0000-0000-000000000007"
  };
  const directories = {
    old: writeSession(home, ids.old, old),
    workspaceOld: writeSession(home, ids.old, old, workspace),
    longWorkspaceOld: writeSession(home, ids.old, old, "long-workspace"),
    active: writeSession(home, ids.active, old, workspace),
    resumed: writeSession(home, ids.resumed, old),
    resumable: writeSession(home, ids.resumable, old, workspace),
    recent: writeSession(home, ids.recent, old),
    recentFile: writeSession(home, "00000000-0000-0000-0000-000000000008", recent),
    unrelated: writeSession(home, ids.old, old, "unrelated")
  };
  fs.writeFileSync(path.join(path.dirname(directories.longWorkspaceOld), ".cwd"), box.cwd);
  fs.utimesSync(directories.recentFile, old, old);
  const request = { sandboxProfile: "strict", memory: false };
  saveRecord(box, "active-job", { status: "running", profileKey: profile, sessionId: ids.active, request });
  saveRecord(box, "queued-job", { status: "queued", profileKey: profile, request: { ...request, resumeSessionId: ids.resumed } });
  saveRecord(box, "resumable-job", { status: "done", profileKey: profile, sessionId: ids.resumable, request, finishedAt: finishedOld, createdAt: finishedOld });
  saveRecord(box, "recent-job", { status: "error", profileKey: profile, sessionId: ids.recent, jobClass: "review", request, finishedAt: new Date(now - dayMs).toISOString(), createdAt: finishedOld });
  saveRecord(box, "old-review-job", { status: "done", profileKey: profile, sessionId: ids.old, jobClass: "review", request, finishedAt: finishedOld, createdAt: finishedOld });

  const outsideFile = path.join(box.root, "outside-update");
  fs.writeFileSync(outsideFile, "outside\n");
  fs.symlinkSync(outsideFile, path.join(directories.old, "linked-update"));
  const outsideSession = writeSession(path.join(box.root, "outside-home"), ids.linked, old);
  const sessionLink = path.join(home, "sessions", ids.linked);
  fs.symlinkSync(outsideSession, sessionLink);
  fs.lutimesSync(sessionLink, old, old);

  const linkedProfile = "fedcba9876543210";
  const linkedHome = path.join(box.dataDir, "homes", linkedProfile);
  fs.mkdirSync(linkedHome, { recursive: true });
  const outsideSessionsHome = path.join(box.root, "outside-sessions-home");
  const outsideSessionFile = writeSession(outsideSessionsHome, ids.linked, old);
  const sessionsLink = path.join(linkedHome, "sessions");
  fs.symlinkSync(path.join(outsideSessionsHome, "sessions"), sessionsLink);
  const workspaceLink = path.join(home, "sessions", encodeURIComponent(path.join(box.root, "another-workspace")));
  fs.symlinkSync(path.join(outsideSessionsHome, "sessions"), workspaceLink);
  const outsideProfile = path.join(box.root, "outside-profile");
  const outsideProfileSession = writeSession(outsideProfile, ids.old, old);
  const profileLink = path.join(box.dataDir, "homes", "bbbbbbbbbbbbbbbb");
  fs.symlinkSync(outsideProfile, profileLink);
  const unmanagedSession = writeSession(path.join(box.dataDir, "homes", "unmanaged"), ids.old, old);
  const otherProfileSession = writeSession(path.join(box.dataDir, "homes", "cccccccccccccccc"), ids.active, old);
  const sandboxLog = path.join(home, "sessions", "sandbox-events.jsonl");
  fs.writeFileSync(sandboxLog, "sandbox event\n");
  fs.utimesSync(sandboxLog, old, old);

  const marker = "last-log-line\n";
  const blockedLog = path.join(home, "logs", "unified.jsonl");
  writeSparseLog(blockedLog, 32 * MIB + 1, marker);
  const truncatedProfile = "1111111111111111";
  const log = path.join(box.dataDir, "homes", truncatedProfile, "logs", "unified.jsonl");
  writeSparseLog(log, 32 * MIB + 1, marker);
  const smallLog = path.join(linkedHome, "logs", "unified.jsonl");
  writeSparseLog(smallLog, 32 * MIB, marker);
  const linkedLogProfile = "aaaaaaaabbbbbbbb";
  const linkedLogHome = path.join(box.dataDir, "homes", linkedLogProfile);
  fs.mkdirSync(path.join(linkedLogHome, "logs"), { recursive: true });
  const outsideLog = path.join(box.root, "outside-logs", "unified.jsonl");
  writeSparseLog(outsideLog, 32 * MIB + 1, marker);
  const logLink = path.join(linkedLogHome, "logs", "unified.jsonl");
  fs.symlinkSync(outsideLog, logLink);
  const logsLink = path.join(box.dataDir, "homes", "dddddddddddddddd", "logs");
  fs.mkdirSync(path.dirname(logsLink));
  fs.symlinkSync(path.dirname(outsideLog), logsLink);
  const hardLink = path.join(box.dataDir, "homes", "eeeeeeeeeeeeeeee", "logs", "unified.jsonl");
  fs.mkdirSync(path.dirname(hardLink), { recursive: true });
  const outsideHardLink = path.join(box.root, "outside-hard-link.jsonl");
  writeSparseLog(outsideHardLink, 32 * MIB + 1, marker);
  fs.linkSync(outsideHardLink, hardLink);

  ensurePrivateDataDir(box.dataDir);
  assert.equal(fs.existsSync(directories.old), false);
  assert.equal(fs.existsSync(directories.workspaceOld), false);
  assert.equal(fs.existsSync(directories.longWorkspaceOld), false);
  assert.equal(fs.existsSync(otherProfileSession), false);
  assert.equal(fs.readFileSync(path.join(path.dirname(directories.longWorkspaceOld), ".cwd"), "utf8"), box.cwd);
  for (const directory of [directories.active, directories.resumed, directories.resumable, directories.recent, directories.recentFile, directories.unrelated]) assert.equal(fs.existsSync(directory), true, directory);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "outside\n");
  assert.equal(fs.readlinkSync(sessionLink), outsideSession);
  assert.equal(fs.existsSync(path.join(outsideSession, "updates.jsonl")), true);
  assert.equal(fs.readlinkSync(sessionsLink), path.dirname(outsideSessionFile));
  assert.equal(fs.readlinkSync(workspaceLink), path.dirname(outsideSessionFile));
  assert.equal(fs.existsSync(path.join(outsideSessionFile, "updates.jsonl")), true);
  assert.equal(fs.readlinkSync(profileLink), outsideProfile);
  assert.equal(fs.existsSync(outsideProfileSession), true);
  assert.equal(fs.existsSync(unmanagedSession), true);
  assert.equal(fs.readFileSync(sandboxLog, "utf8"), "sandbox event\n");
  const expectedTail = Buffer.alloc(8 * MIB);
  expectedTail.write("tail");
  expectedTail.write(marker, expectedTail.length - marker.length);
  assert.equal(fs.statSync(blockedLog).size, 32 * MIB + 1);
  assert.equal(fs.statSync(log).size, expectedTail.length);
  assert.ok(fs.readFileSync(log).equals(expectedTail));
  assert.equal(fs.statSync(log).mode & 0o777, 0o600);
  assert.equal(fs.statSync(smallLog).size, 32 * MIB);
  assert.equal(fs.readlinkSync(logLink), outsideLog);
  assert.equal(fs.readlinkSync(logsLink), path.dirname(outsideLog));
  assert.equal(fs.statSync(outsideLog).size, 32 * MIB + 1);
  assert.equal(fs.statSync(outsideHardLink).size, 32 * MIB + 1);

  const later = writeSession(home, ids.later, old);
  ensurePrivateDataDir(box.dataDir);
  assert.equal(fs.existsSync(later), true);
  writePrivateStateFile(path.join(box.dataDir, ".grok-state-sweep.json"), JSON.stringify({ sweptAt: Date.now() - 61 * 60 * 1000 }));
  ensurePrivateDataDir(box.dataDir);
  assert.equal(fs.existsSync(later), false);
});

test("a crash before the unified log rename leaves the original log intact", (t) => {
  const box = fixture(t);
  const profile = "2222222222222222";
  const log = path.join(box.dataDir, "homes", profile, "logs", "unified.jsonl");
  writeSparseLog(log, 32 * MIB + 1, "last-log-line\n");
  const before = fs.readFileSync(log);
  const originalRenameSync = fs.renameSync;
  let renameAttempted = false;
  fs.renameSync = function renameSync(...args) {
    if (args[1] === log) {
      renameAttempted = true;
      throw new Error("simulated crash");
    }
    return originalRenameSync.apply(this, args);
  };
  try {
    ensurePrivateDataDir(box.dataDir);
  } finally {
    fs.renameSync = originalRenameSync;
  }

  assert.equal(renameAttempted, true);
  assert.ok(fs.readFileSync(log).equals(before));
});

test("Grok consult and write launches deny reads of managed and user logs", (t) => {
  const { root } = fixture(t);
  const home = path.join(root, "managed-home");
  const userHome = path.join(root, "user-home");
  for (const mode of ["consult", "write"]) {
    const args = buildGrokArgs({ mode, paths: { home, userHome, auth: path.join(userHome, "auth.json") } });
    const denyRules = args.flatMap((arg, index) => arg === "--deny" ? [args[index + 1]] : []);
    for (const directory of [home, userHome, "**/.grok"]) assert.ok(denyRules.includes(`Read(${directory}/logs/**)`));
  }
});
