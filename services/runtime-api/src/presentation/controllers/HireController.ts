// 🔴 PRESENTATION LAYER — HireController.
//
// Routes for the hire lifecycle, called by mcp-agent-server from inside the
// sandbox. The agent's JWT identifies the requester; the X-Workspace-Id header
// pins the tenant (resolveWorkspaceId in server.ts already verified it matches
// the bearer's workspace via the membership middleware). Every write wraps the
// use-case in `db.runInWorkspace` so RLS binds correctly — the route's own
// mount in server.ts skips the broader sessionRoutes middleware chain.
//
// POST /api/sandbox/hire — RequestHireUseCase (creates the hire + approval).
// GET  /api/sandbox/hire/:id — read a single hire's current state (used by
//                              the PR2 stateful widgets to render live state).

import { Request, Response } from 'express';

import { ApiResponse, Database, createLogger, type AuthedRequest } from '@nomik/platform';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'HireController' });

import { HireRepository } from '../../domain/hire/HireRepository';

function resolveWorkspaceFromHeader(req: Request): string | null {
  const raw = req.header('X-Workspace-Id') ?? req.header('x-workspace-id');
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  // UUID shape — matches the same regex the membership middleware uses.
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)
    ? trimmed
    : null;
}

export class HireController {
  constructor(
    private readonly hireRepo: HireRepository,
    private readonly db: Database,
  ) {}

  // APPROVAL-SOTA ⑤ — POST /api/sandbox/hire (createHire) is REMOVED. Hire requests are
  // raised via mcp request_agent → workspaces-api PG (the agent.hire approval is BORN in
  // PG); the runtime-api hire lifecycle is driven from there (HireApprovalResolver →
  // /_s2s/hire/provision, with the durable HireMaterializer as the NATS fallback).

  /**
   * GET /api/sandbox/hire/:id — read a single HireRequest. Used by the PR2
   * stateful widgets (card.approval / card.hire) to render the current state
   * instead of "approve/deny forever" (H2 fix).
   */
  async getHire(req: Request, res: Response): Promise<void> {
    try {
      const workspaceId = resolveWorkspaceFromHeader(req);
      if (!workspaceId) {
        res.status(400).json(ApiResponse.problemDetails('workspace-required', 'Workspace Required', 400, 'X-Workspace-Id header required (UUID)', req.path, { code: 'WORKSPACE_REQUIRED' }));
        return;
      }
      const id = req.params.id;
      if (!id || !/^h-[A-Za-z0-9-]{1,128}$/.test(id)) {
        res.status(400).json(ApiResponse.problemDetails('invalid-id', 'Invalid Id', 400, 'hire id must match /^h-[A-Za-z0-9-]{1,128}$/', req.path, { code: 'INVALID_ID' }));
        return;
      }
      const hire = await this.db.runInWorkspace({ workspaceId }, () => this.hireRepo.findById(id));
      if (!hire) {
        res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, `No hire ${id}`, req.path, { code: 'NOT_FOUND' }));
        return;
      }
      const snap = hire.snapshot();
      // Project the snapshot — repository props include internal fields the
      // UI doesn't need (and shouldn't depend on the schema staying stable).
      res.json(ApiResponse.success({
        id: snap.id,
        state: snap.state,
        role: snap.role,
        expertise: [...snap.expertise],
        approvalId: snap.approvalId,
        channelId: snap.channelId,
        messageId: snap.messageId,
        threadRootId: snap.threadRootId,
        requester: snap.requester,
        approver: snap.approver,
        denyReason: snap.denyReason,
        errorMessage: snap.errorMessage,
        agentId: snap.agentId,
        runtimeSessionId: snap.runtimeSessionId,
        createdAt: snap.createdAt.toISOString(),
        updatedAt: snap.updatedAt.toISOString(),
        approvedAt: snap.approvedAt?.toISOString(),
        deniedAt: snap.deniedAt?.toISOString(),
        provisioningStartedAt: snap.provisioningStartedAt?.toISOString(),
        blockedAt: snap.blockedAt?.toISOString(),
        activeAt: snap.activeAt?.toISOString(),
        failedAt: snap.failedAt?.toISOString(),
      }));
    } catch (err) {
      logger.error('hire.get.failed', { err: err instanceof Error ? err.message : String(err) });
      res.status(500).json(ApiResponse.problemDetails('hire-read-failed', 'Hire Read Failed', 500, 'Failed to read hire', req.path, { code: 'HIRE_READ_FAILED' }));
    }
  }

  // APPROVAL-SOTA ⑤ — GET /api/sandbox/approvals/:id (getApproval) is REMOVED. The FE reads
  // approvals from the workspaces-api PG ledger (one ledger); the hire-lifecycle join it
  // used to provide now comes from the PG approval record's mirrored state.
}
