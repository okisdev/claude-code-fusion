import { messageCode, tagMessage } from "../user-messages.mjs";
import { recordAuditEvent } from "./audit.mjs";
import { CONTEXT_HIGH_WATER_ADVISORY_MESSAGE_SLUG, CONTEXT_HIGH_WATER_ADVISORY_REASON, MAIN_LANE } from "./constants.mjs";
import { contextHighWaterLevel, formatTokens } from "./replay.mjs";

function updateContextHighWater(state, turn) {
  if (!turn.measured) return null;
  const level = contextHighWaterLevel(turn.tokens);
  if (level <= state.contextHighWaterTokens) return null;
  state.contextHighWaterTokens = level;
  return { tokens: turn.tokens, budget: level };
}

function handleContextHighWater(env, { sessionId, toolName, now, turn }) {
  const advisory = turn?.contextHighWater;
  if (!advisory) return null;
  const { tokens, budget } = advisory;
  recordAuditEvent({ at: now, session: sessionId, event: "warn", reason: CONTEXT_HIGH_WATER_ADVISORY_REASON, replayTokens: tokens, budget, messageCode: messageCode(CONTEXT_HIGH_WATER_ADVISORY_MESSAGE_SLUG), lane: MAIN_LANE, tool: toolName }, env);
  return tagMessage(CONTEXT_HIGH_WATER_ADVISORY_MESSAGE_SLUG, `This turn replayed ${formatTokens(tokens)} tokens of context. Move reads, edits, and verification of separable work to a delegated lane, or compact the context.`);
}

export { handleContextHighWater, updateContextHighWater };
