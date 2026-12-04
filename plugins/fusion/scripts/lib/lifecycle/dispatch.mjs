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
import { createPlannedWorktree, planWorktree, removeWorktree } from "../../create-worktree.mjs";
import { engineCliAvailable } from "../../breaker-check.mjs";
import { tagMessage } from "../user-messages.mjs";
import { claudeFallbackReason } from "../claude-surface.mjs";
import { latestContextTokens } from "../guard/transcript.mjs";
import { isVerificationCommand } from "../verification-command.mjs";
import { SMOKE_MARKER_PATTERN } from "../stats/evidence.mjs";
import { canonicalWorkerAgentType, claudeModelFamily, createWorkerRecord, createWorkerTaskId, readPeerCapacityReservations, readWorkerRecord, readWorkerRecords, updateWorkerSessionState, withPeerCapacityReservations, workerRecordFile, writePrivateText, WORKER_TERMINAL_STATUSES } from "../worker-state.mjs";
import { workerLimits } from "./budget.mjs";
import { promptHash, parentTranscriptByteSize, sessionRecords, updateLifecycleWorkerRecord } from "./records.mjs";
import { withClaudeQuotaFailure } from "./collection.mjs";
import { finalAssistantTextFromTranscript } from "./notifications.mjs";
import { PARENT_CONTEXT_ADVISORY_TOKENS_ENV, VERIFICATION_MANIFEST_ENV, DEFAULT_BRIEF_MAX_BYTES, SIZING_ADVISORY_BYTES, DEFAULT_PARENT_CONTEXT_ADVISORY_TOKENS, BRIEF_AGENTS } from "./constants.mjs";

function promptText(toolInput) {
  return typeof toolInput?.prompt === "string" ? toolInput.prompt : "";
}

function briefEnvelope(prompt) {
  const lines = prompt.trimStart().split(/\r?\n/);
  const end = lines.findIndex((line) => !line.trim());
  return lines.slice(0, end < 0 ? lines.length : end).map((line) => line.trim());
}

const BOOLEAN_COMPANION_OPTIONS = new Set(["--write", "--fresh", "--background", "--transport-default-write", "--resume-last", "--web", "--memory", "--json", "--skip-git-repo-check"]);

function leadingCompanionOptions(prompt) {
  const tokens = [...prompt.matchAll(/(?:[^\s"'\\]|\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')+/g)];
  let index = 0;
  for (; index < tokens.length; index++) {
    const token = tokens[index][0];
    if (!/^--[a-z][\w-]*(?:=.+)?$/i.test(token)) break;
    if (!BOOLEAN_COMPANION_OPTIONS.has(token) && !token.includes("=") && tokens[index + 1] && !tokens[index + 1][0].startsWith("--")) index++;
  }
  const optionTokens = tokens.slice(0, index);
  const separated = tokens[index]?.[0] === "--";
  const last = optionTokens.at(-1);
  const end = separated ? tokens[index].index + 2 : last ? last.index + last[0].length : 0;
  return {
    optionTokens, options: optionTokens.map(([token]) => token), separated,
    brief: prompt.slice(end).trimStart()
  };
}

function optionValue(options, name) {
  const index = options.findLastIndex((option) => option === name || option.startsWith(`${name}=`));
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
  const parent = normalized.slice(0, normalized.lastIndexOf(marker) + marker.length);
  const topic = normalized.slice(parent.length).split(path.sep)[0];
  if (!topic) return null;
  return { repoRoot, worktree: path.join(parent, topic) };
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
  for (const match of brief.matchAll(/(?:^|[\s(=:])(["'`])(\/[^\r\n]*?)\1/g)) {
    if (/\s/.test(match[2])) found.push({ value: match[2], index: match.index });
  }
  return found.sort((left, right) => left.index - right.index).map(({ value }) => value);
}

function worktreeMainCheckoutViolation(prompt, cwd) {
  const { brief } = leadingCompanionOptions(prompt);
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
const PEER_CONTINUATION_CWD_DENIAL = "This follow up names a different --cwd than the session it continues; pass --fresh or drop --cwd.";

function hasResumeOption(options) {
  return options.some((token) => /^--resume(?:-last)?(?:=|$)/.test(token));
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
  if (!engine) {
    return null;
  }
  let job;
  try {
    job = jobId ? readEngineJobRecord(engine, jobId, env) : null;
  } catch {
    job = null;
  }
  const configuredCwd = optionValue(existing, "--cwd");
  const resumable = resumablePeerJob(job, record);
  const sessionId = resumable && (engine === "codex" ? [job.threadId, job.sessionId] : [job.sessionId, job.threadId])
    .find((value) => typeof value === "string" && value.trim());
  const previousCwd = (sessionId && job.cwd) || record.companionCwd || job?.cwd || record.workspaceRoot;
  if (configuredCwd !== null && previousCwd && canonicalCwd(configuredCwd, cwd ?? record.workspaceRoot) !== canonicalCwd(previousCwd, record.workspaceRoot)) {
    return { denial: tagMessage("worker-lifecycle.peer-continuation-deny", PEER_CONTINUATION_CWD_DENIAL) };
  }
  if (!sessionId && !jobId && !WORKER_TERMINAL_STATUSES.has(record.transportStatus)) return null;
  const options = sessionId ? ["--resume", sessionId] : ["--fresh"];
  const targetCwd = sessionId ? job.cwd : previousCwd;
  if (targetCwd && configuredCwd === null && (sessionId || !cwd || canonicalCwd(targetCwd) !== canonicalCwd(cwd))) {
    const rawCwd = rawCompanionOptionValue(targetCwd);
    if (rawCwd === null) {
      return { denial: tagMessage("worker-lifecycle.peer-continuation-deny", "The session cwd cannot be represented in companion options. To choose another workspace, restate the full brief with its leading options, or pass --fresh.") };
    }
    options.push("--cwd", rawCwd);
  }
  const write = job?.mode === "write" || job?.request?.write === true || (!sessionId && record.mode === "write");
  if (write && explicitPeerMode(existing) === null) {
    if (sessionId) options.push("--write");
    else options.unshift("--write");
  }
  return { options, fresh: !sessionId };
}

function prependCompanionOptions(prompt, added) {
  const { separated, options } = leadingCompanionOptions(prompt);
  const prefix = added.join(" ");
  return separated || options.length ? `${prefix} ${prompt}` : `${prefix} -- ${prompt}`;
}

function reusableCompanionOptions(request) {
  const { options } = leadingCompanionOptions(request);
  const groups = [];
  for (let index = 0; index < options.length; index++) {
    const token = options[index];
    const name = token.split("=", 1)[0];
    if (!name.startsWith("--")) continue;
    if (["--background", "--resume", "--resume-last", "--fresh", "--prompt-file"].includes(name)) continue;
    const value = options[index + 1];
    if (!BOOLEAN_COMPANION_OPTIONS.has(name) && !token.includes("=") && value && !value.startsWith("--")) {
      groups.push([token, value]);
      index += 1;
    } else {
      groups.push([token]);
    }
  }
  return groups;
}

function continuationRequest(message, injection, record) {
  const request = injection?.prompt ?? message;
  if (typeof message !== "string" || (!injection?.fresh && leadingCompanionOptions(message).options.length)) return request;
  let previous = record.companionOptions;
  if (!previous && record.briefFile) {
    try {
      previous = reusableCompanionOptions(fs.readFileSync(record.briefFile, "utf8"));
    } catch {}
  }
  const { options } = leadingCompanionOptions(request);
  const missing = (previous ?? []).filter(([token]) => {
    const name = token.split("=", 1)[0];
    return !(injection?.fresh && name === "--cwd") && optionValue(options, name) === null;
  }).flat();
  return missing.length ? prependCompanionOptions(request, missing) : request;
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
  const continuationControlled = hasResumeOption(options) || optionValue(options, "--fresh") !== null;
  const resume = continuationRecord && !continuationControlled ? peerContinuationOptions(continuationRecord, env, options, cwd) : null;
  if (resume?.denial) {
    return { denial: resume.denial };
  }
  const resumeOptions = resume?.options ?? null;
  if (resume?.fresh) {
    return {
      fresh: true, prompt: prependCompanionOptions(prompt, resumeOptions),
      context: tagMessage("worker-lifecycle.dispatch-advisory", "This follow-up started fresh because the wrapper has no resumable engine session.")
    };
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
  const defaultTier = !continuation && !isDirectCodexCommand && optionValue(options, "--service-tier") === null;
  const paceEffort = !continuation && !isDirectCodexCommand && effort === null && !hasResumeOption(options);
  const quota = engine === "codex" && (defaultTier || paceEffort) ? dispatchCodexQuota(env) : null;
  let effortNotice = "";
  const filled = [];
  if (model === null) {
    filled.push("--model", choice.model);
  }
  if (effort === null) {
    const matched = model !== null && model !== choice.model ? Object.values(defaults[engine]).find((entry) => entry.model === model) : null;
    const defaultEffort = matched?.effort ?? choice.effort;
    const lower = paceEffort && quota?.overPace && { max: "xhigh", xhigh: "high", high: "medium" }[defaultEffort];
    filled.push("--effort", lower || defaultEffort);
    if (lower) effortNotice = ` Lowered effort from ${defaultEffort} to ${lower} because Codex is over pace.`;
  }
  const tierDefault = defaultTier && quota && (quota.exhausted || quota.overPace)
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
    context: filled.length ? tagMessage("worker-lifecycle.lane-default-injection", `Filled ${[laneDefault, tierDefault].filter(Boolean).join(" and ")}.${effortNotice}${prepaidAlternative ? ` ${choice.model} bills a metered pool; pass --model explicitly to keep using it, or pick a free or included model with /fusion:config.` : ""}`) : ""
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
  if (/\bread[ -]only\b/i.test(header) && SMOKE_MARKER_PATTERN.test(brief)) return null;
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

function discardPeerTransport(input, env, agentType, token) {
  if (typeof token !== "string" || !/^[a-f0-9]{48}$/.test(token)) return;
  try {
    const companion = newestEngineCompanion(engineForAgentType(agentType), env);
    if (companion) spawnSync(process.execPath, [companion, "transport-discard", "--raw-args-token", token], { env: { ...env, CLAUDE_CODE_SESSION_ID: input.session_id }, timeout: 3000 });
  } catch {}
}

function prestagePeerPrompt(input, env, agentType, prompt, request, save, worktree = null) {
  const continuation = input.tool_name === "SendMessage";
  if (!input.tool_use_id && !continuation && !worktree) return null;
  if (/^fusion-staged-token: [a-f0-9]{48}\nmode: (?:read-only|write)(?:\noperation: review)?$/.test(prompt)) return null;
  const { brief, separated } = leadingCompanionOptions(prompt);
  const engine = engineForAgentType(agentType);
  const role = engineRoleFromBrief(engine, brief);
  const header = brief.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
  const modeHeader = separated || (request !== prompt && PEER_ROLE_HEADER.test(header));
  const review = /(?:^|[|·,;]\s*)operation\s*:\s*review(?![\w-])/i.test(header);
  const mode = review ? "read-only"
    : explicitPeerMode(leadingCompanionOptions(request).options) ?? ((modeHeader && /\bread[ -]only\b|\bconsult\b/i.test(header)) || ENGINES[engine]?.consultOnlyRoles.includes(role) ? "read-only" : continuation || worktree ? "auto" : null);
  if (!mode) {
    return null;
  }
  const options = { mode, ...(review && ["devin", "cursor", "agy"].includes(engine) ? { operation: "review" } : {}) };
  return stagePeerTransport(input, env, agentType, request, options, save);
}

function stagePeerTransport(input, env, agentType, request, options, save) {
  let transport;
  let output = "";
  const companionEnv = { ...env, CLAUDE_CODE_SESSION_ID: input.session_id };
  try {
    const companion = newestEngineCompanion(engineForAgentType(agentType), env);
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
    const staged = { token: transport.token, ...options };
    save?.(staged);
    return staged;
  } catch {
    const token = typeof transport?.token === "string" && /^[a-f0-9]{48}$/.test(transport.token) ? transport.token
      : typeof transport?.file === "string" ? path.basename(path.dirname(transport.file)).match(/-companion-input-([a-f0-9]{48})$/)?.[1]
      : output.match(/"token"\s*:\s*"([a-f0-9]{48})"/)?.[1];
    discardPeerTransport(input, env, agentType, token);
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
  if (input.tool_use_id) return JSON.stringify([input.session_id, input.tool_use_id]);
  const fallback = input.tool_name === "SendMessage" ? `SendMessage:${input.tool_input?.to}` : `${input.tool_name}:${input.tool_input?.subagent_type}:${companionCwd(input)}:${promptHash(promptText(input.tool_input))}`;
  return JSON.stringify([input.session_id, fallback]);
}

function companionCwd(input, prompt = promptText(input.tool_input), fallback = input.cwd) {
  const configured = optionValue(leadingCompanionOptions(prompt).options, "--cwd");
  const base = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  return canonicalCwd(configured ?? fallback ?? base, base);
}

function explicitPeerMode(options) {
  const write = options.findLast((token) => /^--write(?:=(?:true|false))?$/.test(token));
  if (write) return write === "--write=false" ? "read-only" : "write";
  return options.includes("--transport-default-write") ? "write" : null;
}

function codexWorkspaceSlot(request) {
  const { options, brief } = leadingCompanionOptions(request);
  const mode = explicitPeerMode(options);
  if (mode) return mode === "write";
  const header = brief.trimStart().split(/\r?\n/, 1)[0];
  return !(/\bread[ -]only\b|\bconsult\b|\boperation\s*:\s*review\b/i.test(header) || /^(?:mode|package-type):\s*(?:consult|read[ -]only|review|research|design)\s*$/im.test(brief));
}

function worktreeDispatch(request, worktree) {
  const rawCwd = rawCompanionOptionValue(worktree);
  const { options, optionTokens } = leadingCompanionOptions(request);
  const remaining = options.filter((token, index) => token !== "--cwd" && !token.startsWith("--cwd=") && options[index - 1] !== "--cwd");
  const last = optionTokens.at(-1);
  request = last ? ["--cwd", rawCwd, ...remaining].join(" ") + request.slice(last.index + last[0].length)
    : prependCompanionOptions(request, ["--cwd", rawCwd]);
  const merge = fileURLToPath(new URL("../../merge-worktree.mjs", import.meta.url));
  const quote = (file) => "'" + file.replaceAll("'", "'\\''") + "'";
  return { request, worktree, context: tagMessage("worker-lifecycle.dispatch-advisory", `Codex is using the isolated worktree ${worktree}. After verification, merge it from ${path.resolve(worktree, "../../..")} with node ${quote(merge)} ${quote(worktree)}.`) };
}

function isolationDenial(cwd, error) {
  return { denial: tagMessage("worker-lifecycle.workspace-slot-deny", `Codex already has a wrapper running in ${cwd}. Could not dispatch to an isolated worktree. ${error.stderr?.toString().trim() || error.message}`) };
}

function removeUnclaimedWorktree(entry) {
  if (!entry?.launchTaskId || entry.agentId) return;
  let worktree = entry.worktree;
  if (!worktree) {
    if (!entry.companionCwd) return;
    try {
      worktree = planWorktree(entry.companionCwd, entry.launchTaskId).worktree;
    } catch {
      return;
    }
  }
  removeWorktree(worktree);
}

function reserveHostPeerCapacity(input, agentType, env, taskId = null, now = Date.now(), totalMemoryBytes = os.totalmem()) {
  const key = peerReservationKey(input);
  const request = input.tool_input?.message ?? promptText(input.tool_input);
  const engine = engineForAgentType(agentType);
  const resumeDenial = engine === "codex" && typeof request === "string" && hasResumeOption(leadingCompanionOptions(request).options)
    ? { denial: tagMessage("worker-lifecycle.workspace-slot-deny", "A resumed Codex session must stay in its current checkout. Retry after the writer finishes.") } : null;
  const admission = withPeerCapacityReservations(env, (reservations) => {
    const live = livePeerReservations(reservations, env, now);
    for (const entry of reservations) {
      if (live.includes(entry) || entry.agentId) continue;
      removeUnclaimedWorktree(entry);
      discardPeerTransport({ session_id: entry.sessionId }, env, entry.agentType, entry.stagedRequest?.token);
    }
    reservations.splice(0, reservations.length, ...live);
    const existing = reservations.find((entry) => entry.key === key);
    if (existing) {
      if (existing.launchTaskId && resumeDenial) return resumeDenial;
      if (!input.tool_use_id && input.tool_name !== "SendMessage" && existing.workspaceSlot) {
        return { denial: tagMessage("worker-lifecycle.workspace-slot-deny", "Identical concurrent Codex writes need distinct briefs or tool use ids to deliver each worktree to its wrapper.") };
      }
      if (existing.launchTaskId && !existing.agentId && (!existing.worktree || existing.worktree !== existing.companionCwd)) return { denial: tagMessage("worker-lifecycle.workspace-slot-deny", "The isolated worktree for this dispatch is still being created.") };
      return existing.worktree ? worktreeDispatch(request, existing.worktree) : {};
    }
    const previous = taskId ? readWorkerRecord(taskId, env) : null;
    const cwd = companionCwd(input, request, previous?.companionCwd ?? previous?.workspaceRoot ?? input.cwd);
    const workspaceSlot = engine === "codex" && codexWorkspaceSlot(request);
    const violation = (workspaceSlot || explicitPeerMode(leadingCompanionOptions(request).options) === "write") && worktreeMainCheckoutViolation(request, cwd);
    if (violation) return { denial: tagMessage("worker-lifecycle.brief-validation-deny", violation) };
    if (taskId === null && input.tool_name !== "SendMessage" && !directCodexCommand(engine, latestUserText(input.transcript_path))) {
      const denial = codexQuotaDenial(request, agentType, env);
      if (denial) return { denial };
    }
    const denial = hostPeerCapacityDenial(env, now, totalMemoryBytes, reservations);
    if (denial) return { denial };
    const held = workspaceSlot && (
      reservations.some((entry) => engineForAgentType(entry.agentType) === "codex" && (entry.workspaceSlot ?? true) && (taskId === null || entry.taskId !== taskId) && entry.companionCwd === cwd)
      || readWorkerRecords(env, { strict: true, modifiedSinceMs: now - workerLimits(agentType, env).wallClockMs }).some((record) => engineForAgentType(record.agentType) === "codex" && (record.workspaceSlot ?? record.mode !== "consult") && record.taskId !== taskId && !WORKER_TERMINAL_STATUSES.has(record.transportStatus) && companionCwd({ cwd: record.companionCwd ?? record.workspaceRoot }) === cwd)
    );
    if (held && resumeDenial) return resumeDenial;
    let plan;
    if (held) {
      try {
        plan = planWorktree(cwd, createWorkerTaskId(input.session_id, input.tool_use_id));
        if (rawCompanionOptionValue(plan.worktree) === null) throw new Error("The worktree path cannot be represented in companion options.");
        const violation = worktreeMainCheckoutViolation(worktreeDispatch(request, plan.worktree).request, plan.worktree);
        if (violation) throw new Error(violation);
      } catch (error) {
        return isolationDenial(cwd, error);
      }
    }
    reservations.push({ key, sessionId: input.session_id, toolUseId: input.tool_use_id ?? null, taskId, agentType, workspaceSlot, companionCwd: cwd, parentTranscriptBytesAtDispatch: parentTranscriptByteSize(input.transcript_path), at: now, ...(plan ? { launchTaskId: plan.topic, worktree: plan.worktree } : {}) });
    return plan ? { cwd, plan } : {};
  });
  if (!admission.plan) return admission;
  const { cwd, plan } = admission;
  let worktree;
  try {
    worktree = createPlannedWorktree(plan);
    withPeerCapacityReservations(env, (reservations) => {
      const entry = reservations.find((entry) => entry.launchTaskId === plan.topic);
      if (!entry) throw new Error("Missing peer capacity reservation.");
      entry.companionCwd = worktree;
    });
    return worktreeDispatch(request, worktree);
  } catch (error) {
    try {
      withPeerCapacityReservations(env, (reservations) => {
        const index = reservations.findIndex((entry) => entry.launchTaskId === plan.topic);
        if (reservations[index]?.agentId) worktree = null;
        if (index >= 0) reservations.splice(index, 1);
      });
    } finally {
      if (worktree) removeWorktree(worktree);
    }
    return isolationDenial(cwd, error);
  }
}

function preparePeerLaunch(input, env, agentType, prompt, request, worktree) {
  const key = peerReservationKey(input);
  const prefix = request.endsWith(prompt) ? request.slice(0, request.length - prompt.length) : null;
  function save(stagedRequest) {
    return withPeerCapacityReservations(env, (reservations) => {
      const reservation = reservations.find((entry) => entry.key === key);
      if (!reservation) throw new Error("Missing peer capacity reservation.");
      if (reservation.agentId) {
        if (stagedRequest) throw new Error("The wrapper has already claimed its start context.");
        return true;
      }
      if (!stagedRequest && reservation.originalPrompt === request && reservation.stagedRequest) return reservation.stagedRequest;
      Object.assign(reservation, { promptHash: promptHash(prompt), originalPrompt: request, optionPrefix: prefix, stagedRequest });
      return stagedRequest;
    });
  }
  return save(null) ?? prestagePeerPrompt(input, env, agentType, prompt, request, save, worktree);
}

function releaseHostPeerCapacity(input, env, onRelease) {
  return withPeerCapacityReservations(env, (reservations) => {
    const key = peerReservationKey(input);
    const index = reservations.findIndex((reservation) => reservation.key === key);
    const released = onRelease ? onRelease(reservations[index]) : reservations[index];
    if (index !== -1) {
      reservations.splice(index, 1);
    }
    return released;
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
  const briefBytes = Buffer.byteLength(prompt);
  if (briefBytes > DEFAULT_BRIEF_MAX_BYTES) {
    return { ok: false, reason: `Fusion worker brief exceeds ${DEFAULT_BRIEF_MAX_BYTES} bytes; reduce it to the minimal self-contained task context.` };
  }

  const fields = new Map();
  for (const line of briefEnvelope(prompt)) {
    const match = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    if (!fields.has(key)) fields.set(key, []);
    fields.get(key).push(match[2]);
  }
  const missing = [];
  if (!fields.get("goal")?.some(Boolean)) missing.push("goal:");
  const hasVerification = fields.get("verification")?.some(Boolean);
  if (!hasVerification && !fields.get("acceptance")?.some(Boolean)) missing.push("verification: or acceptance:");
  if (missing.length) {
    return { ok: false, reason: `Fusion worker brief is missing required lines: ${missing.join(", ")}. Copy this envelope and fill each value:\n\ngoal: <task goal>\nverification: <check or acceptance criterion>` };
  }

  const fallbackLines = Array.from(prompt.matchAll(/^[^\S\r\n]*claude-fallback[^\S\r\n]*:(.*)$/gim), ([, reason]) => reason.trim());
  if (fallbackWorker && (fallbackLines.length > 1 || fallbackLines[0] === "")) {
    return { ok: false, reason: "Fusion worker brief `claude-fallback:` may appear once and must name a reason. For example:\n\nclaude-fallback: claude-surface" };
  }
  const fallbackReason = fallbackWorker ? claudeFallbackReason(fallbackLines[0], prompt) : null;
  if (/\b(?:the conversation above|all previous messages|full parent transcript|inherit(?:ed)? conversation)\b/i.test(prompt)) {
    return { ok: false, reason: "Fusion workers receive a minimal isolated brief, not the parent conversation or transcript." };
  }
  if (fields.has("fusion-task-id")) {
    return { ok: false, reason: "`fusion-task-id` is reserved for the lifecycle guard." };
  }
  const packageTypeLines = fields.get("package-type") ?? [];
  if (packageTypeLines.length > 1) {
    return { ok: false, reason: "Fusion worker brief `package-type:` may appear once and must be one of `implementation`, `consult`, `review`, `research`, or `design`." };
  }
  const packageType = packageTypeLines.length === 1
    ? packageTypeLines[0].match(/^(implementation|consult|review|research|design)\s*\.?$/i)?.[1]?.toLowerCase()
    : hasVerification ? "implementation" : "consult";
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
  const sizingLines = fields.get("sizing") ?? [];
  if (sizingLines.length > 1) {
    return { ok: false, reason: "Fusion worker brief `sizing:` may appear once and must be one of `small`, `standard`, or `large`." };
  }
  const sizing = sizingLines[0]?.match(/^(small|standard|large)\s*\.?$/i)?.[1]?.toLowerCase();
  if (sizingLines.length && !sizing) {
    return { ok: false, reason: "Fusion worker brief `sizing:` must be one of `small`, `standard`, or `large`." };
  }
  return {
    ok: true,
    packageType,
    scope: fields.get("scope")?.find(Boolean) ?? "unspecified",
    briefBytes,
    ...(sizing ? { sizing } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
    advisories: briefAdvisories(prompt, briefBytes, Boolean(sizing), env)
  };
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
  const { options, brief } = leadingCompanionOptions(prompt);
  const explicitMode = explicitPeerMode(options);
  if (explicitMode) return explicitMode === "write" ? "implementation" : "consult";
  const prefix = prompt.split(/(?:^|\s)--(?=\s|$)/, 1)[0];
  if (!options.length && /(?:^|\s)--(?:write|transport-default-write)(?=\s|$)/.test(prefix)) return "implementation";
  if (/^mode:\s*write\s*$/im.test(prompt)) return "implementation";
  if (/^mode:\s*(?:consult|review|read[ -]only)\s*$/im.test(brief) || /\bread[ -]only\b|\bconsult\b/i.test(brief.split(/\r?\n/, 1)[0])) return "consult";
  if (engineRoleFromBrief(engineForAgentType(agentType), brief) === "burst") return "implementation";
  return /^verification:\s*\S/im.test(prompt) ? "implementation" : "consult";
}

function createDispatch(input, agentType, userBackgroundAuthorized, env, validation = {}) {
  const reservation = PEER_RESCUE_AGENT_NAMES.has(agentType)
    ? readPeerCapacityReservations(env).find((entry) => entry.key === peerReservationKey(input) && entry.agentType === agentType)
    : null;
  const taskId = reservation?.launchTaskId ?? createWorkerTaskId(input.session_id, input.tool_use_id);
  const prompt = typeof reservation?.originalPrompt === "string" ? reservation.originalPrompt : promptText(input.tool_input);
  const peerChoice = PEER_RESCUE_AGENT_NAMES.has(agentType) ? dispatchEngineChoice(engineForAgentType(agentType), prompt, env) : null;
  const [header = "", ...fields] = briefEnvelope(peerChoice ? leadingCompanionOptions(prompt).brief : prompt);
  const headerFields = peerChoice ? header.split(/\s*\|(?=\s*(?:[\w-]+\s*:|(?:read[ -]only|write|consult|effort\s+\w+)\s*(?:\||$)))/i) : [header];
  const verification = [...headerFields, ...fields].map((line) => line.trim()).find((line) => /^verification\s*:/i.test(line));
  const command = verification?.slice(verification.indexOf(":") + 1).trim();
  const packageType = validation.packageType ?? fallbackPackageType(agentType, promptText(input.tool_input));
  const collectorIdentity = canonicalWorkerAgentType(agentType) === "fusion:job-collector" ? collectorRequestIdentity(prompt) : null;
  const record = createWorkerRecord({
    taskId,
    sessionId: input.session_id,
    dispatchToolUseId: input.tool_use_id ?? null,
    promptHash: promptHash(promptText(input.tool_input)),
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
    scope: validation.scope,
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


export { removeUnclaimedWorktree, stagePeerTransport, discardPeerTransport, continuationRequest, reusableCompanionOptions, preparePeerLaunch, promptText, leadingCompanionOptions, optionValue, engineInfraDenial, injectedPeerDefaults, codexQuotaDenial, prestagePeerPrompt, parentContextAdvisoryTokens, parentContextTokens, hostPeerCapacity, hostPeerCapacityDenial, reserveHostPeerCapacity, releaseHostPeerCapacity, verificationManifestPath, globToRegExp, readVerificationManifest, pathsNamedInBrief, missingVerificationSuites, briefAdvisories, validateWorkerBrief, externalUserText, latestUserText, latestUserRequestedBackground, safeDescription, completionContract, collectorRequestIdentity, createDispatch, claimParentContextAdvisory, briefArtifactPath };
