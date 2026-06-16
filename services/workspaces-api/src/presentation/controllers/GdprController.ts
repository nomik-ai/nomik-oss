// 🔴 PRESENTATION LAYER - GDPR primitives (workspace-scoped, owner-gated).
//
// GET  /workspaces/:id/export → JSON snapshot (RLS-scoped reads).
// POST /workspaces/:id/erase  → hard-delete workspace + cascades + sandbox rows.
//
// Both are owner-gated (workspace.delete is human-only at the owner tier per the
// parity contract). NATS streams + per-workspace filesystem tree are erased by the
// runtime/NATS isolation track — flagged in the response notes.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import type { GdprRepository } from '../../domain/repositories/GdprRepository';
import type { AuditLogService } from '../../modules/audit';
import { AUDIT_PRIMITIVES } from '../../modules/audit';

export class GdprController {
  constructor(
    private readonly gdpr: GdprRepository,
    private readonly logger: Logger,
    private readonly audit: AuditLogService
  ) {}

  async exportWorkspace(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const bundle = await this.gdpr.exportWorkspace(workspaceId);
      void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.GDPR_EXPORT, ctx: {} });
      res
        .status(200)
        .setHeader('Content-Disposition', `attachment; filename="workspace-${workspaceId}.json"`)
        .json(ApiResponse.success(bundle, requestId));
    } catch (error: any) {
      const workspaceId = req.ctx?.workspaceId;
      if (workspaceId) void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.GDPR_EXPORT, ctx: { error: error.message }, outcome: 'error' });
      this.logger.error('Failed to export workspace', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to export workspace', req.path, requestId));
    }
  }

  async eraseWorkspace(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const summary = await this.gdpr.eraseWorkspace(workspaceId);
      if (summary.counts.workspaceRows === 0) {
        res.status(404).json(ApiResponse.notFoundProblem('Workspace', workspaceId, req.path, requestId));
        return;
      }
      // Audit survives erase — migration 070 has no FK to workspaces, so the
      // row persists past the workspace's deletion for compliance. `notes` is
      // included so any best-effort plane that didn't fully drop (P1-20 runtime
      // teardown failure, NATS/files/network) is durably recorded for the operator.
      void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.GDPR_ERASE, ctx: { counts: summary.counts, notes: summary.notes } });
      res.status(200).json(ApiResponse.success(summary, requestId));
    } catch (error: any) {
      const workspaceId = req.ctx?.workspaceId;
      if (workspaceId) void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.GDPR_ERASE, ctx: { error: error.message }, outcome: 'error' });
      this.logger.error('Failed to erase workspace', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to erase workspace', req.path, requestId));
    }
  }
}
