// 🧭 AUTO MODEL ROUTING — L2 micro-classifier (optional, gated).
//
// The deterministic L1 brain (signals.ts) is blindest on the FIRST turn: no prior
// tool depth, no context%, no outcome feedback — just the prompt text. The L2
// classifier closes that gap the way GPT-5's router and Claude Code's "lightweight
// classifier (e.g. Haiku)" do: one cheap call to the provider's OWN fast-tier
// model rates the task, and that opinion is folded into the router as a FLOOR
// (it can raise the rung, never lower it). Provider-agnostic — DeepSeek-flash
// classifies for DeepSeek, Haiku for Anthropic, gemini-flash for Google.
//
// This module stays PURE (gating + prompt + parse). The engine owns the actual
// call so it controls the client, the timeout, and cost accounting, and can fall
// back to L1 the instant anything goes wrong. Bounded cost: gated to first-turn
// only ⇒ at most one extra cheap call per session.

import type { ModelTier, RouteSignals } from './types';

/** Env flag — default ON; set AGENT_AUTO_CLASSIFIER=0 to run pure heuristics. */
export function classifierEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGENT_AUTO_CLASSIFIER !== '0';
}

/** Run the (cheap, non-zero) classifier this turn? First turn only, and only when
 *  the user gave no explicit intent (explicit intent already pins the score). */
export function shouldClassify(signals: RouteSignals, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!classifierEnabled(env)) return false;
  if (signals.turnIndex !== 0) return false;
  if (signals.explicitHigh || signals.explicitLow) return false;
  // Degenerate-tiny turns ("hi", "thanks") aren't worth a classify call.
  if (signals.inputChars < 24) return false;
  return true;
}

const CLASSIFY_SYSTEM =
  'You are a routing classifier. Read the user request and rate the reasoning ' +
  'effort it needs. Reply with EXACTLY ONE word: "trivial" (lookup, chit-chat, ' +
  'one-line answer), "standard" (normal task), or "hard" (multi-step reasoning, ' +
  'architecture, tricky debugging, deep analysis). No punctuation, no explanation.';

/** Tiny request payload for a classify call. Wire-shaped by the engine; this is
 *  the common (system, user, max_tokens) shape both the Anthropic and OpenAI
 *  wires accept. */
export function buildClassifyRequest(userText: string): {
  system: string;
  user: string;
  maxTokens: number;
} {
  const clipped = userText.length > 2000 ? userText.slice(0, 2000) : userText;
  return { system: CLASSIFY_SYSTEM, user: clipped, maxTokens: 8 };
}

/** Parse the classifier's one-word answer into a tier floor + effort-floor flag.
 *  Returns null when the answer is unrecognized (caller falls back to L1). */
export function parseClassification(raw: string): { tier: ModelTier; effortFloor: boolean } | null {
  const w = String(raw || '').toLowerCase();
  if (/\bhard\b|\bcomplex\b|\bdeep\b/.test(w)) return { tier: 'deep', effortFloor: true };
  if (/\bstandard\b|\bmedium\b|\bnormal\b/.test(w)) return { tier: 'balanced', effortFloor: true };
  if (/\btrivial\b|\bsimple\b|\beasy\b|\blow\b/.test(w)) return { tier: 'fast', effortFloor: false };
  return null;
}
