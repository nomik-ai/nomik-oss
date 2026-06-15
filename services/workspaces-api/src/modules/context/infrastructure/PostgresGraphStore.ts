// 🟡 INFRASTRUCTURE LAYER — F2 Context Model: the bi-temporal graph edge store.
//
// Persists the resolved graph's EDGES (workspace.context_edge) — entities are records, edges link
// them. Bi-temporal: a single-valued predicate's new observation CLOSES the prior current edge
// (valid_to = now), never deletes it (§6). Every edge carries the F1 provenance envelope + the
// trust tier + a proposed/confirmed status. All reads/writes ride the request's FORCE-RLS GUC.

import { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type { ProvenanceEnvelope, FactStatus, Sphere, InboundTrust } from '../domain/Graph';

export interface AddEdgeInput {
  subjectRecord: string;
  predicate: string;
  objectRecord?: string | null;
  value?: string | null;
  bucket?: Record<string, number> | null;
  observedAt?: number | null;   // ms since epoch
  validFrom?: number | null;
  provenance: ProvenanceEnvelope;
  confidence?: number;
  status: FactStatus;
  /** Single-valued predicate (current-home/employer/spouse…) → supersede the prior current edge. */
  single?: boolean;
  principalId?: string | null;
}

export interface ContextEdgeRow {
  id: string;
  subjectRecord: string;
  predicate: string;
  objectRecord: string | null;
  value: string | null;
  bucket: Record<string, number> | null;
  observedAt: string | null;
  validFrom: string | null;
  validTo: string | null;
  sphere: Sphere;
  trust: InboundTrust;
  messageId: string | null;
  confidence: number | null;
  status: FactStatus;
}

interface EdgeDbRow {
  id: string; subject_record: string; predicate: string; object_record: string | null; value: string | null;
  bucket: Record<string, number> | null; observed_at: string | null; valid_from: string | null; valid_to: string | null;
  sphere: Sphere; trust: InboundTrust; message_id: string | null; confidence: string | number | null; status: FactStatus;
}

const COLS = 'id, subject_record, predicate, object_record, value, bucket, observed_at, valid_from, valid_to, sphere, trust, message_id, confidence, status';
const tsOrNull = (ms: number | null | undefined): string | null => (ms == null ? null : new Date(ms).toISOString());

export class PostgresGraphStore {
  constructor(private readonly db: Database, private readonly logger: Logger) {}

  /** Persist a bi-temporal edge. Single-valued predicates supersede the prior current edge first;
   *  a re-observed multi-valued fact freshens (confidence/observed) instead of duplicating. Returns
   *  the edge id + how many prior edges were superseded. INSERT…SELECT proves both endpoints are in
   *  this workspace (FK checks bypass RLS, so the fence is enforced in SQL — like record_link). */
  async addEdge(input: AddEdgeInput): Promise<{ id: string; superseded: number; created: boolean }> {
    const WS = `current_setting('app.current_workspace', true)::uuid`;
    return this.db.transaction(async (client) => {
      // (1) Re-observed IDENTICAL current fact (same subject·predicate·object·VALUE) → freshen, never
      //     duplicate. Matching the VALUE is what lets a multi-valued attribute (thread_summary, open_amount,
      //     deadline, commitment) ACCUMULATE distinct facts across threads instead of freezing on the first;
      //     a DIFFERENT value falls through (multi-valued → a new edge; single-valued → supersede in (2)).
      const ex = await client.query<{ id: string }>(
        `SELECT id FROM workspace.context_edge
          WHERE subject_record = $1 AND predicate = $2 AND object_record IS NOT DISTINCT FROM $3
            AND value IS NOT DISTINCT FROM $4 AND valid_to IS NULL AND workspace_id = ${WS} LIMIT 1`,
        [input.subjectRecord, input.predicate, input.objectRecord ?? null, input.value ?? null],
      );
      if (ex.rows[0]) {
        await client.query(
          `UPDATE workspace.context_edge
              SET confidence = GREATEST(COALESCE(confidence, 0), $2), observed_at = GREATEST(observed_at, $3), updated_at = now()
            WHERE id = $1 AND workspace_id = ${WS}`,
          [ex.rows[0].id, input.confidence ?? 0.7, tsOrNull(input.observedAt)],
        );
        return { id: ex.rows[0].id, superseded: 0, created: false };
      }

      // (2) Single-valued, DIFFERENT object: a newer observation supersedes EVERY current edge of
      //     this predicate (one current home/employer); an OLDER (out-of-order) observation is
      //     historical → inserted already-closed. Never two current edges for a single-valued fact.
      let superseded = 0;
      let validTo: string | null = null;
      if (input.single) {
        const cur = await client.query<{ newest_ms: string | null }>(
          `SELECT (EXTRACT(EPOCH FROM max(observed_at)) * 1000)::bigint AS newest_ms
             FROM workspace.context_edge
            WHERE subject_record = $1 AND predicate = $2 AND valid_to IS NULL AND workspace_id = ${WS}`,
          [input.subjectRecord, input.predicate],
        );
        const newestMs = cur.rows[0]?.newest_ms ? Number(cur.rows[0].newest_ms) : 0;
        if ((input.observedAt ?? 0) >= newestMs) {
          const up = await client.query(
            `UPDATE workspace.context_edge SET valid_to = now(), updated_at = now()
              WHERE subject_record = $1 AND predicate = $2 AND valid_to IS NULL AND workspace_id = ${WS}`,
            [input.subjectRecord, input.predicate],
          );
          superseded = up.rowCount ?? 0;
        } else {
          validTo = tsOrNull(newestMs); // this fact's window already closed when the newer one was observed
        }
      }

      // Endpoint fence — the object (when given) MUST belong to this workspace (FK checks bypass RLS,
      // so the tenant boundary is enforced here, not assumed — same discipline as record_link).
      if (input.objectRecord) {
        const o = await client.query(
          `SELECT 1 FROM workspace.record WHERE id = $1 AND workspace_id = ${WS} LIMIT 1`,
          [input.objectRecord],
        );
        if ((o.rowCount ?? 0) === 0) throw new Error('object record not found in this workspace — a graph edge must connect records in the active workspace');
      }

      const ins = await client.query<{ id: string }>(
        `INSERT INTO workspace.context_edge
           (workspace_id, subject_record, predicate, object_record, value, bucket, observed_at, valid_from, valid_to,
            sphere, trust, message_id, snippet, snippet_hash, confidence, status, created_by_principal_id)
         SELECT ${WS}, s.id, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16
         FROM workspace.record s
         WHERE s.id = $1 AND s.workspace_id = ${WS}
         RETURNING id`,
        [
          input.subjectRecord, input.predicate, input.objectRecord ?? null, input.value ?? null,
          JSON.stringify(input.bucket ?? null), tsOrNull(input.observedAt), tsOrNull(input.validFrom ?? input.observedAt), validTo,
          input.provenance.sphere, input.provenance.trust, input.provenance.messageId ?? null,
          input.provenance.snippet ?? null, input.provenance.snippetHash ?? null,
          input.confidence ?? 0.7, input.status, input.principalId ?? null,
        ],
      );
      if (!ins.rows[0]) throw new Error('subject record not found in this workspace — a graph edge must connect records in the active workspace');
      return { id: ins.rows[0].id, superseded, created: true };
    });
  }

  /** Current (valid_to IS NULL) edges out of a subject record, newest-first. */
  async currentEdges(subjectRecord: string, predicate?: string): Promise<ContextEdgeRow[]> {
    const params: unknown[] = [subjectRecord];
    let predClause = '';
    if (predicate) { params.push(predicate); predClause = ` AND predicate = $${params.length}`; }
    const r = await this.db.query<EdgeDbRow>(
      `SELECT ${COLS} FROM workspace.context_edge
        WHERE subject_record = $1 AND valid_to IS NULL${predClause}
          AND workspace_id = current_setting('app.current_workspace', true)::uuid
        ORDER BY observed_at DESC NULLS LAST, id DESC`,
      params,
    );
    return r.rows.map((row) => this.map(row));
  }

  /** All edges (incl. superseded) touching a record — the history read. */
  async edgesForRecord(recordId: string): Promise<ContextEdgeRow[]> {
    const r = await this.db.query<EdgeDbRow>(
      `SELECT ${COLS} FROM workspace.context_edge
        WHERE (subject_record = $1 OR object_record = $1)
          AND workspace_id = current_setting('app.current_workspace', true)::uuid
        ORDER BY observed_at DESC NULLS LAST, id DESC`,
      [recordId],
    );
    return r.rows.map((row) => this.map(row));
  }

  /** The proposed facts awaiting the owner's judgment (Step 9 "confirm, correct"). Newest first, capped. */
  async listByStatus(status: FactStatus, limit = 200): Promise<ContextEdgeRow[]> {
    const r = await this.db.query<EdgeDbRow>(
      `SELECT ${COLS} FROM workspace.context_edge
        WHERE status = $1 AND valid_to IS NULL
          AND workspace_id = current_setting('app.current_workspace', true)::uuid
        ORDER BY observed_at DESC NULLS LAST, id DESC LIMIT $2`,
      [status, limit],
    );
    return r.rows.map((row) => this.map(row));
  }

  /** The RD2 confirm gate: an owner blesses (proposed → confirmed) or rejects (→ dismissed) a fact. Only a
   *  PROPOSED fact transitions — a confirmed/dismissed one is immutable here; RLS fences it to the workspace. */
  async setEdgeStatus(edgeId: string, status: 'confirmed' | 'dismissed'): Promise<{ updated: boolean }> {
    const r = await this.db.query<{ id: string }>(
      `UPDATE workspace.context_edge SET status = $2, updated_at = now()
        WHERE id = $1 AND status = 'proposed'
          AND workspace_id = current_setting('app.current_workspace', true)::uuid
        RETURNING id`,
      [edgeId, status],
    );
    return { updated: r.rows.length > 0 };
  }

  async countByStatus(): Promise<Record<FactStatus, number>> {
    const r = await this.db.query<{ status: FactStatus; n: string }>(
      `SELECT status, count(*)::int AS n FROM workspace.context_edge
        WHERE workspace_id = current_setting('app.current_workspace', true)::uuid GROUP BY status`,
    );
    const out: Record<FactStatus, number> = { proposed: 0, confirmed: 0, dismissed: 0 };
    for (const row of r.rows) out[row.status] = Number(row.n);
    return out;
  }

  private map(r: EdgeDbRow): ContextEdgeRow {
    return {
      id: r.id, subjectRecord: r.subject_record, predicate: r.predicate, objectRecord: r.object_record,
      value: r.value, bucket: r.bucket, observedAt: r.observed_at, validFrom: r.valid_from, validTo: r.valid_to,
      sphere: r.sphere, trust: r.trust, messageId: r.message_id,
      confidence: r.confidence == null ? null : Number(r.confidence), status: r.status,
    };
  }
}
