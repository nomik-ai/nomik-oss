// 🔴 PRESENTATION LAYER - Workspace Kill-switch Controller (G23 second half).
//
// Owner-only set/clear/get. workspace.delete is human-only per the parity contract,
// and pausing a workspace is the same severity (it halts every agent); the API gate
// is owner role + workspaceContext so a non-owner / cross-tenant request never gets here.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import type { KillswitchRepository } from '../../domain/repositories/KillswitchRepository';
import type { AuditLogService } from '../../modules/audit';
import { AUDIT_PRIMITIVES } from '../../modules/audit';

export class KillswitchController {
  constructor(
    private readonly switchRepo: KillswitchRepository,
    private readonly logger: Logger,
    private readonly audit: AuditLogService
  ) {}

  async get(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    try {
      const rec = await this.switchRepo.get(workspaceId);
      res.status(200).json(ApiResponse.success({ killswitch: rec }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to read killswitch', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read killswitch', req.path, requestId));
    }
  }

  async set(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    const principalId = req.principal?.id;
    if (!workspaceId || !principalId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    try {
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 1000) : null;
      const rec = await this.switchRepo.set(workspaceId, principalId, reason);
      if (!rec) {
        res.status(404).json(ApiResponse.notFoundProblem('Workspace', workspaceId, req.path, requestId));
        return;
      }
      void this.audit.emit({ workspaceId, principalId, primitive: AUDIT_PRIMITIVES.KILLSWITCH_TOGGLE, ctx: { active: true, reason } });
      res.status(200).json(ApiResponse.success({ killswitch: rec }, requestId));
    } catch (error: any) {
      if (workspaceId) void this.audit.emit({ workspaceId, principalId: principalId ?? null, primitive: AUDIT_PRIMITIVES.KILLSWITCH_TOGGLE, ctx: { active: true, error: error.message }, outcome: 'error' });
      this.logger.error('Failed to set killswitch', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to set killswitch', req.path, requestId));
    }
  }

  async clear(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    try {
      const rec = await this.switchRepo.clear(workspaceId);
      if (!rec) {
        res.status(404).json(ApiResponse.notFoundProblem('Workspace', workspaceId, req.path, requestId));
        return;
      }
      void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.KILLSWITCH_TOGGLE, ctx: { active: false } });
      res.status(200).json(ApiResponse.success({ killswitch: rec }, requestId));
    } catch (error: any) {
      if (workspaceId) void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.KILLSWITCH_TOGGLE, ctx: { active: false, error: error.message }, outcome: 'error' });
      this.logger.error('Failed to clear killswitch', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to clear killswitch', req.path, requestId));
    }
  }
}
