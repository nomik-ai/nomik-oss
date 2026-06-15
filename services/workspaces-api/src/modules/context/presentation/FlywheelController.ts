// 🔴 PRESENTATION LAYER — B4 Context Genesis: the connect-more flywheel (05c CM4 §1, 05b G5b).
//
//   POST /v1/workspaces/:id/context/connect-more   — a tool was connected → enrich its context
//
// The seed → connection → deeper-context compounding loop: email discovers the tool, connecting it
// enriches the matching context (Stripe → live MRR) and queues a deeper re-run. A `grows` delta on the
// context, persisted + streamed as a living-context tick. Owner-gated (it mutates the owner's graph).

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { ApiResponse, type AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import { connectEnrichmentDelta, applyDeltas, type ContextStorePort } from '../application/ContextDelta';
import type { ContextRepository } from '../domain/ContextRepository';
import type { AuditLogService } from '../../audit/AuditLogService';

const ConnectMoreSchema = z.object({ contextId: z.string().uuid(), connectorKind: z.string().min(1).max(64) });

export class FlywheelController {
  constructor(
    private readonly repo: ContextRepository & ContextStorePort,
    private readonly audit: AuditLogService | undefined,
    private readonly logger: Logger,
  ) {}

  // POST /context/connect-more  — enrich the context the connected tool belongs to
  async connectMore(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const parsed = ConnectMoreSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(422).json(ApiResponse.validationProblem('contextId (uuid) + connectorKind required', req.path, parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })), requestId));
        return;
      }
      const context = await this.repo.getContext(parsed.data.contextId);
      if (!context) { res.status(404).json(ApiResponse.problemDetails('context-not-found', 'Not Found', 404, 'no such context', req.path)); return; }

      const delta = connectEnrichmentDelta(context, parsed.data.connectorKind);
      const [applied] = await applyDeltas([delta], this.repo);
      const workspaceId = req.ctx?.workspaceId ?? String(req.params.id);
      await this.audit?.emit({ workspaceId, principalId: req.principal.id, primitive: 'context.delta.grows', ctx: { label: delta.label, detail: delta.detail, contextId: delta.contextId, source: 'connect-more' } });

      res.status(200).json(ApiResponse.success({ enriched: !!applied, delta }, requestId));
    } catch (err) {
      this.logger.error?.('context.connect_more.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to enrich on connect', req.path, requestId));
    }
  }
}
