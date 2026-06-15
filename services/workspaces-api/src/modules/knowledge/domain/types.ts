// 🟢 DOMAIN LAYER - WS6 knowledge types + RetrievalStore interface.
// One row shape for every knowledge type (memory · learning · gotcha · skill
// · standard · retro); the `type` discriminator + per-workspace partial index
// does routing. RetrievalStore is the pluggable interface so WS10 can swap
// pgvector for a local-only backend without touching call sites.

export type KnowledgeType = 'memory' | 'learning' | 'gotcha' | 'skill' | 'standard' | 'retro';
export type KnowledgeScope = 'agent' | 'workspace' | 'fleet';
// 'superseded' — the S2 dedup ladder's third terminal state (mig 192; supersede() writes it).
// Read paths filter status='active', so it's invisible to recall; the union admits it so the
// browse surface can LIST the lineage (?status=superseded) instead of 422ing on rows the DB holds.
export type KnowledgeStatus = 'active' | 'retired' | 'superseded';
export type PromotionStatus = 'pending' | 'approved' | 'denied';
// S7 — procedural-trust provenance. 'self_unverified' = agent-authored, unreviewed (default,
// trust 0.4); 'human_reviewed' = promoted/curated team canon (trust 0.95). Server-derived only.
export type KnowledgeProvenance = 'self_unverified' | 'human_reviewed';

export interface KnowledgeItem {
  id: string;
  workspaceId: string;
  type: KnowledgeType;
  scope: KnowledgeScope;
  agentId: string | null;
  title: string | null;
  body: string;
  tags: string[];
  status: KnowledgeStatus;
  createdByPrincipalId: string | null;
  createdAt: Date;
  retiredAt: Date | null;
  /** For type='skill' rows: the catalog version + RULES-block hash they were seeded from
   *  (SKILL-FACTORY §2). Null for non-skill rows + skills created before versioning. */
  skillVersion: number | null;
  rulesHash: string | null;
  /** S7 — procedural-trust scoring (MINJA defense). Server-derived at write, bumped on promotion;
   *  the activeMemory hook ranks trust×relevance and withholds procedural notes below the floor. */
  trust: number;
  provenance: KnowledgeProvenance;
  authorAgentId: string | null;
  /** S3 — decay/salience. `lastAccessedAt`/`accessCount` track retrieval recency+frequency (bumped
   *  on every recall); `importance` is intrinsic weight [0,10]. The search use case blends these
   *  into ranking via reScoreWithDecay. */
  lastAccessedAt: Date | null;
  accessCount: number;
  importance: number;
  /** S2 — when status='superseded', the id of the row that replaced this one (audit lineage). */
  supersededBy: string | null;
  /** next-UX P2 (goal spine) — the goal the producing turn served (NULL = unattributed). */
  goalId: string | null;
}

export interface KnowledgePromotion {
  id: string;
  workspaceId: string;
  learningId: string;
  rationale: string;
  status: PromotionStatus;
  proposedByPrincipalId: string | null;
  proposedAt: Date;
  reviewerPrincipalId: string | null;
  resolvedAt: Date | null;
}

// Search hit — the unified shape across keyword (FTS) and semantic (vector)
// retrieval. `score` is the post-RRF fused rank score in [0,1] (higher = better).
export interface KnowledgeHit {
  item: KnowledgeItem;
  score: number;
}

// Lightweight row for the browse/list surface — everything the org-wiki cards
// render EXCEPT the full body (which can be multi-KB for skills/standards).
// `snippet` is the first ~280 chars of body; the detail view fetches the full
// item via GET /knowledge/:itemId. Keeping the list payload lean matters because
// the left-rail tree pages through every type.
export interface KnowledgeItemSummary {
  id: string;
  type: KnowledgeType;
  scope: KnowledgeScope;
  agentId: string | null;
  title: string | null;
  snippet: string;
  tags: string[];
  status: KnowledgeStatus;
  createdByPrincipalId: string | null;
  createdAt: Date;
  skillVersion: number | null;
  rulesHash: string | null;
  /** S7 trust badge for the browse card (reliability % + provenance chip, frame 10). */
  trust: number;
  provenance: KnowledgeProvenance;
  /** S2 lineage — non-null on superseded rows ("Replaced by …" affordance). */
  supersededBy: string | null;
  /** S3 decay signals the browse card renders (recency/use). */
  lastAccessedAt: Date | null;
  accessCount: number;
  importance: number;
  /** next-UX P2 — goal attribution chip. */
  goalId: string | null;
}

// Keyset page over knowledge items, ordered (created_at DESC, id DESC). The
// cursor is the last row of the prior page; null `nextCursor` = end of feed.
// Same shape as the cost-feed pagination so the React Query useInfiniteQuery
// wiring mirrors it.
export interface KnowledgeItemPage {
  items: KnowledgeItemSummary[];
  nextCursor: { createdAt: string; id: string } | null;
}

// A promotion joined with the lightweight identity of the learning it targets,
// so the review queue renders rationale + source-item context without an N+1
// fetch per row. `item` is null only if the source was retired/deleted.
// scope/status/supersededBy carry the ladder context: the queue derives the rung
// target from scope+type and warns when the source row was superseded (S2 lineage).
export interface PromotionWithItem extends KnowledgePromotion {
  item: {
    type: KnowledgeType;
    title: string | null;
    snippet: string;
    scope: KnowledgeScope;
    status: KnowledgeStatus;
    supersededBy: string | null;
  } | null;
}

// RetrievalStore — the WS6 plug-point. Day 1 impl is PgVectorStore (workspace-
// scoped under FORCEd RLS via the request's app.current_workspace GUC).
// `upsertEmbedding` writes back to an existing row; `vectorSearch` ranks by
// cosine distance and `keywordSearch` ranks by tsvector FTS. The use case
// fuses both via RRF.
// Scope pushdown (D-BUG-3): the wire-name scope contract enforced IN SQL, not just by the
// MCP client-side post-filter (which silently returned zero once the requested scope was crowded
// out of the over-fetch window). `scope`/`agentId` are INTERNAL — injected by the dispatcher /
// forwarded server-side from the MCP process, never settable by the agent (preserves D-MEM-3).
// 'private' → this agent's own (scope='agent' AND agent_id=agentId); 'shared' → team canon
// (scope<>'agent'). Omitted → no scope filter (back-compat for direct API callers).
export interface SearchScopeOpts {
  scope?: 'private' | 'shared';
  agentId?: string | null;
  /** S8 (scoped messages, gaps/03) — the READING identity: the agent's metadata id for agent
   *  principals (the id a scoped message's visibleTo carries), the principal id for humans.
   *  Scoped-audience rows (audience.mode='scoped') return only to viewers named in visibleTo
   *  (or the row's author). Absent → fail-closed: channel-wide rows only. Server-threaded from
   *  req.principal, never client-set. */
  viewerPrincipalId?: string;
  /** MULTILINGUAL Phase 3b — override the per-space cosine abstention floor for THIS vectorSearch.
   *  skillHint passes a low value to pull a broad candidate pool BELOW the SIM_FLOOR for the cross-
   *  encoder rerank to rescue + rank (cross-lingual matches sit under the floor). Omitted ⇒ SIM_FLOOR. */
  floorOverride?: number;
}

export interface RetrievalStore {
  upsertEmbedding(itemId: string, embedding: number[]): Promise<void>;
  vectorSearch(embedding: number[], k: number, type?: KnowledgeType, opts?: SearchScopeOpts): Promise<KnowledgeHit[]>;
  keywordSearch(query: string, k: number, type?: KnowledgeType, opts?: SearchScopeOpts): Promise<KnowledgeHit[]>;
  /** Phase 3b — whether the active embedding space (by query dim) holds any type='skill' vectors, so
   *  skillHint can tell a true abstain from an unpopulated/not-yet-backfilled space. */
  skillSpacePopulated(dims: number): Promise<boolean>;
}

// Embedding provider — abstracted so hosted + local are one
// surface for the use case. Both providers MUST return the same dimensionality
// (the projection / padding is the provider's responsibility); 1536 today
// matches OpenAI text-embedding-3-small.
export interface EmbeddingProvider {
  readonly name: 'openai-hosted' | 'ollama-local';
  embed(text: string): Promise<number[]>;
}
