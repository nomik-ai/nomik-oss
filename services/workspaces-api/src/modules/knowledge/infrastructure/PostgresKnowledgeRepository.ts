// 🟡 INFRASTRUCTURE LAYER - WS6 KnowledgeRepository + PgVectorStore.
//
// All reads/writes execute under the request's app.current_workspace GUC
// (set by workspaceContext middleware), so FORCEd RLS is the isolation
// boundary. Id-keyed reads/writes also pass `AND workspace_id = $X`
// explicitly — defense-in-depth that fails closed if RLS ever misfires.
// Cross-tenant leakage is a CI-failable regression.

import { Database, type QueryResult } from '@nomik/platform';
import { words as segmentWords } from '@nomik/text';
import { appEnv } from '../../../infrastructure/config/environment';
import type { Logger } from 'winston';
import type {
  KnowledgeItem,
  KnowledgeItemSummary,
  KnowledgeItemPage,
  KnowledgePromotion,
  PromotionWithItem,
  KnowledgeHit,
  KnowledgeType,
  KnowledgeScope,
  KnowledgeStatus,
  KnowledgeProvenance,
  PromotionStatus,
  SearchScopeOpts
} from '../domain/types';
import type { KnowledgeRepository, KnowledgeInsertArgs } from '../domain/KnowledgeRepository';

// D-BUG-2: where a vector of a given NATIVE dimensionality belongs. Three providers exist now
// (OpenAI text-embedding-3-small = 1536, Ollama nomic-embed-text = 768, Ollama BGE-M3 = 1024 —
// MULTILINGUAL Phase 3b / mig 268); any other length has no comparable space and is left FTS-only
// (null). Single source for insert() + upsertEmbedding(). NOTE: embedding(1536)/embedding_local(768)
// are MUTUALLY EXCLUSIVE legacy columns (a row's primary vector is one or the other); embedding_m3 is
// a PARALLEL space that coexists with them (kept populated so a bge-m3→nomic rollback is a flag flip).
function embeddingPlacement(
  vec: number[] | null | undefined
): { col: 'embedding' | 'embedding_local' | 'embedding_m3'; model: string; dims: number } | null {
  if (!vec) return null;
  if (vec.length === 1536) return { col: 'embedding', model: 'text-embedding-3-small', dims: 1536 };
  if (vec.length === 1024) return { col: 'embedding_m3', model: 'bge-m3', dims: 1024 };
  if (vec.length === 768) return { col: 'embedding_local', model: 'nomic-embed-text', dims: 768 };
  return null;
}

// Dim → native column for the QUERY side. Single source for vectorSearch + skillSpacePopulated so a
// new embedding space can't be added in one and forgotten in the other. Unknown dim → null (no space).
function colForDims(dims: number): 'embedding' | 'embedding_local' | 'embedding_m3' | null {
  return dims === 768 ? 'embedding_local' : dims === 1024 ? 'embedding_m3' : dims === 1536 ? 'embedding' : null;
}

// D-BUG-4: minimum cosine-similarity floor per embedding space — below it, a vector "match" is
// not actually relevant, so it is dropped. This is what lets the system ABSTAIN ("I don't have
// that") instead of always returning its closest (irrelevant) rows. Calibrated EMPIRICALLY on the
// nomic-embed-text (768) golden set: relevant matches scored >= 0.570, irrelevant <= 0.534 — 0.55
// sits in the gap. The OpenAI text-embedding-3-small (1536) floor is 0 (OFF) until calibrated with
// a real key — an uncalibrated floor would risk dropping genuine matches, so abstention is live
// only on the local/EU-residency (768) path for now. The synthetic eval (1536) is therefore not an
// abstention oracle; abstention is validated on the real Ollama-768 replay path.
// (c) memory-retrieval-5 — EVAL-GATED. The 768 (Ollama) floor is calibrated on a real golden set
// (see above). The 1536 (OpenAI) floor stays OFF by default (0 = no abstention, exact prior
// behavior) because no real-key eval has produced a justified number yet, and an uncalibrated floor
// would risk dropping genuine matches. It is now OPERATOR-CONFIGURABLE via KNOWLEDGE_SIM_FLOOR_1536
// so abstention on the hosted leg can be turned on the moment a calibrated value exists — no code
// change, no redeploy of this constant. Parsed once at module load (appEnv.knowledge.simFloor1536);
// non-numeric/out-of-range → 0.
// MULTILINGUAL Phase 3b — the 1024 (BGE-M3) floor mirrors the 1536 (OpenAI) one: OPERATOR-CONFIGURABLE
// via KNOWLEDGE_SIM_FLOOR_1024, default 0 (OFF) until a real bge-m3 golden-set eval produces a
// justified value (an uncalibrated floor risks dropping genuine matches). Derive from the retrieval
// eval (EVAL_EMBED=replay on recorded bge-m3 fixtures), then set the env — no code change to flip it on.
const SIM_FLOOR: Record<number, number> = {
  768: 0.55,
  1024: appEnv.knowledge.simFloor1024,
  1536: appEnv.knowledge.simFloor1536,
};

// (b) memory-retrieval-3 — OR-union for the keyword leg. plainto_tsquery ANDs every lexeme, so a
// natural multi-word tool/agent query returns NOTHING unless all content words co-occur in one row.
// A bare-word websearch_to_tsquery ALSO ANDs (verified on PG17), so the swap alone is insufficient —
// we must OR-join the salient words ourselves, then hand them to websearch_to_tsquery (which yields
// '|' for ' or '-joined words and never throws on bad input). Returns '' when nothing salient remains
// (→ websearch_to_tsquery yields an empty tsquery → no rows, no error), so callers degrade safely.
function orUnionTsQuery(query: string): string {
  // MULTILINGUAL Phase 3b — ASCII queries take the ORIGINAL path byte-identical (no English regression).
  // ANY non-ASCII query (accented Latin, CJK, Cyrillic, Arabic, …) uses Unicode-aware word segmentation
  // (@nomik/text `words`) so it yields real tokens instead of mangling an accented word or collapsing a
  // CJK run to one raw lexeme. (The stored `fts` is still 'english'-stemmed, so this is a correctness
  // improvement for the query side; the full multilingual lexical leg is the BGE-M3 sparse vector, Phase 5.)
  const toks = /\P{ASCII}/u.test(query)
    ? segmentWords(query).map((w) => w.toLowerCase()).filter((w) => w.length >= 2)
    : query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
  return toks.length ? toks.join(' or ') : query;
}

// Scope pushdown (D-BUG-3): append the internal scope predicate to a search WHERE. 'private' is
// fail-closed — a missing agentId yields `agent_id = NULL` (never matches), never a broad result.
function appendScopeClause(where: string[], params: unknown[], opts?: SearchScopeOpts): void {
  if (opts?.scope === 'private') {
    params.push(opts.agentId ?? null);
    where.push(`scope = 'agent' AND agent_id = $${params.length}::uuid`);
  } else if (opts?.scope === 'shared') {
    where.push(`scope <> 'agent'`);
  }
}

// S8 (scoped messages, gaps/03) — per-viewer audience filter: the knowledge twin of the platform
// canViewMessage predicate (packages/platform/src/events/messaging.ts — keep the semantics in
// lockstep). NULL audience / mode='channel' = workspace-wide; mode='scoped' = only principals
// named in visibleTo, plus the row's author. FAIL-CLOSED: an absent viewer (system caller) sees
// channel-wide rows only. The `audience @>` containment forms ride the partial jsonb_path_ops GIN
// (migration 213). created_by compares as ::text so a non-uuid viewer id can never throw a cast
// error mid-query.
function appendAudienceClause(where: string[], params: unknown[], viewerPrincipalId?: string): void {
  if (viewerPrincipalId) {
    params.push(JSON.stringify({ visibleTo: [viewerPrincipalId] }));
    const visIdx = params.length;
    params.push(viewerPrincipalId);
    where.push(
      `(audience IS NULL OR audience @> '{"mode":"channel"}'::jsonb OR audience @> $${visIdx}::jsonb OR created_by_principal_id::text = $${params.length})`
    );
  } else {
    where.push(`(audience IS NULL OR audience @> '{"mode":"channel"}'::jsonb)`);
  }
}

interface KnowledgeItemRow {
  id: string;
  workspace_id: string;
  type: KnowledgeType;
  scope: 'agent' | 'workspace' | 'fleet';
  agent_id: string | null;
  title: string | null;
  body: string;
  tags: string[];
  status: KnowledgeStatus;
  created_by_principal_id: string | null;
  created_at: Date;
  retired_at: Date | null;
  skill_version: number | null;
  rules_hash: string | null;
  trust: number | null;
  provenance: string | null;
  author_agent_id: string | null;
  last_accessed_at: Date | null;
  access_count: number | null;
  importance: number | null;
  // Optional on partial projections (the search legs don't select them — active-only,
  // lineage/goal irrelevant there); the detail/insert paths do.
  superseded_by?: string | null;
  goal_id?: string | null;
}

interface KnowledgePromotionRow {
  id: string;
  workspace_id: string;
  learning_id: string;
  rationale: string;
  status: PromotionStatus;
  proposed_by_principal_id: string | null;
  proposed_at: Date;
  reviewer_principal_id: string | null;
  resolved_at: Date | null;
}

function mapItem(r: KnowledgeItemRow): KnowledgeItem {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    type: r.type,
    scope: r.scope,
    agentId: r.agent_id,
    title: r.title,
    body: r.body,
    tags: Array.isArray(r.tags) ? r.tags : [],
    status: r.status,
    createdByPrincipalId: r.created_by_principal_id,
    createdAt: r.created_at,
    retiredAt: r.retired_at,
    skillVersion: r.skill_version ?? null,
    rulesHash: r.rules_hash ?? null,
    // S7 — safe defaults so a projection that omits these still yields a valid item
    // (pre-migration rows / partial selects): unknown trust = the fail-safe 0.4 floor.
    trust: typeof r.trust === 'number' ? r.trust : 0.4,
    provenance: (r.provenance as KnowledgeProvenance) ?? 'self_unverified',
    authorAgentId: r.author_agent_id ?? null,
    // S3 — decay/salience (safe defaults for partial projections / pre-migration rows).
    lastAccessedAt: r.last_accessed_at ?? null,
    accessCount: typeof r.access_count === 'number' ? r.access_count : 0,
    importance: typeof r.importance === 'number' ? r.importance : 5,
    // S2 lineage + goal attribution — null on the partial search projections (active-only there).
    supersededBy: r.superseded_by ?? null,
    goalId: r.goal_id ?? null
  };
}

// Summary row — same columns as KnowledgeItemRow minus `body`, plus a server-
// trimmed `snippet` (LEFT(body, 280)). Listing never ships full bodies.
interface KnowledgeItemSummaryRow {
  id: string;
  type: KnowledgeType;
  scope: KnowledgeScope;
  agent_id: string | null;
  title: string | null;
  snippet: string;
  tags: string[];
  status: KnowledgeStatus;
  created_by_principal_id: string | null;
  created_at: Date;
  skill_version: number | null;
  rules_hash: string | null;
  trust: number | null;
  provenance: string | null;
  superseded_by: string | null;
  last_accessed_at: Date | null;
  access_count: number | null;
  importance: number | null;
  goal_id: string | null;
}

function mapSummary(r: KnowledgeItemSummaryRow): KnowledgeItemSummary {
  return {
    id: r.id,
    type: r.type,
    scope: r.scope,
    agentId: r.agent_id,
    title: r.title,
    snippet: r.snippet ?? '',
    tags: Array.isArray(r.tags) ? r.tags : [],
    status: r.status,
    createdByPrincipalId: r.created_by_principal_id,
    createdAt: r.created_at,
    skillVersion: r.skill_version ?? null,
    rulesHash: r.rules_hash ?? null,
    // S7/S2/S3 + goal — same safe defaults as mapItem (pre-migration rows).
    trust: typeof r.trust === 'number' ? r.trust : 0.4,
    provenance: (r.provenance as KnowledgeProvenance) ?? 'self_unverified',
    supersededBy: r.superseded_by ?? null,
    lastAccessedAt: r.last_accessed_at ?? null,
    accessCount: typeof r.access_count === 'number' ? r.access_count : 0,
    importance: typeof r.importance === 'number' ? r.importance : 5,
    goalId: r.goal_id ?? null
  };
}

function mapPromotion(r: KnowledgePromotionRow): KnowledgePromotion {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    learningId: r.learning_id,
    rationale: r.rationale,
    status: r.status,
    proposedByPrincipalId: r.proposed_by_principal_id,
    proposedAt: r.proposed_at,
    reviewerPrincipalId: r.reviewer_principal_id,
    resolvedAt: r.resolved_at
  };
}

// Postgres array literal for a vector. The Postgres pgvector text input format
// is '[0.1, 0.2, ...]' — same as JSON, so we just stringify.
function vectorLit(v: number[] | null | undefined): string | null {
  if (!v) return null;
  return `[${v.join(',')}]`;
}

// Args for a knowledge-item write — shared by insert() and supersede() (S2).
// Shape moved to domain/KnowledgeRepository.ts (KnowledgeInsertArgs).

export class PostgresKnowledgeRepository implements KnowledgeRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  // Shared INSERT builder — routes the embedding to its native column (D-BUG-2) + server-derives
  // provenance/trust (S7). Returns the parameterized query so both insert() and supersede() run the
  // SAME insert (the latter inside a txn that also soft-deletes the row it replaces).
  private buildInsertQuery(args: KnowledgeInsertArgs): { text: string; values: unknown[] } {
    const place = embeddingPlacement(args.embedding);
    const embedding1536 = place?.col === 'embedding' ? vectorLit(args.embedding) : null;
    const embeddingLocal = place?.col === 'embedding_local' ? vectorLit(args.embedding) : null;
    const embeddingM3 = place?.col === 'embedding_m3' ? vectorLit(args.embedding) : null; // Phase 3b (mig 268)
    // S7 + ROOT-3a — server-derive provenance + trust from the AUTHOR'S NATURE, never the write scope
    // (NEVER client-set; there is no trust field in the write input). An AGENT author is always
    // unreviewed (self_unverified / 0.4) no matter the scope — otherwise an agent `curl`ing a
    // scope:'workspace' write would forge high-trust "team canon" (trust is earned via the promotion
    // review path, not asserted by the writer). A team-scope write by a HUMAN/seeder is reviewed
    // (human_reviewed / 0.95). author_agent_id = the server-bound author.
    const reviewed = !args.authorIsAgent && args.scope !== 'agent';
    const provenance: KnowledgeProvenance = reviewed ? 'human_reviewed' : 'self_unverified';
    const trust = reviewed ? 0.95 : 0.4;
    // S3 — intrinsic importance by type (curated canon weighs more). last_accessed_at + access_count
    // use the column defaults (now() / 0), so a fresh row reads as recently-accessed automatically.
    const importance = args.type === 'standard' || args.type === 'skill' ? 8 : 5;
    return {
      text: `INSERT INTO workspace.knowledge_item
         (workspace_id, type, scope, agent_id, title, body, tags, embedding, embedding_local, embedding_m3,
          embedding_model, embedding_dims, created_by_principal_id, author_agent_id, provenance, trust, importance, goal_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::vector, $9::vector, $10::vector, $11, $12, $13, $14, $15, $16, $17, $18)
       RETURNING id, workspace_id, type, scope, agent_id, title, body, tags, status,
                 created_by_principal_id, created_at, retired_at, skill_version, rules_hash, trust, provenance, author_agent_id, last_accessed_at, access_count, importance`,
      values: [
        args.workspaceId, args.type, args.scope, args.agentId, args.title, args.body,
        JSON.stringify(args.tags), embedding1536, embeddingLocal, embeddingM3, place?.model ?? null, place?.dims ?? null,
        args.createdByPrincipalId, args.agentId, provenance, trust, importance,
        // next-UX P2 (goal spine) — the producing turn's goal (NULL = unattributed; soft-FK mig 207)
        args.goalId ?? null
      ]
    };
  }

  async insert(args: KnowledgeInsertArgs): Promise<KnowledgeItem> {
    // RLS-bound: the workspace_id arg is required for the WITH CHECK policy.
    const { text, values } = this.buildInsertQuery(args);
    const r: QueryResult<KnowledgeItemRow> = await this.db.query(text, values);
    const row = r.rows[0];
    this.logger.info('Knowledge item inserted', { id: row.id, type: row.type, scope: row.scope });
    return mapItem(row);
  }

  // S2 (§4.3) — SUPERSEDE band of the dedup ladder. A new write that is a near-dup but an UPDATED
  // version of an existing active row REPLACES it: insert the new row + soft-delete the old
  // (status='superseded', superseded_by=new.id) in ONE transaction, so the store never holds two
  // live near-dups and the old row survives as audit lineage (read paths filter status='active', so
  // it's invisible to search/list/recall — same as 'retired'). Returns the new (live) item.
  async supersede(workspaceId: string, supersededId: string, args: KnowledgeInsertArgs): Promise<KnowledgeItem> {
    const { text, values } = this.buildInsertQuery(args);
    return this.db.transaction(async (client) => {
      const r = await client.query<KnowledgeItemRow>(text, values);
      const created = mapItem(r.rows[0]);
      await client.query(
        `UPDATE workspace.knowledge_item
            SET status = 'superseded', superseded_at = now(), superseded_by = $1
          WHERE id = $2 AND workspace_id = $3 AND status = 'active'`,
        [created.id, supersededId, workspaceId]
      );
      this.logger.info('Knowledge item superseded', { newId: created.id, supersededId });
      return created;
    });
  }

  // S3 — mark rows as just-retrieved: bump recency (last_accessed_at) + frequency (access_count) so
  // the decay blend keeps warm what's actually used. Runs in its own workspace scope so it's safe to
  // fire-and-forget after the response (the request's RLS connection is already returned to the pool).
  // Best-effort: callers ignore failures (a missed touch only costs a little ranking freshness).
  async touchAccessed(workspaceId: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.db.runInWorkspace({ workspaceId }, async () => {
      await this.db.query(
        `UPDATE workspace.knowledge_item
            SET last_accessed_at = now(), access_count = access_count + 1
          WHERE id = ANY($1::uuid[]) AND workspace_id = $2 AND status = 'active'`,
        [ids, workspaceId]
      );
    });
  }

  // S8 — pass `viewer` on the EXPOSURE path (the controller's GET /:itemId): the audience clause
  // applies, fail-closed when the principal id inside is unknown. Internal callers (promotion
  // validation, the no-op-update read-back) omit the object entirely and read in system context —
  // they never surface the body to a viewer.
  async findItem(workspaceId: string, id: string, viewer?: { principalId?: string }): Promise<KnowledgeItem | null> {
    const params: unknown[] = [id, workspaceId];
    const where = ['id = $1', 'workspace_id = $2'];
    if (viewer) appendAudienceClause(where, params, viewer.principalId);
    const r: QueryResult<KnowledgeItemRow> = await this.db.query(
      `SELECT id, workspace_id, type, scope, agent_id, title, body, tags, status,
              created_by_principal_id, created_at, retired_at, skill_version, rules_hash, trust, provenance, author_agent_id, last_accessed_at, access_count, importance,
              superseded_by, goal_id
       FROM workspace.knowledge_item WHERE ${where.join(' AND ')} LIMIT 1`,
      params
    );
    return r.rows[0] ? mapItem(r.rows[0]) : null;
  }

  // F12-write-hygiene §a — write-time semantic dedup. Before a blind INSERT, find the single
  // nearest ACTIVE row in the SAME bucket (workspace via RLS + type + scope + agent_id) and return
  // it with its cosine score so the use case can skip/return the existing item when the new write is
  // a near-duplicate. agent_id matches with IS NOT DISTINCT FROM so a NULL agent (workspace/fleet
  // scope) dedups only against other NULL-agent rows. Routes by the QUERY vector's own dims so
  // cosine only ever compares within one embedding space (same rule as vectorSearch). A null/unknown
  // -dim vector has no comparable space → no dedup candidate (caller inserts).
  async findNearDuplicate(args: {
    type: KnowledgeType;
    scope: 'agent' | 'workspace' | 'fleet';
    agentId: string | null;
    embedding: number[] | null;
  }): Promise<{ item: KnowledgeItem; score: number } | null> {
    const place = embeddingPlacement(args.embedding);
    if (!place || !args.embedding) return null;
    const col = place.col;
    const r: QueryResult<KnowledgeItemRow & { distance: number }> = await this.db.query(
      `SELECT id, workspace_id, type, scope, agent_id, title, body, tags, status,
              created_by_principal_id, created_at, retired_at, skill_version, rules_hash, trust, provenance, author_agent_id, last_accessed_at, access_count, importance,
              (${col} <=> $1::vector) AS distance
       FROM workspace.knowledge_item
       WHERE ${col} IS NOT NULL AND status = 'active'
         AND type = $2 AND scope = $3 AND agent_id IS NOT DISTINCT FROM $4::uuid
       ORDER BY ${col} <=> $1::vector
       LIMIT 1`,
      [vectorLit(args.embedding), args.type, args.scope, args.agentId]
    );
    const row = r.rows[0];
    return row ? { item: mapItem(row), score: 1 - row.distance } : null;
  }

  // Defense-in-depth: pass workspace_id in the WHERE (matches every sibling
  // method) so a retire fails closed if RLS ever misfires — never RLS-only.
  async retireItem(workspaceId: string, id: string): Promise<boolean> {
    const r = await this.db.query(
      `UPDATE workspace.knowledge_item SET status = 'retired', retired_at = now()
       WHERE id = $1 AND workspace_id = $2 AND status = 'active'`,
      [id, workspaceId]
    );
    return (r.rowCount ?? 0) > 0;
  }

  // Browse/list — keyset-paginated, ordered (created_at DESC, id DESC). Filters
  // by type/status/scope. Returns summaries (no body); the detail fetch carries
  // the full body. Over-fetch by one to detect end-of-feed without a COUNT.
  async listItems(
    workspaceId: string,
    opts: {
      type?: KnowledgeType;
      status?: KnowledgeStatus;
      scope?: KnowledgeScope;
      /**
       * ROOT-3a parity with the search path — bind a scope='agent' list to ONE agent's notes.
       * Agent-private rows carry `audience IS NULL`, so the audience clause alone would surface
       * EVERY agent's notes to any caller; the controller forces this to the caller's own id for
       * an agent principal (cross-agent reads require the Oracle). Absent → no agent_id predicate.
       */
      agentId?: string;
      cursor?: { createdAt: string; id: string } | null;
      limit: number;
      /** S8 — viewer for the audience filter (fail-closed when absent; see appendAudienceClause). */
      viewerPrincipalId?: string;
    }
  ): Promise<KnowledgeItemPage> {
    const params: unknown[] = [workspaceId];
    const where = ['workspace_id = $1'];
    const status: KnowledgeStatus = opts.status ?? 'active';
    params.push(status);
    where.push(`status = $${params.length}`);
    if (opts.type) { params.push(opts.type); where.push(`type = $${params.length}`); }
    if (opts.scope) { params.push(opts.scope); where.push(`scope = $${params.length}`); }
    if (opts.agentId) { params.push(opts.agentId); where.push(`agent_id = $${params.length}`); }
    appendAudienceClause(where, params, opts.viewerPrincipalId);
    if (opts.cursor) {
      params.push(opts.cursor.createdAt);
      const tsIdx = params.length;
      params.push(opts.cursor.id);
      const idIdx = params.length;
      // Row-value comparison rides the (created_at DESC, id DESC) ordering for a
      // stable, gap-free keyset page even across rows sharing a created_at.
      where.push(`(created_at, id) < ($${tsIdx}::timestamptz, $${idIdx}::uuid)`);
    }
    params.push(opts.limit + 1);
    const limIdx = params.length;
    const r: QueryResult<KnowledgeItemSummaryRow> = await this.db.query(
      `SELECT id, type, scope, agent_id, title, LEFT(body, 280) AS snippet, tags, status,
              created_by_principal_id, created_at, skill_version, rules_hash,
              trust, provenance, superseded_by, last_accessed_at, access_count, importance, goal_id
       FROM workspace.knowledge_item
       WHERE ${where.join(' AND ')}
       ORDER BY created_at DESC, id DESC
       LIMIT $${limIdx}`,
      params
    );
    const hasMore = r.rows.length > opts.limit;
    const page = hasMore ? r.rows.slice(0, opts.limit) : r.rows;
    const last = page[page.length - 1];
    const nextCursor = hasMore && last
      ? { createdAt: last.created_at.toISOString(), id: last.id }
      : null;
    return { items: page.map(mapSummary), nextCursor };
  }

  // Per-type counts for the left-rail tree (Standards 12 · Skills 8 · …).
  // One GROUP BY over the workspace-scoped rows; absent types just don't appear.
  async countByType(workspaceId: string, status: KnowledgeStatus): Promise<Record<KnowledgeType, number>> {
    const r: QueryResult<{ type: KnowledgeType; n: number }> = await this.db.query(
      `SELECT type, COUNT(*)::int AS n FROM workspace.knowledge_item
       WHERE workspace_id = $1 AND status = $2 GROUP BY type`,
      [workspaceId, status]
    );
    const out = {} as Record<KnowledgeType, number>;
    for (const row of r.rows) out[row.type] = row.n;
    return out;
  }

  // Partial update for active items only. `type` + `scope` are INTENTIONALLY
  // immutable — type-change requires the promotion path (learning → standard);
  // scope-change is a security decision (agent vs workspace vs fleet) that
  // would need its own gate. Body + title + tags are user-editable: glass-box.
  async updateItem(
    workspaceId: string,
    id: string,
    args: { title?: string | null; body?: string; tags?: string[] }
  ): Promise<KnowledgeItem | null> {
    const sets: string[] = [];
    const params: unknown[] = [id, workspaceId];
    if (args.title !== undefined) {
      sets.push(`title = $${params.length + 1}`);
      params.push(args.title);
    }
    if (args.body !== undefined) {
      sets.push(`body = $${params.length + 1}`);
      params.push(args.body);
    }
    if (args.tags !== undefined) {
      sets.push(`tags = $${params.length + 1}::jsonb`);
      params.push(JSON.stringify(args.tags));
    }
    if (sets.length === 0) return this.findItem(workspaceId, id); // no-op update → return current

    const r: QueryResult<KnowledgeItemRow> = await this.db.query(
      `UPDATE workspace.knowledge_item
       SET ${sets.join(', ')}
       WHERE id = $1 AND workspace_id = $2 AND status = 'active'
       RETURNING id, workspace_id, type, scope, agent_id, title, body, tags, status,
                 created_by_principal_id, created_at, retired_at, skill_version, rules_hash, trust, provenance, author_agent_id, last_accessed_at, access_count, importance, skill_version, rules_hash`,
      params
    );
    return r.rows[0] ? mapItem(r.rows[0]) : null;
  }

  // ── Promotion ─────────────────────────────────────────────────────────────
  async insertPromotion(args: {
    workspaceId: string;
    learningId: string;
    rationale: string;
    proposedByPrincipalId: string | null;
  }): Promise<KnowledgePromotion> {
    const r: QueryResult<KnowledgePromotionRow> = await this.db.query(
      `INSERT INTO workspace.knowledge_promotion
         (workspace_id, learning_id, rationale, proposed_by_principal_id)
       VALUES ($1, $2, $3, $4)
       RETURNING id, workspace_id, learning_id, rationale, status,
                 proposed_by_principal_id, proposed_at,
                 reviewer_principal_id, resolved_at`,
      [args.workspaceId, args.learningId, args.rationale, args.proposedByPrincipalId]
    );
    return mapPromotion(r.rows[0]);
  }

  async findPromotion(workspaceId: string, id: string): Promise<KnowledgePromotion | null> {
    const r: QueryResult<KnowledgePromotionRow> = await this.db.query(
      `SELECT id, workspace_id, learning_id, rationale, status,
              proposed_by_principal_id, proposed_at,
              reviewer_principal_id, resolved_at
       FROM workspace.knowledge_promotion WHERE id = $1 AND workspace_id = $2 LIMIT 1`,
      [id, workspaceId]
    );
    return r.rows[0] ? mapPromotion(r.rows[0]) : null;
  }

  async resolvePromotion(
    id: string,
    status: 'approved' | 'denied',
    reviewerPrincipalId: string
  ): Promise<KnowledgePromotion> {
    const r: QueryResult<KnowledgePromotionRow> = await this.db.query(
      `UPDATE workspace.knowledge_promotion
       SET status = $2, reviewer_principal_id = $3, resolved_at = now()
       WHERE id = $1
       RETURNING id, workspace_id, learning_id, rationale, status,
                 proposed_by_principal_id, proposed_at,
                 reviewer_principal_id, resolved_at`,
      [id, status, reviewerPrincipalId]
    );
    if (!r.rows[0]) throw new Error('promotion vanished mid-resolve');
    return mapPromotion(r.rows[0]);
  }

  // On approve: climb the promotion ladder ONE rung (next-UX P3 — the two-rung promoteScope).
  //   Rung 1 (canonize): a non-standard learning/gotcha/skill flips type→'standard' and lifts
  //     the private leg's scope 'agent'→'workspace' (a workspace-born item keeps workspace —
  //     the type flip IS its promotion). Without the scope lift, "team canon" would stay
  //     scope='agent', recalled by nobody but its author (ROOT-2, COGNITIVE-PRIMITIVES-AUDIT §2.2:
  //     every shared/fleet-recall path filters `scope <> 'agent'`).
  //   Rung 2 (fleet): an already-canonized standard at scope='workspace' lifts to 'fleet' —
  //     every agent across the fleet recalls it. One rung per approve: an agent-private row can
  //     never jump straight to fleet (each climb gets its own human review).
  // Both CASE branches read the OLD row values (SQL UPDATE semantics), so the type test sees the
  // pre-canonize type. The trust/provenance lift re-applies on the second rung — a fleet promote
  // re-affirms human review. agent_id is kept as an authorship trace — invisible to recall once
  // scope flips. workspace_id is passed for defense-in-depth (structurally enforced, not just RLS).
  async promoteScope(workspaceId: string, learningId: string): Promise<KnowledgeItem | null> {
    const r: QueryResult<KnowledgeItemRow> = await this.db.query(
      `UPDATE workspace.knowledge_item
       SET type = 'standard',
           scope = CASE WHEN type <> 'standard' AND scope = 'agent' THEN 'workspace'
                        WHEN type = 'standard' AND scope = 'workspace' THEN 'fleet'
                        ELSE scope END,
           provenance = 'human_reviewed',
           trust = 0.95,
           importance = GREATEST(importance, 8)
       WHERE id = $1 AND workspace_id = $2 AND status = 'active'
       RETURNING id, workspace_id, type, scope, agent_id, title, body, tags, status,
                 created_by_principal_id, created_at, retired_at, skill_version, rules_hash, trust, provenance, author_agent_id, last_accessed_at, access_count, importance, superseded_by, goal_id`,
      [learningId, workspaceId]
    );
    return r.rows[0] ? mapItem(r.rows[0]) : null;
  }

  // Review queue — promotions for the workspace, newest first, each joined with
  // the lightweight identity of the learning it targets (type/title/snippet) so
  // the queue renders without an N+1 fetch. Defaults to the pending bucket; the
  // join is RLS-safe (both tables FORCE-RLS on the same workspace GUC).
  async listPromotions(
    workspaceId: string,
    opts: { status?: PromotionStatus; limit: number }
  ): Promise<PromotionWithItem[]> {
    const params: unknown[] = [workspaceId];
    const where = ['p.workspace_id = $1'];
    if (opts.status) { params.push(opts.status); where.push(`p.status = $${params.length}`); }
    params.push(opts.limit);
    const limIdx = params.length;
    const r: QueryResult<KnowledgePromotionRow & {
      item_type: KnowledgeType | null;
      item_title: string | null;
      item_snippet: string | null;
      item_scope: KnowledgeScope | null;
      item_status: KnowledgeStatus | null;
      item_superseded_by: string | null;
    }> = await this.db.query(
      `SELECT p.id, p.workspace_id, p.learning_id, p.rationale, p.status,
              p.proposed_by_principal_id, p.proposed_at, p.reviewer_principal_id, p.resolved_at,
              i.type AS item_type, i.title AS item_title, LEFT(i.body, 280) AS item_snippet,
              i.scope AS item_scope, i.status AS item_status, i.superseded_by AS item_superseded_by
       FROM workspace.knowledge_promotion p
       LEFT JOIN workspace.knowledge_item i
              ON i.id = p.learning_id AND i.workspace_id = p.workspace_id
       WHERE ${where.join(' AND ')}
       ORDER BY p.proposed_at DESC
       LIMIT $${limIdx}`,
      params
    );
    return r.rows.map((row) => ({
      ...mapPromotion(row),
      item: row.item_type
        ? {
            type: row.item_type,
            title: row.item_title,
            snippet: row.item_snippet ?? '',
            // Ladder context for the queue card: scope derives the rung target
            // ("→ Workspace canon" vs "→ Fleet-wide"); status + supersededBy
            // surface the S2 lineage so a reviewer never promotes a replaced row.
            scope: row.item_scope ?? 'workspace',
            status: row.item_status ?? 'active',
            supersededBy: row.item_superseded_by ?? null,
          }
        : null
    }));
  }

  // ── Re-embed backfill (F8 / memory-retrieval-1) ─────────────────────────────
  // Keyset-walk the rows migration 183 stamped 'legacy-unknown' — the hosted (1536) vector leg
  // (vectorSearch) hard-excludes them, so they are semantic-search-dead until re-embedded. Returns
  // the FULL body (unlike listItems' snippet) because ReembedKnowledgeUseCase must reproduce the
  // exact embedding input. status='active' only: retired rows are never recalled, so re-embedding
  // them is wasted vault-decrypt + embed cost. Ordered by id for a stable, gap-free keyset page.
  async listLegacyEmbeddingRows(
    limit: number,
    afterId?: string | null
  ): Promise<Array<{ id: string; title: string | null; body: string }>> {
    const params: unknown[] = [];
    const where = ["embedding_model = 'legacy-unknown'", "status = 'active'"];
    if (afterId) { params.push(afterId); where.push(`id > $${params.length}::uuid`); }
    params.push(limit);
    const limIdx = params.length;
    const r: QueryResult<{ id: string; title: string | null; body: string }> = await this.db.query(
      `SELECT id, title, body
       FROM workspace.knowledge_item
       WHERE ${where.join(' AND ')}
       ORDER BY id
       LIMIT $${limIdx}`,
      params
    );
    return r.rows;
  }

  // MULTILINGUAL Phase 3b — keyset-walk active rows that still LACK a bge-m3 (1024) vector so the
  // backfill (BackfillM3EmbeddingsUseCase) can populate embedding_m3 additively. status='active' only
  // (retired rows are never recalled). embedding_m3 IS NULL makes the pass idempotent: a row drops out
  // of the set the moment it's embedded, and the id>afterId keyset guarantees gap-free forward progress.
  async listRowsMissingM3(
    limit: number,
    afterId?: string | null
  ): Promise<Array<{ id: string; title: string | null; body: string }>> {
    const params: unknown[] = [];
    const where = ['embedding_m3 IS NULL', "status = 'active'"];
    if (afterId) { params.push(afterId); where.push(`id > $${params.length}::uuid`); }
    params.push(limit);
    const limIdx = params.length;
    const r: QueryResult<{ id: string; title: string | null; body: string }> = await this.db.query(
      `SELECT id, title, body
       FROM workspace.knowledge_item
       WHERE ${where.join(' AND ')}
       ORDER BY id
       LIMIT $${limIdx}`,
      params
    );
    return r.rows;
  }

  // MULTILINGUAL Phase 3b — REVERSE backfill set: m3-ONLY rows (an embedding_m3 vector but NO legacy
  // vector). These are the cutover-window keyless writes; on a bge-m3→nomic rollback they'd be vector-
  // search-dead (the nomic leg reads embedding_local). Re-embedding them with nomic into embedding_local
  // makes the rollback genuinely lossless AND re-stamps embedding_dims=768 (clearing the dims=1024 that
  // would otherwise make migration 268 down() throw). Scoped to embedding IS NULL too so the additive
  // upsert (768 path clears `embedding`, already NULL) can't wipe a keyed workspace's OpenAI vector.
  async listRowsMissingLocal(
    limit: number,
    afterId?: string | null
  ): Promise<Array<{ id: string; title: string | null; body: string }>> {
    const params: unknown[] = [];
    const where = ['embedding_local IS NULL', 'embedding IS NULL', 'embedding_m3 IS NOT NULL', "status = 'active'"];
    if (afterId) { params.push(afterId); where.push(`id > $${params.length}::uuid`); }
    params.push(limit);
    const limIdx = params.length;
    const r: QueryResult<{ id: string; title: string | null; body: string }> = await this.db.query(
      `SELECT id, title, body
       FROM workspace.knowledge_item
       WHERE ${where.join(' AND ')}
       ORDER BY id
       LIMIT $${limIdx}`,
      params
    );
    return r.rows;
  }

  // ── RetrievalStore ────────────────────────────────────────────────────────
  // D-BUG-2: route by native dims and stamp provenance, exactly like insert(). Clears the
  // OTHER column so a row never holds vectors in two spaces (e.g. a re-embed that switches a row
  // from hosted-1536 to local-768). This is the write-back the ReembedKnowledgeUseCase drives.
  async upsertEmbedding(itemId: string, embedding: number[]): Promise<void> {
    const place = embeddingPlacement(embedding);
    if (!place) return; // unknown dims → leave the row FTS-only rather than store an unusable vector
    // Phase 3b: embedding_m3 is a PARALLEL space (mig 268). An m3 write is ADDITIVE — it must NOT
    // clear embedding/embedding_local (those keep the row searchable on the old space so a bge-m3→
    // nomic rollback is a flag flip with no data loss) and must NOT stomp embedding_model/_dims (which
    // describe the legacy PRIMARY vector). The backfill selects embedding_m3 IS NULL for idempotency.
    if (place.col === 'embedding_m3') {
      await this.db.query(
        `UPDATE workspace.knowledge_item SET embedding_m3 = $2::vector WHERE id = $1`,
        [itemId, vectorLit(embedding)]
      );
      return;
    }
    // Legacy 768/1536 are MUTUALLY EXCLUSIVE — clear the OTHER of the two so a row never holds both
    // (e.g. a re-embed switching hosted-1536 → local-768). embedding_m3 is left untouched.
    const other = place.col === 'embedding' ? 'embedding_local' : 'embedding';
    await this.db.query(
      `UPDATE workspace.knowledge_item
          SET ${place.col} = $2::vector, ${other} = NULL, embedding_model = $3, embedding_dims = $4
        WHERE id = $1`,
      [itemId, vectorLit(embedding), place.model, place.dims]
    );
  }

  async vectorSearch(embedding: number[], k: number, type?: KnowledgeType, opts?: SearchScopeOpts): Promise<KnowledgeHit[]> {
    // D-BUG-2: route by the QUERY vector's OWN dimensionality so cosine only ever compares within
    // one embedding space — 768 (Ollama) → embedding_local, 1536 (OpenAI) → embedding. A
    // cross-provider cosine is structurally impossible. Unknown dims → no comparable space → [].
    const dims = embedding.length;
    const col = colForDims(dims);
    if (!col) return [];
    const params: unknown[] = [vectorLit(embedding), k];
    const where = [`${col} IS NOT NULL`, "status = 'active'"];
    // exclude indistinguishable legacy 1536 rows from the hosted leg (re-embedded later).
    if (col === 'embedding') where.push("embedding_model <> 'legacy-unknown'");
    if (type) { params.push(type); where.push(`type = $${params.length}`); }
    appendScopeClause(where, params, opts);
    appendAudienceClause(where, params, opts?.viewerPrincipalId);
    // (a) memory-retrieval-2/db-vec-2 — pgvector's hnsw.ef_search defaults to 40, BELOW the
    // k (SUB_QUERY_K=50) the fusion leg over-fetches, so the HNSW index never even visits k
    // candidates → silent recall loss. Bind ef_search >= k (and >= a 100 recall floor, capped at
    // 1000) for THIS search only. SET LOCAL is transaction-scoped, so it auto-resets at COMMIT and
    // never leaks onto the pooled connection; the txn runs on the GUC-bound client when inside a
    // workspace context, so FORCEd RLS is preserved. efSearch is derived from the numeric k — no
    // injection surface — so inlining it as a literal (SET ... cannot be parameterized) is safe.
    const efSearch = Math.min(1000, Math.max(k, 100));
    const r = await this.db.transaction(async (client) => {
      await client.query(`SET LOCAL hnsw.ef_search = ${efSearch}`);
      return client.query<KnowledgeItemRow & { distance: number }>(
        `SELECT id, workspace_id, type, scope, agent_id, title, body, tags, status,
                created_by_principal_id, created_at, retired_at, skill_version, rules_hash, trust, provenance, author_agent_id, last_accessed_at, access_count, importance,
                (${col} <=> $1::vector) AS distance
         FROM workspace.knowledge_item
         WHERE ${where.join(' AND ')}
         ORDER BY ${col} <=> $1::vector
         LIMIT $2`,
        params
      );
    });
    // D-BUG-4: drop below-relevance "matches" so an irrelevant query returns nothing (abstention).
    // Post-fetch filter keeps the HNSW ORDER BY index path intact. floor=0 (1536) ⇒ no filtering.
    // Phase 3b: an explicit floorOverride (skillHint's rerank candidate pool) wins over SIM_FLOOR.
    const floor = opts?.floorOverride ?? (SIM_FLOOR[dims] ?? 0);
    return r.rows.map((row) => ({ item: mapItem(row), score: 1 - row.distance })).filter((h) => h.score >= floor);
  }

  // MULTILINGUAL Phase 3b — is the active embedding space (by query dim) actually populated with
  // type='skill' vectors? skillHint needs this to tell a true ABSTAIN ("nothing relevant") from an
  // unpopulated space ("skills not embedded in this space yet" — mid-cutover, a workspace seeded under
  // the old embedder, or rows the backfill skipped). Without it, an empty m3 column reads as an
  // authoritative "no skill fits" → ZERO skill influence, silently — the exact failure this initiative
  // kills. EXISTS short-circuits on the first row (sub-ms); unknown dim → false (no comparable space).
  async skillSpacePopulated(dims: number): Promise<boolean> {
    const col = colForDims(dims);
    if (!col) return false;
    const r = await this.db.query(
      `SELECT EXISTS(
         SELECT 1 FROM workspace.knowledge_item
          WHERE type = 'skill' AND status = 'active' AND ${col} IS NOT NULL
       ) AS populated`
    );
    return r.rows[0]?.populated === true;
  }

  async keywordSearch(query: string, k: number, type?: KnowledgeType, opts?: SearchScopeOpts): Promise<KnowledgeHit[]> {
    // (b) memory-retrieval-3 — OR-union the salient words then run them through websearch_to_tsquery
    // (the same FTS function the recipes repo uses) instead of plainto_tsquery, which ANDs every
    // lexeme and so returns nothing for a natural multi-word query unless all words co-occur.
    const tsq = orUnionTsQuery(query);
    const params: unknown[] = [tsq, k];
    const where = ["fts @@ websearch_to_tsquery('english', $1)", "status = 'active'"];
    if (type) { params.push(type); where.push(`type = $${params.length}`); }
    appendScopeClause(where, params, opts);
    appendAudienceClause(where, params, opts?.viewerPrincipalId);
    const r: QueryResult<KnowledgeItemRow & { rank: number }> = await this.db.query(
      `SELECT id, workspace_id, type, scope, agent_id, title, body, tags, status,
              created_by_principal_id, created_at, retired_at, skill_version, rules_hash, trust, provenance, author_agent_id, last_accessed_at, access_count, importance,
              ts_rank(fts, websearch_to_tsquery('english', $1)) AS rank
       FROM workspace.knowledge_item
       WHERE ${where.join(' AND ')}
       ORDER BY rank DESC
       LIMIT $2`,
      params
    );
    return r.rows.map((row) => ({ item: mapItem(row), score: row.rank }));
  }
}
