// 🔴 PRESENTATION LAYER — Hire routes (mounted under /api/sandbox).
//
// Routes mount under /api/sandbox alongside agentRoutes; the auth middleware
// on /api/sandbox runs first. `requireRole` + `workspaceContext` populate
// req.principal + req.ctx so the killswitch gate (mutation only) can read
// req.ctx.workspaceId.

import { Router } from 'express';
import { Database, requireRole, workspaceContext } from '@nomik/platform';
import { HireController } from '../controllers/HireController';

export function createHireRoutes(controller: HireController, db: Database): Router {
  const router = Router();
  router.use(requireRole(db, 'member'));
  router.use(workspaceContext(db));

  // APPROVAL-SOTA ⑤ — POST /hire (createHire) + GET /approvals/:id (getApproval) are RETIRED.
  // Hires are raised via mcp request_agent → workspaces-api PG; the FE reads approvals from PG.
  router.get('/hire/:id', (req, res) => controller.getHire(req, res));
  return router;
}
