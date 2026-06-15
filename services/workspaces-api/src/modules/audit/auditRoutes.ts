// 🔴 PRESENTATION LAYER - WS11 §4 audit routes.
//
// Owner-only — the audit log is a compliance / governance artifact, surfaced to
// the workspace owner the same way the kill-switch toggle (G23) and the
// autonomy dial PUT are. Members do not get cross-actor visibility into who
// did what; that's the operator's view. Standalone router mounted at /v1 in
// server.ts (same pattern as autonomy/killswitch).

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, workspaceContext } from '@nomik/platform';
import type { AuditController } from './AuditController';

export function createAuditRoutes(
  controller: AuditController,
  authMiddleware: RequestHandler,
  db: Database
): Router {
  const router = Router({ mergeParams: true });

  const owner = requireRole(db, 'owner', { workspaceParam: 'id' });
  const scoped = workspaceContext(db);

  router.get('/workspaces/:id/audit', authMiddleware, owner, scoped,
    (req, res) => controller.list(req as any, res));
  router.get('/workspaces/:id/audit/:auditId', authMiddleware, owner, scoped,
    (req, res) => controller.getOne(req as any, res));

  return router;
}
