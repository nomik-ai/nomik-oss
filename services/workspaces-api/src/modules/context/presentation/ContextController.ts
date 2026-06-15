// 🔴 PRESENTATION LAYER — C0 Context Manager HTTP surface (CM3).
//
// Mounted at /v1/workspaces/:id/context/* (routes.ts). The Context Manager lives in the
// owner's PRIVATE space — it is the home of the master graph (CM3 crumb). Lifecycle ops
// (create · update · archive · merge · split · discover) are OWNER-gated; reads + membership
// tagging are member-gated (the owner is a member of their own space). Agents NEVER read the
// graph through these endpoints — that is the projection read path (project(), F3/F4); these
// are the human's management surface. Domain errors map to 422/404/409; everything else 500.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, type AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import type { ContextRepository } from '../domain/ContextRepository';
import type {
  CreateContextUseCase, UpdateContextUseCase, ArchiveContextUseCase,
  MergeContextsUseCase, SplitContextUseCase, DiscoverAndProposeContextsUseCase,
} from '../application/ContextUseCases';
import type { ContextStatus, ContextKind } from '../domain/types';
import { CONTEXT_STATUSES, CONTEXT_KINDS } from '../domain/types';
import type { ThreadMeta, SenderIdentity } from '../application/DiscoverContexts';
import { autoNameContexts } from '../application/AutoNameContexts';
import { DeepSeekContextNamer } from '../infrastructure/DeepSeekContextNamer';

// The relation roles the owner may set (= the RelationRole union in domain/sweep.ts) — the validation gate.
const RELATION_ROLES = new Set(['personal', 'customer', 'vendor', 'contact', 'bulk']);

export class ContextController {
  constructor(
    private readonly create: CreateContextUseCase,
    private readonly update: UpdateContextUseCase,
    private readonly archive: ArchiveContextUseCase,
    private readonly merge: MergeContextsUseCase,
    private readonly split: SplitContextUseCase,
    private readonly discover: DiscoverAndProposeContextsUseCase,
    private readonly repo: ContextRepository,
    private readonly logger: Logger,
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
    if (name === 'ContextValidationError') { this.invalid(res, req, requestId, msg); return; }
    if (/not found in this workspace/.test(msg)) { this.notFound(res, req, requestId, 'record or context', ''); return; }
    if (code === '23505') { // unique violation — a live context already holds this label
      res.status(409).json(ApiResponse.conflictProblem('context', 'label', msg, req.path, requestId)); return;
    }
    if (code === '23503') { // FK — a referenced record/context does not exist
      this.notFound(res, req, requestId, 'record or context', ''); return;
    }
    if (code === '23514' || code === '22P02') { // check_violation / invalid uuid text → client mistake
      this.invalid(res, req, requestId, msg); return;
    }
    this.logger.error?.(`context.${op}.error`, { error: msg, code });
    res.status(500).json(ApiResponse.internalServerProblem(`Failed to ${op}`, req.path, requestId));
  }

  // ── Context node CRUD ────────────────────────────────────────────────────────
  // POST /context/contexts  { kind, label, sensitivityDefault?, status?, workspaceRef? }
  async createContext(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const { kind, label, sensitivityDefault, status, workspaceRef } = (req.body ?? {}) as Record<string, unknown>;
      const ctx = await this.create.execute({
        kind, label, sensitivityDefault, status,
        workspaceRef: (workspaceRef as string | null) ?? null,
        ownerPrincipalId: req.principal?.type === 'human' ? req.principal.id : null,
        principalId: req.principal?.id ?? null,
      });
      res.status(201).json(ApiResponse.success(ctx, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'create context'); }
  }

  // GET /context/contexts?status=&kind=&includeArchived=
  async listContexts(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const q = req.query as Record<string, unknown>;
      const status = typeof q.status === 'string' && (CONTEXT_STATUSES as readonly string[]).includes(q.status) ? q.status as ContextStatus : undefined;
      const kind = typeof q.kind === 'string' && (CONTEXT_KINDS as readonly string[]).includes(q.kind) ? q.kind as ContextKind : undefined;
      const includeArchived = q.includeArchived === 'true' || q.includeArchived === '1';
      const contexts = await this.repo.listContexts({ status, kind, includeArchived });
      res.status(200).json(ApiResponse.success({ contexts }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'list contexts'); }
  }

  // GET /context/contexts/:contextId
  async getContext(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const id = String(req.params.contextId);
      const ctx = await this.repo.getContext(id);
      if (!ctx) { this.notFound(res, req, requestId, 'context', id); return; }
      const memberCount = await this.repo.countMemberships(id);
      res.status(200).json(ApiResponse.success({ ...ctx, memberCount }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'get context'); }
  }

  // PATCH /context/contexts/:contextId  { label?, kind?, status?, sensitivityDefault?, workspaceRef? }
  async updateContext(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const id = String(req.params.contextId);
      const { label, kind, status, sensitivityDefault, workspaceRef } = (req.body ?? {}) as Record<string, unknown>;
      if (label === undefined && kind === undefined && status === undefined && sensitivityDefault === undefined && workspaceRef === undefined) {
        this.invalid(res, req, requestId, 'provide at least one field to update'); return;
      }
      const ctx = await this.update.execute(id, { label, kind, status, sensitivityDefault, workspaceRef: workspaceRef as string | null | undefined });
      if (!ctx) { this.notFound(res, req, requestId, 'context', id); return; }
      res.status(200).json(ApiResponse.success(ctx, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'update context'); }
  }

  // POST /context/contexts/name — P3 self-naming (Step 5 / Principle 1): name the PROPOSED contexts in
  // the person's own words via DeepSeek (the few — post-collapse, the hinge) and relabel them. No key →
  // a no-op that keeps the deterministic labels (honest emptiness). A name clash keeps the old label.
  async name(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const renamed = await autoNameContexts(this.repo, DeepSeekContextNamer.fromEnv(this.logger), { onlyUnnamed: false });
      res.status(200).json(ApiResponse.success({ renamed, contexts: await this.repo.listContexts({ includeArchived: false }) }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'name contexts'); }
  }

  // POST /context/contexts/:contextId/archive  { to?: 'dormant' | 'archived' }
  async archiveContext(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const id = String(req.params.contextId);
      const to = (req.body as { to?: unknown })?.to === 'dormant' ? 'dormant' : 'archived';
      const ctx = await this.archive.execute(id, to);
      if (!ctx) { this.notFound(res, req, requestId, 'context', id); return; }
      res.status(200).json(ApiResponse.success(ctx, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'archive context'); }
  }

  // POST /context/reset — DESTRUCTIVE: wipe this workspace's genesis graph + caches so the
  // onboarding sweep re-runs from scratch. Owner-gated; one atomic, workspace-scoped transaction.
  async resetGenesis(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const tables = await this.repo.resetGenesis();
      const deleted = tables.reduce((sum, t) => sum + t.deleted, 0);
      this.logger.warn?.('context.genesis_reset', { workspaceId: req.ctx?.workspaceId, deleted, tables });
      res.status(200).json(ApiResponse.success({ deleted, tables }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'reset genesis'); }
  }

  // GET /context/relations — the owner's relation-role overrides (email → what they are to you).
  async listRelations(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const overrides = await this.repo.listRelationOverrides();
      res.status(200).json(ApiResponse.success({ overrides }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'list relation overrides'); }
  }

  // POST /context/relations/:email  { relationRole } — correct what a sender is to you (durable).
  async setRelation(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const email = String(req.params.email || '').toLowerCase();
      const role = String((req.body as { relationRole?: unknown })?.relationRole ?? '');
      if (!email.includes('@')) { this.invalid(res, req, requestId, 'a valid email is required'); return; }
      if (!RELATION_ROLES.has(role)) { this.invalid(res, req, requestId, 'relationRole must be one of personal|customer|vendor|contact|bulk'); return; }
      await this.repo.setRelationOverride(email, role, req.principal?.id ?? null);
      res.status(200).json(ApiResponse.success({ email, relationRole: role }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'set relation override'); }
  }

  // POST /context/contexts/:contextId/merge  { targetId }
  async mergeContext(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const sourceId = String(req.params.contextId);
      const targetId = String((req.body as { targetId?: unknown })?.targetId ?? '');
      const out = await this.merge.execute(sourceId, targetId);
      if (!out) { this.notFound(res, req, requestId, 'context', `${sourceId} or ${targetId}`); return; }
      res.status(200).json(ApiResponse.success(out, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'merge contexts'); }
  }

  // POST /context/contexts/:contextId/split  { label, kind?, sensitivityDefault?, recordIds[] }
  async splitContext(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const sourceId = String(req.params.contextId);
      const { label, kind, sensitivityDefault, recordIds } = (req.body ?? {}) as Record<string, unknown>;
      const out = await this.split.execute(sourceId, {
        label, kind, sensitivityDefault, recordIds,
        ownerPrincipalId: req.principal?.type === 'human' ? req.principal.id : null,
        principalId: req.principal?.id ?? null,
      });
      if (!out) { this.notFound(res, req, requestId, 'context', sourceId); return; }
      res.status(201).json(ApiResponse.success(out, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'split context'); }
  }

  // POST /context/discover  { metas[], senders?[], myEmail, myName?, ownDomains?[], persist? }
  // The seam B0's RunSweepJob calls in-process; exposed over HTTP for the owner's manual
  // re-run + E2E tests. Bounded payload (the sweep keeps a METADATA map, not message bodies).
  async discoverContexts(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const metas = Array.isArray(body.metas) ? (body.metas as ThreadMeta[]) : [];
      const senders = Array.isArray(body.senders) ? (body.senders as SenderIdentity[]) : [];
      const myEmail = typeof body.myEmail === 'string' ? body.myEmail : '';
      if (!myEmail) { this.invalid(res, req, requestId, '`myEmail` is required (the owner is dropped from the graph)'); return; }
      if (metas.length === 0) { this.invalid(res, req, requestId, '`metas` must be a non-empty array of thread metadata'); return; }
      const out = await this.discover.execute(
        { metas, senders, myEmail, myName: typeof body.myName === 'string' ? body.myName : '', ownDomains: Array.isArray(body.ownDomains) ? (body.ownDomains as string[]) : [] },
        {
          persist: body.persist === true,
          ownerPrincipalId: req.principal?.type === 'human' ? req.principal.id : null,
          principalId: req.principal?.id ?? null,
        },
      );
      res.status(200).json(ApiResponse.success(out, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'discover contexts'); }
  }

  // ── Multi-membership (= contexts[] on records) ─────────────────────────────────
  // GET /context/contexts/:contextId/records?limit=
  async listRecordsInContext(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const id = String(req.params.contextId);
      const ctx = await this.repo.getContext(id);
      if (!ctx) { this.notFound(res, req, requestId, 'context', id); return; }
      const q = req.query as Record<string, unknown>;
      const limit = q.limit != null && Number.isFinite(Number(q.limit)) ? Number(q.limit) : undefined;
      const recordIds = await this.repo.listRecordIdsInContext(id, { limit });
      res.status(200).json(ApiResponse.success({ recordIds }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'list records in context'); }
  }

  // GET /context/records/:recordId/contexts
  async listContextsForRecord(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const recordId = String(req.params.recordId);
      const contexts = await this.repo.listContextsForRecord(recordId);
      res.status(200).json(ApiResponse.success({ contexts }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'list contexts for record'); }
  }

  // PUT /context/records/:recordId/contexts  { contextIds[] }  — replace the membership set
  async setRecordContexts(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const recordId = String(req.params.recordId);
      const body = (req.body ?? {}) as { contextIds?: unknown };
      if (!Array.isArray(body.contextIds)) { this.invalid(res, req, requestId, '`contextIds` array is required'); return; }
      await this.repo.setRecordContexts(recordId, body.contextIds.map(String), req.principal?.id ?? null);
      const contexts = await this.repo.listContextsForRecord(recordId);
      res.status(200).json(ApiResponse.success({ contexts }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'set record contexts'); }
  }

  // POST /context/contexts/:contextId/records/:recordId  — add a membership
  async addMembership(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const contextId = String(req.params.contextId);
      const recordId = String(req.params.recordId);
      const out = await this.repo.addMembership(recordId, contextId, req.principal?.id ?? null);
      res.status(out.created ? 201 : 200).json(ApiResponse.success(out, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'add membership'); }
  }

  // DELETE /context/contexts/:contextId/records/:recordId  — remove a membership
  async removeMembership(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const contextId = String(req.params.contextId);
      const recordId = String(req.params.recordId);
      const removed = await this.repo.removeMembership(recordId, contextId);
      if (!removed) { this.notFound(res, req, requestId, 'membership', `${contextId}/${recordId}`); return; }
      res.status(200).json(ApiResponse.success({ removed: true }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'remove membership'); }
  }
}
