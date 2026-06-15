// 🔴 PRESENTATION LAYER — B1 Records Plane HTTP surface.
//
// Mounted at /v1/workspaces/:id/records/* (routes.ts), every route under
// requireRole + workspaceContext (FORCEd RLS bound to the active workspace). Schema ops
// (define a type, promote a field) are owner-gated at the route; record CRUD is member.
// Domain errors (unknown object_type, allowlist/validation failures, bad cursor) map to
// 422/404; everything else is a 500.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, approvalExpiry, riskCategoryForActionKind, type AuthzRequest, type Database, type TypedAction } from '@nomik/platform';
import { ActionApprovalRepository } from '../../approvals/ActionApprovalRepository';
import type { Logger } from 'winston';
import type {
  DefineObjectTypeUseCase, CreateRecordUseCase, UpdateRecordUseCase, GetRecordUseCase,
  QueryRecordsUseCase, PromoteFieldUseCase, RevokeRecordEventUseCase, RenameFieldUseCase,
} from '../application/RecordUseCases';
import type { RecordsRepository } from '../domain/RecordsRepository';
import type { RecordsGate } from '../application/RecordsGate';
import type { RecordsLiveness } from '../infrastructure/RecordsLiveness';
import type { FieldDef } from '../domain/fieldSchema';
import type { RecordFilter, RecordSort, PromotablePgType, RecordRow, ViewKind, EventActor, FilterOp, FilterMatch } from '../domain/types';
import { VIEW_KINDS, FILTER_OPS } from '../domain/types';
import { AUDIT_PRIMITIVES } from '../../audit/types';

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// Domain-error message fragments that mean "client mistake" (422), not a server fault.
const VALIDATION_RE = /unknown object_type|not registered|not sortable\/filterable|invalid (field|object_type|cursor|filter|relation_kind|event kind|operator)|not supported on the|fail schema|invalid input|globally typed|field .* fails validation/i;
const FILTER_OP_SET: ReadonlySet<string> = new Set(FILTER_OPS);
const VALUELESS_OPS: ReadonlySet<string> = new Set<FilterOp>(['empty', 'notempty']);
const PROMOTABLE_TYPES: PromotablePgType[] = ['text', 'numeric', 'integer', 'boolean', 'timestamptz', 'date', 'jsonb'];

export class RecordsController {
  constructor(
    private readonly define: DefineObjectTypeUseCase,
    private readonly create: CreateRecordUseCase,
    private readonly update: UpdateRecordUseCase,
    private readonly get: GetRecordUseCase,
    private readonly query: QueryRecordsUseCase,
    private readonly promote: PromoteFieldUseCase,
    private readonly revoke: RevokeRecordEventUseCase,
    private readonly rename: RenameFieldUseCase,
    private readonly repo: RecordsRepository,
    private readonly gate: RecordsGate,
    private readonly logger: Logger,
    private readonly live: RecordsLiveness, // §7.4 record.changed firehose (best-effort, ids-only)
    private readonly db: Database, // AGENT-CAPABILITY Phase 3 — persist agent-requested schema-change approvals
  ) {}

  private invalid(res: Response, req: AuthzRequest, requestId: string, detail: string): void {
    res.status(422).json(ApiResponse.validationProblem(detail, req.path, [], requestId));
  }
  private notFound(res: Response, req: AuthzRequest, requestId: string, resource: string, id: string): void {
    res.status(404).json(ApiResponse.notFoundProblem(resource, id, req.path, requestId));
  }
  private fail(res: Response, req: AuthzRequest, requestId: string, err: unknown, op: string): void {
    const msg = (err as Error)?.message || String(err);
    const code = (err as { code?: string })?.code;
    const name = (err as Error)?.name;
    if (name === 'RecordsGateDenied') { // the write was denied/held by the gate (B1 §8)
      res.status(403).json(ApiResponse.forbiddenProblem(msg, req.path, requestId)); return;
    }
    if (name === 'RecordVersionConflictError') { // §7.3 optimistic-concurrency conflict — client reloads + retries
      res.status(409).json(ApiResponse.conflictProblem('record', 'version', msg, req.path, requestId)); return;
    }
    if (name === 'ManagedObjectTypeError') { // §7.1 — a module-owned type; the records API is the wrong door
      res.status(403).json(ApiResponse.forbiddenProblem(msg, req.path, requestId)); return;
    }
    if (/not found in this workspace/.test(msg)) { // a link endpoint that isn't ours (or doesn't exist)
      this.notFound(res, req, requestId, 'record', ''); return;
    }
    if (name === 'RecordValidationError' || VALIDATION_RE.test(msg) || code === '23514') { // 23514 = check_violation (DB trigger)
      this.invalid(res, req, requestId, msg); return;
    }
    // A bad filter/cursor VALUE for a typed promoted column (e.g. "amount:abc" on a numeric col)
    // fails the in-SQL cast — a client mistake, not a server fault. 22P02 invalid_text_representation,
    // 22007/22008 datetime, 22003 numeric overflow.
    if (code === '22P02' || code === '22007' || code === '22008' || code === '22003') {
      this.invalid(res, req, requestId, 'a filter or cursor value is not valid for the field type'); return;
    }
    if (code === '23505') { // unique violation
      res.status(409).json(ApiResponse.conflictProblem('record', 'unique', msg, req.path, requestId)); return;
    }
    this.logger.error?.(`records.${op}.error`, { error: msg, code });
    res.status(500).json(ApiResponse.internalServerProblem(`Failed to ${op}`, req.path, requestId));
  }

  // POST /v1/workspaces/:id/records/types  { key, label, fields }
  async defineObjectType(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const { key, label, fields } = (req.body ?? {}) as { key?: string; label?: string; fields?: FieldDef[] };
      if (!key || !label || !Array.isArray(fields) || fields.length === 0) {
        this.invalid(res, req, requestId, '`key`, `label`, and a non-empty `fields` array are required'); return;
      }
      const ot = await this.define.execute({ key, label, fields, principalId: req.principal?.id ?? null });
      res.status(200).json(ApiResponse.success(ot, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'define object_type'); }
  }

  // GET /v1/workspaces/:id/records/types  → every registered object_type + its record count (picker)
  async listObjectTypes(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const types = await this.repo.listObjectTypes();
      res.status(200).json(ApiResponse.success({ types }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'list object_types'); }
  }

  // GET /v1/workspaces/:id/records/types/:objectType  → the registered schema
  async getObjectType(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const key = String(req.params.objectType);
      const ot = await this.repo.getObjectType(key);
      if (!ot) { this.notFound(res, req, requestId, 'object_type', key); return; }
      res.status(200).json(ApiResponse.success(ot, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'get object_type'); }
  }

  // POST /v1/workspaces/:id/records/types/:objectType/rename-field  { from, to }
  // §3.7 — the explicit rename op: def + this workspace's row data + the per-type index move together
  // (a redefine would read a changed key as remove+add and PURGE the data). Owner-gated schema op.
  async renameField(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const objectType = String(req.params.objectType);
      const { from, to } = (req.body ?? {}) as { from?: string; to?: string };
      if (!from || !to || typeof from !== 'string' || typeof to !== 'string') {
        this.invalid(res, req, requestId, '`from` and `to` field keys are required'); return;
      }
      const result = await this.rename.execute(objectType, from, to, req.principal?.id ?? null);
      this.live.emit(req.ctx?.workspaceId ?? '', objectType, null, 'update'); // every row's shape changed → refetch lists
      res.status(200).json(ApiResponse.success(result, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'rename field'); }
  }

  // POST /v1/workspaces/:id/records/promote  { field, type }
  async promoteField(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const { object_type, field, type } = (req.body ?? {}) as { object_type?: string; field?: string; type?: string };
      if (!object_type || !field || !PROMOTABLE_TYPES.includes(type as PromotablePgType)) {
        this.invalid(res, req, requestId, `\`object_type\`, \`field\` required and \`type\` must be one of ${PROMOTABLE_TYPES.join(', ')}`); return;
      }
      await this.promote.execute(object_type, field, type as PromotablePgType);
      res.status(200).json(ApiResponse.success({ objectType: object_type, field, type, promoted: true }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'promote field'); }
  }

  // POST /v1/workspaces/:id/records/schema-request  { op, ... }  — AGENT-CAPABILITY-GAP-AUDIT Phase 3.
  // Agent-callable (member floor); AGENT-ONLY inside. A schema change is release-class → it always HOLDS
  // as a record.schema approval that an owner approves; ActionApprovalService's executor then applies it
  // via the same use-cases the owner routes use. Humans keep the owner-gated /records/types* routes.
  async requestSchemaChange(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    if (req.principal.type !== 'agent') {
      res.status(403).json(ApiResponse.forbiddenProblem('schema changes by a human go through the owner-gated /records/types endpoints; this path is for agent requests', req.path, requestId)); return;
    }
    const body = (req.body ?? {}) as { op?: string; key?: string; label?: string; fields?: FieldDef[]; objectType?: string; from?: string; to?: string; field?: string; pgType?: string };
    let input: Record<string, unknown>; let summary: string;
    if (body.op === 'define_type') {
      if (!body.key || !body.label || !Array.isArray(body.fields) || body.fields.length === 0) { this.invalid(res, req, requestId, '`key`, `label`, and a non-empty `fields` array are required'); return; }
      input = { op: 'define_type', key: body.key, label: body.label, fields: body.fields }; summary = `Define object type "${body.key}"`;
    } else if (body.op === 'rename_field') {
      if (!body.objectType || !body.from || !body.to) { this.invalid(res, req, requestId, '`objectType`, `from`, `to` are required'); return; }
      input = { op: 'rename_field', objectType: body.objectType, from: body.from, to: body.to }; summary = `Rename field ${body.from}→${body.to} on ${body.objectType}`;
    } else if (body.op === 'promote_field') {
      if (!body.objectType || !body.field || !PROMOTABLE_TYPES.includes(body.pgType as PromotablePgType)) { this.invalid(res, req, requestId, `\`objectType\`, \`field\` required and \`pgType\` must be one of ${PROMOTABLE_TYPES.join(', ')}`); return; }
      input = { op: 'promote_field', objectType: body.objectType, field: body.field, pgType: body.pgType }; summary = `Promote field ${body.field} on ${body.objectType}`;
    } else {
      this.invalid(res, req, requestId, '`op` must be one of: define_type | rename_field | promote_field'); return;
    }
    const riskCategory = riskCategoryForActionKind('record.schema')!; // 'release'
    const action: TypedAction = { kind: 'record.schema', input, summary };
    try {
      // release-class + agent ⇒ always holds for an owner's approval (dial-relax deferred — no posture passed).
      const record = await new ActionApprovalRepository(this.db).create({
        workspaceId: req.ctx.workspaceId, requesterId: req.principal.id, action, riskCategory, gateLevel: 'approval',
        evidence: { summary }, expiresAt: approvalExpiry(),
      });
      res.status(202).json(ApiResponse.success({ status: 'held', approvalId: record.id, riskCategory }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, `request schema ${body.op}`); }
  }

  // POST /v1/workspaces/:id/records/:objectType  { fields, status? }
  async createRecord(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const objectType = String(req.params.objectType);
      const workspaceId = req.ctx?.workspaceId ?? '';
      const { fields, status } = (req.body ?? {}) as { fields?: Record<string, unknown>; status?: string };
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
        this.invalid(res, req, requestId, '`fields` object is required'); return;
      }
      const { review } = await this.gate.guardWrite(req.principal!, workspaceId, `create ${objectType} record`);
      // F4: a reviewed write's audit row commits INSIDE the write txn (recordId is injected there).
      const audit = review ? this.gate.auditIntent(req.principal!, AUDIT_PRIMITIVES.RECORD_CREATE, { objectType, summary: `create ${objectType}` }) : undefined;
      const rec = await this.create.execute({ objectType, fields, status: status ?? null, principalId: req.principal?.id ?? null, audit });
      this.live.emit(workspaceId, objectType, rec.id, 'create');
      res.status(201).json(ApiResponse.success(rec, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'create record'); }
  }

  // POST /v1/workspaces/:id/records/:objectType/bulk  { rows: [fields, ...] }  → CSV import / bulk create.
  // Best-effort per row: valid rows are created, invalid rows reported with their index + reason (import 98
  // of 100, say which 2 failed). One gate decision + one audit for the batch (records are data-risk —
  // a human self-authorizes; an agent's import is reviewed + audited once). Cap 1000/request (FE chunks).
  async bulkCreateRecords(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const objectType = String(req.params.objectType);
      const workspaceId = req.ctx?.workspaceId ?? '';
      const { rows } = (req.body ?? {}) as { rows?: unknown };
      if (!Array.isArray(rows) || rows.length === 0) { this.invalid(res, req, requestId, '`rows` must be a non-empty array'); return; }
      if (rows.length > 1000) { this.invalid(res, req, requestId, 'at most 1000 rows per import request'); return; }
      if (!rows.every((r) => r != null && typeof r === 'object' && !Array.isArray(r))) { this.invalid(res, req, requestId, 'each row must be a fields object'); return; }
      // Fail fast on an unknown type — one clear error instead of N identical row failures.
      const ot = await this.repo.getObjectType(objectType);
      if (!ot) { this.invalid(res, req, requestId, `unknown object_type "${objectType}"`); return; }
      // §7.1 — same fast-fail for a managed type (each row would throw ManagedObjectTypeError anyway).
      if (ot.managed) {
        res.status(403).json(ApiResponse.forbiddenProblem(`object_type "${objectType}" is managed by a platform module — import goes through its own surface, not the records API`, req.path, requestId));
        return;
      }
      const { review } = await this.gate.guardWrite(req.principal!, workspaceId, `import ${rows.length} ${objectType} records`);
      let created = 0;
      const failed: { index: number; error: string }[] = [];
      for (let i = 0; i < rows.length; i++) {
        try {
          await this.create.execute({ objectType, fields: rows[i] as Record<string, unknown>, principalId: req.principal?.id ?? null });
          created++;
        } catch (err) { failed.push({ index: i, error: (err as Error)?.message || 'invalid row' }); }
      }
      if (review && created > 0) {
        await this.gate.auditWrite(req.principal!, workspaceId, AUDIT_PRIMITIVES.RECORD_CREATE, { objectType, summary: `import ${created} ${objectType}`, count: created });
      }
      if (created > 0) this.live.emit(workspaceId, objectType, null, 'create');
      res.status(200).json(ApiResponse.success({ created, failed, total: rows.length }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'bulk create records'); }
  }

  // GET /v1/workspaces/:id/records/:objectType?filter=field:op:value&match=all|any&q=text&sort=field&dir=asc&limit=&cursor=
  async queryRecords(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const objectType = String(req.params.objectType);
      const q = req.query as Record<string, unknown>;
      const filters = this.parseFilters(q.filter);
      const match = this.parseMatch(q.match);
      const search = typeof q.q === 'string' && q.q.trim() ? q.q.trim() : undefined;
      const sort = this.parseSort(q.sort, q.dir);
      const rawLimit = q.limit != null ? Number(q.limit) : undefined;
      const cursor = typeof q.cursor === 'string' ? q.cursor : null;
      const page = await this.query.execute({ objectType, filters, match, search, sort, limit: Number.isFinite(rawLimit) ? rawLimit : undefined, cursor });
      res.status(200).json(ApiResponse.success(page, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'query records'); }
  }

  // GET /v1/workspaces/:id/records/:objectType/:recordId
  async getRecord(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const id = String(req.params.recordId);
      const rec = await this.get.execute(id, { withComputed: true });
      if (!rec || rec.objectType !== String(req.params.objectType)) { this.notFound(res, req, requestId, 'record', id); return; }
      res.status(200).json(ApiResponse.success(rec, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'get record'); }
  }

  // PATCH /v1/workspaces/:id/records/:objectType/:recordId  { fields }
  async updateRecord(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const id = String(req.params.recordId);
      const objectType = String(req.params.objectType);
      const workspaceId = req.ctx?.workspaceId ?? '';
      const { fields, expectedUpdatedAt } = (req.body ?? {}) as { fields?: Record<string, unknown>; expectedUpdatedAt?: string };
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
        this.invalid(res, req, requestId, '`fields` object is required'); return;
      }
      const { review } = await this.gate.guardWrite(req.principal!, workspaceId, `update ${objectType} record`);
      // F4: a reviewed write's audit row commits INSIDE the write txn (atomic with the update).
      const audit = review ? this.gate.auditIntent(req.principal!, AUDIT_PRIMITIVES.RECORD_UPDATE, { objectType, recordId: id, summary: `update ${objectType}` }) : undefined;
      // expectedUpdatedAt (optional) = the version the client loaded → optimistic concurrency (§7.3): a stale
      // pin returns 409 instead of clobbering a newer edit. Absent → last-write-wins (back-compat).
      const rec = await this.update.execute(objectType, id, fields, req.principal?.id ?? null, audit, typeof expectedUpdatedAt === 'string' ? expectedUpdatedAt : undefined);
      if (!rec) { this.notFound(res, req, requestId, 'record', id); return; } // not found OR wrong-type URL
      this.live.emit(workspaceId, objectType, id, 'update');
      res.status(200).json(ApiResponse.success(rec, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'update record'); }
  }

  // POST /v1/workspaces/:id/records/:objectType/:recordId/revoke  { eventId }
  // Undo a recorded edit — the timeline "Revoke" affordance (R4 §2.3). A compensating write, so it's
  // gated + audited like any record write. Returns { revoked, reverted[], skipped[], reason? }.
  async revokeEvent(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const objectType = String(req.params.objectType);
      const recordId = String(req.params.recordId);
      const workspaceId = req.ctx?.workspaceId ?? '';
      const { eventId } = (req.body ?? {}) as { eventId?: unknown };
      if (typeof eventId !== 'string' || !eventId) { this.invalid(res, req, requestId, '`eventId` is required'); return; }
      const { review } = await this.gate.guardWrite(req.principal!, workspaceId, `revoke ${objectType} edit`);
      const result = await this.revoke.execute(objectType, recordId, eventId, req.principal?.id ?? null);
      if (result === null) { this.notFound(res, req, requestId, 'record', recordId); return; }
      if (review && result.revoked) {
        await this.gate.auditWrite(req.principal!, workspaceId, AUDIT_PRIMITIVES.RECORD_UPDATE, { objectType, recordId, summary: `revoke edit (event ${eventId})` });
      }
      if (result.revoked) this.live.emit(workspaceId, objectType, recordId, 'update');
      res.status(200).json(ApiResponse.success(result, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'revoke record edit'); }
  }

  // record DELETE intentionally not exposed (§8; destructive erasure is §7.4).

  // ── relations + timeline (P0.4, §4/§2.4) ────────────────────────────────────

  /** Fetch :recordId and require its REAL type to match the :objectType URL segment (M1 pattern). */
  private async matchedRecord(req: AuthzRequest): Promise<RecordRow | null> {
    const rec = await this.repo.getRecord(String(req.params.recordId));
    return rec && rec.objectType === String(req.params.objectType) ? rec : null;
  }

  // GET /v1/workspaces/:id/records/:objectType/:recordId/links?kind=&dir=&limit=
  async listLinks(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const rec = await this.matchedRecord(req);
      if (!rec) { this.notFound(res, req, requestId, 'record', String(req.params.recordId)); return; }
      const q = req.query as Record<string, unknown>;
      const direction = q.dir === 'out' ? 'out' : q.dir === 'in' ? 'in' : 'both';
      const links = await this.repo.listLinks(rec.id, {
        kind: typeof q.kind === 'string' && q.kind ? q.kind : undefined,
        direction,
        limit: q.limit != null && Number.isFinite(Number(q.limit)) ? Number(q.limit) : undefined,
      });
      res.status(200).json(ApiResponse.success({ links }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'list links'); }
  }

  // POST /v1/workspaces/:id/records/:objectType/:recordId/links  { relation_kind, to_record_id, payload? }
  async linkRecord(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const objectType = String(req.params.objectType);
      const workspaceId = req.ctx?.workspaceId ?? '';
      const { relation_kind, to_record_id, payload } = (req.body ?? {}) as { relation_kind?: string; to_record_id?: string; payload?: Record<string, unknown> };
      if (!relation_kind || !to_record_id) { this.invalid(res, req, requestId, '`relation_kind` and `to_record_id` are required'); return; }
      const rec = await this.matchedRecord(req);
      if (!rec) { this.notFound(res, req, requestId, 'record', String(req.params.recordId)); return; }
      const { review } = await this.gate.guardWrite(req.principal!, workspaceId, `link ${objectType} record`);
      const out = await this.repo.linkRecords(relation_kind, rec.id, to_record_id, payload);
      if (review) await this.gate.auditWrite(req.principal!, workspaceId, AUDIT_PRIMITIVES.RECORD_LINK, { objectType, recordId: rec.id, toRecordId: to_record_id, relationKind: relation_kind, op: 'add' });
      if (out.created) this.live.emit(workspaceId, objectType, rec.id, 'link');
      res.status(out.created ? 201 : 200).json(ApiResponse.success(out, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'link record'); }
  }

  // DELETE /v1/workspaces/:id/records/:objectType/:recordId/links/:relationKind/:toRecordId
  async unlinkRecord(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const objectType = String(req.params.objectType);
      const workspaceId = req.ctx?.workspaceId ?? '';
      const relationKind = String(req.params.relationKind);
      const toRecordId = String(req.params.toRecordId);
      const rec = await this.matchedRecord(req);
      if (!rec) { this.notFound(res, req, requestId, 'record', String(req.params.recordId)); return; }
      const { review } = await this.gate.guardWrite(req.principal!, workspaceId, `unlink ${objectType} record`);
      const removed = await this.repo.unlinkRecords(relationKind, rec.id, toRecordId);
      if (!removed) { this.notFound(res, req, requestId, 'link', `${relationKind}/${toRecordId}`); return; }
      if (review) await this.gate.auditWrite(req.principal!, workspaceId, AUDIT_PRIMITIVES.RECORD_LINK, { objectType, recordId: rec.id, toRecordId, relationKind, op: 'remove' });
      this.live.emit(workspaceId, objectType, rec.id, 'link');
      res.status(200).json(ApiResponse.success({ removed: true }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'unlink record'); }
  }

  /** Resolve a raw actor principal id → the wire EventActor. An id present but not resolvable (e.g. a
   *  former member) → a neutral 'Someone' rather than guessing a kind. */
  private toActor(actors: Map<string, { kind: 'human' | 'agent'; label: string }>, id: string | null): EventActor | null {
    if (!id) return null;
    const r = actors.get(id);
    return r ? { id, kind: r.kind, label: r.label } : { id, kind: 'human', label: 'Someone' };
  }

  // GET /v1/workspaces/:id/records/:objectType/:recordId/events?limit=&cursor=
  // Resolves each event's actor server-side (the FE can't: the agent roster is keyed by agent_id, not
  // the principal id an event carries — so an agent actor would mislabel as a human).
  async listEvents(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const rec = await this.matchedRecord(req);
      if (!rec) { this.notFound(res, req, requestId, 'record', String(req.params.recordId)); return; }
      const q = req.query as Record<string, unknown>;
      const page = await this.repo.listEvents(rec.id, {
        limit: q.limit != null && Number.isFinite(Number(q.limit)) ? Number(q.limit) : undefined,
        cursor: typeof q.cursor === 'string' && q.cursor ? q.cursor : null,
      });
      const actors = await this.repo.resolveActors(page.items.map((e) => e.actorPrincipalId).filter((x): x is string => !!x));
      const items = page.items.map((e) => ({ id: e.id, kind: e.kind, actor: this.toActor(actors, e.actorPrincipalId), payload: e.payload, at: e.at }));
      res.status(200).json(ApiResponse.success({ items, nextCursor: page.nextCursor }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'list events'); }
  }

  // GET /v1/workspaces/:id/records/activity?actor=agent|all&cursor=&limit= → workspace-wide recent
  // timeline, newest-first (R4 review & revoke feed). Defaults to the AGENT lens (the governance view).
  // Each actor is resolved server-side (the FE can't map a principal id to agent-vs-human).
  async listActivity(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const q = req.query as Record<string, unknown>;
      const agentOnly = q.actor !== 'all'; // default: agents only
      const cursor = typeof q.cursor === 'string' && q.cursor ? q.cursor : null;
      const limit = q.limit != null && Number.isFinite(Number(q.limit)) ? Number(q.limit) : undefined;
      const page = await this.repo.listActivity({ agentOnly, cursor, limit });
      const actors = await this.repo.resolveActors(page.items.map((e) => e.actorPrincipalId).filter((x): x is string => !!x));
      const items = page.items.map((e) => ({ id: e.id, recordId: e.recordId, objectType: e.objectType, kind: e.kind, actor: this.toActor(actors, e.actorPrincipalId), payload: e.payload, at: e.at }));
      res.status(200).json(ApiResponse.success({ items, nextCursor: page.nextCursor }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'list activity'); }
  }

  // GET /v1/workspaces/:id/records/:objectType/provenance?ids=a,b,c → last-writer per record (resolved).
  async listProvenance(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const raw = (req.query as Record<string, unknown>).ids;
      const ids = (typeof raw === 'string' ? raw.split(',') : Array.isArray(raw) ? raw.map(String) : [])
        .map((s) => s.trim()).filter(Boolean).slice(0, 500); // cap the batch
      const writers = await this.repo.lastWriters(ids);
      const actors = await this.repo.resolveActors(writers.map((w) => w.actorPrincipalId).filter((x): x is string => !!x));
      const provenance = writers.map((w) => ({ recordId: w.recordId, actor: this.toActor(actors, w.actorPrincipalId), at: w.at }));
      res.status(200).json(ApiResponse.success({ provenance }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'list provenance'); }
  }

  // POST /v1/workspaces/:id/records/:objectType/:recordId/comments  { body }
  async addComment(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const objectType = String(req.params.objectType);
      const workspaceId = req.ctx?.workspaceId ?? '';
      const raw = (req.body ?? {}) as { body?: unknown };
      const body = typeof raw.body === 'string' ? raw.body.trim() : '';
      if (!body || body.length > 4000) { this.invalid(res, req, requestId, '`body` is required (1–4000 chars)'); return; }
      const rec = await this.matchedRecord(req);
      if (!rec) { this.notFound(res, req, requestId, 'record', String(req.params.recordId)); return; }
      const { review } = await this.gate.guardWrite(req.principal!, workspaceId, `comment on ${objectType} record`);
      const ok = await this.repo.addEvent(rec.id, 'comment', req.principal?.id ?? null, { body });
      if (!ok) { this.notFound(res, req, requestId, 'record', rec.id); return; }
      if (review) await this.gate.auditWrite(req.principal!, workspaceId, AUDIT_PRIMITIVES.RECORD_COMMENT, { objectType, recordId: rec.id, summary: 'comment' });
      this.live.emit(workspaceId, objectType, rec.id, 'comment');
      res.status(201).json(ApiResponse.success({ commented: true }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'comment on record'); }
  }

  // ── saved views (§2.5) ──────────────────────────────────────────────────────
  // Presentation prefs, not domain data → member-gated, no autonomy-gate/audit (a view touches no
  // money or record data). `config` is opaque (the frontend owns its shape); we only check it's an object.

  // GET /v1/workspaces/:id/records/:objectType/views
  async listViews(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const views = await this.repo.listViews(String(req.params.objectType));
      res.status(200).json(ApiResponse.success({ views }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'list views'); }
  }

  // POST /v1/workspaces/:id/records/:objectType/views  { kind, config? }
  async createView(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const objectType = String(req.params.objectType);
      const { kind, config } = (req.body ?? {}) as { kind?: unknown; config?: unknown };
      if (typeof kind !== 'string' || !(VIEW_KINDS as readonly string[]).includes(kind)) {
        this.invalid(res, req, requestId, `\`kind\` must be one of: ${VIEW_KINDS.join(', ')}`); return;
      }
      if (config !== undefined && !isPlainObject(config)) { this.invalid(res, req, requestId, '`config` must be an object'); return; }
      const view = await this.repo.createView({ objectType, kind: kind as ViewKind, config: (config as Record<string, unknown>) ?? {}, principalId: req.principal?.id ?? null });
      res.status(201).json(ApiResponse.success(view, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'create view'); }
  }

  // PATCH /v1/workspaces/:id/records/:objectType/views/:viewId  { kind?, config? }
  async updateView(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const viewId = String(req.params.viewId);
      const { kind, config } = (req.body ?? {}) as { kind?: unknown; config?: unknown };
      if (kind !== undefined && (typeof kind !== 'string' || !(VIEW_KINDS as readonly string[]).includes(kind))) {
        this.invalid(res, req, requestId, `\`kind\` must be one of: ${VIEW_KINDS.join(', ')}`); return;
      }
      if (config !== undefined && !isPlainObject(config)) { this.invalid(res, req, requestId, '`config` must be an object'); return; }
      if (kind === undefined && config === undefined) { this.invalid(res, req, requestId, 'provide `kind` and/or `config` to update'); return; }
      const view = await this.repo.updateView(viewId, { kind: kind as ViewKind | undefined, config: config as Record<string, unknown> | undefined });
      if (!view) { this.notFound(res, req, requestId, 'view', viewId); return; }
      res.status(200).json(ApiResponse.success(view, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'update view'); }
  }

  // DELETE /v1/workspaces/:id/records/:objectType/views/:viewId
  async deleteView(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const viewId = String(req.params.viewId);
      const removed = await this.repo.deleteView(viewId);
      if (!removed) { this.notFound(res, req, requestId, 'view', viewId); return; }
      res.status(200).json(ApiResponse.success({ removed: true }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'delete view'); }
  }

  // ── query-param parsing ──
  // `filter=field:value` (legacy = eq) · `filter=field:op:value` (operator) · `filter=field:empty` (valueless op).
  // Operator form is recognised only when the segment after the field is a KNOWN op — otherwise the whole
  // remainder is the value, so legacy filters and colon-bearing values (urls, timestamps) still parse.
  private parseFilters(raw: unknown): RecordFilter[] {
    const out: RecordFilter[] = [];
    const items = raw == null ? [] : Array.isArray(raw) ? raw : [raw];
    for (const it of items) {
      const s = String(it);
      const i = s.indexOf(':');
      if (i <= 0) throw new Error('invalid filter format (expected "field:value" or "field:op:value")'); // surface, don't silently drop
      const field = s.slice(0, i);
      const rest = s.slice(i + 1);
      const j = rest.indexOf(':');
      if (j > 0 && FILTER_OP_SET.has(rest.slice(0, j))) {
        out.push({ field, op: rest.slice(0, j) as FilterOp, value: rest.slice(j + 1) });
      } else if (VALUELESS_OPS.has(rest)) {
        out.push({ field, op: rest as FilterOp });        // "field:empty" / "field:notempty"
      } else {
        out.push({ field, value: rest });                  // legacy short form → eq
      }
    }
    return out;
  }
  private parseMatch(raw: unknown): FilterMatch { return raw === 'any' ? 'any' : 'all'; }
  private parseSort(sort: unknown, dir: unknown): RecordSort | undefined {
    if (typeof sort !== 'string' || !sort) return undefined;
    return { field: sort, dir: dir === 'desc' ? 'desc' : 'asc' };
  }
}
