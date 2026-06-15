// 🔴 PRESENTATION LAYER - Autonomy dial routes (D4 + D14).
//
// Standalone router so this mounts independently of workspaceRoutes — matches the
// killswitchRoutes pattern (avoids contending with workspaceRoutes' signature,
// which billing + member-context already extended).
//
// mergeParams so `:id` resolves from the parent /v1 mount with the param name.
//
// GET — member-readable: the posture is a workspace fact every member should see.
// PUT — owner-only (D14: the dial is a first-class OWNER control set in onboarding
//       and adjusted across the lifecycle; the Oracle proposes, the owner decides).

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, requireHuman, requireWorkspaceActive, workspaceContext, rateLimit, ApiResponse, approvalExpiry, riskCategoryForActionKind, type TypedAction } from '@nomik/platform';
import { AutonomyController, validatePosture } from '@presentation/controllers/AutonomyController';
import { ActionApprovalRepository } from '../../modules/approvals/ActionApprovalRepository';

export function createAutonomyRoutes(
  autonomyController: AutonomyController,
  authMiddleware: RequestHandler,
  db: Database
): Router {
  const router = Router({ mergeParams: true });

  const member = requireRole(db, 'member', { workspaceParam: 'id' });
  const owner = requireRole(db, 'owner', { workspaceParam: 'id' });
  // Relaxing the gate dial is a human-only act (the Oracle proposes, the owner
  // decides) — enforce the floor at the boundary, not just via the owner role.
  const humanOnly = requireHuman();
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);

  // Per-workspace write rate cap (consistent with vault/membership writes).
  const limitWrite = rateLimit({ by: 'workspace', max: 30, windowMs: 60_000 });

  router.get('/workspaces/:id/autonomy', authMiddleware, member, scoped, (req, res) => autonomyController.get(req as any, res));
  router.put('/workspaces/:id/autonomy', authMiddleware, owner, humanOnly, scoped, active, limitWrite, (req, res) => autonomyController.put(req as any, res));

  // AGENT-CAPABILITY-GAP-AUDIT Phase 9 (bucket B) — agent PROPOSES a dial change; a human commits.
  // This is the file's own "the Oracle proposes, the owner decides" intent made callable: member floor,
  // AGENT-ONLY inside → holds an autonomy.set approval (access-class) only a human resolves; the executor
  // applies it. Humans keep the owner+humanOnly PUT above. (Handler is inline because AutonomyController
  // is Container-wired and can't take a `db`/approvals dep without editing the shared Container.)
  router.post('/workspaces/:id/autonomy/propose', authMiddleware, member, scoped, active, limitWrite, async (req, res) => {
    const r = req as any;
    if (!r.principal || !r.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    if (r.principal.type !== 'agent') { res.status(403).json(ApiResponse.forbiddenProblem('humans set the autonomy dial via PUT /autonomy; this path is for agent proposals', req.path)); return; }
    const result = validatePosture(r.body?.posture);
    if (!result.ok) { res.status(422).json(ApiResponse.validationProblem('Invalid posture payload', req.path, result.errors)); return; }
    const riskCategory = riskCategoryForActionKind('autonomy.set')!; // 'access'
    const summary = 'Adjust the workspace autonomy dial';
    const action: TypedAction = { kind: 'autonomy.set', input: { posture: result.value }, summary };
    try {
      const record = await new ActionApprovalRepository(db).create({
        workspaceId: r.ctx.workspaceId, requesterId: r.principal.id, action, riskCategory, gateLevel: 'approval', evidence: { summary }, expiresAt: approvalExpiry(),
      });
      res.status(202).json(ApiResponse.success({ status: 'held', approvalId: record.id, riskCategory }));
    } catch {
      res.status(500).json(ApiResponse.internalServerProblem('Failed to propose autonomy change', req.path));
    }
  });

  return router;
}
