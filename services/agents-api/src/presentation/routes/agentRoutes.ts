// 🔴 PRESENTATION LAYER - Agent Routes

import { Router } from 'express';
import { AgentController } from '@presentation/controllers/AgentController';
import { Database, createAuthMiddleware, requireRole, requireHuman, workspaceContext, requireWorkspaceActive, requireQuota } from '@nomik/platform';

export function createAgentRoutes(agentController: AgentController, db: Database): Router {
  const router = Router();

  // WS-ISO: every agent route runs under FORCEd Row-Level Security on agent.agents.
  // The guard stack is auth (required, no migration window) -> requireRole(member of the
  // active workspace, from X-Workspace-Id header) -> workspaceContext (binds the GUC
  // for the request so all repo queries are workspace-scoped) -> requireWorkspaceActive
  // (G23 kill-switch: 423 Locked when the active workspace is paused). A non-member or
  // missing workspace -> 403/400 before the controller.
  //
  // Applied PER-ROUTE (not router.use at the sub-router root — banned per
  // BUILD-DISPATCH §Workflow) so unmatched paths 404 without running the stack.
  const guard = [
    createAuthMiddleware({ requireActive: true }),
    requireRole(db, 'member'),
    workspaceContext(db),
    requireWorkspaceActive(db),
  ];

  // Mutating lifecycle (create/update/start/stop) is a HUMAN contract — a member of the workspace
  // acting deliberately. Agents are workspace members too, so without requireHuman() a prompt-injected
  // agent could `curl` these and create/edit/start/stop other agents. requireHuman() 403s the agent
  // principal at the boundary; reads + the standby metadata flips (rest/wake) stay member-level.
  const humanGuard = [
    createAuthMiddleware({ requireActive: true }),
    requireRole(db, 'member'),
    requireHuman(),
    workspaceContext(db),
    requireWorkspaceActive(db),
  ];

  // Retire is a terminal, org-changing decommission (next-UX P4 gap 3.1) — same stack as `guard`
  // but role-gated to admin (the human mirror of the registry's gated `agent.retire` capability).
  // Role comes from the active workspace via X-Workspace-Id (no workspaceParam), like `guard`.
  const adminGuard = [
    createAuthMiddleware({ requireActive: true }),
    requireRole(db, 'admin'),
    workspaceContext(db),
    requireWorkspaceActive(db),
  ];

  // PR6 quotas — per-workspace max_agents ceiling. Counts agent.agents rows in
  // the active workspace's RLS scope (workspaceContext above binds it); rejects
  // when at or above the effective tier limit. WS9 binding: max_agents is
  // billing-driven (plan tier flips on subscription change per PR4 tier sync),
  // so the response is 402 "plan-limit" — semantically a Payment Required
  // upgrade prompt, not a transient 429 (Too Many Requests). Inserted only on
  // POST so reads/edits of existing agents are not blocked by a tightened tier.
  // Explicit `workspace_id = $1` — defense-in-depth on top of FORCEd RLS so the
  // count is correct regardless of the connection's role posture. Mirrors
  // workspaceRoutes's countMembers and listAccessible's EXISTS predicate.
  const countAgents = async (req: any, db2: Database): Promise<number> => {
    const r = await db2.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM agent.agents WHERE workspace_id = $1',
      [req?.ctx?.workspaceId],
    );
    return parseInt(r.rows[0]?.n ?? '0', 10);
  };
  router.post('/', ...humanGuard,
    requireQuota(db, 'max_agents', countAgents, {
      statusCode: 402,
      type: 'plan-limit',
      title: 'Plan limit reached',
    }),
    (req, res) => agentController.createAgent(req, res));
  router.get('/', ...guard, (req, res) => agentController.getUserAgents(req, res));
  router.get('/:id', ...guard, (req, res) => agentController.getAgent(req, res));
  router.put('/:id', ...humanGuard, (req, res) => agentController.updateAgent(req, res));
  router.post('/:id/start', ...humanGuard, (req, res) => agentController.startAgent(req, res));
  router.post('/:id/stop', ...humanGuard, (req, res) => agentController.stopAgent(req, res));
  // Lifecycle standby pair (next-UX P4 gap 3.1) — rest/wake are member-level metadata flips.
  router.post('/:id/rest', ...guard, (req, res) => agentController.restAgent(req, res));
  router.post('/:id/wake', ...guard, (req, res) => agentController.wakeAgent(req, res));
  // Retire = terminal decommission — admin-gated (org-changing).
  router.post('/:id/retire', ...adminGuard, (req, res) => agentController.retireAgent(req, res));
  // Hard DELETE is a terminal, destructive removal — raised to the admin floor (parity with retire's
  // admin gate). adminGuard already runs requireRole(admin); humans only reach admin, so no separate
  // requireHuman is needed (an agent principal never holds the admin role).
  router.delete('/:id', ...adminGuard, (req, res) => agentController.deleteAgent(req, res));
  // AGENT-RUNTIME-IMAGE-VERSIONING.md §9.2 — proxy the runtime snapshot through agents-api
  // so the caller doesn't bypass the workspace-scoped agent ownership gate.
  router.get('/:id/runtime', ...guard, (req, res) => agentController.getAgentRuntime(req, res));

  return router;
}
