// 🟡 INFRASTRUCTURE LAYER — C0 Context Model: the repository.
//
// Every read/write runs under the request's `app.current_workspace` GUC (set by
// workspaceContext middleware, or db.runInWorkspace in jobs/tests), so FORCEd RLS is the
// isolation boundary. Writes derive `workspace_id` from the bound GUC (unspoofable, RLS-
// native); reads also pass an explicit `workspace_id = …` fence (defense-in-depth + the
// planner gets the tenant constant so the composite index is used).
//
// Merge/split run in a transaction so memberships re-propagate atomically — a half-merged
// graph is never observable. Membership writes use INSERT…SELECT to prove BOTH endpoints
// are in the current workspace (FK checks bypass RLS, so the fence is enforced in SQL —
// the same discipline as record_link in the records plane).

import { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type {
  ContextRepository, CreateContextInput, UpdateContextPatch,
} from '../domain/ContextRepository';
import type { ContextRow, ContextFilter, ContextKind } from '../domain/types';

interface ContextDbRow {
  id: string;
  owner_principal_id: string | null;
  kind: ContextKind;
  label: string;
  status: ContextRow['status'];
  sensitivity_default: ContextRow['sensitivityDefault'];
  confidence: string | number | null;
  workspace_ref: string | null;
  merged_into: string | null;
  discovery: Record<string, unknown> | null;
  valid_from: string;
  valid_to: string | null;
  created_at: string;
  updated_at: string;
}

const COLS =
  'id, owner_principal_id, kind, label, status, sensitivity_default, confidence, ' +
  'workspace_ref, merged_into, discovery, valid_from, valid_to, created_at, updated_at';

export class PostgresContextRepository implements ContextRepository {
  constructor(private readonly db: Database, private readonly logger: Logger) {}

  // ── Context node CRUD ──────────────────────────────────────────────────────────
  async createContext(input: CreateContextInput): Promise<ContextRow> {
    const r = await this.db.query<ContextDbRow>(
      `INSERT INTO workspace.context
         (workspace_id, owner_principal_id, kind, label, status, sensitivity_default, confidence, workspace_ref, discovery, created_by_principal_id)
       VALUES (current_setting('app.current_workspace', true)::uuid, $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
       RETURNING ${COLS}`,
      [
        input.ownerPrincipalId ?? null,
        input.kind,
        input.label,
        input.status ?? 'proposed',
        input.sensitivityDefault ?? 'normal',
        input.confidence ?? null,
        input.workspaceRef ?? null,
        JSON.stringify(input.discovery ?? {}),
        input.principalId ?? null,
      ],
    );
    return this.map(r.rows[0]);
  }

  async getContext(id: string): Promise<ContextRow | null> {
    const r = await this.db.query<ContextDbRow>(
      `SELECT ${COLS} FROM workspace.context
       WHERE id = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid LIMIT 1`,
      [id],
    );
    return r.rows[0] ? this.map(r.rows[0]) : null;
  }

  async findLiveByLabel(label: string): Promise<ContextRow | null> {
    const r = await this.db.query<ContextDbRow>(
      `SELECT ${COLS} FROM workspace.context
       WHERE lower(label) = lower($1) AND status <> 'archived'
         AND workspace_id = current_setting('app.current_workspace', true)::uuid
       ORDER BY created_at LIMIT 1`,
      [label],
    );
    return r.rows[0] ? this.map(r.rows[0]) : null;
  }

  async listContexts(filter: ContextFilter = {}): Promise<ContextRow[]> {
    const params: unknown[] = [];
    const where: string[] = [`workspace_id = current_setting('app.current_workspace', true)::uuid`];
    if (filter.status) { params.push(filter.status); where.push(`status = $${params.length}`); }
    else if (!filter.includeArchived) where.push(`status <> 'archived'`);
    if (filter.kind) { params.push(filter.kind); where.push(`kind = $${params.length}`); }
    const r = await this.db.query<ContextDbRow>(
      `SELECT ${COLS} FROM workspace.context WHERE ${where.join(' AND ')}
       ORDER BY status, created_at DESC, id DESC`,
      params,
    );
    return r.rows.map((row) => this.map(row));
  }

  async updateContext(id: string, patch: UpdateContextPatch): Promise<ContextRow | null> {
    // COALESCE keeps the existing value when a key is omitted (null bind = "don't change").
    // When status moves to a closing state, stamp valid_to in the same statement.
    const r = await this.db.query<ContextDbRow>(
      `UPDATE workspace.context
          SET label               = COALESCE($2, label),
              kind                = COALESCE($3, kind),
              status              = COALESCE($4, status),
              sensitivity_default = COALESCE($5, sensitivity_default),
              confidence          = CASE WHEN $6::boolean THEN $7::numeric ELSE confidence END,
              workspace_ref       = CASE WHEN $8::boolean THEN $9::uuid    ELSE workspace_ref END,
              discovery           = CASE WHEN $10::boolean THEN $11::jsonb ELSE discovery END,
              valid_to            = CASE WHEN $4 IN ('dormant','archived') THEN COALESCE(valid_to, now())
                                         WHEN $4 IN ('proposed','active')  THEN NULL
                                         ELSE valid_to END,
              updated_at          = now()
        WHERE id = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid
       RETURNING ${COLS}`,
      [
        id,
        patch.label ?? null,
        patch.kind ?? null,
        patch.status ?? null,
        patch.sensitivityDefault ?? null,
        patch.confidence !== undefined, patch.confidence ?? null,
        patch.workspaceRef !== undefined, patch.workspaceRef ?? null,
        patch.discovery !== undefined, patch.discovery ? JSON.stringify(patch.discovery) : null,
      ],
    );
    return r.rows[0] ? this.map(r.rows[0]) : null;
  }

  async closeContext(id: string, to: 'dormant' | 'archived'): Promise<ContextRow | null> {
    const r = await this.db.query<ContextDbRow>(
      `UPDATE workspace.context
          SET status = $2, valid_to = COALESCE(valid_to, now()), updated_at = now()
        WHERE id = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid
       RETURNING ${COLS}`,
      [id, to],
    );
    return r.rows[0] ? this.map(r.rows[0]) : null;
  }

  // ── Multi-membership (= contexts[] on records) ──────────────────────────────────
  async addMembership(recordId: string, contextId: string, principalId: string | null = null): Promise<{ created: boolean }> {
    const r = await this.db.query(
      `INSERT INTO workspace.record_contexts (workspace_id, record_id, context_id, created_by_principal_id)
       SELECT current_setting('app.current_workspace', true)::uuid, rec.id, ctx.id, $3
       FROM workspace.record rec, workspace.context ctx
       WHERE rec.id = $1 AND ctx.id = $2
         AND rec.workspace_id = current_setting('app.current_workspace', true)::uuid
         AND ctx.workspace_id = current_setting('app.current_workspace', true)::uuid
       ON CONFLICT (record_id, context_id) DO NOTHING
       RETURNING record_id`,
      [recordId, contextId, principalId],
    );
    if ((r.rowCount ?? 0) > 0) return { created: true };
    // 0 rows = the membership already exists (idempotent) OR an endpoint isn't ours — distinguish.
    const existing = await this.db.query(
      `SELECT 1 FROM workspace.record_contexts
       WHERE record_id = $1 AND context_id = $2
         AND workspace_id = current_setting('app.current_workspace', true)::uuid LIMIT 1`,
      [recordId, contextId],
    );
    if ((existing.rowCount ?? 0) > 0) return { created: false };
    throw new Error('record or context not found in this workspace — both membership endpoints must belong to the active workspace');
  }

  async removeMembership(recordId: string, contextId: string): Promise<boolean> {
    const r = await this.db.query(
      `DELETE FROM workspace.record_contexts
       WHERE record_id = $1 AND context_id = $2
         AND workspace_id = current_setting('app.current_workspace', true)::uuid`,
      [recordId, contextId],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async setRecordContexts(recordId: string, contextIds: string[], principalId: string | null = null): Promise<void> {
    const unique = [...new Set(contextIds)];
    await this.db.transaction(async (client) => {
      // Verify the record belongs to this workspace (one cheap, RLS-scoped check).
      const rec = await client.query(
        `SELECT 1 FROM workspace.record WHERE id = $1
           AND workspace_id = current_setting('app.current_workspace', true)::uuid LIMIT 1`,
        [recordId],
      );
      if ((rec.rowCount ?? 0) === 0) throw new Error('record not found in this workspace');
      // Drop memberships no longer wanted, then add the new set (INSERT…SELECT fences the contexts).
      if (unique.length === 0) {
        await client.query(
          `DELETE FROM workspace.record_contexts WHERE record_id = $1
             AND workspace_id = current_setting('app.current_workspace', true)::uuid`,
          [recordId],
        );
        return;
      }
      await client.query(
        `DELETE FROM workspace.record_contexts WHERE record_id = $1
           AND workspace_id = current_setting('app.current_workspace', true)::uuid
           AND context_id <> ALL($2::uuid[])`,
        [recordId, unique],
      );
      await client.query(
        `INSERT INTO workspace.record_contexts (workspace_id, record_id, context_id, created_by_principal_id)
         SELECT current_setting('app.current_workspace', true)::uuid, $1, ctx.id, $3
         FROM workspace.context ctx
         WHERE ctx.id = ANY($2::uuid[])
           AND ctx.workspace_id = current_setting('app.current_workspace', true)::uuid
         ON CONFLICT (record_id, context_id) DO NOTHING`,
        [recordId, unique, principalId],
      );
    });
  }

  async listContextsForRecord(recordId: string): Promise<ContextRow[]> {
    const r = await this.db.query<ContextDbRow>(
      `SELECT ${COLS.split(', ').map((c) => 'ctx.' + c).join(', ')}
       FROM workspace.record_contexts rc
       JOIN workspace.context ctx ON ctx.id = rc.context_id
       WHERE rc.record_id = $1
         AND rc.workspace_id = current_setting('app.current_workspace', true)::uuid
       ORDER BY ctx.status, ctx.created_at DESC`,
      [recordId],
    );
    return r.rows.map((row) => this.map(row));
  }

  async listRecordIdsInContext(contextId: string, opts: { limit?: number } = {}): Promise<string[]> {
    const limit = Math.min(Math.max(opts.limit ?? 500, 1), 2000);
    const r = await this.db.query<{ record_id: string }>(
      `SELECT record_id FROM workspace.record_contexts
       WHERE context_id = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid
       ORDER BY created_at DESC, record_id DESC LIMIT $2`,
      [contextId, limit],
    );
    return r.rows.map((row) => row.record_id);
  }

  async countMemberships(contextId: string): Promise<number> {
    const r = await this.db.query<{ n: string }>(
      `SELECT count(*)::int AS n FROM workspace.record_contexts
       WHERE context_id = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid`,
      [contextId],
    );
    return Number(r.rows[0]?.n ?? 0);
  }

  // ── Merge / split — re-propagate memberships atomically ──────────────────────────
  async mergeContexts(sourceId: string, targetId: string): Promise<{ movedMemberships: number; target: ContextRow } | null> {
    return this.db.transaction(async (client) => {
      const both = await client.query<ContextDbRow>(
        `SELECT ${COLS} FROM workspace.context
         WHERE id IN ($1, $2) AND workspace_id = current_setting('app.current_workspace', true)::uuid`,
        [sourceId, targetId],
      );
      const target = both.rows.find((r) => r.id === targetId);
      const source = both.rows.find((r) => r.id === sourceId);
      if (!target || !source) return null;

      // Move memberships source → target (dedup), then drop the source's rows.
      const moved = await client.query(
        `WITH ins AS (
           INSERT INTO workspace.record_contexts (workspace_id, record_id, context_id, created_by_principal_id)
           SELECT workspace_id, record_id, $2, created_by_principal_id
           FROM workspace.record_contexts
           WHERE context_id = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid
           ON CONFLICT (record_id, context_id) DO NOTHING
           RETURNING record_id
         )
         SELECT count(*)::int AS n FROM ins`,
        [sourceId, targetId],
      );
      await client.query(
        `DELETE FROM workspace.record_contexts
         WHERE context_id = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid`,
        [sourceId],
      );
      // Archive the source (bi-temporal close), pointing it at the survivor.
      const closed = await client.query<ContextDbRow>(
        `UPDATE workspace.context
            SET status = 'archived', merged_into = $2, valid_to = COALESCE(valid_to, now()), updated_at = now()
          WHERE id = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid
         RETURNING ${COLS}`,
        [sourceId, targetId],
      );
      const movedMemberships = Number((moved.rows[0] as { n?: number })?.n ?? 0);
      // Re-read the survivor (its rows didn't change, but return a fresh row for the caller).
      return closed.rows[0] ? { movedMemberships, target: this.map(target) } : null;
    });
  }

  async splitContext(
    sourceId: string,
    input: { label: string; kind?: ContextKind; sensitivityDefault?: ContextRow['sensitivityDefault']; recordIds: string[]; ownerPrincipalId?: string | null; principalId?: string | null },
  ): Promise<{ created: ContextRow; movedMemberships: number } | null> {
    const ids = [...new Set(input.recordIds)];
    return this.db.transaction(async (client) => {
      const src = await client.query<ContextDbRow>(
        `SELECT ${COLS} FROM workspace.context
         WHERE id = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid LIMIT 1`,
        [sourceId],
      );
      if (!src.rows[0]) return null;
      const source = src.rows[0];
      // Create the new context (active — the owner initiated the split).
      const createdRow = await client.query<ContextDbRow>(
        `INSERT INTO workspace.context
           (workspace_id, owner_principal_id, kind, label, status, sensitivity_default, created_by_principal_id)
         VALUES (current_setting('app.current_workspace', true)::uuid, $1, $2, $3, 'active', $4, $5)
         RETURNING ${COLS}`,
        [
          input.ownerPrincipalId ?? source.owner_principal_id,
          input.kind ?? source.kind,
          input.label,
          input.sensitivityDefault ?? source.sensitivity_default,
          input.principalId ?? null,
        ],
      );
      const created = this.map(createdRow.rows[0]);
      let movedMemberships = 0;
      if (ids.length > 0) {
        // Move the chosen records' membership source → new (only ones actually in source move).
        const moved = await client.query(
          `WITH del AS (
             DELETE FROM workspace.record_contexts
             WHERE context_id = $1 AND record_id = ANY($3::uuid[])
               AND workspace_id = current_setting('app.current_workspace', true)::uuid
             RETURNING record_id, workspace_id, created_by_principal_id
           ), ins AS (
             INSERT INTO workspace.record_contexts (workspace_id, record_id, context_id, created_by_principal_id)
             SELECT workspace_id, record_id, $2, created_by_principal_id FROM del
             ON CONFLICT (record_id, context_id) DO NOTHING
             RETURNING record_id
           )
           SELECT count(*)::int AS n FROM ins`,
          [sourceId, created.id, ids],
        );
        movedMemberships = Number((moved.rows[0] as { n?: number })?.n ?? 0);
      }
      return { created, movedMemberships };
    });
  }

  // ── F3 grant resolution (read-only; context/membership, NOT the facts graph) ──────
  async listActiveContextIdsOwnedBy(ownerPrincipalId: string): Promise<string[]> {
    const r = await this.db.query<{ id: string }>(
      `SELECT id FROM workspace.context
        WHERE owner_principal_id = $1 AND status = 'active'
          AND workspace_id = current_setting('app.current_workspace', true)::uuid`,
      [ownerPrincipalId],
    );
    return r.rows.map((x) => x.id);
  }

  // Owner-curation set — the contexts the owner can OPEN + shape: active AND proposed (the not-yet-
  // confirmed ones a sweep just discovered). Never used for agent awareness (that's active-only).
  async listCuratableContextIdsOwnedBy(ownerPrincipalId: string): Promise<string[]> {
    const r = await this.db.query<{ id: string }>(
      `SELECT id FROM workspace.context
        WHERE owner_principal_id = $1 AND status IN ('active', 'proposed')
          AND workspace_id = current_setting('app.current_workspace', true)::uuid`,
      [ownerPrincipalId],
    );
    return r.rows.map((x) => x.id);
  }

  async listActiveContextIdsForRecord(recordId: string): Promise<string[]> {
    const r = await this.db.query<{ context_id: string }>(
      `SELECT rc.context_id FROM workspace.record_contexts rc
         JOIN workspace.context c ON c.id = rc.context_id AND c.status = 'active'
        WHERE rc.record_id = $1 AND rc.workspace_id = current_setting('app.current_workspace', true)::uuid`,
      [recordId],
    );
    return r.rows.map((x) => x.context_id);
  }

  async resolveContextOwner(contextIds: string[]): Promise<string | null> {
    if (contextIds.length === 0) return null;
    const r = await this.db.query<{ owner_principal_id: string | null }>(
      `SELECT DISTINCT owner_principal_id FROM workspace.context
        WHERE id = ANY($1::uuid[]) AND workspace_id = current_setting('app.current_workspace', true)::uuid`,
      [contextIds],
    );
    return r.rows.length === 1 ? r.rows[0].owner_principal_id : null;
  }

  // ── Genesis reset (destructive) ─────────────────────────────────────────────────
  // Wipe this workspace's genesis-derived graph + the rebuildable caches so the onboarding sweep
  // re-runs from scratch. Children → parents (record/context FKs CASCADE, so the order is for exact
  // counts, not correctness). Every statement is fenced by BOTH the request RLS GUC and an explicit
  // workspace_id predicate — the app role cannot bypass FORCE-RLS, so it can only ever delete the
  // active workspace's rows. One atomic transaction: any FK conflict rolls the whole thing back.
  async resetGenesis(): Promise<{ table: string; deleted: number }[]> {
    const WS = `current_setting('app.current_workspace', true)::uuid`;
    const TARGETS: { table: string; where: string }[] = [
      { table: 'workspace.context_edge',           where: `workspace_id = ${WS}` },
      { table: 'workspace.record_contexts',        where: `workspace_id = ${WS}` },
      { table: 'workspace.context',                where: `workspace_id = ${WS}` },
      { table: 'workspace.record',                 where: `workspace_id = ${WS} AND object_type IN ('person','organization')` },
      { table: 'workspace.context_sweep_run',      where: `workspace_id = ${WS}` },
      { table: 'workspace.context_comprehension',  where: `workspace_id = ${WS}` },
      { table: 'workspace.context_distilled_body', where: `workspace_id = ${WS}` },
      { table: 'workspace.context_needs_snapshot', where: `workspace_id = ${WS}` },
      { table: 'workspace.context_domain_type',    where: `workspace_id = ${WS}` },
    ];
    return this.db.transaction(async (client) => {
      const out: { table: string; deleted: number }[] = [];
      for (const t of TARGETS) {
        const r = await client.query(`DELETE FROM ${t.table} WHERE ${t.where}`);
        out.push({ table: t.table.replace('workspace.', ''), deleted: r.rowCount ?? 0 });
      }
      this.logger?.info?.('context.genesis_reset.done', { tables: out });
      return out;
    });
  }

  // ── Owner relation-role override (mig 244) ──────────────────────────────────────
  // One row per (workspace, email): the owner's corrected "what they are to you". Upsert = idempotent set.
  async listRelationOverrides(): Promise<{ email: string; relationRole: string }[]> {
    const r = await this.db.query<{ email: string; relation_role: string }>(
      `SELECT email, relation_role FROM workspace.context_relation_override
        WHERE workspace_id = current_setting('app.current_workspace', true)::uuid`,
    );
    return r.rows.map((x) => ({ email: x.email, relationRole: x.relation_role }));
  }

  async setRelationOverride(email: string, relationRole: string, principalId: string | null = null): Promise<void> {
    await this.db.query(
      `INSERT INTO workspace.context_relation_override (workspace_id, email, relation_role, created_by_principal_id)
       VALUES (current_setting('app.current_workspace', true)::uuid, lower($1), $2, $3)
       ON CONFLICT (workspace_id, email) DO UPDATE SET relation_role = EXCLUDED.relation_role, updated_at = now()`,
      [email, relationRole, principalId],
    );
  }

  private map(r: ContextDbRow): ContextRow {
    return {
      id: r.id,
      ownerPrincipalId: r.owner_principal_id,
      kind: r.kind,
      label: r.label,
      status: r.status,
      sensitivityDefault: r.sensitivity_default,
      confidence: r.confidence === null ? null : Number(r.confidence),
      workspaceRef: r.workspace_ref,
      mergedInto: r.merged_into,
      discovery: r.discovery ?? {},
      validFrom: r.valid_from,
      validTo: r.valid_to,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }
}
