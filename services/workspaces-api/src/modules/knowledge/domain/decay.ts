// 🟢 DOMAIN LAYER — S3 decay / forgetting / salience (SOTA roadmap §4.3 S3).
//
// RRF fusion (+ the S1 reranker) ranks on relevance alone — it has no sense of TIME or SALIENCE. S3
// blends a Generative-Agents-style score after fusion so a stale, never-revisited note sinks below a
// fresh, frequently-recalled one of equal text-relevance:
//
//   score = W_REL·relevance + W_REC·recency + W_IMP·importance + W_FREQ·frequency
//
// Every component is normalized to [0,1] (so the blended score is in [0,1] and the weights are
// directly interpretable), and the weights SUM TO 1 — asserted at load. PURE + fail-safe: with decay
// off it returns the input order unchanged (identity), and any row missing a decay field falls back
// to a neutral value (never throws). `nowMs` is injected so the scorer is deterministically testable.

import type { KnowledgeHit } from './types';

// Generative-Agents blend (recency × importance × relevance, + a frequency salience term).
export const DECAY_WEIGHTS = Object.freeze({ rel: 0.5, rec: 0.25, imp: 0.15, freq: 0.1 });
// Asserted at LOAD — a future edit that unbalances the blend fails loudly, not silently.
const _sum = DECAY_WEIGHTS.rel + DECAY_WEIGHTS.rec + DECAY_WEIGHTS.imp + DECAY_WEIGHTS.freq;
if (Math.abs(_sum - 1) > 1e-9) throw new Error(`decay weights must sum to 1 (got ${_sum})`);

const DEFAULT_HALFLIFE_HOURS = 720; // 30 days — a 30-day-untouched memory's recency term halves
const FREQ_SATURATION = 50;         // access_count at which the frequency term saturates to ~1

function halfLifeHours(): number {
  const v = Number(process.env.KNOWLEDGE_DECAY_HALFLIFE_HOURS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_HALFLIFE_HOURS;
}
// Read per-call so decay can be toggled without a restart. Default ON; off ⇒ identity passthrough.
export function decayEnabled(): boolean {
  return process.env.KNOWLEDGE_DECAY !== '0' && process.env.KNOWLEDGE_DECAY !== 'off';
}

export function reScoreWithDecay(hits: KnowledgeHit[], nowMs: number): KnowledgeHit[] {
  if (!decayEnabled() || hits.length <= 1) return hits;
  const maxRel = Math.max(...hits.map((h) => h.score), 0) || 1; // per-query relevance normalizer
  const lambda = Math.LN2 / halfLifeHours();
  const freqNorm = Math.log1p(FREQ_SATURATION);
  return hits
    .map((h) => {
      const rel = h.score / maxRel;                                                  // [0,1]
      const anchorDate = h.item.lastAccessedAt ?? h.item.createdAt;
      const anchorMs = anchorDate instanceof Date ? anchorDate.getTime() : nowMs;
      const ageHours = Math.max(0, (nowMs - anchorMs) / 3_600_000);
      const rec = Math.exp(-lambda * ageHours);                                      // (0,1]
      const imp = Math.min(1, Math.max(0, (h.item.importance ?? 5) / 10));           // [0,1]
      const freq = Math.min(1, Math.log1p(Math.max(0, h.item.accessCount ?? 0)) / freqNorm); // [0,1]
      const score = DECAY_WEIGHTS.rel * rel + DECAY_WEIGHTS.rec * rec + DECAY_WEIGHTS.imp * imp + DECAY_WEIGHTS.freq * freq;
      return { item: h.item, score };
    })
    .sort((a, b) => b.score - a.score);
}
