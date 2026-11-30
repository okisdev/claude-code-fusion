import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { processGroupAlive } from "./process-identity.mjs";

const worker = fileURLToPath(import.meta.url);
const killGraceMs = 1_000;

function supervise({ command, args, cwd, env, stdio, timeout, maxBuffer }) {
  const child = spawn(command, args, { cwd, env, stdio, detached: true });
  const output = { stdout: "", stderr: "" };
  let error;
  let killTimer;
  let drainTimer;

  return new Promise((resolve) => {
    function finish() {
      clearTimeout(deadline);
      clearTimeout(killTimer);
      clearTimeout(drainTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      resolve({ ...output, status: child.exitCode, error });
    }

    function signalGroup(signal) {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); } catch {}
    }

    function terminate(failure) {
      if (error) return;
      error = failure;
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => {
        signalGroup("SIGKILL");
        drainTimer = setTimeout(finish, 250);
      }, killGraceMs);
    }

    const deadline = setTimeout(() => terminate({
      message: `Command timed out after ${timeout}ms`, code: "ETIMEDOUT"
    }), timeout);
    for (const stream of ["stdout", "stderr"]) {
      let bytes = 0;
      child[stream]?.setEncoding("utf8").on("data", (chunk) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > maxBuffer) {
          terminate({ message: `Command output exceeded ${maxBuffer} bytes`, code: "ENOBUFS" });
          return;
        }
        output[stream] += chunk;
      });
    }
    child.once("error", (failure) => {
      error = { message: failure.message, ...failure };
      finish();
    });
    child.once("close", () => {
      if (!killTimer || drainTimer || !processGroupAlive(child.pid)) finish();
    });
  });
}

export function spawnSyncGroup(command, args, { cwd, env, stdio = ["ignore", "pipe", "pipe"], timeout, maxBuffer = 1024 * 1024 }) {
  const result = spawnSync(process.execPath, [worker], {
    input: JSON.stringify({ command, args, cwd, env, stdio, timeout, maxBuffer }),
    encoding: "utf8",
    timeout: timeout + killGraceMs + 5_000,
    killSignal: "SIGKILL",
    maxBuffer: 16 * maxBuffer + 4096
  });
  if (result.error) return { error: result.error };
  if (result.status !== 0) return { error: new Error(result.stderr.trim() || "Process group supervisor failed") };
  return JSON.parse(result.stdout);
}

if (process.argv[1] === worker) {
  const result = await supervise(JSON.parse(fs.readFileSync(0, "utf8")));
  process.stdout.write(JSON.stringify(result));
}
