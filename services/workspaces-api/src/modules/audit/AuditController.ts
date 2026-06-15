// 🔴 PRESENTATION LAYER - WS11 §4 audit log HTTP surface.
//
// GET /v1/workspaces/:id/audit            → list (owner-read-only)
// GET /v1/workspaces/:id/audit/:auditId   → one entry (owner-read-only)
//
// Both routes are guarded by requireRole('owner') + workspaceContext at the
// router. The controller never writes — internal modules emit via
// AuditLogService.emit() instead.

import type { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import type { AuditLogService } from './AuditLogService';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class AuditController {
  constructor(
    private readonly audit: AuditLogService,
    private readonly logger: Logger
  ) {}

  async list(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    try {
      const limitRaw = req.query.limit ? Number(req.query.limit) : undefined;
      const limit = Number.isFinite(limitRaw) ? (limitRaw as number) : undefined;
      const primitive =
        typeof req.query.primitive === 'string' ? req.query.primitive : undefined;
      const sinceRaw = typeof req.query.since === 'string' ? req.query.since : undefined;
      const since = sinceRaw ? new Date(sinceRaw) : undefined;
      if (since && Number.isNaN(since.getTime())) {
        res.status(422).json(
          ApiResponse.validationProblem('Invalid `since`', req.path, [
            { field: 'since', message: 'must be ISO-8601', code: 'INVALID_VALUE', value: sinceRaw },
          ], requestId)
        );
        return;
      }
      const entries = await this.audit.list(workspaceId, { primitive, since, limit });
      // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — resolve every principal id on
      // this page (the row actor + the connector decision-ledger's acting/bound principals) → names,
      // so the FE renders "on behalf of Alice · using Alice's Gmail" instead of UUIDs. Batched (one
      // round-trip); degrades to {} (FE falls back to the id) if the projection isn't migrated.
      const ids = new Set<string>();
      for (const e of entries) {
        if (e.principalId) ids.add(e.principalId);
        const ctx = e.ctx as Record<string, unknown> | undefined;
        for (const k of ['acting_principal_id', 'bound_principal_id']) {
          const v = ctx?.[k];
          if (typeof v === 'string' && v) ids.add(v);
        }
      }
      const principals = await this.audit.resolvePrincipalNames([...ids]);
      res.status(200).json(ApiResponse.success({ entries, principals }, requestId));
    } catch (error: any) {
      this.logger.error?.('Failed to list audit entries', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list audit entries', req.path, requestId));
    }
  }

  async getOne(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    const auditId = req.params.auditId;
    if (!workspaceId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    if (!auditId || !UUID_RE.test(auditId)) {
      res.status(422).json(
        ApiResponse.validationProblem('Invalid audit id', req.path,
          [{ field: 'auditId', message: 'must be a uuid', code: 'INVALID_VALUE', value: auditId }],
          requestId)
      );
      return;
    }
    try {
      const entry = await this.audit.getById(workspaceId, auditId);
      if (!entry) {
        res.status(404).json(ApiResponse.notFoundProblem('Audit entry', auditId, req.path, requestId));
        return;
      }
      res.status(200).json(ApiResponse.success({ entry }, requestId));
    } catch (error: any) {
      this.logger.error?.('Failed to read audit entry', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read audit entry', req.path, requestId));
    }
  }
}
