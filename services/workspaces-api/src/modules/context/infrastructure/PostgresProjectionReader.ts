// 🟡 INFRASTRUCTURE LAYER — F3/F4 Context Model: the projection reader.
//
// The ONLY SQL surface that reads the resolved graph (workspace.context_edge), the membership
// join (workspace.record_contexts) and knowledge (workspace.knowledge_item) FOR AWARENESS — the
// `no-raw-graph-access` gate forbids these reads anywhere else (project() is the single read
// path, DC8). Every statement carries the explicit workspace fence on top of FORCE-RLS; the
// per-scope clamps (sensitivity ceiling · §10.4-a owner-only · the topic walk) live one layer up
// in ProjectContext — this layer just serves the clamped primitives it asks for.

import { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type { Sensitivity } from '../domain/types';
import type { Temporal, ProjectedEntity, ProjectedKnowledge } from '../domain/projection';
import type { ProjectionReader, RawEdge } from '../application/ProjectionReader';

const WS = `current_setting('app.current_workspace', true)::uuid`;
const SENSITIVITY_ORDER: readonly Sensitivity[] = ['normal', 'financial', 'personal', 'sensitive'];

interface EdgeDbRow {
  id: string; subject_record: string; predicate: string; object_record: string | null;
  value: string | null; trust: string; status: string; confidence: string | number | null;
}
const EDGE_COLS = 'id, subject_record, predicate, object_record, value, trust, status, confidence';
const mapEdge = (r: EdgeDbRow): RawEdge => ({
  id: r.id, subject: r.subject_record, predicate: r.predicate, object: r.object_record,
  value: r.value, trust: r.trust, status: r.status, confidence: r.confidence == null ? null : Number(r.confidence),
});

export class PostgresProjectionReader implements ProjectionReader {
  constructor(private readonly db: Database, private readonly logger?: Logger) {}

  async resolveVisibleContexts(contextIds: string[], sensitivityCeiling: Sensitivity, excludeOwnerOnly: boolean, includeProposed = false): Promise<string[]> {
    if (contextIds.length === 0) return [];
    // The sensitivity tiers within the ceiling; §10.4-a drops personal/sensitive for a non-owner.
    let allowed = SENSITIVITY_ORDER.slice(0, SENSITIVITY_ORDER.indexOf(sensitivityCeiling) + 1) as Sensitivity[];
    if (excludeOwnerOnly) allowed = allowed.filter((s) => s !== 'personal' && s !== 'sensitive');
    if (allowed.length === 0) return [];
    // Agents see only 'active' (fail-closed); the owner curating a dossier also sees 'proposed'.
    const statuses = includeProposed ? ['active', 'proposed'] : ['active'];
    const r = await this.db.query<{ id: string }>(
      `SELECT id FROM workspace.context
        WHERE id = ANY($1::uuid[]) AND status = ANY($3::text[]) AND sensitivity_default = ANY($2::text[])
          AND workspace_id = ${WS}`,
      [contextIds, allowed, statuses],
    );
    return r.rows.map((x) => x.id);
  }

  async entitiesInContexts(contextIds: string[], limit = 500): Promise<ProjectedEntity[]> {
    if (contextIds.length === 0) return [];
    const r = await this.db.query<{ id: string; object_type: string; ctxs: string[] }>(
      `SELECT r.id, r.object_type, array_agg(DISTINCT rc.context_id) AS ctxs
         FROM workspace.record r
         JOIN workspace.record_contexts rc ON rc.record_id = r.id AND rc.workspace_id = ${WS}
        WHERE rc.context_id = ANY($1::uuid[]) AND r.workspace_id = ${WS}
        GROUP BY r.id, r.object_type
        ORDER BY r.id LIMIT $2`,
      [contextIds, Math.min(Math.max(limit, 1), 2000)],
    );
    return r.rows.map((x) => ({ recordId: x.id, objectType: x.object_type, contexts: x.ctxs ?? [] }));
  }

  async entitiesForRecords(recordIds: string[], within: string[]): Promise<ProjectedEntity[]> {
    if (recordIds.length === 0 || within.length === 0) return [];
    const r = await this.db.query<{ id: string; object_type: string; ctxs: string[] }>(
      `SELECT r.id, r.object_type, array_agg(DISTINCT rc.context_id) AS ctxs
         FROM workspace.record r
         JOIN workspace.record_contexts rc ON rc.record_id = r.id AND rc.context_id = ANY($2::uuid[]) AND rc.workspace_id = ${WS}
        WHERE r.id = ANY($1::uuid[]) AND r.workspace_id = ${WS}
        GROUP BY r.id, r.object_type`,
      [recordIds, within],
    );
    return r.rows.map((x) => ({ recordId: x.id, objectType: x.object_type, contexts: x.ctxs ?? [] }));
  }

  async edgesInContexts(contextIds: string[], temporal: Temporal, limit = 500): Promise<RawEdge[]> {
    if (contextIds.length === 0) return [];
    const temporalClause = temporal === 'current' ? 'AND e.valid_to IS NULL' : '';
    // BOTH endpoints must be in scope (or the object is an attribute edge) — an edge to an
    // out-of-context object would leak that record's existence (§10.3 metadata side-channel),
    // so the breadth read clamps it exactly as the topic walk does.
    const r = await this.db.query<EdgeDbRow>(
      `SELECT ${EDGE_COLS.split(', ').map((c) => 'e.' + c).join(', ')}
         FROM workspace.context_edge e
        WHERE e.workspace_id = ${WS} ${temporalClause}
          AND e.subject_record IN (
            SELECT record_id FROM workspace.record_contexts
             WHERE context_id = ANY($1::uuid[]) AND workspace_id = ${WS})
          AND (e.object_record IS NULL OR e.object_record IN (
            SELECT record_id FROM workspace.record_contexts
             WHERE context_id = ANY($1::uuid[]) AND workspace_id = ${WS}))
        ORDER BY e.observed_at DESC NULLS LAST, e.id DESC LIMIT $2`,
      [contextIds, Math.min(Math.max(limit, 1), 2000)],
    );
    return r.rows.map(mapEdge);
  }

  async edgesFrom(recordIds: string[], temporal: Temporal): Promise<RawEdge[]> {
    if (recordIds.length === 0) return [];
    const temporalClause = temporal === 'current' ? 'AND valid_to IS NULL' : '';
    const r = await this.db.query<EdgeDbRow>(
      `SELECT ${EDGE_COLS} FROM workspace.context_edge
        WHERE subject_record = ANY($1::uuid[]) AND workspace_id = ${WS} ${temporalClause}
        ORDER BY observed_at DESC NULLS LAST, id DESC`,
      [recordIds],
    );
    return r.rows.map(mapEdge);
  }

  async contextsOf(recordIds: string[], within: string[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    if (recordIds.length === 0 || within.length === 0) return out;
    const r = await this.db.query<{ record_id: string; ctxs: string[] }>(
      `SELECT record_id, array_agg(context_id) AS ctxs FROM workspace.record_contexts
        WHERE record_id = ANY($1::uuid[]) AND context_id = ANY($2::uuid[]) AND workspace_id = ${WS}
        GROUP BY record_id`,
      [recordIds, within],
    );
    for (const row of r.rows) out.set(row.record_id, row.ctxs ?? []);
    return out;
  }

  async knowledgeInContexts(contextIds: string[], limit = 500): Promise<ProjectedKnowledge[]> {
    // F4 — an item tagged with ANY visible context (overlap) OR an untagged (workspace-wide) item.
    // An item tagged {A} is NEVER returned for a {B}-only projection (no laundering).
    const r = await this.db.query<{ id: string; type: string; title: string | null; context_ids: string[] }>(
      `SELECT id, type, title, context_ids FROM workspace.knowledge_item
        WHERE workspace_id = ${WS} AND status = 'active'
          AND (context_ids = '[]'::jsonb OR context_ids ?| $1::text[])
        ORDER BY created_at DESC LIMIT $2`,
      [contextIds, Math.min(Math.max(limit, 1), 2000)],
    );
    return r.rows.map((x) => ({ id: x.id, type: x.type, title: x.title ?? '', contexts: (x.context_ids ?? []) as string[] }));
  }
}
