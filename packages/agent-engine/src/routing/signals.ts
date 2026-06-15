// 🧭 AUTO MODEL ROUTING — signal extraction + complexity scoring.
//
// Provider-blind. Turns the cheap, already-in-scope per-turn signals into an
// abstract (tier, effort) recommendation. This is the deterministic L1 brain —
// zero added latency, works identically for every provider. The router (router.ts)
// layers stickiness/hysteresis on top so the MODEL dimension doesn't thrash the
// prompt cache; the EFFORT dimension is free to change every turn (it doesn't
// invalidate the cache within adaptive mode).

import type { EffortTier, ModelTier, RouteSignals } from './types';

// Explicit-intent phrases. Steering thinking from the user turn is a documented
// SOTA lever ("Please think hard…" / "Answer directly…"); we honor it as a hard
// override on the score. Word-boundary matched, case-insensitive.
const HIGH_INTENT = /\b(think (hard|deeply|carefully|step.by.step)|ultra.?think|reason through|deep dive|be thorough|carefully|rigorous|prove|step by step|plan (this|it) out|architect)\b/i;
const LOW_INTENT = /\b(quick(ly)?|brief(ly)?|tl;?dr|in one line|one[- ]liner|just (tell|give|answer)|fast|simple answer|short answer|don'?t overthink|no need to think)\b/i;

// Multi-step ORCHESTRATION intent — stand up / hire a team or squad, orchestrate, kick off an
// initiative/project. These read SHORT (so they score 0 on size/code) but are high-altitude work
// (decompose → route → propose hires/connectors → seed board → track), which under-reasons on the
// fast/low rung (the T-team-hire-act-on-pushback finding: the agent gated instead of acting).
// Tight on purpose — unambiguous team/initiative-orchestration phrasing only, so it doesn't fire on
// every "team" mention ("my team's status"). A MODERATE +2 bump (→ balanced/medium, thinking ON),
// NOT the explicit-high floor-to-5 (deep/max), so it's a determinism nudge, not a cost blowup.
const ORCHESTRATION_INTENT = /\b(hire|assemble|stand[- ]?up|spin[- ]?up|put together|build me|build us) (a |the |me a |us a |my |our )?(team|squad|crew|fleet of|group of|pod)\b|\borchestrate\b|\bkick off (a|the|my|our|this) [\w\s]{0,24}(project|initiative|launch|build|migration|rollout|squad)\b/i;

const CODE_FENCE = /```|\bdef \w|\bclass \w|\bfunction \w|=>|\bimport \b|#include|SELECT .*FROM|\bgit \b/i;

/** Build the provider-blind signal record from raw per-turn values the engine
 *  already holds. `text` is the user-turn text (joined if it was a block array). */
export function extractSignals(input: {
  readonly text: string;
  readonly turnIndex: number;
  readonly priorToolDepth: number;
  readonly contextPct: number;
  readonly recentTruncation: boolean;
  readonly recentToolErrors: number;
  readonly recentRetries: number;
  /** Fraction (0..1) of the PRIOR turn's generation the model spent thinking. Default 0
   *  (turn 0, or providers/models without a thinking signal — falls back to cold-start priors). */
  readonly priorReasoningRatio?: number;
}): RouteSignals {
  const text = input.text ?? '';
  const ratio = Number(input.priorReasoningRatio);
  return {
    turnIndex: input.turnIndex,
    inputChars: text.length,
    hasCode: CODE_FENCE.test(text),
    explicitHigh: HIGH_INTENT.test(text),
    explicitLow: LOW_INTENT.test(text),
    orchestration: ORCHESTRATION_INTENT.test(text),
    priorReasoningRatio: Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0,
    priorToolDepth: Math.max(0, input.priorToolDepth | 0),
    contextPct: Number.isFinite(input.contextPct) ? input.contextPct : 0,
    recentTruncation: Boolean(input.recentTruncation),
    recentToolErrors: Math.max(0, input.recentToolErrors | 0),
    recentRetries: Math.max(0, input.recentRetries | 0),
  };
}

/** Map signals → a complexity score (higher = harder). Pure + monotone so it's
 *  trivially unit-testable and tunable. */
export function complexityScore(s: RouteSignals): number {
  let score = 0;

  // ── SELF-AWARE signal: the model's OWN revealed reasoning effort (the primary, non-static term).
  // A model with adaptive thinking self-scales how hard it thinks; the fraction of last turn it
  // spent reasoning IS its judgment of difficulty. This is the strongest non-explicit term (up to
  // +3) so that, over a multi-turn session, the model's actual cognition — not the static text
  // proxies below — carries routing. The router feeds the EWMA-smoothed value here.
  if (s.priorReasoningRatio >= 0.5) score += 3;       // spent ≥half the turn thinking — genuinely hard
  else if (s.priorReasoningRatio >= 0.25) score += 2; // substantial reasoning
  else if (s.priorReasoningRatio >= 0.1) score += 1;  // non-trivial reasoning

  // ── COLD-START PRIORS: cheap text proxies. Best available guess on turn 0 (no behavioral history);
  // from turn 1 on, the revealed-effort term above is what actually drives the rung — these only
  // tip the balance, they no longer decide. Kept as evidence, demoted in weight.
  // Task size.
  if (s.inputChars > 6000) score += 2;
  else if (s.inputChars > 1500) score += 1;
  // Code work skews harder.
  if (s.hasCode) score += 1;
  // Orchestration/team-formation intent — short text, high-altitude work. A turn-0 PRIOR: +2 clears
  // the score-0 fast/low rung → balanced/medium with thinking ON, so the first turn of an
  // orchestration ask reasons even before the model has revealed how hard it is. On later turns the
  // revealed-effort term confirms or overrides it. (On the deepseek ladder fast and balanced are the
  // same model, so this is "enable extended thinking", not a model-cost jump.)
  if (s.orchestration) score += 2;

  // ── ADAPTIVE OUTCOME FEEDBACK: what actually happened last turn.
  // Agentic depth on the prior turn — a deep tool loop means a hard task.
  if (s.priorToolDepth >= 5) score += 2;
  else if (s.priorToolDepth >= 2) score += 1;
  // Long context is harder to hold.
  if (s.contextPct >= 0.6) score += 1;
  // Tool errors suggest the model is struggling — give it more.
  if (s.recentToolErrors >= 2) score += 1;
  // OUTCOME FEEDBACK: a truncated/failed prior turn is the strongest escalation
  // signal (the GPT-5 "correctness outcome" lever). Push hard so the retry lands
  // on a deeper rung / higher effort.
  if (s.recentTruncation) score += 2;
  // Explicit intent overrides — clamp. "think hard" / "architect this" is the user explicitly
  // asking for the deepest reasoning, so it reaches the DEEP tier + max effort (floor 5), not just
  // balanced — otherwise an obviously-hard ask on a lane without the L2 classifier (e.g. DeepSeek)
  // would start mid-tier. "quick" floors to the fast/low path.
  if (s.explicitHigh) score = Math.max(score, 5);
  if (s.explicitLow) score = Math.min(score, 0);
  return score;
}

/** Routing mode. `auto` = balance quality/cost/latency per task. `eco` = minimize cost: bias hard
 *  toward the fast rung + low effort, reaching deeper rungs/higher effort ONLY when truly forced
 *  (the user said "think hard", or a prior turn truncated). Eco is always cost-≤-auto for any score. */
export type RoutingMode = 'auto' | 'eco';

/** Map a complexity score → an abstract (tier, effort) recommendation, BEFORE hysteresis. The router
 *  applies stickiness to `tier`. `forced` (explicit-high intent or recent truncation) lets eco mode
 *  still reach the deep rung for genuinely hard work without abandoning its cost bias elsewhere. */
export function recommend(
  score: number,
  mode: RoutingMode = 'auto',
  forced = false,
): { tier: ModelTier; effort: EffortTier; think: boolean } {
  let tier: ModelTier;
  let effort: EffortTier;
  if (mode === 'eco') {
    // Eco: stay fast by default; balanced only on clear complexity; deep ONLY when forced AND hard.
    tier = (forced && score >= 5) ? 'deep' : score >= 4 ? 'balanced' : 'fast';
    // Effort one notch below auto at every score → eco ≤ auto cost, always.
    effort = score >= 5 ? 'high' : score >= 3 ? 'medium' : 'low';
  } else {
    tier = score >= 5 ? 'deep' : score <= 0 ? 'fast' : 'balanced';
    effort = score >= 5 ? 'max' : score >= 3 ? 'high' : score >= 1 ? 'medium' : 'low';
  }
  // Skip extended thinking on the trivial low-effort path for fastest turnaround;
  // otherwise let adaptive thinking self-scale.
  const think = effort !== 'low';
  return { tier, effort, think };
}
