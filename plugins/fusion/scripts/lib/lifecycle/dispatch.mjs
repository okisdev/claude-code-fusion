import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BREADTH_ENGINE_IDS, ENGINES, ENGINE_ID_ALTERNATION, PEER_JOB_FOOTER_AGENTS, PEER_RESCUE_AGENT_NAMES, engineDisplayName, engineForAgentType, engineRoleFromBrief, fixedEnginePool, roleSubstituteText, routedEngineIds } from "../engines.mjs";
import { readModelRoutingFile, readRoutingDefaults, resolveModelRoutingPath } from "../model-table.mjs";
import { isOverPace, NEAR_EXHAUSTION_PERCENT, quotaResults } from "../quota.mjs";
import { newestEngineCompanion } from "../engine-acceptance.mjs";
import { engineHealth, readEngineHealthRecords } from "../engine-health.mjs";
import { readEngineJobRecord } from "../engine-job-state.mjs";
import { engineCliAvailable } from "../../breaker-check.mjs";
import { tagMessage } from "../user-messages.mjs";
import { latestContextTokens } from "../guard/transcript.mjs";
import { isVerificationCommand } from "../verification-command.mjs";
import { canonicalWorkerAgentType, claudeModelFamily, createWorkerRecord, createWorkerTaskId, readPeerCapacityReservations, readWorkerRecord, readWorkerRecords, updateWorkerSessionState, withPeerCapacityReservations, workerRecordFile, writePrivateText, WORKER_TERMINAL_STATUSES } from "../worker-state.mjs";
import { workerLimits } from "./budget.mjs";
import { parentTranscriptByteSize, sessionRecords, updateLifecycleWorkerRecord } from "./records.mjs";
import { withClaudeQuotaFailure } from "./collection.mjs";
import { finalAssistantTextFromTranscript } from "./notifications.mjs";
import { PARENT_CONTEXT_ADVISORY_TOKENS_ENV, VERIFICATION_MANIFEST_ENV, DEFAULT_BRIEF_MAX_BYTES, SIZING_ADVISORY_BYTES, DEFAULT_PARENT_CONTEXT_ADVISORY_TOKENS, BRIEF_AGENTS } from "./constants.mjs";

function allowAgentWithTaskId(toolInput, taskId, additionalContext = null) {
  const prompt = promptText(toolInput);
  const marker = `fusion-task-id: ${taskId}`;
  const lines = prompt.split(/\r?\n/).filter((line) => !/^fusion-task-id:\s*/i.test(line.trim()));
  const firstNonBlankLine = lines.findIndex((line) => line.trim());
  lines.splice(/^fusion-brief\s*:\s*v1\.?$/i.test(lines[firstNonBlankLine]?.trim() ?? "") ? firstNonBlankLine + 1 : 0, 0, marker);
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { ...toolInput, prompt: lines.join("\n") }, ...(additionalContext ? { additionalContext } : {}) } };
}

function promptText(toolInput) {
  return typeof toolInput?.prompt === "string" ? toolInput.prompt : "";
}

function briefEnvelope(prompt) {
  const lines = prompt.trimStart().split(/\r?\n/);
  const end = lines.findIndex((line) => !line.trim());
  return lines.slice(0, end < 0 ? lines.length : end).map((line) => line.trim());
}

function leadingCompanionOptions(prompt) {
  const tokens = [...prompt.matchAll(/(?:[^\s"'\\]|\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')+/g)];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index][0];
    if (token === "--") {
      return { options: tokens.slice(0, index).map((entry) => entry[0]), brief: prompt.slice(tokens[index].index + 2).trimStart(), separated: true };
    }
    if (!/^--[a-z][\w-]*(?:=.+)?$/i.test(token)) {
      return { options: tokens.slice(0, index).map((entry) => entry[0]), brief: prompt, separated: false };
    }
    if (!token.includes("=") && tokens[index + 1] && !tokens[index + 1][0].startsWith("--")) {
      index += 1;
    }
  }
  return { options: tokens.map((entry) => entry[0]), brief: prompt, separated: false };
}

function optionValue(options, name) {
  const index = options.findIndex((option) => option === name || option.startsWith(`${name}=`));
  if (index < 0) {
    return null;
  }
  const value = options[index] === name ? options[index + 1] ?? "" : options[index].slice(name.length + 1);
  return value.replace(/^(["'])(.*)\1$/s, "$2");
}

function dispatchEngineChoice(engine, prompt, env, records = null) {
  const { options, brief } = leadingCompanionOptions(prompt);
  const defaults = readRoutingDefaults(env, { warn: null })[engine];
  const role = engineRoleFromBrief(engine, brief);
  const explicitModel = optionValue(options, "--model");
  const choice = explicitModel === null ? defaults?.[role] : Object.values(defaults ?? {}).find((row) => row.model === explicitModel) ??
    readModelRoutingFile(resolveModelRoutingPath(env), { env }).data?.models.find((row) => row.lane === engine && row.id === explicitModel);
  const model = explicitModel ?? choice?.model ?? null;
  if (choice) return { model, pool: choice.pool };
  if (!model) return { model, pool: fixedEnginePool(engine) };
  records ??= readEngineHealthRecords(env);
  const pool = (records.engines.get(engine) ?? [])
    .filter((record) => [record.requestedModel, record.resolvedModel, record.model].includes(model) && record.billingPool)
    .sort((left, right) => Date.parse(right.finishedAt ?? right.updatedAt ?? "") - Date.parse(left.finishedAt ?? left.updatedAt ?? ""))[0]?.billingPool ?? fixedEnginePool(engine);
  return { model, pool };
}

function breadthBriefNeedsNetwork(brief) {
  const inlineText = /^\s*(?:[-*]\s+|#{1,6}\s+)?(?:github\s+)?(?:issue|pr|pull request)\s+(?:text|body)(?:\s*\(\s*#?(\d+)\s*\)|\s+#?(\d+))?\s*:\s*\S/i;
  const ghCommand = /\b(?:run|use|execute|invoke|call)\s+`?gh(?![\w-])|`gh\s+(?=\S)|\bgh\s+(?:issue|pr|api)\b/;
  const urlRequest = /\b(?:fetch|open|visit|browse|download|retrieve|read|look up|curl|wget|webfetch)\s+(?:(?:(?:the|this|that)\s+)?(?:url|link|page)\s+|[\w -]+?\s+(?:at|from|of)\s+)?[<`"']*(?:\[[^\]]+\]\()?https?:\/\//;
  const fetchRequest = /\b(?:fetch|download)\s+[^;]*?\bfrom\s+(?:the\s+)?(?:network|internet|web|github)\b|\b(?:fetch|open)\s+(?:(?:the|this|that)\s+)?(?:url|link)\b(?=\s*(?:$|[:<`]|(?:above|below)\b))|\b(?:use|call|run|invoke)\s+`?webfetch\b/;
  const issueRequest = /\b(?:read|open|fetch|inspect|view|review|look up|check|retrieve)\s+(?:the\s+)?(?:github\s+)?(?:issue|pr|pull request)\s+(?:[\w.-]+\/[\w.-]+(?=#))?#?(?<issueNumber>\d+)\b/;
  const request = new RegExp([ghCommand, urlRequest, fetchRequest, issueRequest].map((pattern) => pattern.source).join("|"), "gi");
  const negation = /\b(?:not|never|don['’]t|avoid|without)\b/i;
  const inlineIssues = new Set();
  const instructions = brief.split(/\r?\n/).filter((line) => {
    const text = line.match(inlineText);
    const number = text?.[1] ?? text?.[2];
    if (number) inlineIssues.add(number);
    return !text && !/^\s*>/.test(line);
  });
  return instructions.some((line) => line.split(/[|·;]|[.!?,](?=\s)|\s+\b(?:but|then|instead)\s+/i).some((clause) =>
    [...clause.matchAll(request)].some((match) => !negation.test(clause.slice(0, match.index)) && !inlineIssues.has(match.groups.issueNumber))));
}

function validatePeerBrief(engine, prompt) {
  const { options, brief } = leadingCompanionOptions(prompt);
  if (BREADTH_ENGINE_IDS.includes(engine) && breadthBriefNeedsNetwork(brief)) {
    return { ok: false, reason: "Inline the issue or PR text in the brief. This engine has no gh login, and a fetch ends the job." };
  }
  if (options.includes("--write")) return { ok: true };

  const [header, ...lines] = brief.trimStart().split(/\r?\n/);
  if (!/\bread[ -]only\b/i.test(header) && !ENGINES[engine].consultOnlyRoles.includes(engineRoleFromBrief(engine, brief))) {
    return { ok: true };
  }

  const destination = String.raw`\s+(?:at|to)\s+[\x60"'(]*~?\/`;
  const writeRequest = new RegExp(String.raw`\b(?:write|save|put)(?:\s+(?!(?:at|to|from|after|before|using|based|about|by|in|of|for|on|with|and|or)\b)[\w-]+)*${destination}`, "gi");
  const writtenReport = new RegExp(String.raw`^(?:please\s+)?(?:(?:provide|deliver|produce|return)\s+)?(?:(?:a|the)\s+)?written\s+(?:reports?|files?)${destination}`, "i");
  const negation = /\b(?:not|never|don['’]t)\s+(?:ever\s+)?(?:(?:write|save|put)\s+(?:or|and)\s+)*$/i;
  const acceptance = lines.filter((line) => /^\s*acceptance\s*:/i.test(line));
  const asksForFile = [header, ...acceptance].some((line) =>
    line.split(/[|·;]|[.!?,](?=\s)|\s+\b(?:but|then)\s+/i).some((part) => {
      const clause = part.trim().replace(/^acceptance\s*:\s*/i, "");
      return writtenReport.test(clause) ||
        [...clause.matchAll(writeRequest)].some((match) => !negation.test(clause.slice(0, match.index)));
    }));
  if (asksForFile) {
    return { ok: false, reason: "Read only peers cannot write files. Ask for the findings inline in the final answer and save them yourself." };
  }
  return { ok: true };
}

function pathInside(child, parent) {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function worktreeContext(cwd) {
  const normalized = path.resolve(cwd);
  const marker = `${path.sep}.claude${path.sep}worktrees${path.sep}`;
  const markerIndex = normalized.indexOf(marker);
  if (markerIndex < 0) return null;
  const repoRoot = normalized.slice(0, markerIndex) || path.parse(normalized).root;
  const topic = normalized.slice(markerIndex + marker.length).split(path.sep)[0];
  if (!topic) return null;
  return { repoRoot, worktree: path.join(repoRoot, ".claude", "worktrees", topic) };
}

function canonicalPath(named) {
  const resolved = path.resolve(named);
  const missing = [];
  let existing = resolved;
  while (!fs.existsSync(existing)) {
    missing.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  try {
    return path.join(fs.realpathSync(existing), ...missing);
  } catch {
    return resolved;
  }
}

function absolutePathsInBrief(brief) {
  const urls = [...brief.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>()[\]{}|]+/gi)]
    .map((match) => ({ index: match.index, end: match.index + match[0].length }));
  const found = [];
  for (const match of brief.matchAll(/(^|[\s(=:])(["'`]?)(\/[^\s"'`<>()[\]{}|]+)/g)) {
    const index = match.index + match[1].length + match[2].length;
    if (urls.some(({ index: start, end }) => index >= start && index < end)) continue;
    const value = match[3].replace(/[.,:;!?]+$/, "");
    if (value.length > 1) found.push({ value, index });
  }
  return found.sort((left, right) => left.index - right.index).map(({ value }) => value);
}

function worktreeMainCheckoutViolation(prompt, cwd) {
  const { options, brief } = leadingCompanionOptions(prompt);
  if (!options.includes("--write") && !options.includes("--transport-default-write")) return null;
  const contexts = [worktreeContext(cwd), worktreeContext(canonicalCwd(cwd))].filter(Boolean);
  if (contexts.length === 0) return null;
  for (const named of absolutePathsInBrief(brief)) {
    const lexical = path.resolve(named);
    const forms = [...new Set([lexical, canonicalPath(lexical)])];
    const context = contexts.find((candidate) => forms.some((resolved) => pathInside(resolved, candidate.repoRoot) && !pathInside(resolved, candidate.worktree)));
    if (context) {
      return `This brief names ${named}, which is in the main checkout, but the package runs in ${context.worktree}; name paths relative to the worktree.`;
    }
  }
  return null;
}

function engineInfraDenial(sessionId, agentType, userText, env, now = Date.now(), prompt = "", model = null, dispatchRecord = null) {
  if (!dispatchRecord && PEER_RESCUE_AGENT_NAMES.has(agentType)) {
    const validation = validatePeerBrief(engineForAgentType(agentType), prompt);
    if (!validation.ok) return tagMessage("worker-lifecycle.brief-validation-deny", validation.reason);
  }
  model ??= dispatchRecord?.resolvedModel ?? dispatchRecord?.requestedModel;
  const canonical = canonicalWorkerAgentType(agentType);
  if (canonical && canonical !== "fusion:job-collector") {
    const name = canonical.slice(canonical.indexOf(":") + 1);
    if (new RegExp(String.raw`\b(?:fusion:)?${name}\b`, "i").test(userText ?? "")) return null;
    const requestedFamily = claudeModelFamily(model, env);
    const limits = sessionRecords(sessionId, env)
      .filter((record) => canonicalWorkerAgentType(record.agentType) === canonical && WORKER_TERMINAL_STATUSES.has(record.transportStatus) && record.failureKind === "quota" && record.infraFailure === true && Date.parse(record.finishedAt ?? "") <= now)
      .map((record) => {
        const reset = Date.parse(record.quotaResetAt ?? "");
        let family = claudeModelFamily(record.quotaModelFamily);
        if (!family) {
          family = withClaudeQuotaFailure(record, finalAssistantTextFromTranscript(record.transcriptPath), new Date(now).toISOString()).quotaModelFamily ?? claudeModelFamily(record.resolvedModel) ?? claudeModelFamily(record.requestedModel);
          if (family) {
            const migrated = updateLifecycleWorkerRecord(record.taskId, env, (current) => current?.failureKind === "quota" && WORKER_TERMINAL_STATUSES.has(current.transportStatus) && !claudeModelFamily(current.quotaModelFamily) ? { ...current, quotaModelFamily: family } : null);
            family = claudeModelFamily(migrated?.quotaModelFamily) ?? family;
          }
        }
        return { record, family, reset: Number.isFinite(reset) ? reset : Date.parse(record.finishedAt) + 60 * 60 * 1000 };
      })
      .filter(({ reset }) => reset > now)
      .sort((left, right) => right.reset - left.reset);
    const limited = limits.find(({ family }) => !requestedFamily || !family || family === requestedFamily);
    if (!limited) return null;
    const familyName = limited.family ? limited.family[0].toUpperCase() + limited.family.slice(1) : "Claude";
    const reset = limited.record.quotaResetText ? `${limited.record.quotaResetText} (${new Date(limited.reset).toISOString()})` : `${new Date(limited.reset).toISOString()} (1 hour fallback)`;
    const opusFamily = claudeModelFamily("opus", env);
    const fallback = opusFamily === "opus" && limited.family && limited.family !== opusFamily && !limits.some(({ family }) => !family || family === opusFamily)
      ? "; rerun with model: opus to use Opus 5.5 meanwhile."
      : limited.family ? "; rerun with model set to a different available Claude family meanwhile." : ".";
    return tagMessage("worker-lifecycle.engine-infra-deny", `${familyName} usage limit until ${reset}${fallback} Route this package to another agent type, or name ${name} to retry.`);
  }
  const engine = engineForAgentType(agentType);
  if (!engine || new RegExp(String.raw`\b(?:${engine}|${engineDisplayName(engine)})\b`, "i").test(userText ?? "")) {
    return null;
  }
  const mode = dispatchRecord
    ? dispatchRecord.mode === "write" || (!dispatchRecord.mode && dispatchRecord.packageType === "implementation") ? "write" : "consult"
    : fallbackPackageType(agentType, prompt) === "implementation" ? "write" : "consult";
  const records = readEngineHealthRecords(env, now);
  const pool = dispatchRecord ? dispatchRecord.peerBillingPool ?? dispatchRecord.billingPool ?? null : dispatchEngineChoice(engine, prompt, env, records).pool;
  const health = engineHealth(engine, mode, pool, { env, now, sessionId, records });
  if (health.healthy) return null;
  const role = engineRoleFromBrief(engine, leadingCompanionOptions(prompt).brief);
  const substitute = role ? roleSubstituteText(engine, [role]) : "";
  const substituteText = substitute ? ` Substitute: ${substitute}.` : "";
  if (health.blockers.length > 0) {
    return tagMessage("worker-lifecycle.engine-infra-deny", `${engineDisplayName(engine)} ${mode} runs are blocked on this host: ${health.blockers.map((blocker) => `${blocker.kind}: ${blocker.message}`).join("; ")}${substituteText} Route this package to another eligible lane, or name the engine to retry.`);
  }
  const elapsedMs = now - health.failures[0].timestamp;
  const elapsedMinutes = Math.floor(elapsedMs / 60_000);
  const remainingMinutes = Math.ceil((health.until - now) / 60_000);
  return tagMessage("worker-lifecycle.engine-infra-deny", `${engineDisplayName(engine)} failed with failure: ${health.reason} ${elapsedMinutes} minutes ago in this session.${substituteText} Route this package to another eligible lane. It reopens after ${remainingMinutes} minutes or after you name the engine in a message.`);
}

const PEER_ROLE_HEADER = new RegExp(`^lane:|(?:^|[|·,;]\\s*)(?:${ENGINE_ID_ALTERNATION})-role:`, "i");
const PEER_JOB_ID_PATTERN = /^[a-f0-9]{32}$/;
const PEER_JOB_TERMINAL_STATUSES = new Set(["done", "error", "cancelled"]);
const PEER_CONTINUATION_DENIAL = "No resumable peer session was found for this wrapper; restate the full brief with its leading options, or pass --fresh.";
const PEER_CONTINUATION_CWD_DENIAL = "This follow up names a different --cwd than the session it continues; pass --fresh or drop --cwd.";

function hasContinuationControlOption(options) {
  return options.some((option) => option === "--resume" || option.startsWith("--resume=") ||
    option === "--resume-last" || option.startsWith("--resume-last=") ||
    option === "--fresh" || option.startsWith("--fresh="));
}

function latestPeerJobId(record) {
  if (PEER_JOB_ID_PATTERN.test(record?.peerJobId ?? "")) return record.peerJobId;
  if (Array.isArray(record?.continuations)) {
    for (let index = record.continuations.length - 1; index >= 0; index -= 1) {
      const jobId = record.continuations[index]?.peerJobId;
      if (PEER_JOB_ID_PATTERN.test(jobId ?? "")) return jobId;
    }
  }
  const listedJobIds = Array.isArray(record?.peerJobIds) ? record.peerJobIds.filter((jobId) => PEER_JOB_ID_PATTERN.test(jobId ?? "")) : [];
  return listedJobIds.length === 1 ? listedJobIds[0] : null;
}

function rawCompanionOptionValue(value) {
  if ((value.includes('"') && value.includes("'")) || value.endsWith("\\")) {
    return null;
  }
  if (!/[\s"']/.test(value)) {
    return value;
  }
  if (!value.includes('"')) {
    return `"${value}"`;
  }
  return `'${value}'`;
}

function canonicalCwd(cwd, base = process.cwd()) {
  const resolved = path.resolve(base, cwd);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function resumablePeerJob(job, record) {
  if (!job || !PEER_JOB_TERMINAL_STATUSES.has(job.status) || job.jobClass !== "task" || job.mode === "review" || job.failureKind === "policy") {
    return false;
  }
  const jobOwner = typeof job.claudeSessionId === "string" && job.claudeSessionId ? job.claudeSessionId : null;
  const workerSession = typeof record?.sessionId === "string" && record.sessionId ? record.sessionId : null;
  return !jobOwner || !workerSession || jobOwner === workerSession;
}

function peerContinuationOptions(record, env, existing = [], cwd = null) {
  const engine = engineForAgentType(record?.agentType);
  const jobId = latestPeerJobId(record);
  if (!engine || !jobId) {
    return null;
  }
  let job;
  try {
    job = readEngineJobRecord(engine, jobId, env);
  } catch {
    job = null;
  }
  if (!resumablePeerJob(job, record)) {
    return null;
  }
  const sessionId = engine === "codex"
    ? [job?.threadId, job?.sessionId].find((value) => typeof value === "string" && value.trim())
    : [job?.sessionId, job?.threadId].find((value) => typeof value === "string" && value.trim());
  if (!sessionId) {
    return null;
  }
  const options = ["--resume", sessionId];
  const configuredCwd = optionValue(existing, "--cwd");
  if (typeof job.cwd === "string" && job.cwd) {
    if (configuredCwd === null) {
      const rawCwd = rawCompanionOptionValue(job.cwd);
      if (rawCwd === null) {
        return null;
      }
      options.push("--cwd", rawCwd);
    } else {
      const base = [cwd, record?.companionCwd, record?.workspaceRoot].find((value) => typeof value === "string" && value) ?? process.cwd();
      if (canonicalCwd(configuredCwd, base) !== canonicalCwd(job.cwd, base)) {
        return { denial: tagMessage("worker-lifecycle.peer-continuation-deny", PEER_CONTINUATION_CWD_DENIAL) };
      }
    }
  }
  if ((job?.mode === "write" || job?.request?.write === true) && !existing.includes("--write")) {
    options.push("--write");
  }
  return { options };
}

function prependCompanionOptions(prompt, added) {
  const { separated, options } = leadingCompanionOptions(prompt);
  const prefix = added.join(" ");
  return separated || options.length ? `${prefix} ${prompt}` : `${prefix} -- ${prompt}`;
}

function directCodexCommand(engine, userText) {
  return engine === "codex" &&
    /^\s*(?:\/codex:[\w-]+(?=\s|$)|(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\/codex:[\w-]+<\/command-name>)/.test(userText ?? "");
}

function injectedPeerDefaults(prompt, agentType, env, { continuation = false, userText, cwd = null } = {}) {
  if (typeof prompt !== "string") {
    return null;
  }
  const { options, brief } = leadingCompanionOptions(prompt);
  const header = brief.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
  const hasRoleHeader = PEER_ROLE_HEADER.test(header);
  const engine = engineForAgentType(agentType);
  const isDirectCodexCommand = directCodexCommand(engine, userText);
  const continuationRecord = continuation && typeof continuation === "object" ? continuation : null;
  const continuationControlled = hasContinuationControlOption(options);
  const continuationTarget = continuationRecord ? latestPeerJobId(continuationRecord) : null;
  const resume = continuationRecord && !continuationControlled ? peerContinuationOptions(continuationRecord, env, options, cwd) : null;
  if (resume?.denial) {
    return { denial: resume.denial };
  }
  const resumeOptions = resume?.options ?? null;
  if (continuationRecord && !continuationControlled && !resumeOptions && (continuationTarget || WORKER_TERMINAL_STATUSES.has(continuationRecord.transportStatus))) {
    return { denial: tagMessage("worker-lifecycle.peer-continuation-deny", PEER_CONTINUATION_DENIAL) };
  }
  const resumeOnly = () => resumeOptions ? { prompt: prependCompanionOptions(prompt, resumeOptions), context: null } : null;
  if (!hasRoleHeader && (continuation || isDirectCodexCommand)) {
    return resumeOnly();
  }
  const role = hasRoleHeader ? engineRoleFromBrief(engine, brief) : ENGINES[engine]?.defaultRole ?? null;
  if (role === null) {
    return resumeOnly();
  }
  const defaults = readRoutingDefaults(env, { warn: null });
  if (!routedEngineIds(defaults.breadth).includes(engine)) {
    return resumeOnly();
  }
  const choice = defaults[engine]?.[role];
  if (!choice) {
    return resumeOnly();
  }
  const lane = `${engine} ${role}`;
  const model = optionValue(options, "--model");
  const effort = optionValue(options, "--effort");
  const filled = [];
  if (model === null) {
    filled.push("--model", choice.model);
  }
  if (effort === null) {
    const matched = model !== null && model !== choice.model ? Object.values(defaults[engine]).find((entry) => entry.model === model) : null;
    filled.push("--effort", matched?.effort ?? choice.effort);
  }
  const quota = engine === "codex" && !continuation && !isDirectCodexCommand && optionValue(options, "--service-tier") === null ? dispatchCodexQuota(env) : null;
  const tierDefault = quota && (quota.exhausted || quota.overPace)
    ? `--service-tier none while Codex is ${quota.exhausted ? "near exhaustion" : "over pace"}` : null;
  const laneDefault = filled.length ? `${filled.join(" ")} from the routing table's ${lane} lane default` : null;
  if (tierDefault) {
    filled.push("--service-tier", "none");
  }
  const prepaidAlternative = model === null && choice.costClass === "metered" &&
    (readModelRoutingFile(resolveModelRoutingPath(env), { env }).data?.models ?? []).some((row) =>
      row.lane === engine && row.id !== choice.model && ["free", "included"].includes(row.costClass) &&
      (role !== "diversity" || !["claude", "anthropic", ENGINES.agy.family].includes(row.family)));
  const injectedOptions = [...filled, ...(resumeOptions ?? [])];
  if (injectedOptions.length === 0) {
    return null;
  }
  return {
    prompt: prependCompanionOptions(prompt, injectedOptions),
    context: filled.length ? tagMessage("worker-lifecycle.lane-default-injection", `Filled ${[laneDefault, tierDefault].filter(Boolean).join(" and ")}.${prepaidAlternative ? ` ${choice.model} bills a metered pool; pass --model explicitly to keep using it, or pick a free or included model with /fusion:config.` : ""}`) : ""
  };
}

function dispatchCodexQuota(env) {
  const pools = quotaResults(env, { engines: ["codex"], timeoutMs: 800 })
    .filter((result) => result.engine === "codex" && result.available)
    .flatMap((result) => result.pools)
    .filter((pool) => pool.pool === "codex" && (pool.resetsAt === null || Date.parse(pool.resetsAt) > Date.now()));
  const pacings = pools.map((pool) => pool.pacing).filter(Number.isFinite);
  const exhausted = pools.filter((pool) => pool.usedPercent >= NEAR_EXHAUSTION_PERCENT).sort((left, right) => right.usedPercent - left.usedPercent)[0] ?? null;
  const overPace = pools.filter(isOverPace).sort((left, right) => right.pacing - left.pacing)[0] ?? null;
  return { pacing: pacings.length ? Math.max(...pacings) : null, overPace, exhausted };
}

function codexQuotaDenial(prompt, agentType, env, quota) {
  if (engineForAgentType(agentType) !== "codex" || typeof prompt !== "string") return null;
  const { brief } = leadingCompanionOptions(prompt);
  const header = brief.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
  if (!PEER_ROLE_HEADER.test(header) || /(?:^|[\s;,|·])codex-need\s*:\s*(?:network|retry)(?=$|[\s;,|·])/i.test(header)) return null;
  const sizing = engineRoleFromBrief("codex", brief);
  const defaults = readRoutingDefaults(env, { warn: null });
  const breadth = defaults.breadth;
  const burst = defaults[breadth].burst;
  if (!["free", "included"].includes(burst.costClass) || !engineCliAvailable(breadth, env) || !engineHealth(breadth, "write", burst.pool, { env }).healthy) return null;
  const { overPace, exhausted } = quota ?? dispatchCodexQuota(env);
  if (exhausted) {
    const reset = exhausted.resetsAt ? ` until ${new Date(exhausted.resetsAt).toISOString().slice(0, 10)}` : "";
    return tagMessage("worker-lifecycle.codex-quota-deny", `Codex is near exhaustion (${Number(exhausted.usedPercent.toFixed(1))}% used${reset}). Route this package to ${breadth}-role: burst on its prepaid pool, or agy-role: burst for edit only work, split into briefs under 3 KB. Add codex-need: network to the header when it reads GitHub or the network or its verification installs dependencies or binds localhost, or codex-need: retry when another lane already failed it.`);
  }
  if (!["quick", "volume"].includes(sizing) || !overPace) return null;
  return tagMessage("worker-lifecycle.codex-quota-deny", `Codex is over pace (pacing ${overPace.pacing.toFixed(1)}). Route this ${sizing} package to ${breadth}-role: burst on its prepaid pool. Add codex-need: network to the header when it reads GitHub or the network or its verification installs dependencies or binds localhost, or codex-need: retry when another lane already failed it.`);
}

function prestagePeerPrompt(input, env, request = promptText(input.tool_input)) {
  if (!["Agent", "Task"].includes(input.tool_name) || !input.tool_use_id) {
    return null;
  }
  const prompt = promptText(input.tool_input);
  const { options, brief, separated } = leadingCompanionOptions(prompt);
  const engine = engineForAgentType(input.tool_input?.subagent_type);
  const role = engineRoleFromBrief(engine, brief);
  const header = brief.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
  const modeHeader = separated || (request !== prompt && PEER_ROLE_HEADER.test(header));
  const review = /(?:^|[|·,;]\s*)operation\s*:\s*review(?![\w-])/i.test(header);
  const mode = review ? "read-only"
    : options.includes("--write") ? "write"
    : (modeHeader && /\bread[ -]only\b|\bconsult\b/i.test(header)) || ENGINES[engine]?.consultOnlyRoles.includes(role) ? "read-only" : null;
  if (!mode) {
    return null;
  }
  let companion;
  let transport;
  let output = "";
  const companionEnv = { ...env, CLAUDE_CODE_SESSION_ID: input.session_id };
  try {
    companion = newestEngineCompanion(engine, env);
    if (!companion) {
      return null;
    }
    const result = spawnSync(process.execPath, [companion, "transport-create"], { env: companionEnv, encoding: "utf8", timeout: 3000 });
    output = result.stdout ?? "";
    transport = JSON.parse(output);
    if (result.error || result.status !== 0 || typeof transport?.token !== "string" || !/^[a-f0-9]{48}$/.test(transport.token) || typeof transport.file !== "string" || !path.isAbsolute(transport.file)) {
      throw new Error("Invalid transport creation result.");
    }
    fs.writeFileSync(transport.file, request, "utf8");
    const stagedPrompt = `fusion-staged-token: ${transport.token}\nmode: ${mode}${review && ["devin", "cursor", "agy"].includes(engine) ? "\noperation: review" : ""}`;
    withPeerCapacityReservations(env, (reservations) => {
      const reservation = reservations.find((entry) => entry.key === peerReservationKey(input));
      if (!reservation) {
        throw new Error("Missing peer capacity reservation.");
      }
      reservation.originalPrompt = request;
    });
    return stagedPrompt;
  } catch {
    try {
      const token = typeof transport?.token === "string" && /^[a-f0-9]{48}$/.test(transport.token) ? transport.token
        : typeof transport?.file === "string" ? path.basename(path.dirname(transport.file)).match(/-companion-input-([a-f0-9]{48})$/)?.[1]
        : output.match(/"token"\s*:\s*"([a-f0-9]{48})"/)?.[1];
      if (companion && token) {
        spawnSync(process.execPath, [companion, "transport-discard", "--raw-args-token", token], { env: companionEnv, encoding: "utf8", timeout: 3000 });
      }
    } catch {}
    return null;
  }
}

function parentContextAdvisoryTokens(env) {
  const raw = env[PARENT_CONTEXT_ADVISORY_TOKENS_ENV];
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) {
    return DEFAULT_PARENT_CONTEXT_ADVISORY_TOKENS;
  }
  const parsed = typeof raw === "number" ? raw : Number(String(raw).trim());
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_PARENT_CONTEXT_ADVISORY_TOKENS;
}

function hostPeerCapacity(totalMemoryBytes = os.totalmem()) {
  return Math.max(2, Math.floor(totalMemoryBytes / (3 * 1024 ** 3)));
}

function livePeerReservations(reservations, env, now) {
  return reservations.filter((reservation) => PEER_RESCUE_AGENT_NAMES.has(reservation.agentType)
    && Number.isFinite(reservation.at) && reservation.at <= now
    && now - reservation.at <= workerLimits(reservation.agentType, env).wallClockMs);
}

function hostPeerCapacityDenial(env, now = Date.now(), totalMemoryBytes = os.totalmem(), reservations = readPeerCapacityReservations(env)) {
  const capacity = hostPeerCapacity(totalMemoryBytes);
  const liveReservations = livePeerReservations(reservations, env, now);
  const inFlight = liveReservations.length + readWorkerRecords(env, { strict: true, modifiedSinceMs: now - workerLimits(ENGINES.codex.rescueAgent, env).wallClockMs }).filter((record) => {
    if (!PEER_RESCUE_AGENT_NAMES.has(record.agentType) || WORKER_TERMINAL_STATUSES.has(record.transportStatus)) {
      return false;
    }
    if (liveReservations.some((reservation) => reservation.taskId === record.taskId
      || typeof reservation.toolUseId === "string" && reservation.sessionId === record.sessionId && reservation.toolUseId === record.dispatchToolUseId)) {
      return false;
    }
    const livenessAt = Date.parse(record.lastLivenessAt ?? record.startedAt ?? record.createdAt ?? "");
    const stallMs = Number.isSafeInteger(record.limits?.stallMs) && record.limits.stallMs > 0
      ? record.limits.stallMs
      : workerLimits(record.agentType, env).stallMs;
    return Number.isFinite(livenessAt) && now - livenessAt <= stallMs;
  }).length;
  if (inFlight < capacity) {
    return null;
  }
  const totalGiB = Math.round(totalMemoryBytes / 1024 ** 3 * 10) / 10;
  return tagMessage("worker-lifecycle.host-capacity-deny", `Host peer capacity reached: ${inFlight} peer wrapper jobs in flight (capacity ${capacity}; total memory ${totalGiB} GiB). Relaunch after a completion notification.`);
}

function peerReservationKey(input) {
  return JSON.stringify([input.session_id, input.tool_use_id ?? `${input.tool_name}:${input.tool_input?.to ?? input.tool_input?.subagent_type}:${companionCwd(input, input.tool_input?.message ?? promptText(input.tool_input))}`]);
}

function companionCwd(input, prompt = promptText(input.tool_input), fallback = input.cwd) {
  const configured = optionValue(leadingCompanionOptions(prompt).options, "--cwd");
  const base = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  return canonicalCwd(configured ?? fallback ?? base, base);
}

function reserveHostPeerCapacity(input, agentType, env, taskId = null, now = Date.now(), totalMemoryBytes = os.totalmem()) {
  return withPeerCapacityReservations(env, (reservations) => {
    const live = livePeerReservations(reservations, env, now);
    reservations.splice(0, reservations.length, ...live);
    const key = peerReservationKey(input);
    if (reservations.some((reservation) => reservation.key === key) && (input.tool_use_id || engineForAgentType(agentType) !== "codex")) {
      return null;
    }
    const previous = taskId ? readWorkerRecord(taskId, env) : null;
    const request = input.tool_input?.message ?? promptText(input.tool_input);
    const cwd = companionCwd(input, request, previous?.companionCwd ?? previous?.workspaceRoot ?? input.cwd);
    const worktreeViolation = worktreeMainCheckoutViolation(request, cwd);
    if (worktreeViolation) {
      return tagMessage("worker-lifecycle.brief-validation-deny", worktreeViolation);
    }
    if (taskId === null && input.tool_name !== "SendMessage" && !directCodexCommand(engineForAgentType(agentType), latestUserText(input.transcript_path))) {
      const quotaDenial = codexQuotaDenial(request, agentType, env);
      if (quotaDenial) {
        return quotaDenial;
      }
    }
    if (engineForAgentType(agentType) === "codex") {
      const held = reservations.some((reservation) => engineForAgentType(reservation.agentType) === "codex" && (taskId === null || reservation.taskId !== taskId) && reservation.companionCwd === cwd)
        || readWorkerRecords(env, { strict: true, modifiedSinceMs: now - workerLimits(ENGINES.codex.rescueAgent, env).wallClockMs }).some((record) => PEER_RESCUE_AGENT_NAMES.has(record.agentType) && engineForAgentType(record.agentType) === "codex" && record.taskId !== taskId && !WORKER_TERMINAL_STATUSES.has(record.transportStatus) && companionCwd({ cwd: record.companionCwd ?? record.workspaceRoot }) === cwd);
      if (held) {
        const defaults = readRoutingDefaults(env, { warn: null });
        const burst = defaults[defaults.breadth].burst;
        const breadthFirst = ["free", "included"].includes(burst.costClass) ? ` A worktree eligible package that fits a brief under 3 KB goes to ${defaults.breadth}-role: burst on its prepaid pool before a second Codex worktree.` : "";
        return tagMessage("worker-lifecycle.workspace-slot-deny", `Codex already has a wrapper running in ${cwd}.${breadthFirst} Otherwise use an isolated worktree with --cwd, or wait for that wrapper to finish.`);
      }
    }
    const denial = hostPeerCapacityDenial(env, now, totalMemoryBytes, reservations);
    if (!denial) {
      reservations.push({ key, sessionId: input.session_id, toolUseId: input.tool_use_id ?? null, taskId, agentType, companionCwd: cwd, parentTranscriptBytesAtDispatch: parentTranscriptByteSize(input.transcript_path), at: now });
    }
    return denial;
  });
}

function releaseHostPeerCapacity(input, env) {
  return withPeerCapacityReservations(env, (reservations) => {
    const key = peerReservationKey(input);
    const index = reservations.findIndex((reservation) => reservation.key === key);
    if (index !== -1) {
      reservations.splice(index, 1);
    }
  });
}

function parentContextTokens(transcriptPath) {
  return typeof transcriptPath === "string" && path.isAbsolute(transcriptPath) ? latestContextTokens(transcriptPath) : null;
}

function verificationManifestPath(env) {
  const configured = env[VERIFICATION_MANIFEST_ENV];
  return typeof configured === "string" && configured.trim()
    ? path.resolve(configured)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "verification-manifest.json");
}

function globToRegExp(glob) {
  let pattern = "";
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    if (character === "*") {
      if (glob[index + 1] === "*") {
        while (glob[index + 1] === "*") {
          index += 1;
        }
        if (glob[index + 1] === "/") {
          pattern += "(?:.*/)?";
          index += 1;
        } else {
          pattern += ".*";
        }
      } else {
        pattern += "[^/]*";
      }
    } else if (character === "?") {
      pattern += "[^/]";
    } else {
      pattern += character.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
    }
  }
  return new RegExp(`^${pattern}$`);
}

function readVerificationManifest(env) {
  try {
    const manifest = JSON.parse(fs.readFileSync(verificationManifestPath(env), "utf8"));
    if (!Array.isArray(manifest) || !manifest.every((entry) => entry && typeof entry === "object" && Array.isArray(entry.paths) && entry.paths.length > 0 && entry.paths.every((value) => typeof value === "string" && value) && Array.isArray(entry.suites) && entry.suites.length > 0 && entry.suites.every((value) => typeof value === "string" && value))) {
      return [];
    }
    return manifest.map((entry) => ({ paths: entry.paths.map((glob) => globToRegExp(glob)), suites: entry.suites }));
  } catch {
    return [];
  }
}

function pathsNamedInBrief(prompt) {
  const paths = new Set();
  for (const line of prompt.split(/\r?\n/)) {
    const field = line.match(/^(?:scope|goal):\s*(.*)$/i);
    if (!field) {
      continue;
    }
    for (const match of field[1].matchAll(/(?:\.\/)?(?:[A-Za-z0-9_@.+*?\[\]{}-]+\/)+[A-Za-z0-9_@.+*?\[\]{}-]+/g)) {
      paths.add(match[0].replace(/^\.\//, "").replace(/[.,:;!?)\]}]+$/, ""));
    }
  }
  return paths;
}

function missingVerificationSuites(prompt, env) {
  const verification = prompt.split(/\r?\n/).find((line) => /^verification:\s*\S/i.test(line));
  if (!verification) {
    return [];
  }
  const namedPaths = pathsNamedInBrief(prompt);
  if (namedPaths.size === 0) {
    return [];
  }
  const required = new Set();
  for (const entry of readVerificationManifest(env)) {
    if ([...namedPaths].some((namedPath) => entry.paths.some((pattern) => pattern.test(namedPath)))) {
      for (const suite of entry.suites) {
        required.add(suite);
      }
    }
  }
  return [...required].filter((suite) => !verification.includes(suite));
}

function briefAdvisories(prompt, briefBytes, hasSizing, env) {
  const advisories = [];
  const missingSuites = missingVerificationSuites(prompt, env);
  if (missingSuites.length > 0) {
    advisories.push(`Verification advisory: add the required suite${missingSuites.length === 1 ? "" : "s"} to \`verification:\`: ${missingSuites.join(", ")}.`);
  }
  if (briefBytes > SIZING_ADVISORY_BYTES && !hasSizing) {
    advisories.push("Sizing advisory: this brief exceeds 8192 bytes without a `sizing:` field. Add `sizing: large` or split the package into smaller briefs.");
  }
  return advisories;
}

function validateWorkerBrief(prompt, agentType, env = process.env) {
  const canonical = canonicalWorkerAgentType(agentType);
  if (!BRIEF_AGENTS.has(canonical)) {
    return { ok: true };
  }
  const fallbackWorker = ["fusion:claude-worker", "fusion:trivial-worker"].includes(canonical);
  const fallbackReasons = ["network", "toolchain", "long-build", "claude-surface", "privacy", "no-healthy-lane"];
  const envelopeLines = briefEnvelope(prompt).map((line) => line.replace(/\.$/, "").trim().replace(/^([^:]+):\s*/, (_, key) => `${key.trim()}: `).toLowerCase());
  const envelope = envelopeLines.join("\n");
  const fallbackLines = envelopeLines.filter((line) => /^claude-fallback:/.test(line));
  const fallbackReason = fallbackWorker && fallbackLines.length === 1 ? fallbackLines[0].match(/^claude-fallback:\s*([\w-]+)(?=$|[\s,:;]|\.\s)/)?.[1] : null;
  const maximumBytes = DEFAULT_BRIEF_MAX_BYTES;
  if (Buffer.byteLength(prompt) > maximumBytes) {
    return { ok: false, reason: `Fusion worker brief exceeds ${maximumBytes} bytes; reduce it to the minimal self-contained task context.` };
  }
  const firstLine = envelopeLines[0];
  const required = [
    [firstLine === "fusion-brief: v1", "fusion-brief: v1 (first line)"],
    [/^goal:\s*\S/im, "goal:"],
    [/^scope:\s*\S/im, "scope:"]
  ];
  const missing = required.filter(([check]) => typeof check === "boolean" ? !check : !check.test(envelope)).map(([, label]) => label);
  if (!/^(?:verification|acceptance):\s*\S/im.test(envelope)) missing.push("verification: or acceptance:");
  if (fallbackWorker && fallbackLines.length === 0) missing.push(`claude-fallback: (${fallbackReasons.join(", ")})`);
  if (fallbackWorker && fallbackLines.length > 0 && !fallbackReasons.includes(fallbackReason)) {
    return { ok: false, reason: `Fusion worker brief requires exactly one \`claude-fallback:\` line starting with one of: ${fallbackReasons.join(", ")}. Copy this example and choose the reason:\n\nclaude-fallback: claude-surface` };
  }
  if (missing.length) {
    return { ok: false, reason: `Fusion worker brief is missing required lines: ${missing.join(", ")}. Copy this envelope and fill each value:\n\nfusion-brief: v1\ngoal: <task goal>\nscope: <files or boundaries>\nverification: <check or acceptance criterion>${fallbackWorker ? "\nclaude-fallback: claude-surface" : ""}` };
  }

  if (/\b(?:the conversation above|all previous messages|full parent transcript|inherit(?:ed)? conversation)\b/i.test(prompt)) {
    return { ok: false, reason: "Fusion workers receive a minimal isolated brief, not the parent conversation or transcript." };
  }
  if (/^fusion-task-id:\s*/im.test(envelope)) {
    return { ok: false, reason: "`fusion-task-id` is reserved for the lifecycle guard." };
  }
  const packageTypeLines = envelopeLines.filter((line) => /^package-type:/.test(line));
  if (packageTypeLines.length > 1) {
    return { ok: false, reason: "Fusion worker brief `package-type:` may appear once and must be one of `implementation`, `consult`, `review`, `research`, or `design`." };
  }
  const packageType = packageTypeLines.length === 1
    ? packageTypeLines[0].match(/^package-type\s*:\s*(implementation|consult|review|research|design)\s*$/i)?.[1]?.toLowerCase()
    : /^verification:\s*\S/im.test(envelope) ? "implementation" : "consult";
  if (!packageType) {
    return { ok: false, reason: "Fusion worker brief `package-type:` must be one of `implementation`, `consult`, `review`, `research`, or `design`." };
  }
  if (fallbackReason === "no-healthy-lane" || fallbackReason === "network") {
    const now = Date.now();
    const records = readEngineHealthRecords(env, now);
    const defaults = readRoutingDefaults(env, { warn: null });
    const mode = fallbackReason === "network" || packageType === "implementation" ? "write" : "consult";
    const engines = fallbackReason === "network" ? ["codex"] : routedEngineIds(defaults.breadth);
    const healthy = engines.filter((engine) => engineCliAvailable(engine, env) &&
      (engine === "codex" ? ["flagship", "quick"] : ["burst"]).some((role) => {
        const choice = defaults[engine]?.[role];
        return choice && !ENGINES[engine].consultOnlyRoles.includes(role) && engineHealth(engine, mode, choice.pool, { env, now, records }).healthy;
      }));
    if (fallbackReason === "network" && healthy.length && !dispatchCodexQuota(env).exhausted) {
      return { ok: false, reason: "Route this network package to codex:codex-rescue with `--write` (Codex write tasks can reach the network and run authenticated gh). Keep posting comments or approvals in the main session." };
    }
    if (fallbackReason === "no-healthy-lane" && healthy.length) {
      return { ok: false, reason: `Fusion worker brief claude-fallback: no-healthy-lane requires every implementation peer lane to be unhealthy for ${mode} mode. Healthy lanes: ${healthy.join(", ")}. Route this package to a healthy lane.` };
    }
  }
  const sizingLines = envelopeLines.filter((line) => /^sizing:/.test(line));
  if (sizingLines.length > 1) {
    return { ok: false, reason: "Fusion worker brief `sizing:` may appear once and must be one of `small`, `standard`, or `large`." };
  }
  if (sizingLines.length === 1) {
    const sizing = sizingLines[0].match(/^sizing\s*:\s*(small|standard|large)\s*$/i)?.[1]?.toLowerCase();
    if (!sizing) {
      return { ok: false, reason: "Fusion worker brief `sizing:` must be one of `small`, `standard`, or `large`." };
    }
    const briefBytes = Buffer.byteLength(prompt);
    return { ok: true, sizing, packageType, briefBytes, ...(fallbackReason ? { fallbackReason } : {}), advisories: briefAdvisories(prompt, briefBytes, true, env) };
  }
  const briefBytes = Buffer.byteLength(prompt);
  return { ok: true, packageType, briefBytes, ...(fallbackReason ? { fallbackReason } : {}), advisories: briefAdvisories(prompt, briefBytes, false, env) };
}

function externalUserText(entry) {
  if (entry?.type !== "user" || entry?.isMeta || entry?.toolUseResult != null || entry?.sourceToolAssistantUUID) {
    return null;
  }
  const content = entry?.message?.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return null;
  }
  const text = content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n");
  return text || null;
}

function latestUserText(transcriptPath) {
  if (typeof transcriptPath !== "string" || !transcriptPath) {
    return null;
  }
  let text;
  try {
    const stat = fs.statSync(transcriptPath);
    const start = Math.max(0, stat.size - 1024 * 1024);
    const descriptor = fs.openSync(transcriptPath, "r");
    try {
      const buffer = Buffer.allocUnsafe(stat.size - start);
      fs.readSync(descriptor, buffer, 0, buffer.length, start);
      text = buffer.toString("utf8");
    } finally {
      fs.closeSync(descriptor);
    }
    if (start > 0) {
      text = text.slice(text.indexOf("\n") + 1);
    }
  } catch {
    return null;
  }
  const entries = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    try {
      entries.push(JSON.parse(line));
    } catch {
      void 0;
    }
  }
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const userText = externalUserText(entries[index]);
    if (userText != null) {
      return userText;
    }
  }
  return null;
}

function latestUserRequestedBackground(transcriptPath) {
  return /(?:^|\s)--background(?:\s|$)/.test(latestUserText(transcriptPath) ?? "");
}

function safeDescription(value) {
  if (typeof value !== "string") {
    return null;
  }
  const text = value.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 120) : null;
}

function completionContract(agentType, prompt) {
  const canonical = canonicalWorkerAgentType(agentType);
  if (canonical === "fusion:job-collector") {
    return "collector";
  }
  if (PEER_JOB_FOOTER_AGENTS.has(agentType)) {
    return "transport";
  }
  if (canonical === "fusion:deep-reasoner" || (!/^verification:\s*\S/im.test(prompt) && /^acceptance:\s*\S/im.test(prompt))) {
    return "coverage";
  }
  return "verification";
}

function collectorRequestIdentity(prompt) {
  const lines = String(prompt ?? "").split(/\r?\n/).map((line) => line.trim());
  const engineLines = lines.filter((line) => /^engine\s*:/i.test(line));
  const jobLines = lines.filter((line) => /^job\s*:/i.test(line));
  if (engineLines.length !== 1 || jobLines.length !== 1) {
    return null;
  }
  const engine = engineLines[0].match(new RegExp(String.raw`^engine:\s*(${ENGINE_ID_ALTERNATION})\s*$`))?.[1] ?? null;
  const jobId = jobLines[0].match(/^job:\s*([a-f0-9]{32})\s*$/)?.[1] ?? null;
  return engine && jobId ? { expectedPeerEngine: engine, expectedPeerJobId: jobId } : null;
}

function fallbackPackageType(agentType, prompt) {
  if (!PEER_RESCUE_AGENT_NAMES.has(agentType)) {
    return /^verification:\s*\S/im.test(prompt) ? "implementation" : "consult";
  }
  const packageTypeLines = prompt.split(/\r?\n/).filter((line) => /^package-type\s*:/i.test(line.trim()));
  const explicitPackageType = packageTypeLines.length === 1
    ? packageTypeLines[0].match(/^package-type\s*:\s*(implementation|consult|review|research|design)\s*$/i)?.[1]?.toLowerCase()
    : null;
  if (explicitPackageType) {
    return explicitPackageType;
  }
  const separator = /(?:^|\s)--(?=\s|$)/.exec(prompt);
  const peerPromptPrefix = separator ? prompt.slice(0, separator.index) : prompt;
  if (/(?:^|\s)--(?:write|transport-default-write)(?=\s|$)/.test(peerPromptPrefix)) {
    return "implementation";
  }
  if (/^mode:\s*write\s*$/im.test(prompt)) return "implementation";
  const { brief } = leadingCompanionOptions(prompt);
  if (/^mode:\s*(?:consult|review|read[ -]only)\s*$/im.test(brief) || /\bread[ -]only\b|\bconsult\b/i.test(brief.split(/\r?\n/, 1)[0])) return "consult";
  if (engineRoleFromBrief(engineForAgentType(agentType), brief) === "burst") return "implementation";
  return /^verification:\s*\S/im.test(prompt) ? "implementation" : "consult";
}

function createDispatch(input, agentType, userBackgroundAuthorized, env, validation = {}) {
  const taskId = createWorkerTaskId(input.session_id, input.tool_use_id);
  const reservation = PEER_RESCUE_AGENT_NAMES.has(agentType)
    ? readPeerCapacityReservations(env).find((entry) => entry.key === peerReservationKey(input) && entry.agentType === agentType)
    : null;
  const prompt = typeof reservation?.originalPrompt === "string" ? reservation.originalPrompt : promptText(input.tool_input);
  const peerChoice = PEER_RESCUE_AGENT_NAMES.has(agentType) ? dispatchEngineChoice(engineForAgentType(agentType), prompt, env) : null;
  const [header = "", ...fields] = briefEnvelope(peerChoice ? leadingCompanionOptions(prompt).brief : prompt);
  const headerFields = peerChoice ? header.split(/\s*\|(?=\s*(?:[\w-]+\s*:|(?:read[ -]only|write|consult|effort\s+\w+)\s*(?:\||$)))/i) : [header];
  const verification = [...headerFields, ...fields].map((line) => line.trim()).find((line) => /^verification\s*:/i.test(line));
  const command = verification?.slice(verification.indexOf(":") + 1).trim();
  const packageType = validation.packageType ?? fallbackPackageType(agentType, prompt);
  const collectorIdentity = canonicalWorkerAgentType(agentType) === "fusion:job-collector" ? collectorRequestIdentity(prompt) : null;
  const record = createWorkerRecord({
    taskId,
    sessionId: input.session_id,
    dispatchToolUseId: input.tool_use_id ?? null,
    agentType,
    requestedModel: peerChoice ? peerChoice.model : input.tool_input?.model,
    ...(peerChoice ? { mode: packageType === "implementation" ? "write" : "consult", billingPool: peerChoice.pool } : {}),
    description: safeDescription(input.tool_input?.description),
    workspaceRoot: input.cwd,
    ...(PEER_RESCUE_AGENT_NAMES.has(agentType) ? { companionCwd: companionCwd(input, prompt) } : {}),
    expectedDelivery: userBackgroundAuthorized ? "manual-background" : "foreground",
    userBackgroundAuthorized,
    parentTranscriptPath: typeof input.transcript_path === "string" ? input.transcript_path : null,
    parentTranscriptBytesAtDispatch: reservation?.parentTranscriptBytesAtDispatch ?? parentTranscriptByteSize(input.transcript_path),
    parentContextTokensAtDispatch: parentContextTokens(input.transcript_path),
    packageType,
    verificationCommand: isVerificationCommand(command, env) ? command : null,
    briefBytes: validation.briefBytes ?? null,
    fallbackReason: validation.fallbackReason ?? null,
    completionContract: completionContract(agentType, prompt),
    ...collectorIdentity,
    limits: workerLimits(agentType, env, validation.sizing)
  }, env);
  if (peerChoice) {
    try {
      const briefFile = briefArtifactPath(record, env);
      writePrivateText(briefFile, prompt);
      return updateLifecycleWorkerRecord(record.taskId, env, (current) => current ? { ...current, briefFile } : null) ?? record;
    } catch {}
  }
  return record;
}

function claimParentContextAdvisory(sessionId, tokens, env) {
  const threshold = parentContextAdvisoryTokens(env);
  if (threshold === 0 || !Number.isSafeInteger(tokens)) {
    return null;
  }
  const claimed = [];
  try {
    updateWorkerSessionState(sessionId, env, (current) => {
      const next = { ...(current ?? {}) };
      if (tokens >= threshold && current?.parentContextAdvisorySent !== true) {
        claimed.push(threshold);
        next.parentContextAdvisorySent = true;
      }
      if (tokens >= 800000 && current?.parentContextAdvisory800kSent !== true && threshold !== 800000) {
        claimed.push(800000);
        next.parentContextAdvisory800kSent = true;
      }
      return claimed.length ? next : null;
    });
  } catch {
    return null;
  }
  return claimed.length ? tagMessage("fleet-posture.context-advisory", `The main loop context is ${Math.round(tokens / 1000)}k tokens and every turn replays it. /compact or a fresh session before the next goal cuts that cost.`) : null;
}

function briefArtifactPath(record, env) {
  return path.join(path.dirname(workerRecordFile(record.taskId, env)), `${record.taskId}.brief.txt`);
}


export { allowAgentWithTaskId, promptText, leadingCompanionOptions, optionValue, engineInfraDenial, injectedPeerDefaults, codexQuotaDenial, prestagePeerPrompt, parentContextAdvisoryTokens, parentContextTokens, hostPeerCapacity, hostPeerCapacityDenial, reserveHostPeerCapacity, releaseHostPeerCapacity, verificationManifestPath, globToRegExp, readVerificationManifest, pathsNamedInBrief, missingVerificationSuites, briefAdvisories, validateWorkerBrief, externalUserText, latestUserText, latestUserRequestedBackground, safeDescription, completionContract, collectorRequestIdentity, createDispatch, claimParentContextAdvisory, briefArtifactPath };
