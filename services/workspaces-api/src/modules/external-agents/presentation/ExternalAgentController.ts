// 🔴 PRESENTATION LAYER — external / BYO agent bind surface (next-UX P4). Simple CRUD → controller
// calls the repository directly (like MembershipController/GoalController), no pass-through use-case.
// Every route already ran requireRole + workspaceContext, so RLS is bound.
//
// 🔒 The load-bearing P4 security gate lives HERE: the endpoint URL is SSRF-validated at BIND-TIME via
// assertPublicUrl (the OWASP DNS-pinned guard the web module already proves — the spec's
// `assertSafeRemoteUrl`) BEFORE any row is written, so a binding can never name a private/internal/
// metadata target. (Dispatch re-validates at connect-time; that's a later slice.)

import { Response } from 'express';
import { ApiResponse, approvalExpiry, type AuthzRequest, type Database, type TypedAction } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';
import type { Logger } from 'winston';
import type { ExternalAgentRepository } from '../domain/ExternalAgentRepository';
import type { ExternalAgent } from '../domain/types';
import { assertPublicUrl } from '../../web/ssrf';
import { ActionApprovalRepository } from '../../approvals/ActionApprovalRepository';

export class ExternalAgentController {
  constructor(
    private readonly repo: ExternalAgentRepository,
    private readonly logger: Logger,
    private readonly db: Database, // AGENT-CAPABILITY Phase 6 — persist agent-requested register/revoke approvals
  ) {}

  private view(a: ExternalAgent) {
    // No secrets exist on the row (P4 invariant) — the whole entity is safe to expose.
    return {
      id: a.id,
      label: a.label,
      endpointUrl: a.endpointUrl,
      grantedTools: a.grantedTools,
      status: a.status,
      createdByPrincipalId: a.createdByPrincipalId,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
      revokedAt: a.revokedAt,
    };
  }

  private invalid(res: Response, req: AuthzRequest, requestId: string, detail: string): void {
    res.status(422).json(ApiResponse.validationProblem(detail, req.path, [], requestId));
  }

  async registerAgent(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const { label, endpointUrl, grantedTools } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof label !== 'string' || !label.trim()) { this.invalid(res, req, requestId, '`label` is required'); return; }
      if (label.length > 255) { this.invalid(res, req, requestId, '`label` must be <= 255 characters'); return; }
      if (typeof endpointUrl !== 'string' || !endpointUrl.trim()) { this.invalid(res, req, requestId, '`endpointUrl` is required'); return; }
      let tools: string[] = [];
      if (grantedTools !== undefined) {
        if (!Array.isArray(grantedTools) || grantedTools.some((t) => typeof t !== 'string')) {
          this.invalid(res, req, requestId, '`grantedTools` must be an array of strings'); return;
        }
        tools = grantedTools as string[];
      }

      // 🔒 BIND-TIME SSRF GATE — reject loopback/RFC-1918/link-local/metadata/DNS-rebind BEFORE storing.
      try {
        await assertPublicUrl(endpointUrl.trim());
      } catch (e) {
        this.invalid(res, req, requestId, `\`endpointUrl\` rejected: ${(e as Error).message}`);
        return;
      }

      const agent = await this.repo.register({
        label: label.trim(),
        endpointUrl: endpointUrl.trim(),
        grantedTools: tools,
        createdByPrincipalId: req.principal?.id ?? null,
      });
      res.status(201).json(ApiResponse.success({ externalAgent: this.view(agent) }, requestId));
    } catch (err) {
      this.logger.error('Failed to register external agent', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to register external agent', req.path, requestId));
    }
  }

  // POST /v1/workspaces/:id/external-agents/request  { op, ... }  — AGENT-CAPABILITY-GAP-AUDIT Phase 6.
  // Agent-callable (member floor); AGENT-ONLY inside. Registering/revoking a BYO agent is powerful +
  // outward-facing → it HOLDS an external_agent.manage approval an admin approves (register → org,
  // revoke → access); ActionApprovalService's executor then applies it (re-running the SSRF guard on
  // register). Humans keep the admin-gated /external-agents routes. The SSRF check ALSO runs here so a
  // private/internal/metadata URL never raises a card.
  async requestAgentChange(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
    if (req.principal.type !== 'agent') {
      res.status(403).json(ApiResponse.forbiddenProblem('external-agent changes by a human go through the admin-gated /external-agents routes; this path is for agent requests', req.path, requestId)); return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const op = body.op === 'revoke' ? 'revoke' : body.op === 'register' ? 'register' : '';
    let input: Record<string, unknown>; let summary: string; let riskCategory: 'org' | 'access';
    if (op === 'register') {
      const { label, endpointUrl, grantedTools } = body;
      if (typeof label !== 'string' || !label.trim()) { this.invalid(res, req, requestId, '`label` is required'); return; }
      if (label.length > 255) { this.invalid(res, req, requestId, '`label` must be <= 255 characters'); return; }
      if (typeof endpointUrl !== 'string' || !endpointUrl.trim()) { this.invalid(res, req, requestId, '`endpointUrl` is required'); return; }
      let tools: string[] = [];
      if (grantedTools !== undefined) {
        if (!Array.isArray(grantedTools) || grantedTools.some((t) => typeof t !== 'string')) { this.invalid(res, req, requestId, '`grantedTools` must be an array of strings'); return; }
        tools = grantedTools as string[];
      }
      try { await assertPublicUrl(endpointUrl.trim()); } catch (e) { this.invalid(res, req, requestId, `\`endpointUrl\` rejected: ${(e as Error).message}`); return; }
      input = { op, label: label.trim(), endpointUrl: endpointUrl.trim(), grantedTools: tools }; summary = `Register external agent "${label.trim()}"`; riskCategory = 'org';
    } else if (op === 'revoke') {
      const { externalAgentId } = body;
      if (typeof externalAgentId !== 'string' || !externalAgentId.trim()) { this.invalid(res, req, requestId, '`externalAgentId` is required'); return; }
      input = { op, externalAgentId: externalAgentId.trim() }; summary = `Revoke external agent ${externalAgentId.trim()}`; riskCategory = 'access';
    } else {
      this.invalid(res, req, requestId, '`op` must be register | revoke'); return;
    }
    const action: TypedAction = { kind: 'external_agent.manage', input, summary };
    try {
      const record = await new ActionApprovalRepository(this.db).create({
        workspaceId: req.ctx.workspaceId, requesterId: req.principal.id, action, riskCategory, gateLevel: 'approval',
        evidence: { summary }, expiresAt: approvalExpiry(),
      });
      res.status(202).json(ApiResponse.success({ status: 'held', approvalId: record.id, riskCategory }, requestId));
    } catch (err) {
      this.logger.error('Failed to request external-agent change', { error: (err as Error).message, requestId, op });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to request external-agent change', req.path, requestId));
    }
  }

  async listAgents(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const agents = await this.repo.list();
      res.status(200).json(ApiResponse.success({ externalAgents: agents.map((a) => this.view(a)) }, requestId));
    } catch (err) {
      this.logger.error('Failed to list external agents', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list external agents', req.path, requestId));
    }
  }

  async getAgent(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const agent = await this.repo.findById(req.params.externalAgentId);
      if (!agent) { res.status(404).json(ApiResponse.notFoundProblem('external agent', req.params.externalAgentId, req.path, requestId)); return; }
      res.status(200).json(ApiResponse.success({ externalAgent: this.view(agent) }, requestId));
    } catch (err) {
      this.logger.error('Failed to get external agent', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get external agent', req.path, requestId));
    }
  }

  async revokeAgent(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const agent = await this.repo.revoke(req.params.externalAgentId);
      if (!agent) { res.status(404).json(ApiResponse.notFoundProblem('external agent', req.params.externalAgentId, req.path, requestId)); return; }
      res.status(200).json(ApiResponse.success({ externalAgent: this.view(agent) }, requestId));
    } catch (err) {
      this.logger.error('Failed to revoke external agent', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to revoke external agent', req.path, requestId));
    }
  }
}
