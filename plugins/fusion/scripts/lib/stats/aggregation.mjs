import fs from "node:fs";
import { ENGINES, ENGINE_IDS, ENGINE_TERMINAL_STATUSES, PEER_RESCUE_AGENT_NAMES, engineStateRoots } from "../../lib/engines.mjs";
import { canonicalWorkerAgentType, WORKER_TERMINAL_STATUSES, isSettledWorker, readWorkerRecords, readWorkerRollups, workerElapsedMs } from "../../lib/worker-state.mjs";
import { FILE_ENGINE_DESCRIPTORS, checkedUsageAddition, codexSku, isSupersededCodexJob, loadAllObservationCandidates, normalizeClaudeWorkerUsage, observationForJob, scopedObservationForJob, summarizeCodexSkuTelemetry, tokenUsageForJob } from "./engine-evidence.mjs";
import { CODEX_ACCEPTANCE_STATES, RESUMABLE_CODEX_FAILURE_KINDS, TOKEN_USAGE_FILENAME, bump, fusionWorkspaceKey, isSmokeProbeRecord, loadTokenUsageObservations, nonEmptyString, normalizeCollectionMethod, readCodexJobEvidence, readWorkspaceJobFiles, resolveCodexJobEffort, resolveCodexJobModel, resolveGitWorkspaceRoot, resolveStateRoot, selectPreferredJobs, workspaceRootsShareRepository } from "./evidence.mjs";
import { buildCoercionLedger, buildFleetUsageStats, readStatsAuditEvents } from "./fleet.mjs";
import { REPLAY_KINDS, outranksReplayKind } from "../guard/replay.mjs";

function semanticAcceptance(raw, superseded = false) {
  const recorded = raw?.semanticStatus ?? raw?.acceptance;
  if (recorded === "accepted" || recorded === "rejected") {
    return recorded;
  }
  return superseded ? "superseded" : "unverified";
}

function workerInfrastructureKind(record) {
  if (!record) {
    return null;
  }
  const peerKind = nonEmptyString(record.peerFailureKind);
  if (["sandbox", "auth", "setup", "network", "quota", "region"].includes(peerKind)) {
    return peerKind;
  }
  if (record.failureKind === "launch") {
    return "launch";
  }
  if (record.infraFailure !== true) {
    return null;
  }
  const failureKind = nonEmptyString(record.failureKind);
  return peerKind ?? failureKind ?? (record.acceptance === "accepted" && record.transportStatus === "done" ? null : "unknown");
}

function addPeerVerdict(byEngine, engine, ids, verdict, record) {
  const entries = byEngine.get(engine);
  if (!entries) {
    return;
  }
  for (const id of new Set(ids.filter((value) => typeof value === "string" && value.trim()))) {
    entries.set(id, { acceptance: verdict, infrastructureKind: workerInfrastructureKind(record), taskId: record.taskId ?? null });
  }
}

function peerVerdictMap(records) {
  const byEngine = new Map(ENGINE_IDS.map((engine) => [engine, new Map()]));
  for (const record of records) {
    const continuations = Array.isArray(record.continuations) ? record.continuations : [];
    const priorIds = new Set(continuations.flatMap((round) => [...(Array.isArray(round?.peerJobIds) ? round.peerJobIds : []), round?.peerJobId]));
    const currentIds = [...(Array.isArray(record.peerJobIds) ? record.peerJobIds : []), record.peerJobId].filter((id) => !priorIds.has(id));
    addPeerVerdict(byEngine, record.peerEngine, currentIds, record.acceptance, record);
    addPeerVerdict(byEngine, record.expectedPeerEngine, [record.expectedPeerJobId], record.acceptance, record);
    for (const continuation of continuations) {
      addPeerVerdict(byEngine, record.peerEngine, [...(Array.isArray(continuation?.peerJobIds) ? continuation.peerJobIds : []), continuation?.peerJobId], continuation?.acceptance, continuation);
    }
  }
  return byEngine;
}

export function workerSnapshot(env) {
  const records = readWorkerRecords(env);
  return {
    records,
    byTaskId: new Map(records.filter((record) => record.taskId).map((record) => [record.taskId, record])),
    byPeerJobId: peerVerdictMap(records)
  };
}

export function acceptanceGap(raw, joined) {
  return joined ? "unsettled" : "direct";
}

export function emptyAcceptanceGaps() {
  return { unsettled: 0, direct: 0 };
}

export function resolvedEngineAcceptance(raw, engine, verdicts, superseded = false) {
  const joined = verdicts.get(engine)?.get(raw?.id);
  const own = [raw?.semanticStatus, raw?.acceptance].find((value) => value === "accepted" || value === "rejected");
  if (own === "accepted" || own === "rejected") {
    return own;
  }
  if (joined?.acceptance === "accepted" || joined?.acceptance === "rejected") {
    return joined.acceptance;
  }
  if (superseded) {
    return "superseded";
  }
  return joined ? "unverified" : "untracked";
}

export function acceptanceSummary() {
  return { accepted: 0, judged: 0, rate: 0 };
}

export function countJudged(summary, acceptance, infrastructureKind) {
  if (!infrastructureKind && (acceptance === "accepted" || acceptance === "rejected")) {
    summary.judged += 1;
    summary.accepted += Number(acceptance === "accepted");
    summary.rate = summary.accepted / summary.judged;
  }
}

function acceptanceProvenance(raw) {
  const acceptanceSource = nonEmptyString(raw?.acceptanceSource);
  const acceptanceRecordedAt = nonEmptyString(raw?.acceptanceRecordedAt);
  return {
    ...(acceptanceSource ? { acceptanceSource } : {}),
    ...(acceptanceRecordedAt ? { acceptanceRecordedAt } : {})
  };
}

function includeWorkspaceJob(job, all, descriptor, cwd, workspaceRoot, repositoryCache) {
  return all || descriptor.matchesWorkspace(job, cwd, workspaceRoot, repositoryCache);
}

export function fileBasedEngineStats(descriptor, { all = false, env = process.env, cwd = process.cwd(), workers = null, smokeCache = new Map() } = {}) {
  const root = resolveStateRoot(descriptor, env);
  const availableRoots = descriptor.multiRootState ? engineStateRoots(descriptor.id, env) : [root];
  if (!availableRoots.some((candidate) => fs.existsSync(candidate))) {
    return { available: false, reason: descriptor.unavailableReason };
  }
  let jobs;
  try {
    jobs = descriptor.enumerateJobs(root, { all, env, cwd });
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (descriptor.requiresJobs && jobs.length === 0) {
    return { available: false, reason: descriptor.unavailableReason };
  }
  const workspaceRoot = typeof descriptor.resolveScope === "function" ? descriptor.resolveScope(cwd) : cwd;
  const repositoryCache = new Map();
  const candidates = all
    ? jobs
    : jobs.map((job) => includeWorkspaceJob(job, all, descriptor, cwd, workspaceRoot, repositoryCache) && !job?._fusionScopeKey ? { ...job, _fusionScopeKey: fusionWorkspaceKey(workspaceRoot) } : job);
  const scoped = selectPreferredJobs(candidates, descriptor, (job) => includeWorkspaceJob(job, all, descriptor, cwd, workspaceRoot, repositoryCache));
  if (descriptor.requiresScopedJobs && !all && scoped.length === 0) {
    return { available: false, reason: descriptor.unavailableReason };
  }
  const nonSmoke = [];
  let smokeProbesExcluded = 0;
  for (const raw of scoped) {
    if (isSmokeProbeRecord(raw, smokeCache)) {
      smokeProbesExcluded += 1;
    } else {
      nonSmoke.push(raw);
    }
  }
  const byStatus = {};
  const byKind = {};
  const byModel = {};
  const byEffort = {};
  const byMode = {};
  const byFailureKind = {};
  const byAcceptance = {};
  const infrastructureDeaths = { total: 0, byKind: {} };
  const judgedExcludingInfrastructure = acceptanceSummary();
  const verdicts = (workers ?? workerSnapshot(env)).byPeerJobId;
  const acceptanceGaps = emptyAcceptanceGaps();
  const byEvidence = {};
  const auditCache = new Map();
  const tokenObservations = descriptor.usesTokenUsageObservations ? loadAllObservationCandidates(env, TOKEN_USAGE_FILENAME, loadTokenUsageObservations) : new Map();
  const observationRepositoryCache = new Map();
  let tokenTotals = { ...(descriptor.emptyTokenTotals ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 }) };
  let tokenAggregationOverflow = false;
  let jobsWithTokenUsage = 0;
  let jobsWithIncompleteTokenUsage = 0;
  let jobsWithoutTokenUsage = 0;
  let jobsWithUnreportedTokenUsage = 0;
  let pendingTransportJobs = 0;
  const acceptedWithErrorTransport = [];
  const doneWithoutAcceptance = [];
  const codexSkuTelemetryEntries = [];
  let durationSum = 0;
  let durationCount = 0;
  let earliest = null;
  let latest = null;
  for (const raw of nonSmoke) {
    const job = descriptor.normalizeJob(raw);
    const acceptance = resolvedEngineAcceptance(raw, descriptor.id, verdicts, descriptor.usesSupersededJobs && isSupersededCodexJob(raw, nonSmoke));
    const joined = verdicts.get(descriptor.id)?.get(raw?.id);
    const infrastructureKind = joined?.infrastructureKind ?? null;
    let model = null;
    let effort = null;
    bump(byStatus, job.status);
    bump(byKind, job.kind);
    bump(byEvidence, job.evidence ?? "state");
    if (typeof descriptor.resolveMode === "function") {
      bump(byMode, descriptor.resolveMode(raw, job));
    }
    if (typeof descriptor.resolveFailureKind === "function") {
      const failureKind = descriptor.resolveFailureKind(raw, job);
      if (failureKind) {
        bump(byFailureKind, failureKind);
      }
    }
    if (descriptor.includeByModel && typeof descriptor.resolveModel === "function") {
      const observation = descriptor.usesModelAudit ? observationForJob(raw, env, auditCache) : null;
      model = descriptor.resolveModel(raw, observation);
      effort = typeof descriptor.resolveEffort === "function" ? descriptor.resolveEffort(raw, observation) : null;
      const modelKey = effort ? `${model}@${effort}` : model;
      const billingPool = descriptor.resolveBillingPool?.(raw);
      bump(byModel, billingPool ? `${modelKey} (${billingPool})` : modelKey);
      bump(byEffort, effort ?? "unavailable");
    }
    let codexUsage = null;
    if (descriptor.usesSkuTelemetry) {
      const observation = raw?.id ? scopedObservationForJob(tokenObservations, raw, observationRepositoryCache) : null;
      codexUsage = tokenUsageForJob(raw, observation);
      const createdAtMs = Date.parse(job.createdAt ?? "");
      if (Number.isFinite(createdAtMs)) {
        codexSkuTelemetryEntries.push({
          sku: codexSku(model ?? "unknown", effort),
          model: model ?? "unknown",
          createdAtMs,
          terminal: descriptor.isTerminal(raw),
          acceptance,
          infrastructureKind,
          failureKind: nonEmptyString(raw?.failureKind),
          outputTokens: codexUsage.usage?.outputTokens ?? null,
          durationSeconds: job.durationSeconds,
          timeoutMs: raw?.timeoutMs ?? null
        });
      }
    }
    if (descriptor.isTerminal(raw)) {
      bump(byAcceptance, acceptance);
      if (acceptance === "untracked" || acceptance === "unverified") {
        acceptanceGaps[acceptanceGap(raw, joined)] += 1;
      }
      countJudged(judgedExcludingInfrastructure, acceptance, infrastructureKind);
      if (infrastructureKind) {
        infrastructureDeaths.total += 1;
        bump(infrastructureDeaths.byKind, infrastructureKind);
      }
    } else {
      pendingTransportJobs += 1;
    }
    if (descriptor.usesAcceptanceEpoch) {
      const jobId = nonEmptyString(raw?.id);
      if (jobId && job.status === "error" && acceptance === "accepted" && !RESUMABLE_CODEX_FAILURE_KINDS.has(nonEmptyString(raw?.failureKind))) {
        acceptedWithErrorTransport.push(jobId);
      }
      if (jobId && job.status === "done" && (acceptance === "unverified" || acceptance === "untracked")) {
        doneWithoutAcceptance.push(jobId);
      }
    }
    if (descriptor.includeTokenUsage && descriptor.isTerminal(raw)) {
      const observation = descriptor.usesTokenUsageObservations && raw?.id ? scopedObservationForJob(tokenObservations, raw, observationRepositoryCache) : null;
      const usageResult = codexUsage ?? (typeof descriptor.resolveTokenUsage === "function" ? descriptor.resolveTokenUsage(raw) : tokenUsageForJob(raw, observation));
      if (usageResult.usage) {
          jobsWithTokenUsage += 1;
          if (!tokenAggregationOverflow) {
            const nextTotals = checkedUsageAddition(tokenTotals, usageResult.usage);
            if (nextTotals) {
              tokenTotals = nextTotals;
            } else {
              tokenAggregationOverflow = true;
            }
          }
        } else {
          jobsWithoutTokenUsage += 1;
          if (usageResult.availability === "partial") {
            jobsWithIncompleteTokenUsage += 1;
          } else {
            jobsWithUnreportedTokenUsage += 1;
          }
        }
    }
    if (job.durationSeconds != null) {
      durationSum += job.durationSeconds;
      durationCount += 1;
    }
    const created = job.createdAt;
    if (created) {
      if (!earliest || created < earliest) {
        earliest = created;
      }
      if (!latest || created > latest) {
        latest = created;
      }
    }
  }
  const codexSkuTelemetry = descriptor.usesSkuTelemetry ? summarizeCodexSkuTelemetry(codexSkuTelemetryEntries, env) : null;
  return {
    available: true,
    scope: all ? "all" : workspaceRoot,
    totalJobs: nonSmoke.length,
    smokeProbesExcluded,
    byStatus,
    byAcceptance,
    acceptanceGaps,
    infrastructureDeaths,
    judgedExcludingInfrastructure,
    ...(descriptor.usesAcceptanceEpoch
      ? {
          byTransportStatus: { ...byStatus },
          acceptanceScope: "terminal transport jobs only",
          pendingTransportJobs,
          acceptanceAnomalies: {
            acceptedWithErrorTransport,
            doneWithoutAcceptance
          }
        }
      : { acceptanceScope: "terminal transport jobs only", pendingTransportJobs }),
    ...(codexSkuTelemetry?.last7DaysBySku.length ? { last7DaysBySku: codexSkuTelemetry.last7DaysBySku } : {}),
    ...(codexSkuTelemetry?.laneSignalDrift.length ? { laneSignalDrift: codexSkuTelemetry.laneSignalDrift } : {}),
    byKind,
    ...(typeof descriptor.resolveMode === "function" ? { byMode } : {}),
    ...(typeof descriptor.resolveFailureKind === "function" ? { byFailureKind } : {}),
    ...(descriptor.includeByModel ? { byModel } : {}),
    ...(descriptor.includeByModel ? { byEffort } : {}),
    ...(descriptor.includeTokenUsage
      ? {
          tokenUsage: {
            availability: tokenAggregationOverflow ? "overflow" : jobsWithTokenUsage === 0 ? "unavailable" : jobsWithoutTokenUsage === 0 ? "available" : "partial",
            scope: descriptor.tokenUsageScope ?? "terminal jobs only",
            jobsWithUsage: jobsWithTokenUsage,
            jobsWithIncompleteUsage: jobsWithIncompleteTokenUsage,
            jobsWithoutUsage: jobsWithoutTokenUsage,
            jobsWithUnreportedUsage: jobsWithUnreportedTokenUsage,
            totals: jobsWithTokenUsage > 0 && !tokenAggregationOverflow ? tokenTotals : null,
            ...(tokenAggregationOverflow ? { aggregationOverflow: true } : {})
          },
          ...(descriptor.exposesEvidence
            ? {
                evidence: {
                  bySource: byEvidence,
                  recoveredTerminalJobs: byEvidence["terminal-ledger"] ?? 0,
                  isLowerBound: true
                }
              }
            : {})
        }
      : {}),
    meanWallClockSeconds: durationCount > 0 ? Math.round((durationSum / durationCount) * 1000) / 1000 : null,
    earliestCreatedAt: earliest,
    latestCreatedAt: latest,
    note: descriptor.note
  };
}

export function codexStats(options = {}) {
  return fileBasedEngineStats(FILE_ENGINE_DESCRIPTORS.codex, options);
}

function countFallbackReason(counts, record, count = 1) {
  if (["fusion:claude-worker", "fusion:trivial-worker"].includes(canonicalWorkerAgentType(record.agentType))) {
    const reason = nonEmptyString(record.fallbackReason) ?? "unrecorded";
    counts.set(reason, (counts.get(reason) ?? 0) + count);
  }
}

export function claudeWorkerStats({ all = false, env = process.env, cwd = process.cwd(), sessionId = null, workers = null, smokeCache = new Map() } = {}) {
  const workspaceRoot = resolveGitWorkspaceRoot(cwd);
  const repositoryCache = new Map();
  const scopedRecords = (workers ?? workerSnapshot(env)).records.filter((record) => {
    const agentType = canonicalWorkerAgentType(record.agentType);
    if (!agentType || agentType === "fusion:job-collector") {
      return false;
    }
    if (sessionId && record.sessionId !== sessionId) {
      return false;
    }
    return all || workspaceRootsShareRepository(record.workspaceRoot, workspaceRoot, repositoryCache);
  });
  const records = [];
  let smokeProbesExcluded = 0;
  for (const record of scopedRecords) {
    if (isSmokeProbeRecord(record, smokeCache)) {
      smokeProbesExcluded += 1;
    } else {
      records.push(record);
    }
  }
  const byStatus = {};
  const byAcceptance = {};
  const byAgent = {};
  const fallbackReasons = new Map();
  const infrastructureDeaths = { total: 0, byKind: {} };
  const judgedExcludingInfrastructure = acceptanceSummary();
  const byFailureKind = {};
  const byDelivery = {};
  const byModel = {};
  const byCollectionMethod = {};
  let usage = { inputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0, totalTokens: 0, uncachedTokens: 0 };
  let usageAggregationOverflow = false;
  let pendingTransportJobs = 0;
  let harnessAsyncDeliveries = 0;
  let completeUsage = 0;
  let partialUsage = 0;
  let unreportedUsage = 0;
  let durationSum = 0;
  let durationCount = 0;
  let earliest = null;
  let latest = null;
  for (const record of records) {
    const status = nonEmptyString(record.transportStatus) ?? "unknown";
    bump(byStatus, status);
    bump(byAgent, nonEmptyString(record.agentType) ?? "unknown");
    countFallbackReason(fallbackReasons, record);
    bump(byDelivery, nonEmptyString(record.expectedDelivery) ?? "unknown");
    const collectionMethod = normalizeCollectionMethod(record.collectionMethod);
    if (collectionMethod) {
      bump(byCollectionMethod, collectionMethod);
    }
    if (record.resolvedModel) {
      bump(byModel, record.resolvedModel);
    }
    if (record.deliveryMode === "harness_async") {
      harnessAsyncDeliveries += 1;
    }
    if (record.failureKind) {
      bump(byFailureKind, record.failureKind);
    }
    if (WORKER_TERMINAL_STATUSES.has(status)) {
      const acceptance = CODEX_ACCEPTANCE_STATES.has(record.acceptance) ? record.acceptance : "unverified";
      const infrastructureKind = workerInfrastructureKind(record);
      bump(byAcceptance, acceptance);
      countJudged(judgedExcludingInfrastructure, acceptance, infrastructureKind);
      if (infrastructureKind) {
        infrastructureDeaths.total += 1;
        bump(infrastructureDeaths.byKind, infrastructureKind);
      }
    } else {
      pendingTransportJobs += 1;
    }
    if (record.usageAvailability === "available") {
      const normalizedUsage = normalizeClaudeWorkerUsage(record.usage);
      if (normalizedUsage) {
        completeUsage += 1;
        if (!usageAggregationOverflow) {
          const nextUsage = checkedUsageAddition(usage, normalizedUsage);
          if (nextUsage) {
            usage = nextUsage;
          } else {
            usageAggregationOverflow = true;
          }
        }
      } else {
        partialUsage += 1;
      }
    } else if (record.usageAvailability === "partial") {
      partialUsage += 1;
    } else {
      unreportedUsage += 1;
    }
    const elapsed = workerElapsedMs(record);
    if (elapsed !== null) {
      durationSum += elapsed / 1000;
      durationCount += 1;
    }
    const created = Date.parse(record.createdAt ?? "");
    if (Number.isFinite(created)) {
      earliest = earliest == null || created < earliest ? created : earliest;
      latest = latest == null || created > latest ? created : latest;
    }
  }
  const identities = records
    .slice()
    .sort((left, right) => Date.parse(right.createdAt ?? "") - Date.parse(left.createdAt ?? ""))
    .slice(0, 100)
    .map((record) => {
      const collectionMethod = normalizeCollectionMethod(record.collectionMethod);
      return {
        taskId: record.taskId,
        sessionId: record.sessionId ?? null,
        agentId: record.agentId ?? null,
        backgroundTaskId: record.backgroundTaskId ?? null,
        agentType: record.agentType,
        transportStatus: record.transportStatus,
        acceptance: record.acceptance ?? "unverified",
        ...(collectionMethod ? { collectionMethod } : {}),
        ...acceptanceProvenance(record)
      };
    });
  return {
    available: true,
    totalJobs: records.length,
    smokeProbesExcluded,
    byTransportStatus: byStatus,
    byAcceptance,
    infrastructureDeaths,
    judgedExcludingInfrastructure,
    acceptanceScope: "terminal transport jobs only",
    pendingTransportJobs,
    byAgent,
    fallbackReasons: Object.fromEntries(fallbackReasons),
    byFailureKind,
    harnessAsyncDeliveries,
    byDelivery,
    byModel,
    byCollectionMethod,
    usage: usageAggregationOverflow ? null : usage,
    usageCoverage: {
      availability: usageAggregationOverflow ? "overflow" : records.length > 0 && completeUsage === records.length ? "available" : completeUsage > 0 ? "partial" : "unavailable",
      completeJobs: completeUsage,
      incompleteJobs: partialUsage,
      unreportedJobs: unreportedUsage,
      ...(usageAggregationOverflow ? { aggregationOverflow: true } : {})
    },
    meanWallClockSeconds: durationCount > 0 ? Math.round((durationSum / durationCount) * 1000) / 1000 : null,
    earliestCreatedAt: earliest == null ? null : new Date(earliest).toISOString(),
    latestCreatedAt: latest == null ? null : new Date(latest).toISOString(),
    identities
  };
}

export function listWorkspaceEntries(stateRoot) {
  if (!fs.existsSync(stateRoot)) {
    return [];
  }
  return fs
    .readdirSync(stateRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

export const WORKSPACE_ENGINE_DESCRIPTORS = [
  {
    id: "grok",
    displayName: ENGINES.grok.displayName,
    unavailableReason: FILE_ENGINE_DESCRIPTORS.grok.unavailableReason,
    resolveRoot: (env) => engineStateRoots("grok", env)[0],
    enumerateJobs: readWorkspaceJobFiles,
    traceModel: (raw) => nonEmptyString(raw?.request?.model),
    traceEffort: (raw) => nonEmptyString(raw?.request?.effort),
    cwdOf: (raw) => (typeof raw.cwd === "string" ? raw.cwd : null),
    sessionOf: (raw) => (typeof raw.claudeSessionId === "string" ? raw.claudeSessionId : null),
    isLive: (raw) => !ENGINE_TERMINAL_STATUSES.has(raw.status)
  },
  {
    id: "codex",
    displayName: ENGINES.codex.displayName,
    unavailableReason: FILE_ENGINE_DESCRIPTORS.codex.unavailableReason,
    resolveRoot: (env) => engineStateRoots("codex", env)[0],
    enumerateJobs: readCodexJobEvidence,
    multiRootState: true,
    usesSupersededJobs: true,
    exposesTransportStatus: true,
    traceApproximate: true,
    traceModel: (raw, env, auditCache) => resolveCodexJobModel(raw, observationForJob(raw, env, auditCache)),
    traceEffort: (raw, env, auditCache) => resolveCodexJobEffort(raw, observationForJob(raw, env, auditCache)),
    cwdOf: (raw) => (typeof raw.workspaceRoot === "string" ? raw.workspaceRoot : null),
    sessionOf: (raw) => nonEmptyString(raw?.sessionId) ?? nonEmptyString(raw?.claudeSessionId),
    isLive: (raw) => !ENGINE_TERMINAL_STATUSES.has(raw.status),
    dedupeById: true,
    isTerminal: (raw) => ENGINE_TERMINAL_STATUSES.has(raw.status)
  },
  ...ENGINE_IDS.filter((id) => id !== "codex" && id !== "grok").map((id) => ({
    id,
    displayName: ENGINES[id].displayName,
    unavailableReason: FILE_ENGINE_DESCRIPTORS[id].unavailableReason,
    resolveRoot: (env) => engineStateRoots(id, env)[0],
    enumerateJobs: readWorkspaceJobFiles,
    traceModel: (raw) => nonEmptyString(raw?.resolvedModel),
    traceEffort: (raw) => raw?.effortApplied === true ? nonEmptyString(raw?.resolvedEffort) ?? nonEmptyString(raw?.requestedEffort) : null,
    cwdOf: (raw) => (typeof raw.cwd === "string" ? raw.cwd : null),
    sessionOf: (raw) => (typeof raw.claudeSessionId === "string" ? raw.claudeSessionId : null),
    isLive: (raw) => !ENGINE_TERMINAL_STATUSES.has(raw.status)
  }))
];

export const STATS_PROVIDER_REGISTRY = [
  {
    id: "claudeWorkers",
    displayName: "Claude workers",
    collect: (options) => claudeWorkerStats(options)
  },
  ...ENGINE_IDS.map((id) => ({
    id,
    displayName: ENGINES[id].displayName,
    collect: (options) => fileBasedEngineStats(FILE_ENGINE_DESCRIPTORS[id], options)
  })).sort((left, right) => FILE_ENGINE_DESCRIPTORS[left.id].displayOrder - FILE_ENGINE_DESCRIPTORS[right.id].displayOrder)
];

function retiredWorkerStats(env) {
  const stats = {
    totalJobs: 0,
    byAgent: {},
    byAcceptance: {},
    byFailureKind: {},
    fallbackReasons: new Map(),
    tokenSums: { outputTokens: 0, uncachedTokens: 0, cacheReadInputTokens: 0 }
  };
  for (const row of readWorkerRollups(env)) {
    if (row.schemaVersion !== 1 || !Number.isSafeInteger(row.count) || row.count < 0) {
      continue;
    }
    stats.totalJobs += row.count;
    countFallbackReason(stats.fallbackReasons, row, row.count);
    stats.byAgent[row.agentType ?? "unknown"] = (stats.byAgent[row.agentType ?? "unknown"] ?? 0) + row.count;
    stats.byAcceptance[row.acceptance ?? "unknown"] = (stats.byAcceptance[row.acceptance ?? "unknown"] ?? 0) + row.count;
    stats.byFailureKind[row.failureKind ?? "none"] = (stats.byFailureKind[row.failureKind ?? "none"] ?? 0) + row.count;
    stats.tokenSums.outputTokens += row.outputTokensSum ?? 0;
    stats.tokenSums.uncachedTokens += row.uncachedTokensSum ?? 0;
    stats.tokenSums.cacheReadInputTokens += row.cacheReadInputTokensSum ?? 0;
  }
  return { ...stats, fallbackReasons: Object.fromEntries(stats.fallbackReasons) };
}

function parentContextAtDispatch(records, all, workspaceRoot) {
  const repositoryCache = new Map();
  const values = records
    .filter((record) => all || workspaceRootsShareRepository(record.workspaceRoot, workspaceRoot, repositoryCache))
    .map((record) => record.parentContextTokensAtDispatch)
    .filter((value) => Number.isSafeInteger(value) && value >= 0)
    .sort((left, right) => left - right);
  const middle = Math.floor(values.length / 2);
  return {
    dispatchCount: values.length,
    medianTokens: values.length ? (values[middle] + values[Math.floor((values.length - 1) / 2)]) / 2 : null,
    p90Tokens: values.length ? values[Math.ceil(values.length * 0.9) - 1] : null
  };
}

export function verificationEvidence(records, audit, all, workspaceRoot) {
  const recent = { days: 7, accepted: 0, evidenced: 0, rate: 0 };
  const summary = { accepted: 0, evidenced: 0, rate: 0, recent };
  if (audit.startMs == null) {
    return summary;
  }
  const nowMs = Date.now();
  const recentStartMs = nowMs - recent.days * 86400000;
  const verifications = new Map();
  for (const event of audit.events) {
    if (event.event === "verification") {
      const times = verifications.get(event.session) ?? [];
      times.push(event.atMs);
      verifications.set(event.session, times);
    }
  }
  const repositoryCache = new Map();
  for (const record of records) {
    if (record.packageType !== "implementation" || record.acceptance !== "accepted" || (audit.sessionId && record.sessionId !== audit.sessionId) || (!all && !workspaceRootsShareRepository(record.workspaceRoot, workspaceRoot, repositoryCache))) {
      continue;
    }
    const acceptedAt = Date.parse(record.acceptanceRecordedAt ?? "");
    if (!Number.isFinite(acceptedAt) || acceptedAt < audit.startMs || acceptedAt > (audit.untilMs ?? Infinity)) {
      continue;
    }
    const finishedAt = Date.parse(record.finishedAt ?? "");
    if (!Number.isFinite(finishedAt)) {
      continue;
    }
    summary.accepted += 1;
    const evidenced = (verifications.get(record.sessionId) ?? []).some((atMs) => atMs >= finishedAt && atMs <= acceptedAt + 5000);
    if (evidenced) {
      summary.evidenced += 1;
    }
    if (acceptedAt >= recentStartMs && acceptedAt <= nowMs) {
      recent.accepted += 1;
      recent.evidenced += Number(evidenced);
    }
  }
  summary.rate = summary.accepted > 0 ? summary.evidenced / summary.accepted : 0;
  recent.rate = recent.accepted > 0 ? recent.evidenced / recent.accepted : 0;
  return summary;
}

export function summarizeMainLoopReplay(records, audit, all, workspaceRoot) {
  const repositoryCache = new Map();
  const scopedRecords = records.filter((record) => (!audit.sessionId || record.sessionId === audit.sessionId) && (all || workspaceRootsShareRepository(record.workspaceRoot, workspaceRoot, repositoryCache)));
  const sessions = new Set(audit.sessionId ? [audit.sessionId] : scopedRecords.map((record) => record.sessionId));
  const turns = new Map();
  const replaced = new Set();
  let earliestReplayMs = Infinity;
  for (const event of audit.events) {
    if (event.event !== "replay" || !sessions.has(event.session)) {
      continue;
    }
    earliestReplayMs = Math.min(earliestReplayMs, event.atMs);
    const key = `${event.session}\u0000${event.turn}`;
    for (const provisional of event.replaces ?? []) replaced.add(`${event.session}\u0000${provisional}`);
    const turn = turns.get(key) ?? { kind: event.kind, tokens: 0, measuredTokens: 0, stopTokens: 0 };
    if (outranksReplayKind(event.kind, turn.kind)) {
      turn.kind = event.kind;
    }
    turn.tokens = Math.max(turn.tokens, event.tokens);
    if (event.measured) turn.measuredTokens = Math.max(turn.measuredTokens, event.tokens);
    if (event.tool === "Stop" && event.measured) turn.stopTokens = event.tokens;
    turns.set(key, turn);
  }
  for (const key of replaced) turns.delete(key);
  if (turns.size === 0) {
    return null;
  }
  const acceptedPackages = verificationEvidence(scopedRecords, { ...audit, startMs: earliestReplayMs }, true, null).accepted;
  const byKind = Object.fromEntries(REPLAY_KINDS.map((kind) => [kind, { tokens: 0, turns: 0 }]));
  let totalTokens = 0;
  let unmeasuredTurns = 0;
  let unmeasuredTokens = 0;
  for (const turn of turns.values()) {
    const tokens = turn.stopTokens || turn.measuredTokens || turn.tokens;
    totalTokens += tokens;
    if (!turn.measuredTokens) {
      unmeasuredTurns += 1;
      unmeasuredTokens += tokens;
    }
    byKind[turn.kind].tokens += tokens;
    byKind[turn.kind].turns += 1;
  }
  return {
    totalTokens,
    totalTurns: turns.size,
    acceptedPackages,
    tokensPerAcceptedPackage: acceptedPackages > 0 ? totalTokens / acceptedPackages : null,
    byKind,
    unmeasuredTurns,
    unmeasuredTokens
  };
}

function wrapperDelivery(records, all, workspaceRoot) {
  const nowMs = Date.now();
  const recentStartMs = nowMs - 7 * 86400000;
  const repositoryCache = new Map();
  const byVersion = new Map();
  for (const record of records) {
    const createdAt = Date.parse(record.createdAt ?? "");
    if (!PEER_RESCUE_AGENT_NAMES.has(record.agentType) || !Number.isFinite(createdAt) || createdAt < recentStartMs || createdAt > nowMs || (!all && !workspaceRootsShareRepository(record.workspaceRoot, workspaceRoot, repositoryCache))) {
      continue;
    }
    const version = nonEmptyString(record.companionVersion) ?? "unknown";
    const row = byVersion.get(version) ?? { version, jobs: 0, deliveryFailures: 0, retried: 0 };
    row.jobs += 1;
    row.deliveryFailures += Number(record.failureKind === "delivery");
    row.retried += Number(record.retryCount > 0);
    byVersion.set(version, row);
  }
  return [...byVersion.values()].sort((left, right) => right.version.localeCompare(left.version, undefined, { numeric: true }));
}

export function buildFusionStats({ all = false, env = process.env, cwd = process.cwd() } = {}) {
  const workers = workerSnapshot(env);
  const smokeCache = new Map();
  const workspaceRoot = resolveGitWorkspaceRoot(cwd);
  const options = { all, env, cwd, workers, smokeCache };
  const engines = {};
  for (const provider of STATS_PROVIDER_REGISTRY) {
    engines[provider.id] = provider.collect(options);
  }
  const audit = readStatsAuditEvents(env);
  const fleet = buildFleetUsageStats({ env, audit });
  const parentContext = parentContextAtDispatch(workers.records, all, workspaceRoot);
  const verification = verificationEvidence(workers.records, audit, all, workspaceRoot);
  const mainLoopReplay = summarizeMainLoopReplay(workers.records, audit, all, workspaceRoot);
  return {
    scope: all ? "all" : workspaceRoot,
    ...(parentContext.dispatchCount > 0 ? { parentContextAtDispatch: parentContext } : {}),
    ...engines,
    ...(all ? { retiredWorkers: retiredWorkerStats(env) } : {}),
    fleet,
    coercionLedger: buildCoercionLedger({ env, fleet, audit }),
    verificationEvidence: verification,
    ...(mainLoopReplay ? { mainLoopReplay } : {}),
    wrapperDelivery: wrapperDelivery(workers.records, all, workspaceRoot)
  };
}

function unsettledFinishedAt(raw) {
  return nonEmptyString(raw?.finishedAt ?? raw?.completedAt);
}

function unsettledTimestamp(entry) {
  const timestamp = Date.parse(entry.finishedAt ?? entry.createdAt ?? "");
  return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
}

function unsettledWorkerEntries(env) {
  return readWorkerRecords(env)
    .filter((record) => WORKER_TERMINAL_STATUSES.has(record.transportStatus) && semanticAcceptance(record) === "unverified" && !isSettledWorker(record))
    .map((record) => ({
      engine: "fusion",
      id: nonEmptyString(record.taskId) ?? "unknown",
      description: nonEmptyString(record.description) ?? nonEmptyString(record.agentType) ?? "unknown",
      finishedAt: unsettledFinishedAt(record),
      createdAt: nonEmptyString(record.createdAt),
      acceptance: "unverified"
    }));
}

function unsettledEngineEntries(descriptor, env) {
  const root = resolveStateRoot(descriptor, env);
  let jobs;
  try {
    jobs = descriptor.enumerateJobs(root, { all: true, env });
  } catch {
    return [];
  }
  const scoped = selectPreferredJobs(jobs, descriptor, () => true);
  return scoped.flatMap((raw) => {
    if (!descriptor.isTerminal(raw)) {
      return [];
    }
    const acceptance = semanticAcceptance(raw, descriptor.usesSupersededJobs && isSupersededCodexJob(raw, scoped));
    if (acceptance !== "unverified" || (nonEmptyString(raw?.acceptanceRecordedAt) && raw?.acceptanceSource !== "collector")) {
      return [];
    }
    const id = nonEmptyString(raw?.id);
    if (!id) {
      return [];
    }
    return [{
      engine: descriptor.id,
      id,
      kind: descriptor.normalizeJob(raw).kind,
      finishedAt: unsettledFinishedAt(raw),
      createdAt: nonEmptyString(raw.createdAt),
      acceptance: "unverified",
      ...(descriptor.usesSupersededJobs ? acceptanceProvenance(raw) : {})
    }];
  });
}

export function buildUnsettledReport({ env = process.env, days = 7, all = false, now = Date.now() } = {}) {
  const entries = [
    ...unsettledWorkerEntries(env),
    ...ENGINE_IDS.flatMap((id) => unsettledEngineEntries(FILE_ENGINE_DESCRIPTORS[id], env))
  ].sort((left, right) => unsettledTimestamp(right) - unsettledTimestamp(left));
  if (all) return { unsettled: entries, hidden: { older: 0, further: 0 } };
  const since = now - days * 24 * 60 * 60 * 1000;
  const recent = entries.filter((entry) => unsettledTimestamp(entry) >= since);
  return { unsettled: recent.slice(0, 20), hidden: { older: entries.length - recent.length, further: Math.max(0, recent.length - 20) } };
}
