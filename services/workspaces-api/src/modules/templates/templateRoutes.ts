// 🔴 PRESENTATION — templates routes.
//
// Pattern follows connectorRoutes.ts: per-route middleware (no router.use
// chains), :workspaceId in the URL bound by workspaceContext, requireRole
// gates per action. Read = member; write = admin (admins curate the
// workspace-local catalog, owners can do everything via the policy
// hierarchy).
//
// All paths mount under /v1.

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, requireWorkspaceActive, workspaceContext } from '@nomik/platform';
import type { TemplatesController } from './TemplatesController';

export function createTemplateRoutes(
  controller: TemplatesController,
  authMiddleware: RequestHandler,
  db: Database,
): Router {
  const router = Router({ mergeParams: true });
  const member = requireRole(db, 'member');
  const admin = requireRole(db, 'admin');
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);

  // List + read — member-level. ?kind=squad|agent narrows the catalog;
  // ?available=true hides coming-soon rows.
  router.get('/workspaces/:workspaceId/templates', authMiddleware, member, scoped, (req, res) =>
    controller.list(req, res),
  );
  router.get('/workspaces/:workspaceId/templates/:id', authMiddleware, member, scoped, (req, res) =>
    controller.getOne(req, res),
  );

  // Workspace-local mutations — admin-level. System templates (workspace_id
  // IS NULL) are seeded via migration and the controller returns 403 on
  // attempts to mutate them.
  router.post('/workspaces/:workspaceId/templates', authMiddleware, admin, scoped, active, (req, res) =>
    controller.create(req, res),
  );
  router.patch('/workspaces/:workspaceId/templates/:id', authMiddleware, admin, scoped, active, (req, res) =>
    controller.update(req, res),
  );
  router.delete('/workspaces/:workspaceId/templates/:id', authMiddleware, admin, scoped, active, (req, res) =>
    controller.delete(req, res),
  );

  return router;
}
