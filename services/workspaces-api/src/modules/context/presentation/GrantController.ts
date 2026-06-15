// 🔴 PRESENTATION LAYER — F5 Context Model: the ContextGrant management surface (CM5, §5, §10.4-b).
//
// The owner's door to grant / revoke / purge — "you may be aware of, and act within, THIS slice."
// Owner-gated (DC1: the human grants their own contexts). Creating/revoking a grant is an audited,
// consequential act; revoke is INSTANT (the projection re-reads effective grants live) and
// QUARANTINES derived knowledge for an explicit "purge now" (§10.4-b). FORCE-RLS bound to the workspace.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, type AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import { GrantValidationError, type PostgresContextGrantRepository } from '../infrastructure/PostgresContextGrantRepository';
import type { AuditLogService } from '../../audit/AuditLogService';
import { AUDIT_PRIMITIVES } from '../../audit/types';
import type { GrantDepth, GrantSensitivity, ActionCoupling, GrantScopeKind } from '@nomik/platform';

const SCOPE_KINDS = new Set<GrantScopeKind>(['workspace', 'agent', 'sub-agent']);
const DEPTHS = new Set<GrantDepth>(['coarse', 'entities', 'items', 'facts']);
const SENS = new Set<GrantSensitivity>(['normal', 'financial', 'personal', 'sensitive']);
const COUPLINGS = new Set<ActionCoupling>(['read-only', 'draft', 'act']);

export class GrantController {
  constructor(private readonly grants: PostgresContextGrantRepository, private readonly audit: AuditLogService | undefined, private readonly logger: Logger) {}

  private invalid(res: Response, req: AuthzRequest, id: string, detail: string): void {
    res.status(422).json(ApiResponse.validationProblem(detail, req.path, [], id));
  }

  private forbidden(res: Response, req: AuthzRequest, id: string, detail: string): void {
    res.status(403).json(ApiResponse.forbiddenProblem(detail, req.path, id));
  }

  // GET /context/grants — the live grant ledger (CM5 awareness table): every grant in the workspace,
  // active first. Member-readable (a workspace governance fact); the dials it carries are exactly what
  // the projection enforces, so the table can never disagree with the gate.
  async list(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const grants = await this.grants.listGrants();
      res.status(200).json(ApiResponse.success({ grants }, requestId));
    } catch (err) {
      this.logger.error?.('context.grant.list.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list context grants', req.path, requestId));
    }
  }

  // POST /context/grants  { toScopeKind, toScopeId, contexts[], depthCeiling?, sensitivityCeiling?, actionCoupling?, expiresAt? }
  async create(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const toScopeKind = b.toScopeKind as GrantScopeKind;
      const toScopeId = typeof b.toScopeId === 'string' ? b.toScopeId : '';
      const contexts = Array.isArray(b.contexts) ? b.contexts.map(String) : [];
      if (!SCOPE_KINDS.has(toScopeKind) || !toScopeId) { this.invalid(res, req, requestId, '`toScopeKind` (workspace|agent|sub-agent) and `toScopeId` are required'); return; }
      if (contexts.length === 0) { this.invalid(res, req, requestId, '`contexts` must be a non-empty array of context ids'); return; }
      if (b.depthCeiling !== undefined && !DEPTHS.has(b.depthCeiling as GrantDepth)) { this.invalid(res, req, requestId, '`depthCeiling` must be coarse|entities|items|facts'); return; }
      if (b.sensitivityCeiling !== undefined && !SENS.has(b.sensitivityCeiling as GrantSensitivity)) { this.invalid(res, req, requestId, '`sensitivityCeiling` must be normal|financial|personal|sensitive'); return; }
      if (b.actionCoupling !== undefined && !COUPLINGS.has(b.actionCoupling as ActionCoupling)) { this.invalid(res, req, requestId, '`actionCoupling` must be read-only|draft|act'); return; }
      // DC1: you may only grant contexts you OWN (or workspace-wide ones) — never another
      // member's context. Fences ownership inside the RLS-fenced workspace; 403 on violation.
      try {
        await this.grants.assertGrantableBy(req.principal?.type === 'human' ? req.principal.id : null, contexts);
      } catch (e) {
        if (e instanceof GrantValidationError) { this.forbidden(res, req, requestId, e.message); return; }
        throw e;
      }
      const grant = await this.grants.createGrant({
        fromPrincipalId: req.principal?.type === 'human' ? req.principal.id : null,
        toScope: { kind: toScopeKind, id: toScopeId },
        contexts,
        depthCeiling: b.depthCeiling as GrantDepth | undefined,
        sensitivityCeiling: b.sensitivityCeiling as GrantSensitivity | undefined,
        actionCoupling: b.actionCoupling as ActionCoupling | undefined,
        expiresAt: typeof b.expiresAt === 'string' ? b.expiresAt : null,
        principalId: req.principal?.id ?? null,
      });
      void this.audit?.emit({ workspaceId: req.ctx?.workspaceId ?? '', principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.CONTEXT_GRANT, ctx: { grantId: grant.id, toScope: grant.toScope, contexts: grant.contexts } });
      res.status(201).json(ApiResponse.success(grant, requestId));
    } catch (err) {
      this.logger.error?.('context.grant.create.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to create context grant', req.path, requestId));
    }
  }

  // POST /context/grants/:grantId/revoke — instant; quarantines derived knowledge (§10.4-b).
  async revoke(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const grantId = String(req.params.grantId);
      const out = await this.grants.revoke(grantId);
      if (!out) { res.status(404).json(ApiResponse.notFoundProblem('context_grant', grantId, req.path, requestId)); return; }
      void this.audit?.emit({ workspaceId: req.ctx?.workspaceId ?? '', principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.CONTEXT_GRANT_REVOKE, ctx: { grantId, quarantinedKnowledge: out.quarantinedKnowledge } });
      res.status(200).json(ApiResponse.success({ revoked: true, ...out }, requestId));
    } catch (err) {
      this.logger.error?.('context.grant.revoke.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to revoke context grant', req.path, requestId));
    }
  }

  // POST /context/grants/purge-quarantined — the §10.4-b "purge now" action.
  async purge(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const purged = await this.grants.purgeQuarantined();
      res.status(200).json(ApiResponse.success({ purged }, requestId));
    } catch (err) {
      this.logger.error?.('context.grant.purge.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to purge quarantined knowledge', req.path, requestId));
    }
  }
}
