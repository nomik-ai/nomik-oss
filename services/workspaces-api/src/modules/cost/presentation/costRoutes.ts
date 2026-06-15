// 🔴 PRESENTATION LAYER - WS3 cost routes (Step 2 + later).
//
// Workspace-scoped via X-Workspace-Id header (same convention as the rest of
// workspaces-api's standalone routers — billing/notifications). Member-readable
// for GET /api/usage (the spend is a workspace fact); owner gate will land on
// the cap-write endpoints in Step 4 (PUT /api/usage/caps/...).
//
// Standalone router (killswitch / billing pattern) — avoids contending with
// workspaceRoutes' signature, which other sessions are actively iterating on.

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, workspaceContext, requireWorkspaceActive } from '@nomik/platform';
import { CostController } from './CostController';
import { ModelsController } from './ModelsController';

export function createCostRoutes(
  costController: CostController,
  modelsController: ModelsController,
  authMiddleware: RequestHandler,
  db: Database
): Router {
  const router = Router({ mergeParams: true });

  // workspaceParam='workspaceId' falls back to X-Workspace-Id header via
  // requireRole's resolveWorkspaceId. The /api/usage shape is workspace-flat
  // (no :id in the path) because the request's active workspace IS the scope.
  const member = requireRole(db, 'member', {});
  const admin = requireRole(db, 'admin', {});
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);

  router.get('/api/usage', authMiddleware, member, scoped, (req, res) => costController.getUsage(req as any, res));
  // next-UX P3 — the FAST cost-dashboard read off the pre-aggregated cost_rollup (+ goal grouping).
  router.get('/api/usage/rollup', authMiddleware, member, scoped, (req, res) => costController.getRollupSummary(req as any, res));
  // next-UX P3 (frame f16) — live SSE push (each billed turn + cap evaluations) + the cap gauges.
  router.get('/api/usage/stream', authMiddleware, member, scoped, (req, res) => costController.getStream(req as any, res));
  router.get('/api/usage/caps', authMiddleware, member, scoped, (req, res) => costController.getCaps(req as any, res));

  // WS3 §3 Models API. GETs are member-readable (the catalog + policy are
  // workspace facts); POST /api/models/local is admin-gated (writes into the
  // vault, parallels the credential.grant gate).
  router.get('/api/models', authMiddleware, member, scoped, (req, res) => modelsController.listModels(req as any, res));
  router.get('/api/models/policy', authMiddleware, member, scoped, (req, res) => modelsController.getPolicy(req as any, res));
  router.post('/api/models/local', authMiddleware, admin, scoped, active, (req, res) => modelsController.registerLocal(req as any, res));

  return router;
}
