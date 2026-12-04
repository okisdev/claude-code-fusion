const skillReference = /(?:`?\/[a-z]\w*[-:][\w-]+(?::[\w-]+)*`?(?=$|[\s)]|[.,;!?](?:\s|$))|`?\/?[\w:-]+`?\s+(?:Claude(?: Code)?\s+)?skill\b|`?Skill`?\s+tool\b)/;
const instruction = /(?:^[ \t]*(?:goal\s*:\s*)?(?:the\s+)?(?=`?(?:\/|Skill`?\s+tool\b))|\b(?:run|invoke|use|execute|call|apply|follow|load|via|with|using)\s+(?:the\s+)?)/;
const skillInvocation = new RegExp(instruction.source + skillReference.source, "im");
const skillMention = new RegExp(/(?:^|[\s(])/.source + skillReference.source, "i");
const claudeSurface = /\b(?:claude(?: code)? (?:skills?|hooks?)|skill[- ]surface|hooks\.json|(?:PreToolUse|PostToolUse|Stop|SubagentStart|SubagentStop|SessionStart|UserPromptSubmit)\s+hooks?|subagent[- ]files?|mcp|plugin[- ]state)\b|\bmcp__|\.claude\/agents\//i;
const networkReason = /\b(?:network|gh|github[\s-]+apis?|fetch(?:es|ed|ing)?|download(?:s|ed|ing)?)\b/i;

export function runsClaudeSkill(prompt) {
  return typeof prompt === "string" && skillInvocation.test(prompt);
}

export function claudeFallbackReason(reason, prompt) {
  if (!reason) return runsClaudeSkill(prompt) ? "claude-surface" : null;
  const text = reason.trim().replace(/^[`'"]+|[`'"]+$/g, "").trim();
  const firstWord = text.match(/^[\w-]+/)?.[0].toLowerCase();
  if (["network", "no-healthy-lane", "toolchain", "long-build", "claude-surface", "privacy"].includes(firstWord)) return firstWord;
  if (/\bno[\s-]*healthy[\s-]*lane\b/i.test(text)) return "no-healthy-lane";
  if (networkReason.test(text)) return "network";
  if (claudeSurface.test(text) || skillMention.test(text)) return "claude-surface";
  return reason;
}
