import { ENGINES, engineForAgentType } from "../engines.mjs";
import { engineHealth } from "../engine-health.mjs";
import { readRoutingDefaults } from "../model-table.mjs";
import { readSessionWorkerRecords, readWorkerRecords, readWorkerSessionState, updateWorkerSessionState, WORKER_TERMINAL_STATUSES } from "../worker-state.mjs";
import { resolveStateDir } from "../guard/config.mjs";
import { normalizeSessionId, normalizeState, readState, stateFile, withStateLock, writeState } from "../guard/state.mjs";
import { terminalCollectionPending } from "./collection.mjs";

const WAVE_REVIEW_SUGGESTION_MS = 30 * 60 * 1000;

function awaitingCollection(record) {
  return !WORKER_TERMINAL_STATUSES.has(record.transportStatus) || terminalCollectionPending(record);
}

function completedImplementation(record) {
  return record?.packageType === "implementation" && record.transportStatus === "done" && record.acceptance !== "rejected";
}

function waveReviewSuggestion(env, sessionId, nowMs, records = []) {
  if (!records.some(completedImplementation)) return null;
  const implemented = new Set(records.map((record) => engineForAgentType(record?.agentType)).filter(Boolean));
  const healthy = (id) => engineHealth(id, "consult", null, { env, now: nowMs, sessionId }).healthy;
  const agy = ENGINES.agy;
  const codex = ENGINES.codex;
  const breadth = ENGINES[readRoutingDefaults(env, { warn: null }).breadth];
  const agyCandidate = {
    engine: agy,
    header: `${agy.id}-role: independence | read only | acceptance: findings cite file:line`
  };
  const codexCandidate = {
    engine: codex,
    header: `lane: ${codex.id} ${codex.defaultRole} | read only | acceptance: findings cite file:line`
  };
  const breadthCandidate = {
    engine: breadth,
    header: `${breadth.id}-role: diversity | read only | acceptance: findings cite file:line`
  };
  const independent = [agyCandidate, codexCandidate, breadthCandidate]
    .filter((candidate) => !implemented.has(candidate.engine.id));
  const selected = independent.find((candidate) => healthy(candidate.engine.id)) ?? independent[0];
  if (!selected) return null;
  return `Wave settled. Dispatch one cross family read only review of this wave's changed files now, in the same message as your next work: ${selected.engine.rescueAgent} with header \`${selected.header}\`, naming the changed files in the brief.`;
}

function collectionWave(implementation, collected) {
  const rounds = implementation.map((record) => ({
    record,
    startedAt: Date.parse(record.lastContinuedAt ?? record.createdAt),
    endedAt: Date.parse(record.collectedAt ?? record.finishedAt)
  })).filter(({ startedAt, endedAt }) => Number.isFinite(startedAt) && endedAt >= startedAt)
    .sort((left, right) => left.startedAt - right.startedAt);
  let wave = [];
  let through = -Infinity;
  let includesCollection = false;
  for (const { record, startedAt, endedAt } of rounds) {
    if (startedAt > through) {
      if (includesCollection) return wave;
      wave = [];
    }
    wave.push(record);
    through = Math.max(through, endedAt);
    includesCollection ||= record.taskId === collected.taskId && record.collectedAt === collected.collectedAt;
  }
  return includesCollection ? wave : [];
}

function throttled(state, review, nowMs) {
  return [state.reviewSuggestedAt, review?.suggestedAt].some((at) => nowMs - Date.parse(at) < WAVE_REVIEW_SUGGESTION_MS);
}

function queueCollectionWaveReview(env, collected) {
  const sessionId = normalizeSessionId(collected.sessionId);
  if (!sessionId) return;
  const file = stateFile(resolveStateDir(env), sessionId);
  withStateLock(file, () => {
    const now = new Date().toISOString();
    const state = normalizeState(readState(file), now);
    const review = readWorkerSessionState(sessionId, env)?.waveReview;
    const collections = review?.collections ?? {};
    if (throttled(state, review, Date.parse(now)) || collections[collected.taskId] === collected.collectedAt) return;
    const implementation = readSessionWorkerRecords(env, sessionId, { strict: true }).filter((record) => record.packageType === "implementation");
    if (implementation.some(awaitingCollection)) return;
    const wave = collectionWave(implementation, collected).filter((record) => record.collectedAt);
    if (!wave.some(completedImplementation)) return;
    updateWorkerSessionState(sessionId, env, (current) => ({
      ...current,
      waveReview: {
        ...review,
        collections: { ...collections, ...Object.fromEntries(wave.map((record) => [record.taskId, record.collectedAt])) },
        pending: true,
        pendingTaskIds: wave.map((record) => record.taskId)
      }
    }));
  });
}

function claimSettlementWaveReview(env, sessionId, now, settled) {
  const file = stateFile(resolveStateDir(env), sessionId);
  return withStateLock(file, () => {
    const state = normalizeState(readState(file), now);
    const session = readWorkerSessionState(sessionId, env);
    const review = session?.waveReview;
    const nowMs = Date.parse(now);
    if (throttled(state, review, nowMs)) return null;
    if (review?.pending) {
      const pendingIds = new Set(Array.isArray(review.pendingTaskIds) ? review.pendingTaskIds : []);
      const pendingRecords = pendingIds.size > 0
        ? readSessionWorkerRecords(env, sessionId).filter((record) => pendingIds.has(record.taskId))
        : [];
      const wave = new Map([...pendingRecords, ...settled].map((record) => [record.taskId, record]));
      const context = waveReviewSuggestion(env, sessionId, nowMs, [...wave.values()]);
      updateWorkerSessionState(sessionId, env, (current) => ({
        ...current, waveReview: { ...review, pending: false, pendingTaskIds: [], ...(context ? { suggestedAt: now } : {}) }
      }));
      return context;
    }
    const collections = review?.collections ?? {};
    const candidates = settled.filter((record) => record.sessionId === sessionId &&
      collections[record.taskId] !== record.collectedAt);
    if (!candidates.length) return null;
    const records = Array.isArray(session?.taskIds) ? readSessionWorkerRecords(env, sessionId)
      : readWorkerRecords(env).filter((record) => record.sessionId === sessionId);
    const implementation = records.filter((record) => record.packageType === "implementation");
    if (candidates.every((record) => record.collectedAt)) {
      const inFlight = implementation.filter(awaitingCollection);
      if (candidates.every((record) => inFlight.some((worker) =>
        Date.parse(worker.lastContinuedAt ?? worker.createdAt) <= Date.parse(record.collectedAt)))) return null;
    }
    const wave = candidates.flatMap((record) => [record, ...collectionWave(implementation, record)]);
    const context = waveReviewSuggestion(env, sessionId, nowMs, wave);
    if (!context) return null;
    state.reviewSuggestedAt = now;
    writeState(file, state);
    return context;
  });
}

function claimPendingWaveReview(input, env) {
  if (input.agent_id || !["PostToolUse", "Stop", "UserPromptSubmit"].includes(input.hook_event_name)) return null;
  const sessionId = normalizeSessionId(input.session_id);
  try {
    if (sessionId && readWorkerSessionState(sessionId, env)?.waveReview?.pending) {
      return claimSettlementWaveReview(env, sessionId, new Date().toISOString(), []);
    }
  } catch {}
  return null;
}

export { queueCollectionWaveReview, claimPendingWaveReview, claimSettlementWaveReview };
