import { resolveCommandTransport } from "./raw-transport.mjs";

export function executionTimeoutMs(foregroundTimeoutMs, backgroundShell = false) {
  return backgroundShell ? 900000 : foregroundTimeoutMs;
}

const TRANSPORT_LEADING_FLAGS = ["--transport-default-write", "--transport-background-shell"];

export function resolveExecutionTransport(command, rawArgv, backgroundShellCommands = ["task"], transportOptions = {}) {
  const flags = rawArgv.filter((value) => TRANSPORT_LEADING_FLAGS.includes(value));
  const rest = rawArgv.filter((value) => !TRANSPORT_LEADING_FLAGS.includes(value));
  const argv = rest.length === 2 && rest[0] === "--raw-args-token" && new Set(flags).size === flags.length ? [...flags, ...rest] : rawArgv;
  const leading = [];
  while (leading.length < TRANSPORT_LEADING_FLAGS.length && TRANSPORT_LEADING_FLAGS.includes(argv[leading.length]) && !leading.includes(argv[leading.length])) {
    leading.push(argv[leading.length]);
  }
  if (!backgroundShellCommands.includes(command) || !leading.includes("--transport-background-shell")) {
    return { ...resolveCommandTransport(argv, transportOptions), backgroundShell: false };
  }
  const defaultWrite = leading.includes("--transport-default-write") ? ["--transport-default-write"] : [];
  const transportArgv = [...defaultWrite, ...argv.slice(leading.length)];
  if (transportArgv[defaultWrite.length] !== "--raw-args-token") {
    throw Object.assign(new Error("The background shell transport option requires a raw argument token."), { failureKind: "input" });
  }
  return { ...resolveCommandTransport(transportArgv, transportOptions), backgroundShell: true };
}
