// 🔴 PRESENTATION LAYER — synchronous hire provisioning (the instant-kickoff path).
//
//   POST /api/sandbox/_s2s/hire/provision   (requireServiceAuth('workspaces-api'))
//
// THE SINGLE SOURCE OF TRUTH for an agent.hire approval is the workspaces-api PG row. On Approve
// (from ANY surface — channel card, approvals dock, goal hub), workspaces-api resolves the PG row
// and calls THIS endpoint to provision the agent NOW — synchronously, no NATS hop on the operator's
// click. We run the full hire lifecycle (materialize → APPROVED → PROVISIONING → ACTIVE | BLOCKED |
// FAILED) and return the terminal state, which workspaces-api mirrors onto the PG approval so the
// card animates Approve → Hiring → Joined from one authoritative state.
//
// The legacy NATS path (HireMaterializer consuming the `approved` transition) stays as a pure
// idempotent FALLBACK for resilience (workspaces-api unreachable / crashed mid-call). Both call the
// same HireFlowCoordinator.resolveHire, which is idempotent — so a replay here returns the hire's
// CURRENT state (InvalidHireTransitionError → re-read the aggregate) instead of erroring.

import { Router, type Request, type Response } from 'express';
import { requireServiceAuth, ApiResponse, type Database, createLogger } from '@nomik/platform';
import type { HireFlowPort } from '../../application/hire/HireFlowCoordinator';
import type { HireRepository } from '../../domain/hire/HireRepository';
import { InvalidHireTransitionError } from '../../domain/hire/HireState';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'HireProvisionS2s' });
const ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

export function createHireProvisionS2sRoutes(
  hireFlow: HireFlowPort,
  hireRepo: HireRepository,
  db: Database,
): Router {
  const router = Router();
  router.use(requireServiceAuth('workspaces-api'));

  // Body: { workspaceId, approvalId, decision, reason?, approver:{userId,displayName},
  //         requesterId, channelId?, messageId?, threadRootId?, hire:{role,expertise} }
  // Returns: { hireId, state, agentId|null, runtimeSessionId|null, errorMessage|null }
  router.post('/provision', async (req: Request, res: Response) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const workspaceId = String(b.workspaceId ?? '');
    const approvalId = String(b.approvalId ?? '');
    if (!ID_RE.test(workspaceId) || !ID_RE.test(approvalId)) {
      res.status(400).json(ApiResponse.problemDetails('invalid-field', 'Bad Request', 400, `workspaceId + approvalId required, must match ${ID_RE}`, req.path));
      return;
    }
    const hire = b.hire as { role?: unknown; expertise?: unknown } | undefined;
    if (!hire || typeof hire.role !== 'string' || !hire.role) {
      res.status(400).json(ApiResponse.problemDetails('invalid-field', 'Bad Request', 400, 'hire.role required', req.path));
      return;
    }
    const role: string = hire.role; // narrowed — captured before the closure below
    const decision: 'approve' | 'deny' = b.decision === 'deny' ? 'deny' : 'approve';
    const approverRaw = (b.approver ?? {}) as { userId?: unknown; displayName?: unknown };
    const approverId = typeof approverRaw.userId === 'string' && approverRaw.userId ? approverRaw.userId : 'system';
    const expertise = Array.isArray(hire.expertise) ? (hire.expertise as unknown[]).filter((x): x is string => typeof x === 'string') : [];

    const asString = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

    try {
      const outcome = await db.runInWorkspace({ workspaceId }, () =>
        hireFlow.resolveHire({
          workspaceId,
          approvalId,
          approval: {
            id: approvalId,
            requester: String(b.requesterId ?? ''),
            channelId: asString(b.channelId),
            messageId: asString(b.messageId),
            threadRootId: asString(b.threadRootId),
            hire: { role, expertise },
          },
          decision,
          reason: asString(b.reason),
          approver: { userId: approverId, displayName: typeof approverRaw.displayName === 'string' && approverRaw.displayName ? approverRaw.displayName : approverId },
        }),
      );
      res.status(200).json({
        hireId: outcome.result.hireId,
        state: outcome.result.finalState,
        agentId: outcome.result.agentId ?? null,
        runtimeSessionId: outcome.result.runtimeSessionId ?? null,
        errorMessage: outcome.result.errorMessage ?? null,
      });
    } catch (err) {
      // Idempotent replay — the hire was already settled (a prior call, or the NATS fallback beat
      // us). Return its CURRENT state rather than erroring, so the caller still mirrors it onto PG.
      if (err instanceof InvalidHireTransitionError) {
        const existing = await db.runInWorkspace({ workspaceId }, () => hireRepo.findByApprovalId(approvalId));
        if (existing) {
          const s = existing.snapshot();
          res.status(200).json({ hireId: s.id, state: s.state, agentId: s.agentId ?? null, runtimeSessionId: s.runtimeSessionId ?? null, errorMessage: s.errorMessage ?? null });
          return;
        }
      }
      logger.warn('hire provision failed', { approvalId, workspaceId, err: err instanceof Error ? err.message : String(err) });
      res.status(500).json(ApiResponse.problemDetails('hire-provision-failed', 'Hire Provision Failed', 500, err instanceof Error ? err.message : 'provision failed', req.path));
    }
  });

  return router;
}
