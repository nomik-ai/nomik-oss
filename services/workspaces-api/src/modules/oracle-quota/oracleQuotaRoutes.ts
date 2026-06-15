// 🔴 PRESENTATION LAYER — oracle_quota routes (ORACLE-UNIFICATION P1, 2026-06-03).
// Route URL renamed /warden-quota → /oracle-quota per operator §10 Q7. The DB table
// renamed `workspace.warden_quota` → `workspace.oracle_quota` in migration 182
// (operator final pass — overrides the original D-ORC-11 "stays unchanged" decision).
//
// One route, mounted under /v1. Workspace-scoped (X-Workspace-Id binds the
// RLS GUC via the workspaceContext middleware). Member role is sufficient —
// every workspace member can see their own Oracle usage (glass-box principle
// per PRODUCT-TRUST-AND-GOVERNANCE.md).
//
// Per-route middleware mounting (matches notifications + connectors routes
// per FIX-2 P0-2 — no router.use() at sub-router root).

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, workspaceContext } from '@nomik/platform';
import type { OracleQuotaController } from './OracleQuotaController';

export function createOracleQuotaRoutes(
  controller: OracleQuotaController,
  authMiddleware: RequestHandler,
  db: Database,
): Router {
  const router = Router();
  const member = requireRole(db, 'member');
  const scoped = workspaceContext(db);

  router.get(
    '/workspaces/:workspaceId/oracle-quota',
    authMiddleware,
    member,
    scoped,
    (req, res) => controller.get(req, res),
  );

  return router;
}
