// Routes — same middleware chain as connectors: authMiddleware → member → workspaceContext →
// requireWorkspaceActive. Workspace-scoped (RLS bound by workspaceContext); agents call these with
// their AGENT_API_TOKEN. See AGNOSTIC-WEB-TOOLS-SPEC.md §6.3.
import { Router, type RequestHandler } from 'express';
import { Database, requireRole, requireWorkspaceActive, workspaceContext } from '@nomik/platform';
import type { WebController } from './WebController';

export function createWebRoutes(controller: WebController, authMiddleware: RequestHandler, db: Database): Router {
  const router = Router({ mergeParams: true });
  const member = requireRole(db, 'member', {});
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);

  router.post('/workspaces/:workspaceId/web/search', authMiddleware, member, scoped, active, (req, res) => controller.search(req as never, res));
  router.post('/workspaces/:workspaceId/web/fetch', authMiddleware, member, scoped, active, (req, res) => controller.fetch(req as never, res));
  router.post('/workspaces/:workspaceId/web/research', authMiddleware, member, scoped, active, (req, res) => controller.research(req as never, res));

  return router;
}
