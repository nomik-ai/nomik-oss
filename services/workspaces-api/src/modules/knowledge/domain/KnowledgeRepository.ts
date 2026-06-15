// 🟢 DOMAIN LAYER — knowledge persistence contract (W9 repo-interface extraction).
//
// `KnowledgeRepository` is the full public surface the module's use cases consume;
// `PostgresKnowledgeRepository` (infrastructure) implements it. Consumers type their
// dependency as THIS interface, never the concrete class. Pure TS — no pg/express.
//
// It extends `RetrievalStore` (types.ts) — the narrower WS6/WS10 swap-point port for
// the embedding/search engine (upsertEmbedding + vector/keyword search). That port is
// kept SEPARATE because `SearchKnowledgeUseCase` depends on exactly those three methods
// (the search engine is pluggable independent of the rest of the repo); the full repo
// simply IS-A RetrievalStore plus the CRUD/promotion surface.

import type {
  KnowledgeItem,
  KnowledgeItemPage,
  KnowledgePromotion,
  KnowledgeScope,
  KnowledgeStatus,
  KnowledgeType,
  PromotionStatus,
  PromotionWithItem,
  RetrievalStore,
} from './types';

// Input shape for a knowledge-item write — shared by insert() + supersede() (S2).
// Built inline by WriteKnowledgeUseCase; lives in the domain so both the use case
// and the interface reference one structural shape.
export interface KnowledgeInsertArgs {
  workspaceId: string;
  type: KnowledgeType;
  scope: 'agent' | 'workspace' | 'fleet';
  agentId: string | null;
  title: string | null;
  body: string;
  tags: string[];
  embedding: number[] | null;
  createdByPrincipalId: string | null;
  /** ROOT-3a — true when the WRITING principal is an agent. provenance/trust derive from THIS
   *  (the author's nature), never the write scope: an agent always writes self_unverified/0.4,
   *  so it can't forge high-trust "team canon" by passing scope:'workspace'. */
  authorIsAgent?: boolean;
  /** next-UX P2 (goal spine) — references the goal RECORD (workspace.record, object_type='goal';
   *  mig 255 SET NULL); NULL = goal-unattributed. */
  goalId?: string | null;
}

export interface KnowledgeRepository extends RetrievalStore {
  // ── Items ──────────────────────────────────────────────────────────────────
  insert(args: KnowledgeInsertArgs): Promise<KnowledgeItem>;
  supersede(workspaceId: string, supersededId: string, args: KnowledgeInsertArgs): Promise<KnowledgeItem>;
  touchAccessed(workspaceId: string, ids: string[]): Promise<void>;
  /** S8 — pass `viewer` on the exposure path (GET /:itemId) so scoped-audience rows filter
   *  per-viewer (fail-closed when the id inside is unknown); system callers omit the object
   *  entirely (they never surface the body to a viewer). */
  findItem(workspaceId: string, id: string, viewer?: { principalId?: string }): Promise<KnowledgeItem | null>;
  findNearDuplicate(args: {
    type: KnowledgeType;
    scope: 'agent' | 'workspace' | 'fleet';
    agentId: string | null;
    embedding: number[] | null;
  }): Promise<{ item: KnowledgeItem; score: number } | null>;
  retireItem(workspaceId: string, id: string): Promise<boolean>;
  listItems(
    workspaceId: string,
    opts: {
      type?: KnowledgeType;
      status?: KnowledgeStatus;
      scope?: KnowledgeScope;
      /** ROOT-3a — bind a scope='agent' list to one agent's notes (cross-agent reads need the Oracle). */
      agentId?: string;
      cursor?: { createdAt: string; id: string } | null;
      limit: number;
      /** S8 — viewer for the audience filter (fail-closed when absent). */
      viewerPrincipalId?: string;
    }
  ): Promise<KnowledgeItemPage>;
  countByType(workspaceId: string, status: KnowledgeStatus): Promise<Record<KnowledgeType, number>>;
  updateItem(
    workspaceId: string,
    id: string,
    args: { title?: string | null; body?: string; tags?: string[] }
  ): Promise<KnowledgeItem | null>;

  // ── Promotion ──────────────────────────────────────────────────────────────
  insertPromotion(args: {
    workspaceId: string;
    learningId: string;
    rationale: string;
    proposedByPrincipalId: string | null;
  }): Promise<KnowledgePromotion>;
  findPromotion(workspaceId: string, id: string): Promise<KnowledgePromotion | null>;
  resolvePromotion(
    id: string,
    status: 'approved' | 'denied',
    reviewerPrincipalId: string
  ): Promise<KnowledgePromotion>;
  /** Climb the promotion ladder ONE rung: canonize (type→standard + agent→workspace scope) or,
   *  for an already-canonized standard@workspace, lift to fleet. Each climb is its own review. */
  promoteScope(workspaceId: string, learningId: string): Promise<KnowledgeItem | null>;
  listPromotions(
    workspaceId: string,
    opts: { status?: PromotionStatus; limit: number }
  ): Promise<PromotionWithItem[]>;

  // ── Re-embed backfill (F8 / memory-retrieval-1) ──────────────────────────────
  listLegacyEmbeddingRows(
    limit: number,
    afterId?: string | null
  ): Promise<Array<{ id: string; title: string | null; body: string }>>;

  // ── BGE-M3 backfill (MULTILINGUAL Phase 3b) — active rows still missing the 1024-d vector. ──
  listRowsMissingM3(
    limit: number,
    afterId?: string | null
  ): Promise<Array<{ id: string; title: string | null; body: string }>>;

  // ── REVERSE backfill (rollback safety) — m3-only rows that need a nomic vector to survive a flip back. ──
  listRowsMissingLocal(
    limit: number,
    afterId?: string | null
  ): Promise<Array<{ id: string; title: string | null; body: string }>>;
}
