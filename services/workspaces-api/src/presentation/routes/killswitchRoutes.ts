// 🔴 PRESENTATION LAYER - Workspace Kill-switch Routes (G23 b-half).
//
// Standalone router so this can be mounted independently of workspaceRoutes (the
// parallel session is actively iterating that file). Mergeparams so `:id` resolves
// from the parent mount point.

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, requireHuman, workspaceContext } from '@nomik/platform';
import { KillswitchController } from '@presentation/controllers/KillswitchController';

export function createKillswitchRoutes(
  killswitchController: KillswitchController,
  authMiddleware: RequestHandler,
  db: Database
): Router {
  const router = Router({ mergeParams: true });

  const member = requireRole(db, 'member', { workspaceParam: 'id' });
  const owner = requireRole(db, 'owner', { workspaceParam: 'id' });
  const scoped = workspaceContext(db);
  // The emergency stop is a human-only control — same severity as workspace.delete
  // / autonomy-set, which both mount requireHuman(). `owner` role alone is NOT the
  // floor: a prompt-injectable agent that ever holds an owner principal could
  // otherwise clear the kill-switch. Enforce the human floor at the boundary.
  const humanOnly = requireHuman();

  // Members (incl. agents) can READ the state (UI/agent surfaces why an action 423'd);
  // only a HUMAN owner flips it.
  router.get('/workspaces/:id/kill-switch', authMiddleware, member, scoped, (req, res) => killswitchController.get(req as any, res));
  router.post('/workspaces/:id/kill-switch', authMiddleware, owner, humanOnly, scoped, (req, res) => killswitchController.set(req as any, res));
  router.delete('/workspaces/:id/kill-switch', authMiddleware, owner, humanOnly, scoped, (req, res) => killswitchController.clear(req as any, res));

  return router;
}
