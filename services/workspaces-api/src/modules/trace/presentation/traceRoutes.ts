// 🔴 PRESENTATION — INTERACTION-TRACE Phase 2 — trace routes.
//
// Standalone router (same posture as costRoutes / billing): workspace-scoped via the
// X-Workspace-Id header, member-readable. Mounted at /v1 in server.ts, so the live paths are
// GET /v1/api/trace/resolve  and  GET /v1/api/trace/:traceId.

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, workspaceContext } from '@nomik/platform';
import { TraceController } from './TraceController';

export function createTraceRoutes(
  traceController: TraceController,
  authMiddleware: RequestHandler,
  db: Database,
): Router {
  const router = Router({ mergeParams: true });

  const member = requireRole(db, 'member', {});
  const scoped = workspaceContext(db);

  // resolve MUST be registered before the /:traceId param route so Express matches the
  // literal "resolve" path here instead of treating it as a traceId.
  router.get('/api/trace/resolve', authMiddleware, member, scoped, (req, res) => traceController.resolve(req as any, res));
  router.get('/api/trace/:traceId', authMiddleware, member, scoped, (req, res) => traceController.getTrace(req as any, res));

  return router;
}
