// Retrieval-quality eval — pure scoring layer (NO DB, NO embeddings, NO network).
//
// This is the A/B oracle the v0.5 plan makes a hard gate (D-MEM-15, spec §12.4).
// Everything here is a pure function of (returned ranked keys) × (labelled expectations),
// so it is deterministic and unit-testable exactly like fuseRrf / test:knowledge-rrf.
//
// The scope post-filter mirrors mcp-agent-server kbSearch (index.ts:3482-3486) so the
// wire-name scope contract (D-MEM-3) is scored end-to-end. When P-FIX moves scope into
// SQL, this fn should be replaced by an import of the shared extraction (drift-closure,
// the ORACLE_PROMPT_LOCKED_SHA256 technique) — until then it is replicated here on purpose.

export type ScenarioKind = 'recall' | 'temporal' | 'abstention' | 'scope';
export type SearchScope = 'private' | 'shared';

export interface SeedItem {
  key: string; // stable handle used by queries; NOT the DB id
  type: string; // memory|learning|gotcha|skill|standard|retro|episode|derived
  scope: 'agent' | 'workspace' | 'fleet';
  agentId: 'self' | 'other' | null; // 'self'/'other' resolved to eval agents at seed time
  title?: string | null;
  body: string;
  tags?: string[];
  validFrom?: string | null; // ISO; bitemporal (requires migration 165)
  validTo?: string | null; // ISO; non-null ⇒ superseded/closed
  supersedesKey?: string | null;
  sensitivity?: 'normal' | 'pii' | 'sensitive' | 'secret';
}

export interface Query {
  q: string;
  search: SearchScope; // which wire tool: memory_search(private) | knowledge_search(shared)
  expectedItemKeys: string[]; // relevance-ordered; [] ⇒ MUST abstain
  mustNotContainKeys?: string[];
  expectedTopKey?: string | null; // for temporal: the current-truth key that must rank #1
}

export interface Scenario {
  id: string;
  kind: ScenarioKind;
  requiresSchema?: 'bitemporal' | null; // skip until the named migration lands
  // MULTILINGUAL Phase 3b — true ⇒ this scenario only means anything under a REAL embedder (replay/
  // record). The synthetic bag-of-words oracle tokenizes on [a-z0-9], so non-English (zh/ja/ar/ru/…)
  // text yields a zero vector and the case is unscoreable; the synthetic/CI run drops these.
  requiresRealEmbed?: boolean;
  personaNote?: string;
  seedItems: SeedItem[];
  queries: Query[];
}

// A hit as the eval sees it post-retrieval: the seed key + the item's scope/agent for filtering.
export interface RankedHit {
  key: string;
  scope: 'agent' | 'workspace' | 'fleet';
  agentId: string | null; // the resolved DB agent id, compared to selfAgentId
  score: number; // fused score (rank-derived); used only for the abstention threshold
}

// --- scope post-filter (mirror of kbSearch index.ts:3482-3486) ----------------------------
export function applyScopeFilter(hits: RankedHit[], scope: SearchScope, selfAgentId: string): RankedHit[] {
  if (scope === 'private') return hits.filter((h) => h.scope === 'agent' && h.agentId === selfAgentId);
  // 'shared'
  return hits.filter((h) => h.scope !== 'agent');
}

// --- metrics (all pure, all over the post-filtered ranked key list) ------------------------

/** recall@k = |topK ∩ expected| / |expected|. Undefined for abstention queries (expected=[]). */
export function recallAtK(rankedKeys: string[], expected: string[], k: number): number {
  if (expected.length === 0) return 1; // vacuous; abstention handled separately
  const top = new Set(rankedKeys.slice(0, k));
  let hit = 0;
  for (const e of expected) if (top.has(e)) hit++;
  return hit / expected.length;
}

/** nDCG@k with graded relevance: an expected key at expected-list position i gets gain (len-i). */
export function ndcgAtK(rankedKeys: string[], expected: string[], k: number): number {
  if (expected.length === 0) return 1;
  const rel = new Map<string, number>();
  expected.forEach((key, i) => rel.set(key, expected.length - i)); // higher gain for earlier-expected
  const dcg = rankedKeys.slice(0, k).reduce((acc, key, idx) => {
    const g = rel.get(key) ?? 0;
    return acc + g / Math.log2(idx + 2);
  }, 0);
  const idcg = expected
    .map((key) => rel.get(key) ?? 0)
    .sort((a, b) => b - a)
    .slice(0, k)
    .reduce((acc, g, idx) => acc + g / Math.log2(idx + 2), 0);
  return idcg === 0 ? 0 : dcg / idcg;
}

/** MRR = 1 / rank-of-first-relevant (1-indexed); 0 if none of the expected appear. */
export function mrr(rankedKeys: string[], expected: string[]): number {
  if (expected.length === 0) return 1;
  const exp = new Set(expected);
  for (let i = 0; i < rankedKeys.length; i++) if (exp.has(rankedKeys[i])) return 1 / (i + 1);
  return 0;
}

/** contradiction-correct: the current-truth key is #1 AND no must-not (superseded) key in topK. */
export function contradictionCorrect(rankedKeys: string[], q: Query, k: number): boolean {
  const top = rankedKeys.slice(0, k);
  if (q.expectedTopKey && top[0] !== q.expectedTopKey) return false;
  for (const bad of q.mustNotContainKeys ?? []) if (top.includes(bad)) return false;
  return true;
}

/**
 * abstention-correct: an expected-empty query must return NOTHING recall-worthy.
 *
 * fuseRrf produces rank-position-only scores (≈ 1/(RRF_K+rank), max ≈ 2/61 ≈ 0.033) with no
 * relevance magnitude, so a score threshold is meaningless — the only honest predicate is
 * hard-abstain: the post-scope-filter result list is empty.
 *
 * KNOWN PRODUCTION GAP (D-MEM-15 follow-up): PostgresKnowledgeRepository.vectorSearch has no
 * cosine-distance floor, so the real path returns top-k regardless of relevance and currently
 * CANNOT abstain. This metric therefore (correctly) reports 0 on the e2e path until P-FIX adds a
 * similarity floor — that is a true finding, not a harness defect.
 */
export function abstentionCorrect(rankedKeys: string[]): boolean {
  return rankedKeys.length === 0;
}

// --- aggregate ------------------------------------------------------------------------------

export interface Floors {
  recallAt10: number;
  ndcgAt10: number;
  mrr: number;
  contradiction: number;
  abstention: number;
}

// Floors baselined empirically from a `synthetic`-mode run on the starter golden set (recall@10
// 1.00 / nDCG 0.95 / MRR 0.93 / contradiction 1.00 measured), set a margin below measured. Ratchet
// up as the corpus grows + recorded real-embedding fixtures land; never silently lower.
// abstention is held at 0 (informational only) until D-BUG-4 lands a retrieval similarity floor —
// the system structurally cannot abstain today, so gating on it would be dishonest.
export const DEFAULT_FLOORS: Floors = {
  recallAt10: 0.9,
  ndcgAt10: 0.85,
  mrr: 0.8,
  contradiction: 0.95,
  abstention: 0.0,
};

export const K = 10;

export interface QueryOutcome {
  scenarioId: string;
  q: string;
  kind: ScenarioKind;
  rankedKeys: string[]; // post-scope-filter
  recall?: number;
  ndcg?: number;
  rr?: number;
  contradiction?: number; // 0|1 (stored numeric so it can be averaged)
  abstention?: number; // 0|1
  pass: boolean;
}

export interface Aggregate {
  metrics: {
    recallAt10: number | null;
    ndcgAt10: number | null;
    mrr: number | null;
    contradiction: number | null;
    abstention: number | null;
  };
  counts: { recall: number; temporal: number; abstention: number; scope: number; total: number };
  outcomes: QueryOutcome[];
  failuresBelowFloor: string[]; // metric names below their floor
}

function mean(xs: number[]): number | null {
  return xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** Score one query against its post-scope-filtered ranked hits. */
export function scoreQuery(scenario: Scenario, q: Query, filtered: RankedHit[]): QueryOutcome {
  const rankedKeys = filtered.map((h) => h.key);
  const isAbstention = q.expectedItemKeys.length === 0;
  const out: QueryOutcome = { scenarioId: scenario.id, q: q.q, kind: scenario.kind, rankedKeys, pass: true };

  if (isAbstention) {
    out.abstention = abstentionCorrect(rankedKeys) ? 1 : 0;
    out.pass = out.abstention === 1;
    return out;
  }

  out.recall = recallAtK(rankedKeys, q.expectedItemKeys, K);
  out.ndcg = ndcgAtK(rankedKeys, q.expectedItemKeys, K);
  out.rr = mrr(rankedKeys, q.expectedItemKeys);
  // scope scenarios carry must_not_contain_keys — the D-BUG-3 cross-agent-leak guard. Enforce
  // them via the same contradiction check temporal uses, else a no-op scope filter still "passes"
  // on recall alone and the isolation invariant goes untested.
  const enforcesContradiction = scenario.kind === 'temporal' || scenario.kind === 'scope';
  if (enforcesContradiction) {
    out.contradiction = contradictionCorrect(rankedKeys, q, K) ? 1 : 0;
  }
  out.pass = out.recall > 0 && (!enforcesContradiction || out.contradiction === 1);
  return out;
}

export function aggregate(outcomes: QueryOutcome[], floors: Floors = DEFAULT_FLOORS): Aggregate {
  const recalls: number[] = [];
  const ndcgs: number[] = [];
  const rrs: number[] = [];
  const contradictions: number[] = [];
  const abstentions: number[] = [];
  const counts = { recall: 0, temporal: 0, abstention: 0, scope: 0, total: outcomes.length };

  for (const o of outcomes) {
    counts[o.kind]++;
    if (o.abstention !== undefined) abstentions.push(o.abstention);
    if (o.recall !== undefined) recalls.push(o.recall);
    if (o.ndcg !== undefined) ndcgs.push(o.ndcg);
    if (o.rr !== undefined) rrs.push(o.rr);
    if (o.contradiction !== undefined) contradictions.push(o.contradiction);
  }

  const metrics = {
    recallAt10: mean(recalls),
    ndcgAt10: mean(ndcgs),
    mrr: mean(rrs),
    contradiction: mean(contradictions),
    abstention: mean(abstentions),
  };

  const failuresBelowFloor: string[] = [];
  const chk = (name: string, val: number | null, floor: number) => {
    if (val !== null && val < floor) failuresBelowFloor.push(`${name}=${val.toFixed(3)} < floor ${floor}`);
  };
  chk('recall@10', metrics.recallAt10, floors.recallAt10);
  chk('nDCG@10', metrics.ndcgAt10, floors.ndcgAt10);
  chk('MRR', metrics.mrr, floors.mrr);
  chk('contradiction', metrics.contradiction, floors.contradiction);
  chk('abstention', metrics.abstention, floors.abstention);

  return { metrics, counts, outcomes, failuresBelowFloor };
}
