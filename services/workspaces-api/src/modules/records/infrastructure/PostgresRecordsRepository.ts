// 🟡 INFRASTRUCTURE LAYER — B1 Records Plane: the repository.
//
// All reads/writes run under the request's `app.current_workspace` GUC (set by
// workspaceContext middleware, or db.runInWorkspace in jobs/tests), so FORCEd RLS is
// the isolation boundary. Writes derive `workspace_id` from the bound GUC
// (`current_setting('app.current_workspace', true)::uuid`) — unspoofable, RLS-native.
// Reads also pass an explicit `workspace_id = …` fence (defense-in-depth, §6.2) that
// also hands the planner the tenant constant so the composite index is used.
//
// Injection discipline (§7.1): VALUES are always bound params; the only identifiers that
// reach SQL text are promoted-column names, and those pass a strict regex (FIELD_RE,
// identical to the DB-side promote guard) AND the registered-field allowlist (§7.2) — so
// `f_${field}` is provably a bare lowercase identifier. Filter/sort fields must be both
// REGISTERED on the object_type and PROMOTED (have a generated column).
//
// Promoted fields are PER-TYPE PARTIAL EXPRESSION INDEXES on the JSONB path (migration 250):
// `CREATE INDEX … ON record (((fields->>'amount')::numeric)) WHERE object_type='deal'`. No physical
// column, no global namespace, no cross-type type-conflict — each object_type indexes its own hot
// fields independently (RECORDS-NOTION-GRADE-SPEC §2). The query layer emits the IDENTICAL expression
// `promotedExpr()` builds, so the planner matches query→index. The (object_type, field)→pg_type registry
// lives in `workspace.promoted_field`, cached (TTL) with a force-refresh on a miss so a just-promoted
// field is picked up immediately.

import { Database, type QueryResult } from '@nomik/platform';
import type { Logger } from 'winston';
import {
  fieldsToJsonSchema, pickTitleFieldKey, overlayCanonicalSystemFields, FIELD_KEY_RE, type FieldDef,
} from '../domain/fieldSchema';
import { EVENT_KINDS, VIEW_KINDS } from '../domain/types';
import type {
  ObjectTypeRow, ObjectTypeSummary, RecordRow, RecordQuery, RecordPage, RecordListItem, PromotablePgType,
  LinkDirection, RecordLinkRow, EventKind, EventPage, RecordEventRow, RecordViewRow, ViewKind, RecordFilter, ActivityPage, AuditIntent,
} from '../domain/types';

// The governance-audit INSERT committed INSIDE a record write txn (F4) — mirrors PostgresAuditLogRepository.insert,
// kept here so it joins the record txn under the same workspace GUC + RLS. (See createRecord/updateRecord.)
const AUDIT_INSERT_SQL =
  `INSERT INTO workspace.workspace_audit_log (workspace_id, principal_id, primitive, ctx, outcome)
   VALUES (current_setting('app.current_workspace', true)::uuid, $1, $2, $3::jsonb, 'ok')`;
import type { RecordsRepository } from '../domain/RecordsRepository';
import { RecordVersionConflictError } from '../domain/types';
import { evaluateFormula } from '../domain/formula';

// The identifier-safety contract (single source: domain/fieldSchema.ts, matching
// workspace.promote_record_field's guard in migration 197).
const FIELD_RE = FIELD_KEY_RE;

// Filter operator → SQL comparison operator (eq/neq/gt/gte/lt/lte). contains/empty/notempty handled apart.
const COMPARISON_OPS: Readonly<Record<string, string | undefined>> = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };
// §3.3 rollup aggregate functions — allowlisted before interpolation into SQL (injection-safe).
const ROLLUP_FNS: ReadonlySet<string> = new Set(['count', 'sum', 'avg', 'min', 'max']);
// Escape LIKE/ILIKE wildcards so a literal filter/search value isn't treated as a pattern (default '\' escape).
const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

interface ObjectTypeDbRow { id: string; key: string; label: string; field_schema: Record<string, unknown>; fields: unknown[]; relations: unknown[]; system: boolean; managed: boolean; created_at: string; }
interface RecordDbRow { id: string; object_type: string; fields: Record<string, unknown>; status: string | null; owner_principal_id: string | null; created_at: string; updated_at: string; }

export class PostgresRecordsRepository implements RecordsRepository {
  // Promoted columns are global (one shared `record` table), so the cache is process-wide.
  // TTL bounds cross-process staleness; a miss force-refreshes so a just-promoted field is
  // never falsely rejected.
  private static promotedCache: { at: number; map: Map<string, Map<string, string>> } | null = null;
  private static readonly PROMOTED_TTL_MS = 30_000;

  constructor(private readonly db: Database, private readonly logger: Logger) {}

  // ── object_type registry ────────────────────────────────────────────────────
  async defineObjectType(input: {
    key: string; label: string; fields: readonly FieldDef[]; system?: boolean; managed?: boolean; principalId?: string | null;
  }): Promise<ObjectTypeRow> {
    if (!FIELD_RE.test(input.key)) throw new Error(`invalid object_type key "${input.key}"`);

    // Per-type expression-index promotion (§2) means a field name is no longer GLOBALLY typed — `amount`
    // can be numeric on `deal` and text on another type, each with its own partial index. So there is no
    // cross-type compatibility to reconcile here any more (the old global-column conflict check is gone).
    // `managed` is a ONE-WAY latch (OR on conflict): once a module claims a type, no redefine can unclaim it.
    const schema = fieldsToJsonSchema(input.fields);
    const r: QueryResult<ObjectTypeDbRow> = await this.db.query(
      `INSERT INTO workspace.object_type (workspace_id, key, label, field_schema, fields, system, managed, created_by_principal_id)
       VALUES (current_setting('app.current_workspace', true)::uuid, $1, $2, $3::jsonb, $4::jsonb, $5, $6, $7)
       ON CONFLICT (workspace_id, key) DO UPDATE
         SET label = EXCLUDED.label, field_schema = EXCLUDED.field_schema, fields = EXCLUDED.fields,
             managed = workspace.object_type.managed OR EXCLUDED.managed, updated_at = now()
       RETURNING id, key, label, field_schema, fields, relations, system, managed, created_at`,
      [input.key, input.label, JSON.stringify(schema), JSON.stringify(input.fields), input.system ?? false, input.managed ?? false, input.principalId ?? null],
    );
    return this.mapObjectType(r.rows[0]);
  }

  async getObjectType(key: string): Promise<ObjectTypeRow | null> {
    const r: QueryResult<ObjectTypeDbRow> = await this.db.query(
      `SELECT id, key, label, field_schema, fields, relations, system, managed, created_at
       FROM workspace.object_type
       WHERE key = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid
       LIMIT 1`,
      [key],
    );
    if (!r.rows[0]) return null;
    const row = this.mapObjectType(r.rows[0]);
    // Pin the code-canonical labels + promotion flags onto a SYSTEM type's fields so the FE's columns can
    // never drift from fieldSchema.ts (kills the records-display bug class at the source; §domain).
    return { ...row, fields: overlayCanonicalSystemFields(row.key, row.system, row.fields) };
  }

  /** Every object_type in the active workspace + its record count. FORCE-RLS scopes both tables to the
   *  bound workspace; the explicit `workspace_id =` predicates also hand the planner the tenant constant.
   *  The count subquery is grouped (one pass over the workspace's records, riding the workspace_id index)
   *  so it stays cheap for a picker. System types sort first, then by label. */
  async listObjectTypes(): Promise<ObjectTypeSummary[]> {
    const r = await this.db.query<{ key: string; label: string; system: boolean; managed: boolean; count: string }>(
      `SELECT ot.key, ot.label, ot.system, ot.managed, COALESCE(rc.n, 0) AS count
       FROM workspace.object_type ot
       LEFT JOIN (
         SELECT object_type, count(*) AS n
         FROM workspace.record
         WHERE workspace_id = current_setting('app.current_workspace', true)::uuid
         GROUP BY object_type
       ) rc ON rc.object_type = ot.key
       WHERE ot.workspace_id = current_setting('app.current_workspace', true)::uuid
       ORDER BY ot.system ASC, lower(ot.label) ASC`,
    );
    return r.rows.map((row) => ({ key: row.key, label: row.label, system: row.system, managed: row.managed ?? false, count: Number(row.count) }));
  }

  // ── records CRUD ─────────────────────────────────────────────────────────────
  async createRecord(input: {
    objectType: string; fields: Record<string, unknown>; status?: string | null;
    ownerPrincipalId?: string | null; principalId?: string | null; audit?: AuditIntent;
  }): Promise<RecordRow> {
    // The record, its 'created' timeline event, and (for a reviewed agent write) its governance-audit row
    // all commit atomically (§2.4 + F4): the audit row exists iff the write did — no fire-and-forget gap.
    return this.db.transaction(async (client) => {
      const r = await client.query<RecordDbRow>(
        `INSERT INTO workspace.record (workspace_id, object_type, fields, status, owner_principal_id, created_by_principal_id)
         VALUES (current_setting('app.current_workspace', true)::uuid, $1, $2::jsonb, $3, $4, $5)
         RETURNING id, object_type, fields, status, owner_principal_id, created_at, updated_at`,
        [input.objectType, JSON.stringify(input.fields), input.status ?? null, input.ownerPrincipalId ?? null, input.principalId ?? null],
      );
      const row = r.rows[0];
      await client.query(
        `INSERT INTO workspace.record_event (workspace_id, record_id, kind, actor_principal_id, payload)
         VALUES (current_setting('app.current_workspace', true)::uuid, $1, 'created', $2, '{}')`,
        [row.id, input.principalId ?? null],
      );
      if (input.audit) {
        await client.query(AUDIT_INSERT_SQL, [input.audit.principalId, input.audit.primitive, JSON.stringify({ ...input.audit.ctx, recordId: row.id })]);
      }
      return this.mapRecord(row);
    });
  }

  async getRecord(id: string, opts?: { withComputed?: boolean }): Promise<RecordRow | null> {
    // Detail path — selecting full `fields` (de-TOAST) is fine for a single record.
    const r: QueryResult<RecordDbRow> = await this.db.query(
      `SELECT id, object_type, fields, status, owner_principal_id, created_at, updated_at
       FROM workspace.record
       WHERE id = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid
       LIMIT 1`,
      [id],
    );
    if (!r.rows[0]) return null;
    const rec = this.mapRecord(r.rows[0]);
    // §3.2-3.3 — resolve relation linked-records + rollup aggregates on read (detail view). Cheap no-op for
    // a type with no relation/rollup fields (one object_type fetch + an early return).
    if (opts?.withComputed) {
      const ot = await this.getObjectType(rec.objectType);
      if (ot) rec.computed = await this.computeFields(rec, ot);
    }
    return rec;
  }

  // ── computed fields (§3.2-3.3) — relation linked-records + rollups, derived on read from record_link ──
  /** Compute the relation + rollup field values for one record. Relation → its linked records (id +
   *  objectType + a best-effort title); rollup → an aggregate of a numeric field over the `via` relation's
   *  linked records. undefined when the type declares no relation/rollup fields. */
  private async computeFields(record: RecordRow, ot: ObjectTypeRow): Promise<Record<string, unknown> | undefined> {
    const rel = ot.fields.filter((f) => f.type === 'relation' && f.relation);
    const roll = ot.fields.filter((f) => f.type === 'rollup' && f.rollup);
    const form = ot.fields.filter((f) => f.type === 'formula' && f.formula);
    if (rel.length === 0 && roll.length === 0 && form.length === 0) return undefined;
    const computed: Record<string, unknown> = {};
    for (const f of rel) computed[f.key] = await this.linkedRecords(record.id, f.relation!);
    for (const f of roll) {
      const via = ot.fields.find((x) => x.key === f.rollup!.via && x.type === 'relation');
      computed[f.key] = via?.relation ? await this.rollupValue(record.id, via.relation, f.rollup!) : null;
    }
    // Formulas evaluate LAST, against the stored fields + the computed relation/rollup values (so a formula
    // can reference a rollup). Sandboxed JSONata; a bad expression renders null, never throws (§3.4).
    if (form.length > 0) {
      const scope = { ...(record.fields ?? {}), ...computed };
      for (const f of form) computed[f.key] = await evaluateFormula(f.formula!.expr, scope);
    }
    return computed;
  }

  /** The records linked to `recordId` via a relation (kind + direction + targetType), each with a best-effort
   *  title (name/title/label). One query; capped; RLS-fenced. */
  private async linkedRecords(recordId: string, rel: { kind: string; targetType: string; direction?: 'out' | 'in' }): Promise<{ id: string; objectType: string; title: string | null }[]> {
    if (!FIELD_RE.test(rel.kind) || !FIELD_RE.test(rel.targetType)) throw new Error(`invalid relation "${rel.kind}"`);
    const endpoint = rel.direction === 'in' ? 'l.to_record = $1' : 'l.from_record = $1';
    const other = rel.direction === 'in' ? 'l.from_record' : 'l.to_record';
    const r = await this.db.query<{ id: string; object_type: string; title: string | null }>(
      `SELECT r.id, r.object_type,
              COALESCE(r.fields->>'name', r.fields->>'title', r.fields->>'label') AS title
       FROM workspace.record_link l
       JOIN workspace.record r ON r.id = ${other}
       WHERE ${endpoint} AND l.relation_kind = $2 AND r.object_type = $3
         AND l.workspace_id = current_setting('app.current_workspace', true)::uuid
       ORDER BY l.created_at DESC, l.id DESC
       LIMIT 200`,
      [recordId, rel.kind, rel.targetType],
    );
    return r.rows.map((x) => ({ id: x.id, objectType: x.object_type, title: x.title }));
  }

  /** Aggregate a numeric field over a `via` relation's linked records (count/sum/avg/min/max), or the first
   *  value when `fn` is omitted (lookup). fn + field are allowlisted/identifier-guarded → injection-safe. */
  private async rollupValue(recordId: string, viaRel: { kind: string; direction?: 'out' | 'in' }, rollup: { field: string; fn?: 'count' | 'sum' | 'avg' | 'min' | 'max'; where?: { field: string; op: string; value: unknown } }): Promise<unknown> {
    if (!FIELD_RE.test(rollup.field)) throw new Error(`invalid rollup field "${rollup.field}"`);
    if (rollup.fn && !ROLLUP_FNS.has(rollup.fn)) throw new Error(`invalid rollup fn "${rollup.fn}"`);
    const endpoint = viaRel.direction === 'in' ? 'l.to_record = $1' : 'l.from_record = $1';
    const other = viaRel.direction === 'in' ? 'l.from_record' : 'l.to_record';
    const agg = rollup.fn === 'count' ? 'count(*)'
      : rollup.fn ? `${rollup.fn}(workspace.jsonb_to_numeric(r.fields->>'${rollup.field}'))` // fault-tolerant: a non-numeric value in one linked record aggregates as NULL, never 22P02-aborts the read
        : `(array_agg(r.fields->>'${rollup.field}' ORDER BY l.created_at))[1]`;
    const params: unknown[] = [recordId, viaRel.kind];
    const whereSql = this.buildRollupWhere(rollup.where, params);
    const r = await this.db.query<{ v: unknown }>(
      `SELECT ${agg} AS v
       FROM workspace.record_link l
       JOIN workspace.record r ON r.id = ${other}
       WHERE ${endpoint} AND l.relation_kind = $2
         AND l.workspace_id = current_setting('app.current_workspace', true)::uuid${whereSql}`,
      params,
    );
    const v = r.rows[0]?.v;
    if (v == null) return null;
    return rollup.fn ? Number(v) : v; // numeric aggregates → JS number (clean display + lets formulas compute over them)
  }

  /** §3.3-filter — build the optional `where` SQL for a rollup, appending bound values to `params`. The
   *  where.field is identifier-guarded; values are always bound. eq/neq/in/not_in compare the JSONB text;
   *  gt/gte/lt/lte cast to numeric. Shared by the single-record + batched (list) rollup paths. */
  private buildRollupWhere(where: { field: string; op: string; value: unknown } | undefined, params: unknown[]): string {
    if (!where) return '';
    if (!FIELD_RE.test(where.field)) throw new Error(`invalid rollup where field "${where.field}"`);
    const col = `r.fields->>'${where.field}'`;
    const op = where.op;
    if (op === 'eq' || op === 'neq') {
      params.push(String(where.value));
      return ` AND ${col} ${op === 'eq' ? '=' : 'IS DISTINCT FROM'} $${params.length}`;
    }
    if (op === 'in' || op === 'not_in') {
      const arr = (Array.isArray(where.value) ? where.value : [where.value]).map((v) => String(v));
      params.push(arr);
      // not_in is NULL-safe: a record whose where-field is absent counts as "not in" the set.
      return op === 'in'
        ? ` AND ${col} = ANY($${params.length}::text[])`
        : ` AND (${col} IS NULL OR ${col} <> ALL($${params.length}::text[]))`;
    }
    if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
      params.push(Number(where.value));
      return ` AND (${col})::numeric ${({ gt: '>', gte: '>=', lt: '<', lte: '<=' } as const)[op]} $${params.length}`;
    }
    throw new Error(`invalid rollup where op "${op}"`);
  }

  // ── §3.2-3.4 BATCHED page compute — relation/rollup/formula for a whole LIST page in O(computed fields)
  //    queries, never N+1. relation/rollup key only on the page record ids (TOAST-safe); formulas eval
  //    in-memory over the row's promoted `values` + the computed relation/rollup values. ───────────────
  /** All linked records for a SET of source record ids, via one relation. Returns srcId → linked[] (capped
   *  small per source — the list shows a few chips, the detail drawer shows the full set). */
  private async batchLinkedRecords(ids: string[], rel: { kind: string; targetType: string; direction?: 'out' | 'in' }): Promise<Map<string, { id: string; objectType: string; title: string | null }[]>> {
    const out = new Map<string, { id: string; objectType: string; title: string | null }[]>();
    if (ids.length === 0) return out;
    if (!FIELD_RE.test(rel.kind) || !FIELD_RE.test(rel.targetType)) throw new Error(`invalid relation "${rel.kind}"`);
    const endpoint = rel.direction === 'in' ? 'l.to_record' : 'l.from_record';
    const other = rel.direction === 'in' ? 'l.from_record' : 'l.to_record';
    const r = await this.db.query<{ src: string; id: string; object_type: string; title: string | null }>(
      // ROW_NUMBER caps each source to 5 linked chips for the list (the detail path uses the un-capped read).
      `SELECT src, id, object_type, title FROM (
         SELECT ${endpoint} AS src, r.id, r.object_type,
                COALESCE(r.fields->>'name', r.fields->>'title', r.fields->>'label') AS title,
                row_number() OVER (PARTITION BY ${endpoint} ORDER BY l.created_at DESC, l.id DESC) AS rn
         FROM workspace.record_link l
         JOIN workspace.record r ON r.id = ${other}
         WHERE ${endpoint} = ANY($1::uuid[]) AND l.relation_kind = $2 AND r.object_type = $3
           AND l.workspace_id = current_setting('app.current_workspace', true)::uuid
       ) x WHERE rn <= 5`,
      [ids, rel.kind, rel.targetType],
    );
    for (const row of r.rows) {
      const list = out.get(row.src) ?? (out.set(row.src, []), out.get(row.src)!);
      list.push({ id: row.id, objectType: row.object_type, title: row.title });
    }
    return out;
  }

  /** A rollup aggregate for a SET of source record ids in one grouped query. Returns srcId → value. */
  private async batchRollup(ids: string[], viaRel: { kind: string; direction?: 'out' | 'in' }, rollup: { field: string; fn?: 'count' | 'sum' | 'avg' | 'min' | 'max'; where?: { field: string; op: string; value: unknown } }): Promise<Map<string, unknown>> {
    const out = new Map<string, unknown>();
    if (ids.length === 0) return out;
    if (!FIELD_RE.test(rollup.field)) throw new Error(`invalid rollup field "${rollup.field}"`);
    if (rollup.fn && !ROLLUP_FNS.has(rollup.fn)) throw new Error(`invalid rollup fn "${rollup.fn}"`);
    const endpoint = viaRel.direction === 'in' ? 'l.to_record' : 'l.from_record';
    const other = viaRel.direction === 'in' ? 'l.from_record' : 'l.to_record';
    const agg = rollup.fn === 'count' ? 'count(*)'
      : rollup.fn ? `${rollup.fn}((r.fields->>'${rollup.field}')::numeric)`
        : `(array_agg(r.fields->>'${rollup.field}' ORDER BY l.created_at))[1]`;
    const params: unknown[] = [ids, viaRel.kind];
    const whereSql = this.buildRollupWhere(rollup.where, params);
    const r = await this.db.query<{ src: string; v: unknown }>(
      `SELECT ${endpoint} AS src, ${agg} AS v
       FROM workspace.record_link l
       JOIN workspace.record r ON r.id = ${other}
       WHERE ${endpoint} = ANY($1::uuid[]) AND l.relation_kind = $2
         AND l.workspace_id = current_setting('app.current_workspace', true)::uuid${whereSql}
       GROUP BY src`,
      params,
    );
    for (const row of r.rows) out.set(row.src, row.v == null ? null : (rollup.fn ? Number(row.v) : row.v));
    return out;
  }

  /** Compute relation/rollup/formula for every row of a list page (batched). Each item's `values` (the
   *  promoted projection) is the formula scope alongside the computed relation/rollup — so a formula over
   *  promoted fields (e.g. a stage-weighted forecast over stage+amount) resolves with NO extra read. */
  private async computePage(ot: ObjectTypeRow, items: RecordListItem[]): Promise<void> {
    const rel = ot.fields.filter((f) => f.type === 'relation' && f.relation);
    const roll = ot.fields.filter((f) => f.type === 'rollup' && f.rollup);
    const form = ot.fields.filter((f) => f.type === 'formula' && f.formula);
    if (rel.length === 0 && roll.length === 0 && form.length === 0) return;
    const ids = items.map((i) => i.id);
    for (const item of items) item.computed = {};
    for (const f of rel) {
      const m = await this.batchLinkedRecords(ids, f.relation!);
      for (const item of items) item.computed![f.key] = m.get(item.id) ?? [];
    }
    for (const f of roll) {
      const via = ot.fields.find((x) => x.key === f.rollup!.via && x.type === 'relation');
      const m = via?.relation ? await this.batchRollup(ids, via.relation, f.rollup!) : new Map<string, unknown>();
      // A record with NO linked rows is absent from the GROUP BY — default it the SAME way the
      // single-record path does: count → 0 (count(*) over 0 rows is 0), every other agg → null.
      const empty = f.rollup!.fn === 'count' ? 0 : null;
      for (const item of items) item.computed![f.key] = via?.relation ? (m.get(item.id) ?? empty) : null;
    }
    if (form.length > 0) {
      // The list projects promoted numeric fields as STRINGS (pg numeric → string), but a formula needs
      // typed inputs (the detail path reads the raw JSONB where numbers are numbers). Coerce the promoted
      // values to their field type for the scope so `amount * 0.5` works in the list exactly as in detail.
      const typeByKey = new Map(ot.fields.map((f) => [f.key, f.type]));
      const NUMERIC = new Set(['number', 'currency', 'percent', 'rating', 'duration']);
      const coerce = (v: unknown, t: string | undefined): unknown => {
        if (v == null) return null;
        if (t && NUMERIC.has(t)) { const n = Number(v); return Number.isFinite(n) ? n : v; }
        if (t === 'checkbox') return v === true || v === 'true';
        return v;
      };
      for (const item of items) {
        const scope: Record<string, unknown> = { ...item.computed };
        for (const [k, v] of Object.entries(item.values)) scope[k] = coerce(v, typeByKey.get(k));
        for (const f of form) item.computed![f.key] = await evaluateFormula(f.formula!.expr, scope);
      }
    }
  }

  async updateRecord(
    id: string,
    fields: Record<string, unknown>,
    event?: { actor: string | null; changed: string[]; delta?: Record<string, { from: unknown; to: unknown }> },
    audit?: AuditIntent,
    opts?: { expectedUpdatedAt?: string | null },
  ): Promise<RecordRow | null> {
    // The update, its 'updated' timeline event (field-delta = changed keys), and (for a reviewed agent
    // write) its governance-audit row all commit atomically (§2.4 + F4).
    return this.db.transaction(async (client) => {
      // Optimistic concurrency (§7.3): when the caller pins the version it loaded (expectedUpdatedAt), the
      // write only lands if the row is unchanged since — `AND updated_at = $3`. A mismatch is a CONFLICT
      // (someone edited in between), not a not-found: re-read to distinguish, and throw so the controller
      // returns 409 (reload + retry) rather than silently clobbering the newer edit. The throw rolls the txn back.
      const expected = opts?.expectedUpdatedAt ?? null;
      // Compare at MILLISECOND precision: updated_at round-trips to the client through a JS Date (ms), so the
      // token it echoes is ms-precision; the stored value is µs. date_trunc aligns both at ms so a genuine
      // match isn't rejected on sub-ms noise (two writes inside one ms is astronomically rare, and the worst
      // case there is a missed conflict → last-write-wins for that window, never corruption).
      const r = await client.query<RecordDbRow>(
        `UPDATE workspace.record SET fields = $2::jsonb, updated_at = now()
         WHERE id = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid
           ${expected ? "AND date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $3::timestamptz)" : ''}
         RETURNING id, object_type, fields, status, owner_principal_id, created_at, updated_at`,
        expected ? [id, JSON.stringify(fields), expected] : [id, JSON.stringify(fields)],
      );
      const row = r.rows[0];
      if (!row) {
        if (expected) {
          const cur = await client.query<{ updated_at: string }>(
            `SELECT updated_at FROM workspace.record
             WHERE id = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid LIMIT 1`,
            [id],
          );
          if (cur.rows[0]) throw new RecordVersionConflictError(id, new Date(cur.rows[0].updated_at).toISOString());
        }
        return null;
      }
      await client.query(
        `INSERT INTO workspace.record_event (workspace_id, record_id, kind, actor_principal_id, payload)
         VALUES (current_setting('app.current_workspace', true)::uuid, $1, 'updated', $2, $3::jsonb)`,
        [id, event?.actor ?? null, JSON.stringify({ changed: event?.changed ?? [], delta: event?.delta ?? {} })],
      );
      if (audit) {
        await client.query(AUDIT_INSERT_SQL, [audit.principalId, audit.primitive, JSON.stringify(audit.ctx)]);
      }
      return this.mapRecord(row);
    });
  }

  // ── relations (§4) — junction edges; FK checks bypass RLS, so BOTH endpoints are proven
  //    visible in the current workspace via INSERT…SELECT under the fence ──────────────────
  async linkRecords(relationKind: string, fromId: string, toId: string, payload?: Record<string, unknown>): Promise<{ created: boolean }> {
    if (!FIELD_RE.test(relationKind)) throw new Error(`invalid relation_kind "${relationKind}"`);
    const r = await this.db.query(
      `INSERT INTO workspace.record_link (workspace_id, relation_kind, from_record, to_record, payload)
       SELECT current_setting('app.current_workspace', true)::uuid, $1, f.id, t.id, $4::jsonb
       FROM workspace.record f, workspace.record t
       WHERE f.id = $2 AND t.id = $3
         AND f.workspace_id = current_setting('app.current_workspace', true)::uuid
         AND t.workspace_id = current_setting('app.current_workspace', true)::uuid
       ON CONFLICT (relation_kind, from_record, to_record) DO NOTHING
       RETURNING id`,
      [relationKind, fromId, toId, JSON.stringify(payload ?? {})],
    );
    if ((r.rowCount ?? 0) > 0) return { created: true };
    // 0 rows = the edge already exists (idempotent re-link) OR an endpoint isn't ours — distinguish.
    const existing = await this.db.query(
      `SELECT 1 FROM workspace.record_link
       WHERE relation_kind = $1 AND from_record = $2 AND to_record = $3
         AND workspace_id = current_setting('app.current_workspace', true)::uuid
       LIMIT 1`,
      [relationKind, fromId, toId],
    );
    if ((existing.rowCount ?? 0) > 0) return { created: false };
    throw new Error('record not found in this workspace — both link endpoints must belong to the active workspace');
  }

  async unlinkRecords(relationKind: string, fromId: string, toId: string): Promise<boolean> {
    if (!FIELD_RE.test(relationKind)) throw new Error(`invalid relation_kind "${relationKind}"`);
    const r = await this.db.query(
      `DELETE FROM workspace.record_link
       WHERE relation_kind = $1 AND from_record = $2 AND to_record = $3
         AND workspace_id = current_setting('app.current_workspace', true)::uuid`,
      [relationKind, fromId, toId],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Edges touching a record, with the OTHER endpoint joined in. direction 'in' is the §4 reverse
   *  query ("all Deals for this Contact"), served by the (workspace_id, to_record, relation_kind)
   *  composite. */
  async listLinks(recordId: string, opts: { kind?: string; direction?: LinkDirection; limit?: number } = {}): Promise<RecordLinkRow[]> {
    if (opts.kind && !FIELD_RE.test(opts.kind)) throw new Error(`invalid relation_kind "${opts.kind}"`);
    const dir = opts.direction ?? 'both';
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 200);
    const params: unknown[] = [recordId];
    const endpoint = dir === 'out' ? 'l.from_record = $1' : dir === 'in' ? 'l.to_record = $1' : '(l.from_record = $1 OR l.to_record = $1)';
    let kindClause = '';
    if (opts.kind) { params.push(opts.kind); kindClause = ` AND l.relation_kind = $${params.length}`; }
    params.push(limit);
    const r = await this.db.query<{
      id: string; relation_kind: string; payload: Record<string, unknown>; created_at: string;
      direction: 'out' | 'in'; linked_record_id: string; linked_object_type: string;
    }>(
      `SELECT l.id, l.relation_kind, l.payload, l.created_at,
              CASE WHEN l.from_record = $1 THEN 'out' ELSE 'in' END AS direction,
              r.id AS linked_record_id, r.object_type AS linked_object_type
       FROM workspace.record_link l
       JOIN workspace.record r ON r.id = CASE WHEN l.from_record = $1 THEN l.to_record ELSE l.from_record END
       WHERE ${endpoint}${kindClause}
         AND l.workspace_id = current_setting('app.current_workspace', true)::uuid
       ORDER BY l.created_at DESC, l.id DESC
       LIMIT $${params.length}`,
      params,
    );
    return r.rows.map((row) => ({
      id: row.id, relationKind: row.relation_kind, direction: row.direction,
      linkedRecordId: row.linked_record_id, linkedObjectType: row.linked_object_type,
      payload: row.payload ?? {}, createdAt: row.created_at,
    }));
  }

  // ── timeline (§2.4) ──────────────────────────────────────────────────────────
  async addEvent(recordId: string, kind: EventKind, actorPrincipalId: string | null, payload: Record<string, unknown>): Promise<boolean> {
    if (!(EVENT_KINDS as readonly string[]).includes(kind)) throw new Error(`invalid event kind "${kind}"`);
    // INSERT…SELECT — the record must be visible in the current workspace.
    const r = await this.db.query(
      `INSERT INTO workspace.record_event (workspace_id, record_id, kind, actor_principal_id, payload)
       SELECT current_setting('app.current_workspace', true)::uuid, rec.id, $2, $3, $4::jsonb
       FROM workspace.record rec
       WHERE rec.id = $1 AND rec.workspace_id = current_setting('app.current_workspace', true)::uuid
       RETURNING id`,
      [recordId, kind, actorPrincipalId, JSON.stringify(payload)],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Newest-first timeline, keyset on the monotonic BIGINT id (a record's event list is small;
   *  the (workspace_id, record_id, at) composite narrows to the record, the per-record sort is cheap). */
  async listEvents(recordId: string, opts: { limit?: number; cursor?: string | null } = {}): Promise<EventPage> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const params: unknown[] = [recordId];
    let cursorClause = '';
    if (opts.cursor) {
      if (!/^\d+$/.test(opts.cursor)) throw new Error('invalid cursor');
      params.push(opts.cursor); cursorClause = ` AND id < $${params.length}`;
    }
    params.push(limit + 1);
    const r = await this.db.query<{ id: string; kind: EventKind; actor_principal_id: string | null; payload: Record<string, unknown>; at: string }>(
      `SELECT id, kind, actor_principal_id, payload, at
       FROM workspace.record_event
       WHERE record_id = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid${cursorClause}
       ORDER BY id DESC
       LIMIT $${params.length}`,
      params,
    );
    const hasNext = r.rows.length > limit;
    const page = hasNext ? r.rows.slice(0, limit) : r.rows;
    return {
      items: page.map((e) => ({ id: String(e.id), kind: e.kind, actorPrincipalId: e.actor_principal_id, payload: e.payload ?? {}, at: e.at })),
      nextCursor: hasNext ? String(page[page.length - 1].id) : null,
    };
  }

  /** One event by id, scoped to the record + workspace (RLS). Ids are BIGINT — a non-numeric id can't
   *  exist, so we short-circuit rather than let the cast throw. */
  async getEvent(recordId: string, eventId: string): Promise<RecordEventRow | null> {
    if (!/^\d+$/.test(eventId)) return null;
    const r = await this.db.query<{ id: string; kind: EventKind; actor_principal_id: string | null; payload: Record<string, unknown>; at: string }>(
      `SELECT id, kind, actor_principal_id, payload, at
       FROM workspace.record_event
       WHERE id = $1 AND record_id = $2 AND workspace_id = current_setting('app.current_workspace', true)::uuid`,
      [eventId, recordId],
    );
    const e = r.rows[0];
    return e ? { id: String(e.id), kind: e.kind, actorPrincipalId: e.actor_principal_id, payload: e.payload ?? {}, at: e.at } : null;
  }

  /** Workspace-WIDE recent events (newest-first), optionally only agent-authored, keyset on the monotonic
   *  event id; joined to record for its object_type. The R4 review-feed source. FORCE-RLS + the explicit
   *  workspace predicates fence both tables; the agent lens is an EXISTS on identity.principals (the same
   *  cross-schema read resolveActors already relies on — the app role's principals_select RLS admits
   *  co-members of the bound workspace, agents included). */
  async listActivity(opts: { agentOnly?: boolean; limit?: number; cursor?: string | null } = {}): Promise<ActivityPage> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
    const params: unknown[] = [];
    const where: string[] = [
      `e.workspace_id = current_setting('app.current_workspace', true)::uuid`,
      `r.workspace_id = current_setting('app.current_workspace', true)::uuid`,
    ];
    if (opts.agentOnly) {
      where.push(`EXISTS (SELECT 1 FROM identity.principals p WHERE p.id = e.actor_principal_id AND p.type = 'agent')`);
    }
    if (opts.cursor) {
      if (!/^\d+$/.test(opts.cursor)) throw new Error('invalid cursor');
      params.push(opts.cursor); where.push(`e.id < $${params.length}`);
    }
    params.push(limit + 1); // +1 to detect has-next
    const r = await this.db.query<{ id: string; record_id: string; object_type: string; kind: EventKind; actor_principal_id: string | null; payload: Record<string, unknown>; at: string }>(
      `SELECT e.id, e.record_id, r.object_type, e.kind, e.actor_principal_id, e.payload, e.at
       FROM workspace.record_event e
       JOIN workspace.record r ON r.id = e.record_id
       WHERE ${where.join(' AND ')}
       ORDER BY e.id DESC
       LIMIT $${params.length}`,
      params,
    );
    const hasNext = r.rows.length > limit;
    const page = hasNext ? r.rows.slice(0, limit) : r.rows;
    return {
      items: page.map((e) => ({
        id: String(e.id), recordId: e.record_id, objectType: e.object_type, kind: e.kind,
        actorPrincipalId: e.actor_principal_id, payload: e.payload ?? {}, at: e.at,
      })),
      nextCursor: hasNext ? String(page[page.length - 1].id) : null,
    };
  }

  // ── provenance (§7.4) ─────────────────────────────────────────────────────────
  /** Resolve actor principal ids → {kind,label}. Reads identity.principals (cross-schema, same DB; the
   *  app role has SELECT + the principals_select RLS policy admits co-members of the bound workspace —
   *  agents included, since they're workspace_members). Unresolvable ids are simply omitted. */
  async resolveActors(principalIds: readonly string[]): Promise<Map<string, { kind: 'human' | 'agent'; label: string }>> {
    const ids = [...new Set(principalIds)].filter(Boolean);
    if (ids.length === 0) return new Map();
    const r = await this.db.query<{ id: string; type: 'human' | 'agent'; display_name: string | null }>(
      `SELECT id, type, display_name FROM identity.principals WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    const out = new Map<string, { kind: 'human' | 'agent'; label: string }>();
    for (const row of r.rows) {
      out.set(row.id, { kind: row.type, label: row.display_name?.trim() || (row.type === 'agent' ? 'Agent' : 'Member') });
    }
    return out;
  }

  /** Latest event actor + time per record (DISTINCT ON the record, newest event by the monotonic id).
   *  Workspace-fenced by FORCE-RLS + the explicit predicate. */
  async lastWriters(recordIds: readonly string[]): Promise<{ recordId: string; actorPrincipalId: string | null; at: string }[]> {
    const ids = [...new Set(recordIds)].filter(Boolean);
    if (ids.length === 0) return [];
    const r = await this.db.query<{ record_id: string; actor_principal_id: string | null; at: string }>(
      `SELECT DISTINCT ON (record_id) record_id, actor_principal_id, at
       FROM workspace.record_event
       WHERE record_id = ANY($1::uuid[]) AND workspace_id = current_setting('app.current_workspace', true)::uuid
       ORDER BY record_id, id DESC`,
      [ids],
    );
    return r.rows.map((row) => ({ recordId: row.record_id, actorPrincipalId: row.actor_principal_id, at: row.at }));
  }

  // ── saved views (§2.5) — workspace-scoped presentations. Every statement carries the
  //    explicit workspace predicate (rides the (workspace_id, object_type) index) on top of the
  //    FORCE-RLS policy; `config` is opaque JSONB. Writes use the app role's default table grants.
  private mapView = (row: {
    id: string; object_type: string; kind: ViewKind; config: Record<string, unknown>;
    created_by_principal_id: string | null; created_at: string;
  }): RecordViewRow => ({
    id: row.id, objectType: row.object_type, kind: row.kind, config: row.config ?? {},
    createdByPrincipalId: row.created_by_principal_id, createdAt: row.created_at,
  });

  async listViews(objectType: string): Promise<RecordViewRow[]> {
    const r = await this.db.query<{
      id: string; object_type: string; kind: ViewKind; config: Record<string, unknown>;
      created_by_principal_id: string | null; created_at: string;
    }>(
      `SELECT id, object_type, kind, config, created_by_principal_id, created_at
       FROM workspace.record_view
       WHERE object_type = $1
         AND workspace_id = current_setting('app.current_workspace', true)::uuid
       ORDER BY created_at DESC, id DESC`,
      [objectType],
    );
    return r.rows.map(this.mapView);
  }

  async createView(input: { objectType: string; kind: ViewKind; config: Record<string, unknown>; principalId?: string | null }): Promise<RecordViewRow> {
    if (!(VIEW_KINDS as readonly string[]).includes(input.kind)) throw new Error(`invalid view kind "${input.kind}"`);
    const r = await this.db.query<{
      id: string; object_type: string; kind: ViewKind; config: Record<string, unknown>;
      created_by_principal_id: string | null; created_at: string;
    }>(
      `INSERT INTO workspace.record_view (workspace_id, object_type, kind, config, created_by_principal_id)
       VALUES (current_setting('app.current_workspace', true)::uuid, $1, $2, $3::jsonb, $4)
       RETURNING id, object_type, kind, config, created_by_principal_id, created_at`,
      [input.objectType, input.kind, JSON.stringify(input.config ?? {}), input.principalId ?? null],
    );
    return this.mapView(r.rows[0]);
  }

  async updateView(id: string, patch: { kind?: ViewKind; config?: Record<string, unknown> }): Promise<RecordViewRow | null> {
    if (patch.kind !== undefined && !(VIEW_KINDS as readonly string[]).includes(patch.kind)) throw new Error(`invalid view kind "${patch.kind}"`);
    // COALESCE keeps the existing value when a key is omitted (null bind = "don't change").
    const r = await this.db.query<{
      id: string; object_type: string; kind: ViewKind; config: Record<string, unknown>;
      created_by_principal_id: string | null; created_at: string;
    }>(
      `UPDATE workspace.record_view
          SET kind   = COALESCE($2, kind),
              config = COALESCE($3::jsonb, config)
        WHERE id = $1
          AND workspace_id = current_setting('app.current_workspace', true)::uuid
       RETURNING id, object_type, kind, config, created_by_principal_id, created_at`,
      [id, patch.kind ?? null, patch.config !== undefined ? JSON.stringify(patch.config) : null],
    );
    return r.rows[0] ? this.mapView(r.rows[0]) : null;
  }

  async deleteView(id: string): Promise<boolean> {
    const r = await this.db.query(
      `DELETE FROM workspace.record_view
        WHERE id = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid`,
      [id],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Promote a registered field to a per-type partial expression index (§2) via the strict-validated
   *  SECURITY DEFINER function (the app role can't run DDL directly). Per-type: the same field name can
   *  carry a different pg type on a different object_type. */
  async promoteField(objectType: string, field: string, pgType: PromotablePgType): Promise<void> {
    if (!FIELD_RE.test(objectType)) throw new Error(`invalid object_type "${objectType}"`);
    if (!FIELD_RE.test(field)) throw new Error(`invalid field name "${field}"`);
    await this.db.query(`SELECT workspace.promote_record_field($1, $2, $3)`, [objectType, field, pgType]);
    PostgresRecordsRepository.promotedCache = null; // a new per-type index now exists — invalidate
  }

  /** §3.7 field evolution — DROP a field: purge its value from every record of this type (so the now-closed
   *  schema validates on their next write — no orphaned key) + drop its per-type promoted index. */
  async dropField(objectType: string, field: string): Promise<void> {
    if (!FIELD_RE.test(objectType)) throw new Error(`invalid object_type "${objectType}"`);
    if (!FIELD_RE.test(field)) throw new Error(`invalid field name "${field}"`);
    await this.db.query(
      `UPDATE workspace.record SET fields = fields - $2, updated_at = now()
       WHERE object_type = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid AND fields ? $2`,
      [objectType, field],
    );
    await this.unpromoteField(objectType, field);
  }

  /** §3.7 field RENAME — migrate this workspace's row data from one key to the other (the def must
   *  already carry the NEW key: this UPDATE fires the validation trigger, so the migrated shape has to
   *  validate against the post-rename schema). Data only — the use case owns the def swap + the
   *  promotion swap (same split as dropField's caller). Returns the migrated row count. */
  async renameFieldData(objectType: string, from: string, to: string): Promise<number> {
    if (!FIELD_RE.test(objectType)) throw new Error(`invalid object_type "${objectType}"`);
    if (!FIELD_RE.test(from) || !FIELD_RE.test(to)) throw new Error(`invalid field name "${from}"→"${to}"`);
    const r = await this.db.query(
      `UPDATE workspace.record
          SET fields = (fields - $2) || jsonb_build_object($3::text, fields->$2), updated_at = now()
        WHERE object_type = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid
          AND fields ? $2`,
      [objectType, from, to],
    );
    return r.rowCount ?? 0;
  }

  /** §3.7 — drop ONLY a field's per-type promoted index (data untouched). Used on retype, to clear a stale
   *  wrong-type index before the auto-promote rebuilds it with the new type. */
  async unpromoteField(objectType: string, field: string): Promise<void> {
    if (!FIELD_RE.test(objectType)) throw new Error(`invalid object_type "${objectType}"`);
    if (!FIELD_RE.test(field)) throw new Error(`invalid field name "${field}"`);
    await this.db.query(`SELECT workspace.unpromote_record_field($1, $2)`, [objectType, field]);
    PostgresRecordsRepository.promotedCache = null;
  }

  // ── keyset list (§5.4) — promoted columns only, allowlisted, TOAST-safe ───────
  async listRecords(q: RecordQuery): Promise<RecordPage> {
    const ot = await this.getObjectType(q.objectType);                    // §7.2 resolve…
    if (!ot) throw new Error(`unknown object_type "${q.objectType}"`);    // …and reject unregistered
    const registered = this.registeredFields(ot);
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);

    const requested = [...(q.filters ?? []).map((f) => f.field), ...(q.sort ? [q.sort.field] : [])];
    const typeOf = (m: Map<string, Map<string, string>>): Map<string, string> => m.get(q.objectType) ?? new Map<string, string>();
    let promoted = typeOf(await this.promotedColumns());
    if (requested.some((f) => !promoted.has(f))) promoted = typeOf(await this.promotedColumns(true)); // pick up a just-promoted field

    const params: unknown[] = [q.objectType];
    const where: string[] = [
      `workspace_id = current_setting('app.current_workspace', true)::uuid`,
      `object_type = $1`,
    ];
    // Filter predicates — each compiled per-operator against its allowlisted promoted column, then
    // combined with AND ('all', default) or OR ('any'). Values stay bound params cast to the column's
    // pg type; a bad value fails as a clean 22P02 → 422 (§7.1/§7.2 injection + allowlist discipline).
    const clauses: string[] = [];
    for (const f of q.filters ?? []) {
      const col = this.col(f.field, registered, promoted);
      clauses.push(this.filterClause(col, promoted.get(f.field)!, f, params));
    }
    if (clauses.length) where.push(`(${clauses.join(q.match === 'any' ? ' OR ' : ' AND ')})`);

    // Free-text search (§4 toolbar) — case-insensitive substring across the record's field VALUES (never
    // the keys), via jsonb_each_text so it also matches UNPROMOTED fields (title/name). The predicate
    // reads the JSONB doc, but the PROJECTION below stays promoted-only, so the list response is still
    // TOAST-safe (§5.5). No trigram index → a seq filter; fine at SMB row counts (refinement noted in spec).
    if (q.search) {
      params.push(`%${escapeLike(q.search)}%`);
      where.push(`EXISTS (SELECT 1 FROM jsonb_each_text(fields) AS kv(k, v) WHERE v ILIKE $${params.length})`);
    }

    const sortField = q.sort?.field;
    // §3.8 — a jsonb-promoted multi_select is FILTER-only: an array has no scalar order, and the GIN
    // index can't serve ORDER BY. Reject as a sort key (→ 422), same contract the builder mirrors.
    if (sortField && promoted.get(sortField) === 'jsonb') {
      throw new Error(`field "${sortField}" is not sortable/filterable as a sort key — a multi_select is filter-only (has / has_any / has_all)`);
    }
    const sortCol = sortField ? this.col(sortField, registered, promoted) : 'id';
    const dir = q.sort?.dir === 'desc' ? 'DESC' : 'ASC';
    const cmp = dir === 'DESC' ? '<' : '>';

    if (q.cursor) {
      const [cv, cid] = this.decodeCursor(q.cursor);
      if (sortCol === 'id') {
        params.push(cid);
        where.push(`id ${cmp} $${params.length}`);
      } else if (cv === null || cv === undefined) {
        // Cursor sits in the NULL group — which sorts LAST for ASC / FIRST for DESC (the btree
        // default, so the composite index stays usable). After it: ASC → remaining NULLs by id;
        // DESC → remaining NULLs by id, then every non-NULL row.
        params.push(cid);
        where.push(dir === 'ASC'
          ? `(${sortCol} IS NULL AND id ${cmp} $${params.length})`
          : `((${sortCol} IS NULL AND id ${cmp} $${params.length}) OR ${sortCol} IS NOT NULL)`);
      } else {
        params.push(cv); const p1 = params.length;
        params.push(cid); const p2 = params.length;
        const t = promoted.get(sortField!); // sortCol !== 'id' ⇒ sortField is a promoted field
        const base = `${sortCol} ${cmp} $${p1}::${t} OR (${sortCol} = $${p1}::${t} AND id ${cmp} $${p2})`;
        // ASC: NULLs sort after all non-NULLs, so they still follow a non-NULL cursor.
        // DESC: NULLs sorted first → already passed by the time the cursor is non-NULL.
        where.push(dir === 'ASC' ? `(${base} OR ${sortCol} IS NULL)` : `(${base})`);
      }
    }

    // Project EVERY promoted field registered on this type (id + each `(fields->>key)::type AS v_<key>`),
    // not just the sort column — a table/list view needs all columns' values. Each is a single scalar
    // extraction (never `SELECT fields`), so this stays TOAST-safe (§5.5). Projecting only the sort key
    // left every other column blank in any multi-column consumer (CRM, records browser).
    const projected = [...registered].filter((f) => promoted.has(f)); // the type's promoted fields, schema order
    const valueCols = projected.map((f) => {
      // A promoted date/timestamptz column casts to a pg temporal type; node-pg then hydrates it as a JS
      // Date at the SERVER's local midnight and JSON-serializes it back through UTC — shifting the calendar
      // day by the server's offset (a CEST box turns 2026-06-13 into 2026-06-12 — the records-grid date
      // off-by-one). The value projection is DISPLAY-only and the stored jsonb already holds the canonical
      // ISO string, so render the typed expression back to ::text — node-pg returns text verbatim, no Date
      // round-trip, no TZ drift. Sort/filter/cursor keep the typed cast for correct ordering.
      const t = promoted.get(f);
      const expr = this.col(f, registered, promoted);
      return `${t === 'date' || t === 'timestamptz' ? `(${expr})::text` : expr} AS v_${f}`;
    });
    // Carry the row's own `currency` (a registered-but-usually-unpromoted text field) so money cells — the
    // invoice/estimate/credit-note totals — format in the record's OWN currency instead of a hardcoded $.
    const carryCurrency = registered.has('currency') && !promoted.has('currency');
    const extraCols = carryCurrency ? [`fields->>'currency' AS v_currency`] : [];
    const extraKeys = carryCurrency ? ['currency'] : [];

    // Systemic identity: every list row carries its `title` (the record's identity field) so the table,
    // board, gallery + mobile card-list always render WHAT a row is — even for a type that promotes none
    // of its fields (a Gmail-imported contact, a context-graph person). Promoted title ⇒ reuse its f_<key>
    // generated column (inline, never de-TOASTs — the §5.5-clean path). Un-promoted ⇒ ONE bound-param
    // `fields->>$key` extract: injection-safe (no identifier interpolation) and a SINGLE key, not the whole
    // `fields` doc — but on a >2KB TOASTed row it still de-TOASTs once, so it's the documented §5.5 title
    // exception (RECORDS-PLANE-SPEC §5.5), not "free". Promote the title field (as CONTACT/DEAL do) to make
    // even this read inline. The cost is bounded (one key, list-page-sized) and SMB record docs are small.
    const titleKey = pickTitleFieldKey(ot.fields);
    const titlePromoted = titleKey != null && promoted.has(titleKey);
    const titleSel: string[] = [];
    if (titleKey != null && !titlePromoted) {
      params.push(titleKey);
      titleSel.push(`fields->>$${params.length} AS __title`);
    }
    const selCols = ['id', ...valueCols, ...extraCols, ...titleSel].join(', ');
    // ORDER BY uses the btree DEFAULT NULLS position (ASC→last, DESC→first) so the promoted
    // composite index serves the ordering without a sort, in both directions.
    const orderBy = sortCol === 'id' ? `id ${dir}` : `${sortCol} ${dir}, id ${dir}`;
    params.push(limit + 1); // +1 to detect has-next
    const sql = `SELECT ${selCols} FROM workspace.record WHERE ${where.join(' AND ')} ORDER BY ${orderBy} LIMIT $${params.length}`;
    const r = await this.db.query<Record<string, unknown>>(sql, params);

    const hasNext = r.rows.length > limit;
    const page = hasNext ? r.rows.slice(0, limit) : r.rows;
    const items: RecordListItem[] = page.map((row) => {
      const rawTitle = titleKey == null ? null : titlePromoted ? row[`v_${titleKey}`] : row.__title;
      return {
        id: String(row.id),
        title: rawTitle == null ? null : String(rawTitle),
        values: Object.fromEntries([...projected, ...extraKeys].map((f) => [f, row[`v_${f}`] ?? null])),
      };
    });
    // §3.2-3.4 — resolve the type's computed fields for the whole page (batched; no-op for a type with
    // none) so the table can render relation/rollup/formula columns, not just the detail drawer.
    await this.computePage(ot, items);
    let nextCursor: string | null = null;
    if (hasNext) {
      const last = page[page.length - 1];
      const sortval = sortField ? last[`v_${sortField}`] : null;
      nextCursor = this.encodeCursor(sortCol === 'id' ? null : sortval, String(last.id));
    }
    return { items, nextCursor };
  }

  // ── helpers ──────────────────────────────────────────────────────────────────
  private registeredFields(ot: ObjectTypeRow): Set<string> {
    const props = (ot.fieldSchema as { properties?: Record<string, unknown> }).properties;
    return new Set(props && typeof props === 'object' ? Object.keys(props) : []);
  }

  /** The per-type promoted-field registry — object_type → (field → pg type) — from the
   *  `workspace.promoted_field` catalog (migration 250). Cached process-wide (promotion is global by
   *  object_type string); `force` bypasses the TTL so a just-promoted field is picked up at once. */
  private async promotedColumns(force = false): Promise<Map<string, Map<string, string>>> {
    const now = Date.now();
    const cached = PostgresRecordsRepository.promotedCache;
    if (!force && cached && now - cached.at < PostgresRecordsRepository.PROMOTED_TTL_MS) return cached.map;
    const r = await this.db.query<{ object_type: string; field: string; pg_type: string }>(
      `SELECT object_type, field, pg_type FROM workspace.promoted_field`,
    );
    const map = new Map<string, Map<string, string>>();
    for (const row of r.rows) {
      let inner = map.get(row.object_type);
      if (!inner) { inner = new Map<string, string>(); map.set(row.object_type, inner); }
      inner.set(row.field, row.pg_type);
    }
    PostgresRecordsRepository.promotedCache = { at: now, map };
    return map;
  }

  /** The promoted-field SQL expression — the IDENTICAL string migration 255's promote_record_field builds
   *  its partial expression index on, so the planner matches query→index (parity is load-bearing: a drifted
   *  expression silently drops the index). ALL casts route through the IMMUTABLE wrappers so a foreign tenant's
   *  bad value indexes as NULL instead of aborting their write (the cross-tenant write-DoS fix, mig 255); text
   *  needs no wrapper (`::text` never throws). `field` is FIELD_RE-validated → a bare lowercase JSON-key literal. */
  private promotedExpr(field: string, pgType: string): string {
    if (pgType === 'date') return `workspace.jsonb_iso_to_date(fields->>'${field}')`;
    if (pgType === 'timestamptz') return `workspace.jsonb_iso_to_timestamptz(fields->>'${field}')`;
    if (pgType === 'jsonb') return `(fields->'${field}')`; // §3.8 multi_select — the array itself (GIN-matched)
    if (pgType === 'numeric') return `workspace.jsonb_to_numeric(fields->>'${field}')`;
    if (pgType === 'integer') return `workspace.jsonb_to_integer(fields->>'${field}')`;
    if (pgType === 'boolean') return `workspace.jsonb_to_boolean(fields->>'${field}')`;
    return `((fields->>'${field}')::text)`;
  }

  /** Resolve a filter/sort field (already scoped to the active object_type's promoted map) to its sargable
   *  SQL expression, enforcing the identifier guard + the §7.2 allowlist + the "must be promoted" rule. */
  private col(field: string, registered: Set<string>, promoted: Map<string, string>): string {
    if (!FIELD_RE.test(field)) throw new Error(`invalid field name "${field}"`);
    if (!registered.has(field)) throw new Error(`field "${field}" is not registered on this object_type`);
    const pgType = promoted.get(field);
    if (!pgType) throw new Error(`field "${field}" is not sortable/filterable (promote it first)`);
    return this.promotedExpr(field, pgType);
  }

  /** Compile one filter to a SQL predicate on its (already allowlisted, identifier-safe) promoted column.
   *  Comparison values are bound + cast to the column pg type; empty/notempty take no value; contains →
   *  ILIKE on text columns only. An unknown operator throws (→ 422). The op never reaches SQL as text. */
  private filterClause(col: string, pgType: string, f: RecordFilter, params: unknown[]): string {
    const op = f.op ?? 'eq';
    // empty/notempty work on every promoted type — a jsonb key absent reads as SQL NULL (note: an
    // explicitly-stored empty array [] is NOT "empty"; the builder writes [] only via multi_select edits).
    if (op === 'empty') return `${col} IS NULL`;
    if (op === 'notempty') return `${col} IS NOT NULL`;
    // §3.8 — multi_select (jsonb GIN) speaks ONLY the membership operators, and they speak only to it.
    if (pgType === 'jsonb') {
      if (op === 'has') {
        params.push(JSON.stringify([String(f.value ?? '')]));
        return `${col} @> $${params.length}::jsonb`;
      }
      if (op === 'has_any' || op === 'has_all') {
        const list = String(f.value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        if (list.length === 0) throw new Error(`invalid filter — "${op}" needs at least one value`);
        params.push(list);
        return `${col} ${op === 'has_any' ? '?|' : '?&'} $${params.length}::text[]`;
      }
      throw new Error(`operator "${op}" is not supported on the multi_select field "${f.field}" — use has / has_any / has_all`);
    }
    if (op === 'has' || op === 'has_any' || op === 'has_all') {
      throw new Error(`operator "${op}" is not supported on the ${pgType} field "${f.field}" — it is for multi_select fields`);
    }
    if (op === 'contains') {
      if (pgType !== 'text') throw new Error(`operator "contains" is not supported on the ${pgType} field "${f.field}"`);
      params.push(`%${escapeLike(String(f.value ?? ''))}%`);
      return `${col} ILIKE $${params.length}`;
    }
    const sqlOp = COMPARISON_OPS[op];
    if (!sqlOp) throw new Error(`invalid operator "${op}"`);
    params.push(f.value ?? '');
    return `${col} ${sqlOp} $${params.length}::${pgType}`;
  }

  private encodeCursor(sortVal: unknown, id: string): string {
    return Buffer.from(JSON.stringify([sortVal, id])).toString('base64');
  }
  private decodeCursor(c: string): [unknown, string] {
    try {
      const a: unknown = JSON.parse(Buffer.from(c, 'base64').toString('utf8'));
      if (Array.isArray(a) && a.length === 2) return [a[0], String(a[1])];
    } catch { /* fall through */ }
    throw new Error('invalid cursor');
  }

  private mapObjectType(r: ObjectTypeDbRow): ObjectTypeRow {
    return { id: r.id, key: r.key, label: r.label, fieldSchema: r.field_schema, fields: (r.fields ?? []) as FieldDef[], relations: r.relations ?? [], system: r.system, managed: r.managed ?? false, createdAt: r.created_at };
  }
  private mapRecord(r: RecordDbRow): RecordRow {
    return { id: r.id, objectType: r.object_type, fields: r.fields, status: r.status, ownerPrincipalId: r.owner_principal_id, createdAt: r.created_at, updatedAt: r.updated_at };
  }
}
