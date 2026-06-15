// 🔴 PRESENTATION LAYER — suite routes + composition root (next-UX P6). Mounted at /v1 via
// wireSuiteModule(...). Workspace-flat (X-Workspace-Id, via requireRole's resolveWorkspaceId) +
// member-readable: the catalog is a workspace fact, not a write.

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, workspaceContext } from '@nomik/platform';
import type { Logger } from 'winston';
import type { EntitlementService } from '@application/services/EntitlementService';
import { SuiteController } from './SuiteController';
import { FeatureFlagReader } from './FeatureFlagReader';
import { ModuleConfigRepository } from './ModuleConfigRepository';

export function createSuiteRoutes(controller: SuiteController, authMiddleware: RequestHandler, db: Database): Router {
  const router = Router({ mergeParams: true });
  const member = requireRole(db, 'member', {});
  const owner = requireRole(db, 'owner', {});       // install/uninstall = a workspace-config change
  const scoped = workspaceContext(db);

  // GET /v1/modules/available — the suite marketplace catalog with each module's resolved state + install.
  router.get('/modules/available', authMiddleware, member, scoped, (req, res) =>
    controller.getAvailableModules(req as never, res));
  // POST /v1/modules/:id/install — activate an ENTITLED module (owner-gated; scoped for the RLS write).
  router.post('/modules/:id/install', authMiddleware, owner, scoped, (req, res) =>
    controller.installModule(req as never, res));
  // DELETE /v1/modules/:id — deactivate a module (idempotent).
  router.delete('/modules/:id', authMiddleware, owner, scoped, (req, res) =>
    controller.uninstallModule(req as never, res));
  // POST /v1/modules/:id/request { op: install|uninstall } — AGENT-CAPABILITY-GAP-AUDIT Phase 4.
  // Agent-callable (member floor; agent-only inside) → holds a module.manage approval an owner approves.
  router.post('/modules/:id/request', authMiddleware, member, scoped, (req, res) =>
    controller.requestModuleChange(req as never, res));

  return router;
}

export function wireSuiteModule(entitlements: EntitlementService, authMiddleware: RequestHandler, db: Database, logger: Logger): Router {
  const controller = new SuiteController(entitlements, new FeatureFlagReader(db, logger), new ModuleConfigRepository(db, logger), db, logger);
  return createSuiteRoutes(controller, authMiddleware, db);
}
