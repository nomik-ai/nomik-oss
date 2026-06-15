// 🔴 PRESENTATION LAYER - Sandbox API Routes
//
// Single source of truth for all /api/sandbox session routes. Specific paths are declared
// before parameterized ones so that e.g. `/sessions/stats` is not captured by
// `/sessions/:sessionId`.
//
// WS-ISO PR3d: every session/sandbox route runs under FORCEd Row-Level Security on
// sandbox.sandboxes + sandbox_sessions. requireRole gates on membership of the active
// workspace (from X-Workspace-Id); workspaceContext binds the per-request RLS GUC so the
// repos' writes/reads are scoped automatically.

import { Router } from 'express';
import { Database, requireRole, requireHuman, workspaceContext, requireWorkspaceActive, requireQuota } from '@nomik/platform';
import { SandboxSessionController } from '../controllers/SandboxSessionController';

export function createSessionRoutes(controller: SandboxSessionController, db: Database): Router {
  const router = Router();

  // Per-route guard (NOT router.use at the sub-router root — banned per BUILD-DISPATCH).
  // Auth (createAuthMiddleware) is applied at the parent mount in server.ts; this stack
  // adds requireRole(member) -> workspaceContext (binds the per-request RLS GUC) ->
  // requireWorkspaceActive (WS-ISO G23 kill-switch: 423 Locked when the workspace is
  // paused — halts create/resize/terminate/cleanup/recreate; reads block too so the UI
  // surfaces the paused state rather than stale session data).
  const guard = [requireRole(db, 'member'), workspaceContext(db), requireWorkspaceActive(db)];

  // Session collection + maintenance (specific paths first)
  router.post('/sessions/cleanup', ...guard, (req, res) => controller.cleanupTerminatedSessions(req, res));
  router.get('/sessions/stats', ...guard, (req, res) => controller.getSessionStats(req, res));
  // PR6 quotas — per-workspace max_concurrent_sessions ceiling. Counts only
  // currently-active sandbox_sessions rows (terminated sessions don't count); 429s
  // when the count is at or above the workspace's effective tier limit.
  const countActiveSessions = async (req: any, db2: Database): Promise<number> => {
    // Status enum: SandboxSession.ts (ACTIVE='active', TERMINATED='terminated').
    // Explicit `workspace_id = $1` — defense-in-depth on top of FORCEd RLS.
    const r = await db2.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM sandbox.sandbox_sessions WHERE workspace_id = $1 AND status = 'active'`,
      [req?.ctx?.workspaceId],
    );
    return parseInt(r.rows[0]?.n ?? '0', 10);
  };
  router.post('/sessions', ...guard, requireQuota(db, 'max_concurrent_sessions', countActiveSessions), (req, res) => controller.createSession(req, res));
  router.get('/sessions', ...guard, (req, res) => controller.listSessions(req, res));

  // Single session (parameterized)
  router.get('/sessions/:sessionId', ...guard, (req, res) => controller.getSession(req, res));
  router.delete('/sessions/:sessionId', ...guard, (req, res) => controller.terminateSession(req, res));
  router.post('/sessions/:sessionId/resize', ...guard, (req, res) => controller.resizeTerminal(req, res));

  // BROWSER-CONTROL PR4b — lazily provision this agent's browser unit (agent-JWT auth +
  // workspace context above). The broker's gate callback is registered separately in
  // server.ts (it authenticates by the per-session gate token, not an agent JWT).
  router.post('/browser-unit/ensure', ...guard, (req, res) => controller.ensureBrowserUnit(req, res));
  // Human-only: grant/revoke an ATTENDED lease so the gate approves consequential browser
  // actions while the operator is watching (live-view). requireHuman() 403s any agent JWT.
  router.post('/browser-unit/:agentId/authorize', ...guard, requireHuman(), (req, res) => controller.authorizeBrowserSession(req, res));
  router.post('/browser-unit/:agentId/revoke', ...guard, requireHuman(), (req, res) => controller.revokeBrowserSession(req, res));

  // Agent lifecycle: rebuild from scratch with the latest image (the sandbox-form path).
  router.post('/agents/:id/recreate', ...guard, (req, res) => controller.recreateAgent(req, res));

  return router;
}
