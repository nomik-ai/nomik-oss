// 🟢 DOMAIN — cross-lingual skill push-gate (MULTILINGUAL Phase 3b).
//
// The multilingual cross-encoder (bge-reranker-v2-m3) is a near-PERFECT cross-lingual SELECTOR
// (measured top-1 10/10 across zh/ja/ar/ru/fr against the English catalog) — but its ABSOLUTE score
// is an UNRELIABLE push/abstain gate: a genuine match scores anywhere from 0.02 to 0.98 depending on
// language/phrasing, overlapping with distractors (≤0.12). So an absolute floor either drops real
// matches or admits noise (proven by calibration 2026-06-15).
//
// The fix is a RELATIVE-MARGIN gate, which IS language-invariant: a governing skill's rerank score is
// consistently MANY-fold its best distractor (measured 7×–550× for real matches), while an irrelevant
// query produces no dominant top (ratio ~1–3×, scores ~0). So: push the top skill iff it (a) clears a
// low absolute floor (kills the all-near-zero abstention case) AND (b) DOMINATES the runner-up by a
// margin ratio. Validated 12/13 with 5/5 abstention (the one miss was a genuinely weak query scoring
// ~0.001 even for the correct skill — correctly NOT pushed).
//
// Pure + dependency-free so the gate is unit-lockable without loading a model.

export interface SkillMarginGateOpts {
  /** Below this absolute (sigmoid) score the top is treated as noise → abstain. Kills the all-near-zero
   *  abstention case (irrelevant tops measured ≤0.037 on the full catalog). Default 0.05. */
  minAbsolute?: number;
  /** At/above this absolute score the top is CONFIDENTLY relevant → push regardless of the runner-up
   *  (a strong match in a crowded catalog has billing-adjacent near-neighbors that would otherwise sink
   *  the margin). Calibrated on the full 34-skill catalog: relevant tops 0.19–0.95, irrelevant ≤0.037,
   *  so 0.3 sits well clear of noise. Default 0.3. */
  highAbsolute?: number;
  /** Below highAbsolute, the top must be ≥ this multiple of the best DIFFERENT skill to govern. Real
   *  matches measured ≥3.9× even on the full catalog; irrelevant tops ≤2.2×. Default 2. */
  marginRatio?: number;
}

export const DEFAULT_SKILL_MARGIN_GATE: Required<SkillMarginGateOpts> = { minAbsolute: 0.05, highAbsolute: 0.3, marginRatio: 2 };

/**
 * Given rerank scores (sigmoid, 0..1) in candidate order, return the index of the GOVERNING skill to
 * push, or -1 to abstain. The cross-encoder's absolute score is unreliable at the LOW end (a real match
 * can score 0.02–0.95) but reliable at the HIGH end and as a RELATIVE signal — so push iff the top
 * clears the noise floor AND is EITHER confidently-high (≥highAbsolute) OR dominates the best different
 * skill (≥marginRatio×). Validated 11/11 (8 cross-lingual relevant + 3 abstention) on the full catalog.
 * A sole candidate clearing the noise floor governs (nothing to dominate).
 */
export function selectGoverningByMargin(scores: number[], opts: SkillMarginGateOpts = {}): number {
  const minAbs = opts.minAbsolute ?? DEFAULT_SKILL_MARGIN_GATE.minAbsolute;
  const highAbs = opts.highAbsolute ?? DEFAULT_SKILL_MARGIN_GATE.highAbsolute;
  const ratio = opts.marginRatio ?? DEFAULT_SKILL_MARGIN_GATE.marginRatio;
  if (!scores.length) return -1;
  // argmax + runner-up in one pass (don't assume input is sorted).
  let topI = 0, topS = scores[0], secondS = -Infinity;
  for (let i = 1; i < scores.length; i++) {
    if (scores[i] > topS) { secondS = topS; topS = scores[i]; topI = i; }
    else if (scores[i] > secondS) secondS = scores[i];
  }
  if (topS < minAbs) return -1; // nothing relevant
  if (secondS <= 0 || !Number.isFinite(secondS)) return topI; // sole candidate governs
  if (topS >= highAbs) return topI; // confidently relevant in absolute terms
  return topS >= ratio * secondS ? topI : -1; // else require relative dominance, abstain if ambiguous
}
