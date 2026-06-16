// 🟣 APPLICATION LAYER - WS6 search.
//
// Hybrid retrieval = RRF fusion of keyword (tsvector FTS) and semantic (pgvector
// cosine) results. RRF is parameter-light + bounds the score in [0,1]; better
// for "we don't know which signal dominates" than weighted-sum tuning that
// needs per-workspace calibration. k=10 default; type optional discriminator.
//
// The pipeline:
//   1. Embed the query via the EmbeddingService (dual-write providers — read
//      uses the FIRST available embedding; either provider is fine as a query
//      side because cosine cares about the same embedding space the item was
//      written with).
//   2. Run vectorSearch (top kVector) and keywordSearch (top kKeyword) in
//      parallel — both already RLS-scoped to the workspace.
//   3. Reciprocal Rank Fusion: score(id) = Σ 1 / (k_rrf + rank_i).
//   4. Cross-encoder rerank the top-CANDIDATE_K fused candidates (precision), clip
//      to k. With the IdentityReranker default this is a no-op (RRF order). §4.3 S1.
//   5. Return top k merged hits, RLS-isolated.

import type { RetrievalStore, KnowledgeHit, KnowledgeType, SearchScopeOpts } from '../domain/types';
import type { EmbeddingService } from '../infrastructure/EmbeddingService';
import type { VaultKeyReader } from './WriteKnowledgeUseCase';
import { IdentityReranker, type Reranker } from '../domain/Reranker';
import { reScoreWithDecay } from '../domain/decay';
import { selectGoverningByMargin } from '../domain/skillMarginGate';
import { dominantScript } from '@nomik/text';

const RRF_K = 60;
const DEFAULT_K = 10;
const SUB_QUERY_K = 50; // breadth into each leg before fusion
// How many fused candidates feed the reranker (precision stage). 30 is the
// Anthropic-measured sweet spot for hybrid+rerank; env-overridable. Never below k.
const CANDIDATE_K = Math.max(1, Number(process.env.KNOWLEDGE_RERANK_CANDIDATES) || 30);

// MULTILINGUAL Phase 3b — skillHint cross-lingual rerank. The local cross-encoder is the only reranker
// that fits skillHint's keyless/pinned-local contract; its name from LocalCrossEncoderReranker.
const LOCAL_RERANKER_NAME = 'xenc:local';
// Candidate pool reranked for skill selection. Retrieved BELOW the cosine SIM_FLOOR so the cross-encoder
// — which separates cross-lingual far better than bi-encoder cosine — can rescue + rank them.
// CALIBRATED on prod's real catalog, scoped to ONE workspace (eval/calibrateSkillRerank.ts, 23-query
// cross-lingual golden set, 2026-06-15): non-Latin→English matches sit at ~0.33–0.45 cosine, so the old
// 0.4 floor kept 16/18 golden queries OUT of the pool → abstain (recall 2/18). Floor 0.33 + pool 8 →
// recall 17/18 with ZERO wrong-pushes and ZERO false-pushes on 5 off-domain queries (the margin gate is
// the precision guard, so a broader-but-capped pool is safe). 0.33 is the highest floor that hits 17/18;
// pool 8 keeps the CPU cross-encoder inside its deadline. NB an earlier probe that "showed" lowering
// regressed precision was an artifact of a cross-workspace (superuser) pool polluted with duplicate
// skill copies that crush the margin ratio — the real read path is RLS-scoped to one unique catalog.
const SKILL_RERANK_POOL = 8;
const SKILL_RERANK_RECALL_FLOOR = 0.33;
const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

export class SearchKnowledgeUseCase {
  constructor(
    private readonly store: RetrievalStore,
    private readonly embeddings: EmbeddingService,
    private readonly vault: VaultKeyReader,
    // Default IdentityReranker keeps direct constructors (eval harness, tests) and
    // the OFF deploy path on exact prior RRF behavior.
    private readonly reranker: Reranker = new IdentityReranker()
  ) {}

  async execute(
    workspaceId: string,
    args: { query: string; k?: number; type?: KnowledgeType } & SearchScopeOpts
  ): Promise<KnowledgeHit[]> {
    const k = Math.max(1, Math.min(50, args.k ?? DEFAULT_K));
    if (!args.query || !args.query.trim()) return [];

    // WS-ISO bullet #3: hosted-embed key is per-workspace (vault). Local Ollama
    // leg works regardless; null key just skips the hosted leg.
    const openaiApiKey = await this.vault.getSecret(workspaceId, 'OPENAI_API_KEY');
    // MULTILINGUAL Phase 3b (Gap 2): a NON-LATIN query must use the multilingual embedder even on a
    // KEYED workspace — otherwise it gets English-biased OpenAI (1536, MIRACL ~44) recall over content
    // already sitting in the bge-m3 (1024, MIRACL ~69) space. Gated to the cutover-active state
    // (embedder=bge-m3 ⇒ the m3 column is populated). A Latin/unknown-script query is byte-identical to
    // before (keyed→OpenAI, keyless→local default), so the English path is untouched. (Caveat: a keyed
    // workspace's writes made AFTER the m3 backfill are OpenAI-only until the next backfill pass.)
    const useMultilingual =
      this.embeddings.isMultilingual() && !['latin', 'unknown'].includes(dominantScript(args.query));
    const embedding = await this.embeddings.embedQuery(args.query, useMultilingual ? {} : { openaiApiKey });

    // Scope pushdown (D-BUG-3): forward the internal scope predicate into both legs so the
    // wire-name contract is enforced in SQL — the right-scoped rows can't be crowded out of the
    // over-fetch window. scope/agentId are caller-injected (dispatcher / MCP env), agent-unsettable.
    // S8 — viewerPrincipalId rides along so the audience filter (scoped-message-derived rows)
    // applies inside both legs too; it is server-threaded from req.principal, never client-set.
    const scopeOpts: SearchScopeOpts = {
      scope: args.scope,
      agentId: args.agentId ?? null,
      viewerPrincipalId: args.viewerPrincipalId,
    };

    const [vectorHits, keywordHits] = await Promise.all([
      embedding ? this.store.vectorSearch(embedding, SUB_QUERY_K, args.type, scopeOpts) : Promise.resolve([] as KnowledgeHit[]),
      this.store.keywordSearch(args.query, SUB_QUERY_K, args.type, scopeOpts)
    ]);

    // Stage 1 — RRF fusion (recall, rank-only). Stage 2 — decay blend (recency×freq×importance,
    // §4.3 S3; identity when KNOWLEDGE_DECAY=off). Stage 3 — cross-encoder rerank (precision, §4.3 S1)
    // over the top-CANDIDATE_K, clipped to k. With decay off + IdentityReranker this collapses to the
    // prior `fuseRrf(...).slice(0,k)` EXACTLY (CANDIDATE_K ≥ k ⇒ same top-k).
    const fused = reScoreWithDecay(fuse([vectorHits, keywordHits]), Date.now());
    const candidates = fused.slice(0, Math.max(CANDIDATE_K, k));
    return this.reranker.rerank(workspaceId, args.query, candidates, k);
  }

  /** SOTA skill selection — VECTOR-ONLY cosine ranking of type='skill' for a turn (no keyword leg).
   *  The RRF/keyword path is non-discriminative for selection (generic words like "process"/"review"
   *  match every skill body → clustered ~0.8). Semantic cosine separates cleanly (validated: a
   *  relevant skill scores ~0.62–0.70; an unrelated task tops out ~0.56), so the caller can apply a
   *  relevance floor and ABSTAIN when nothing fits — the fix for L-baseline-seeding-skill-selection-drift.
   *  Returns hits with their cosine score (1 − distance), already dropping below the per-space SIM_FLOOR.
   *
   *  LOCAL-SPACE PINNED (deliberately NOT key-aware like execute()): skills are a uniform, server-seeded
   *  baseline catalog embedded at workspace-create with the keyless LOCAL embedder — nomic (768) or, after
   *  the MULTILINGUAL Phase 3b cutover, bge-m3 (1024). Embedding the query with a workspace's OpenAI key
   *  (1536) would search the empty hosted column and return zero skills, read as a false "no skill fits"
   *  abstain. Pinning to the local space keeps it free, deterministic, provider-independent, and in the
   *  same space the catalog was seeded into. */
  async skillHint(workspaceId: string, query: string, k = 5): Promise<{ embedded: boolean; reranked: boolean; governing: boolean; hits: KnowledgeHit[] }> {
    if (!query || !query.trim()) return { embedded: true, reranked: false, governing: false, hits: [] };
    const embedding = await this.embeddings.embedQuery(query, {}); // no key → the local embedder's space
    // `embedded` lets the caller distinguish a real ABSTAIN (embedded=true, hits=[] → nothing cleared
    // the SIM_FLOOR, authoritative) from an embedder OUTAGE (embedded=false → the caller should fall
    // back to its own heuristic rather than wrongly treat "no embedder" as "no relevant skill").
    if (!embedding) return { embedded: false, reranked: false, governing: false, hits: [] };
    // Phase 3b silent-abstain guard: if the active space holds NO skill vectors (mid-cutover, a
    // workspace seeded under the old embedder, or backfill-skipped rows), an empty result is an OUTAGE,
    // not an abstain. Return embedded:false so the caller falls back to token matching instead of
    // silently dropping ALL skill influence. (Without this, flipping KNOWLEDGE_EMBEDDER ahead of the
    // m3 backfill = every workspace silently loses skills.)
    if (!(await this.store.skillSpacePopulated(embedding.length))) return { embedded: false, reranked: false, governing: false, hits: [] };

    // CROSS-LINGUAL SKILL INFLUENCE (Phase 3b). When the multilingual embedder is active, bi-encoder
    // cosine alone under-separates a non-Latin query against the English skill catalog (measured ~0.33–0.45
    // on the real catalog — hence the 0.33 recall floor above). The local multilingual cross-encoder is a
    // near-perfect SELECTOR there (calibrated 17/18 cross-lingual, 0 false-push, eval/calibrateSkillRerank), so:
    // pull a BROAD candidate pool (below the cosine floor) → rerank → push the top skill ONLY if it
    // DOMINATES the runner-up (relative-margin gate, language-invariant; absolute rerank scores overlap).
    // Gated to bge-m3 + the local cross-encoder so the nomic/English path stays byte-identical (the
    // cosine branch below). The reranker is fail-open + deadline-bounded — a slow/absent model degrades
    // to the cosine branch, never an error.
    if (this.embeddings.isMultilingual() && this.reranker.name === LOCAL_RERANKER_NAME) {
      const pool = await this.store.vectorSearch(embedding, SKILL_RERANK_POOL, 'skill', { floorOverride: SKILL_RERANK_RECALL_FLOOR });
      if (pool.length >= 2) {
        const reranked = await this.reranker.rerank(workspaceId, query, pool, SKILL_RERANK_POOL); // sorted desc, .score = logit
        const governingIdx = selectGoverningByMargin(reranked.map((h) => sigmoid(h.score)));
        // sigmoid the logits so callers see 0..1 scores; argmax sits at [0] after the rerank sort.
        const hits = reranked.slice(0, k).map((h) => ({ item: h.item, score: sigmoid(h.score) }));
        return { embedded: true, reranked: true, governing: governingIdx === 0, hits };
      }
      // <2 candidates: nothing to disambiguate → fall through to the cosine branch (a lone strong match
      // still pushes via the caller's cosine floor; a lone loose one is dropped by the SIM_FLOOR).
    }

    // Cosine branch (nomic / non-multilingual / hosted-or-off reranker): exact prior behavior — the
    // caller applies its cosine STRONG/DISCOVERY floors. governing=false ⇒ the caller owns the decision.
    const hits = await this.store.vectorSearch(embedding, k, 'skill');
    return { embedded: true, reranked: false, governing: false, hits };
  }
}

// Reciprocal Rank Fusion across N ranked lists → the FULL fused list (no clip),
// sorted by score desc. Bounds the output score in (0, 1/RRF_K * N]; we don't
// normalize further — downstream ranks by score. Pure + decoupled from
// RetrievalStore so the ranking contract is unit-lockable without a PG fixture.
export function fuse(lists: KnowledgeHit[][]): KnowledgeHit[] {
  const accum = new Map<string, { item: KnowledgeHit['item']; score: number }>();
  for (const list of lists) {
    list.forEach((hit, idx) => {
      const id = hit.item.id;
      const prev = accum.get(id);
      const inc = 1 / (RRF_K + idx + 1);
      if (prev) prev.score += inc;
      else accum.set(id, { item: hit.item, score: inc });
    });
  }
  return [...accum.values()]
    .sort((a, b) => b.score - a.score)
    .map((x) => ({ item: x.item, score: x.score }));
}

// Back-compat top-k convenience over fuse() — preserves the prior signature for the
// eval harness + test:knowledge-rrf (fusion contract lives in fuse()).
export function fuseRrf(lists: KnowledgeHit[][], k: number): KnowledgeHit[] {
  return fuse(lists).slice(0, k);
}
