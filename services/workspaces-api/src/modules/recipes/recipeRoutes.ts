// 🔴 PRESENTATION — recipes routes.
//
// Read-only catalog, member-level. Pattern follows templateRoutes.ts:
// per-route middleware, :workspaceId bound by workspaceContext, requireRole
// gates. The catalog is all system rows (workspace_id IS NULL) so there are no
// write routes — system recipes are seeded out-of-process.
//
// Mounts under /v1.

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, workspaceContext } from '@nomik/platform';
import type { RecipesController } from './RecipesController';

export function createRecipeRoutes(
  controller: RecipesController,
  authMiddleware: RequestHandler,
  db: Database,
): Router {
  const router = Router({ mergeParams: true });
  const member = requireRole(db, 'member');
  const scoped = workspaceContext(db);

  // List + search — ?search= (full-text) · ?category= · ?limit=. Each row
  // carries the runnable / missingConnectors / unsupportedTools overlay.
  router.get('/workspaces/:workspaceId/recipes', authMiddleware, member, scoped, (req, res) =>
    controller.list(req, res),
  );
  router.get('/workspaces/:workspaceId/recipes/categories', authMiddleware, member, scoped, (req, res) =>
    controller.categories(req, res),
  );
  router.get('/workspaces/:workspaceId/recipes/:idOrSlug', authMiddleware, member, scoped, (req, res) =>
    controller.getOne(req, res),
  );

  return router;
}
