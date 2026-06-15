// 🧭 AUTO MODEL ROUTING — the stateful per-session router.
//
// Created ONCE per openSession (when auto mode is on) and called once per user
// turn. Composes the deterministic signal brain (signals.ts) with the provider
// ladder (ladders.ts) and adds the one piece that needs memory: HYSTERESIS on the
// MODEL dimension.
//
// Why hysteresis: switching the model mid-thread resets the provider's prompt
// cache (caches are model-scoped), so the next turn pays a cold cache-write —
// expensive on long threads. Switching EFFORT within adaptive mode does NOT
// invalidate the cache. So the router treats model and effort asymmetrically:
//   • Effort: free to change every turn (cheap).
//   • Model:  UPGRADE immediately on a complexity jump (correctness > cache), but
//             DOWNGRADE only after sustained low demand (DOWNGRADE_PATIENCE turns)
//             so a single short turn mid-task doesn't bounce Opus→Haiku→Opus and
//             thrash the cache. This is GPT-5's "sticky routing".

import type { CanonicalProvider } from '../engines/providers';
import { ladderFor, rankOf, tierOf } from './ladders';
import { complexityScore, recommend, type RoutingMode } from './signals';
import type { ModelTier, RouteSignals, RoutingDecision } from './types';

const ALL_TIERS: ModelTier[] = ['fast', 'balanced', 'deep'];
const DOWNGRADE_PATIENCE = 2; // consecutive lower-demand turns before stepping the model down one rung
// 🧠 EWMA weight on the model's revealed reasoning effort. The latest turn counts for half; the
// running average carries the rest — so routing tracks the TREND of how hard the model is actually
// thinking (self-aware + adaptive) instead of swinging on one noisy turn. Higher = more reactive.
const REVEALED_ALPHA = 0.5;

export interface Router {
  route(signals: RouteSignals): RoutingDecision;
  /** Force the next decision's tier floor (used by the L2 classifier hook). */
  noteClassifier(tier: ModelTier | undefined, effortFloor: boolean): void;
}

export function createRouter(opts: {
  readonly provider: CanonicalProvider;
  readonly anchorModel: string;
  /** 🧭 'eco' = cost-minimizing bias (cheapest model + lowest effort that still does the job);
   *  'auto' (default) = balance quality/cost/latency per task. */
  readonly mode?: RoutingMode;
}): Router {
  const mode: RoutingMode = opts.mode ?? 'auto';
  const ladder = ladderFor(opts.provider, opts.anchorModel);
  // Seed the sticky rung. AUTO starts from the anchor's tier (or balanced) so the first turn isn't
  // anchored to a possibly-trivial 'fast' default. ECO starts at the cheapest rung and escalates
  // only on evidence — its whole point is to begin cheap.
  let currentTier: ModelTier = mode === 'eco' ? 'fast' : (tierOf(opts.provider, opts.anchorModel) ?? 'balanced');
  let downgradeStreak = 0;
  let classifierTier: ModelTier | undefined;
  let classifierEffortFloor = false;
  // 🧠 Running estimate of the model's revealed reasoning effort (0..1), smoothed across turns.
  // This is the self-aware controller's memory: it's what makes the rung track the model's own
  // sustained cognition rather than per-turn text heuristics.
  let revealedEwma = 0;

  function modelFor(tier: ModelTier): string {
    return ladder[tier];
  }

  return {
    noteClassifier(tier, effortFloor) {
      classifierTier = tier;
      classifierEffortFloor = effortFloor;
    },
    route(signals: RouteSignals): RoutingDecision {
      // 🧠 Fold this turn's revealed reasoning into the running estimate, then score against the
      // SMOOTHED value — the model's own effort, trended, is the primary routing driver. Only the
      // average decays toward 0 once the model stops thinking hard (it never artificially holds the
      // rung up: a genuinely trivial stretch drains it and the downgrade hysteresis then steps down).
      revealedEwma = REVEALED_ALPHA * signals.priorReasoningRatio + (1 - REVEALED_ALPHA) * revealedEwma;
      const effective: RouteSignals = revealedEwma > 0 ? { ...signals, priorReasoningRatio: revealedEwma } : signals;
      const score = complexityScore(effective);
      const forced = signals.explicitHigh || signals.recentTruncation;
      const rec = recommend(score, mode, forced);

      // Fold in an L2 classifier opinion (first-turn / ambiguous) as a FLOOR — it
      // can only raise the rung, never lower it below what signals demand.
      let targetTier = rec.tier;
      let classifierUsed = false;
      if (classifierTier && rankOf(classifierTier) > rankOf(targetTier)) {
        targetTier = classifierTier;
        classifierUsed = true;
      }
      let effort = rec.effort;
      if (classifierEffortFloor && effort === 'low') {
        effort = 'medium';
        classifierUsed = true;
      }
      // One-shot: the classifier opinion applies to this turn only.
      classifierTier = undefined;
      classifierEffortFloor = false;

      // ── Hysteresis on the model rung ────────────────────────────────────────
      const targetRank = rankOf(targetTier);
      const curRank = rankOf(currentTier);
      let chosenTier = currentTier;
      if (targetRank > curRank) {
        // Upgrade now — correctness beats cache warmth.
        chosenTier = targetTier;
        downgradeStreak = 0;
      } else if (targetRank < curRank) {
        // Want to downgrade — wait for sustained low demand, then step ONE rung.
        downgradeStreak += 1;
        if (downgradeStreak >= DOWNGRADE_PATIENCE) {
          const stepped = ALL_TIERS[Math.max(0, curRank - 1)];
          chosenTier = rankOf(stepped) < targetRank ? targetTier : stepped;
          downgradeStreak = 0;
        }
      } else {
        downgradeStreak = 0;
      }
      currentTier = chosenTier;

      const reason = buildReason(score, effective, chosenTier, effort, classifierUsed, mode);
      return {
        tier: chosenTier,
        model: modelFor(chosenTier),
        effort,
        think: rec.think || effort !== 'low',
        reason,
        ...(classifierUsed ? { classifier: true } : {}),
      };
    },
  };
}

function buildReason(
  score: number,
  s: RouteSignals,
  tier: ModelTier,
  effort: string,
  classifier: boolean,
  mode: RoutingMode,
): string {
  const bits: string[] = [`mode=${mode}`, `score=${score}`, `tier=${tier}`, `effort=${effort}`];
  if (s.explicitHigh) bits.push('intent:deep');
  if (s.explicitLow) bits.push('intent:fast');
  if (s.orchestration) bits.push('intent:orchestration');
  // 🧠 The model's own (smoothed) reasoning effort — the self-aware driver. Surfaced as a percentage
  // so a decision log shows WHY the rung moved (e.g. `self-rated:62%` = the model thought hard).
  if (s.priorReasoningRatio >= 0.1) bits.push(`self-rated:${Math.round(s.priorReasoningRatio * 100)}%`);
  if (s.recentTruncation) bits.push('escalate:truncation');
  if (s.priorToolDepth >= 2) bits.push(`tools:${s.priorToolDepth}`);
  if (s.contextPct >= 0.6) bits.push(`ctx:${Math.round(s.contextPct * 100)}%`);
  if (classifier) bits.push('classifier');
  return bits.join(' ');
}
