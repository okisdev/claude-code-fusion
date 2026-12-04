const PATTERN_ENV = "FUSION_VERIFICATION_PATTERN";
const PATTERN_MAX_LENGTH = 512;
const COMMAND_MAX_LENGTH = 16384;

const WRAPPER_HEADS = new Set(["time", "nice", "command", "npx", "bunx", "uvx", "dotenv", "cross-env", "env"]);
const WRAPPER_SUBCOMMANDS = new Map([
  ["npm", new Set(["exec"])],
  ["pnpm", new Set(["exec", "dlx"])],
  ["yarn", new Set(["exec", "dlx"])],
  ["bun", new Set(["x", "run"])],
  ["uv", new Set(["run"])],
  ["poetry", new Set(["run"])],
  ["pipenv", new Set(["run"])],
  ["rye", new Set(["run"])],
  ["hatch", new Set(["run"])],
  ["mise", new Set(["exec", "run"])]
]);

const NAVIGATION_HEADS = new Set(["cd", "pushd", "popd", "export", "set", "source", "."]);

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun", "deno"]);
const MUTATING_SUBCOMMANDS = new Set([
  "add",
  "create",
  "dedupe",
  "i",
  "init",
  "install",
  "link",
  "outdated",
  "pack",
  "publish",
  "remove",
  "rm",
  "uninstall",
  "unlink",
  "up",
  "update",
  "upgrade",
  "why"
]);

const VERIFICATION_SCRIPTS = new Set([
  "build",
  "check",
  "checks",
  "coverage",
  "lint",
  "spec",
  "test",
  "tests",
  "type-check",
  "typecheck",
  "types",
  "unit",
  "verify"
]);
const VERIFICATION_SCRIPT_PREFIX = /^(?:test|tests|spec|unit|lint|check|typecheck|type-check|verify|coverage|e2e)[:._-]/;

const UNCONDITIONAL_RUNNERS = new Set([
  "ava",
  "ctest",
  "eslint",
  "jest",
  "mocha",
  "mypy",
  "nox",
  "oxlint",
  "phpstan",
  "phpunit",
  "psalm",
  "pyright",
  "pytest",
  "rspec",
  "rubocop",
  "shellcheck",
  "stylelint",
  "tap",
  "tox",
  "tsc",
  "tsd",
  "tsgo",
  "vitest"
]);

const CONDITIONAL_RUNNERS = new Map([
  ["bazel", new Set(["test"])],
  ["biome", new Set(["check", "ci", "lint"])],
  ["cargo", new Set(["check", "clippy", "nextest", "test"])],
  ["cypress", new Set(["run"])],
  ["deno", new Set(["check", "lint", "test"])],
  ["dotnet", new Set(["test"])],
  ["flutter", new Set(["analyze", "test"])],
  ["go", new Set(["test", "vet"])],
  ["gradle", new Set(["check", "test"])],
  ["gradlew", new Set(["check", "test"])],
  ["just", new Set(["check", "ci", "lint", "test", "typecheck", "verify"])],
  ["make", new Set(["check", "ci", "lint", "test", "typecheck", "verify"])],
  ["mvn", new Set(["test", "verify"])],
  ["mvnw", new Set(["test", "verify"])],
  ["playwright", new Set(["test"])],
  ["rake", new Set(["spec", "test"])],
  ["ruff", new Set(["check"])],
  ["swift", new Set(["build", "test"])],
  ["xcodebuild", new Set(["test"])]
]);

const FLAG_GATED_RUNNERS = new Map([
  ["node", new Set(["--test"])],
  ["prettier", new Set(["--check", "-c"])]
]);

const PASS_SUMMARY_PATTERNS = [
  /^\s*(?:Test Files|Tests)\s+\d+\s+passed\b/im,
  /^\s*Tests:\s*.*\b\d+\s+passed,\s+\d+\s+total\b/im,
  /\b\d+\s+passed\s+in\s+\S+/i,
  /^\s*test result:\s+ok\.[^\r\n]*\b0\s+failed\b[^\r\n]*$/im,
  /^\s*(?:ℹ\s+)?fail\s+0\b/im
];

const FAILURE_SUMMARY_PATTERNS = [
  /^\s*(?:✖\s|not ok\b)/im,
  /^\s*(?:ℹ\s+|#\s+)fail\s+[1-9]\d*\b/im,
  /[1-9]\d*\s+fail(?:ed|ures?)\b/i,
  /^\s*FAIL\b/m,
  /[1-9]\d*\s+error(s)?\b/i
];

function commandHead(token) {
  const withoutPath = token.split("/").pop() ?? token;
  return withoutPath.toLowerCase();
}

function stripLeadingAssignments(command) {
  return command.replace(/^(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:[^\s'"\\]|\\.|'[^']*'|"[^"]*")*\s+)+/, "");
}

function stripOutputRedirections(command) {
  const redirections = /('[^']*'|"(?:\\.|[^"\\])*"|\\.)|(?:(?<!\S)\d+|&)?>>?[ \t]*(?:&\d+|'[^']*'|"(?:\\.|[^"\\])*"|(?:\\.|[^\s'"\\;&|<>()`])+)(?=\s|$)/g;
  return command.replace(redirections, (match, literal) => literal ?? " ").trim();
}

function isEnvAssignment(token) {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function tokenize(segment) {
  return segment
    .split(/\s+/)
    .filter((token) => token.length > 0 && !isEnvAssignment(token));
}

function stripTimeout(tokens) {
  let index = 1;
  while (index < tokens.length) {
    const flag = tokens[index].toLowerCase();
    if (["--preserve-status", "--foreground", "--verbose", "-v"].includes(flag)) {
      index += 1;
    } else if (["-k", "--kill-after", "-s", "--signal"].includes(flag)) {
      index += 2;
    } else if (/^(?:-k|-s).+/.test(flag) || /^--(?:kill-after|signal)=.+/.test(flag)) {
      index += 1;
    } else {
      break;
    }
  }
  return /^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/.test(tokens[index] ?? "") ? tokens.slice(index + 1) : tokens;
}

function stripWrappers(tokens) {
  let current = tokens;
  for (let depth = 0; depth < 4 && current.length > 0; depth += 1) {
    const head = commandHead(current[0]);
    if (head === "timeout") {
      const next = stripTimeout(current);
      if (next === current) {
        return current;
      }
      current = next;
      continue;
    }
    if (WRAPPER_HEADS.has(head)) {
      current = current.slice(1);
      continue;
    }
    const subcommands = WRAPPER_SUBCOMMANDS.get(head);
    if (!subcommands) {
      return current;
    }
    const index = current.findIndex((token, position) => position > 0 && subcommands.has(token.toLowerCase()));
    if (index === -1) {
      return current;
    }
    if (head === "bun" && current[index].toLowerCase() === "run") {
      return current;
    }
    current = current.slice(index + 1);
  }
  return current;
}

function isVerificationScript(token) {
  const name = token?.toLowerCase();
  return Boolean(name && (VERIFICATION_SCRIPTS.has(name) || VERIFICATION_SCRIPT_PREFIX.test(name)));
}

function positionalTokens(tokens) {
  const positionals = [];
  for (const token of tokens.slice(1)) {
    if (token === "--") {
      break;
    }
    if (!token.startsWith("-")) {
      positionals.push(token.toLowerCase());
    }
  }
  return positionals;
}

function matchesPackageManager(head, tokens) {
  if (!PACKAGE_MANAGERS.has(head)) {
    return false;
  }
  const positionals = positionalTokens(tokens);
  if (positionals.some((token) => MUTATING_SUBCOMMANDS.has(token))) {
    return false;
  }
  return positionals.some(
    (token) =>
      isVerificationScript(token) ||
      UNCONDITIONAL_RUNNERS.has(commandHead(token))
  );
}

function matchesRunner(head, tokens) {
  if (head === "turbo") {
    return isVerificationScript(tokens[tokens[1]?.toLowerCase() === "run" ? 2 : 1]);
  }
  if (head === "nx") {
    const subcommand = tokens[1]?.toLowerCase();
    if (subcommand === "run") {
      const target = tokens[2]?.split(":")[1];
      return isVerificationScript(target);
    }
    if (subcommand === "run-many" || subcommand === "affected") {
      const targetIndex = tokens.findIndex((token, index) => index > 1 && (token === "-t" || token === "--target"));
      const assigned = tokens.slice(2).find((token) => token.startsWith("--target=") || token.startsWith("-t="));
      return isVerificationScript(targetIndex === -1 ? assigned?.split("=")[1] : tokens[targetIndex + 1]);
    }
    return isVerificationScript(subcommand);
  }
  if (head === "git" && tokens[1]?.toLowerCase() === "diff" && tokens.slice(2).includes("--check")) {
    return true;
  }
  if ((head === "python" || head === "python3") && tokens[1] === "-m" && tokens[2]?.toLowerCase() === "pytest") {
    return true;
  }
  if (UNCONDITIONAL_RUNNERS.has(head)) {
    return true;
  }
  const conditional = CONDITIONAL_RUNNERS.get(head);
  if (conditional) {
    return positionalTokens(tokens).some((token) => conditional.has(token));
  }
  const flags = FLAG_GATED_RUNNERS.get(head);
  if (flags) {
    return tokens.slice(1).some((token) => flags.has(token.toLowerCase()));
  }
  return false;
}

function customPattern(env) {
  const raw = env[PATTERN_ENV];
  if (typeof raw !== "string" || !raw.trim() || raw.length > PATTERN_MAX_LENGTH) {
    return null;
  }
  try {
    return new RegExp(raw.trim());
  } catch {
    return null;
  }
}

function isVerificationSegment(segment, pattern) {
  if (pattern?.test(segment)) {
    return true;
  }
  const tokens = stripWrappers(tokenize(stripLeadingAssignments(stripOutputRedirections(segment))));
  if (tokens.length === 0) {
    return false;
  }
  const head = commandHead(tokens[0]);
  if (NAVIGATION_HEADS.has(head)) {
    return false;
  }
  return matchesPackageManager(head, tokens) || matchesRunner(head, tokens);
}

function splitCommand(command) {
  const segments = [];
  let start = 0;
  let separator = null;
  let quote = null;
  let escaped = false;
  let wordStart = true;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      wordStart = false;
      continue;
    }
    if (quote) {
      if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "\"" || character === "'") {
      quote = character;
      wordStart = false;
      continue;
    }
    if (character === "#" && wordStart) {
      const segment = command.slice(start, index).trim();
      if (segment) segments.push({ command: segment, separator });
      const newline = command.indexOf("\n", index);
      if (newline === -1) {
        if (!segment && separator) segments.push({ command: "", separator });
        return segments;
      }
      if (segment) separator = "\n";
      index = newline;
      start = index + 1;
      continue;
    }
    const twoCharacterSeparator = command.slice(index, index + 2);
    const separatorLength = twoCharacterSeparator === "&&" || twoCharacterSeparator === "||" ? 2 : character === "|" || character === ";" || character === "\n" || character === "\r" ? 1 : 0;
    if (separatorLength === 0) {
      wordStart = /\s/.test(character);
      continue;
    }
    const segment = command.slice(start, index).trim();
    if (segment) {
      segments.push({ command: segment, separator });
    }
    separator = twoCharacterSeparator === "&&" || twoCharacterSeparator === "||" ? twoCharacterSeparator : character;
    index += separatorLength - 1;
    while (index + 1 < command.length && /\s/.test(command[index + 1])) index += 1;
    start = index + 1;
    wordStart = true;
  }
  const segment = command.slice(start).trim();
  if (segment || separator) {
    segments.push({ command: segment, separator });
  }
  return segments;
}

function commandSegments(command) {
  const segments = splitCommand(command);
  let pipefail = false;
  let unconditionalPipefail = false;
  return segments.map((segment, index) => {
    const newList = segment.separator === null || [";", "\n", "\r"].includes(segment.separator);
    if (newList || segment.separator === "||") pipefail = unconditionalPipefail;
    if (segment.separator !== "|" && segments[index + 1]?.separator !== "|") {
      if (/^set\s+-[eux]*o\s+pipefail$/.test(segment.command) && segment.separator !== "||") {
        pipefail = true;
        if (newList) unconditionalPipefail = true;
      } else if (/^(?:(?:builtin|command)\s+)*(?:set|shopt|source|\.|eval)\s/.test(segment.command) && !/^set(?:\s+-[eux]+)+$/.test(segment.command)) {
        pipefail = false;
        unconditionalPipefail = false;
      }
    }
    const previous = segments[index - 1];
    const conditional = segment.separator === "||" && !(previous?.command === "false" && previous.separator !== "||" && previous.separator !== "|");
    return { ...segment, pipefail, conditional };
  });
}

function verificationCommand(command, env = process.env) {
  if (typeof command !== "string") {
    return { recognized: false, observable: false };
  }
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > COMMAND_MAX_LENGTH) {
    return { recognized: false, observable: false };
  }
  const segments = commandSegments(trimmed).filter((segment) => segment.command);
  const pattern = customPattern(env);
  const matchingSegments = segments.map((segment) => isVerificationSegment(segment.command, pattern));
  const lastVerificationIndex = matchingSegments.lastIndexOf(true);
  return {
    recognized: lastVerificationIndex !== -1,
    needsPipefail: matchingSegments.some((matches, index) => matches && segments[index + 1]?.separator === "|" && !segments[index].pipefail),
    observable: lastVerificationIndex !== -1 && !segments[lastVerificationIndex].conditional && segments.slice(lastVerificationIndex + 1).every(
      (segment) => segment.separator === "&&" || (segment.separator === "|" && segment.pipefail)
    )
  };
}

function isVerificationCommand(command, env = process.env) {
  return verificationCommand(command, env).recognized;
}

function appendToolResponseText(value, parts, depth = 0) {
  if (typeof value === "string") {
    parts.push(value);
    return;
  }
  if (!value || typeof value !== "object" || depth >= 4) {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      appendToolResponseText(entry, parts, depth + 1);
    }
    return;
  }
  for (const key of ["output", "stdout", "text", "content", "result", "toolUseResult"]) {
    appendToolResponseText(value[key], parts, depth + 1);
  }
}

function verificationOutputSummary(toolResponse) {
  if (
    !toolResponse ||
    typeof toolResponse !== "object" ||
    Array.isArray(toolResponse) ||
    verificationResponseFailed(toolResponse)
  ) {
    return { passes: false, fails: false };
  }
  const parts = [];
  appendToolResponseText(toolResponse, parts);
  const output = parts.join("\n");
  return {
    passes: PASS_SUMMARY_PATTERNS.some((pattern) => pattern.test(output)),
    fails: FAILURE_SUMMARY_PATTERNS.some((pattern) => pattern.test(output))
  };
}

function verificationResponseFailed(toolResponse) {
  return Boolean(toolResponse.is_error) || Boolean(toolResponse.isError) || Boolean(toolResponse.interrupted) ||
    ["exitCode", "exit_code", "code", "returnCode"].some((key) =>
      typeof toolResponse[key] === "number" && toolResponse[key] !== 0
    );
}

function verificationResult(verification, toolResponse) {
  if (!verification.recognized || !toolResponse || typeof toolResponse !== "object" || Array.isArray(toolResponse)) {
    return null;
  }
  if ([toolResponse, toolResponse.toolUseResult].some((result) => result && typeof result === "object" && (
    verificationResponseFailed(result) || result.backgroundTaskId != null || result.isAsync === true ||
    result.status === "async_launched" || result.timedOutAfterMs != null ||
    Object.entries(result).some(([key, value]) => key.startsWith("backgrounded") && value === true)
  ))) {
    return null;
  }
  const summary = verificationOutputSummary(toolResponse);
  if (summary.fails) {
    return null;
  }
  return { evidence: verification.observable ? "exit-status" : summary.passes ? "output-summary" : null, needsPipefail: verification.needsPipefail };
}

function verificationEvidence(command, toolResponse, env = process.env) {
  return verificationResult(verificationCommand(command, env), toolResponse)?.evidence ?? null;
}

export {
  appendToolResponseText,
  commandSegments,
  stripLeadingAssignments,
  isVerificationCommand,
  verificationCommand,
  verificationEvidence,
  verificationResult,
  stripOutputRedirections,
  verificationResponseFailed
};
