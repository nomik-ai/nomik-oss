// 🔴 PRESENTATION LAYER — workflow route mount.
//
// Mounts under /v1; per-route auth + workspaceContext middleware (matches
// connectorRoutes' per-route mounting pattern post FIX-2 P0-2).

import { Router, type RequestHandler } from 'express';
import { Database, requireHuman, requireRole, requireWorkspaceActive, workspaceContext } from '@nomik/platform';
import type { WorkflowsController } from './WorkflowsController';

export function createWorkflowRoutes(
  controller: WorkflowsController,
  authMiddleware: RequestHandler,
  db: Database,
): Router {
  const router = Router({ mergeParams: true });
  // Role floor per D-WF-1 / @nomik/platform/capabilities:
  //   workflows.read   member  — list/get/inspect runs
  //   workflows.run    member  — manual trigger, cancel (operators own their work)
  //   workflows.write  admin   — create/update (configuration changes affect
  //                              everyone in the workspace; lead-floor).
  //                              ARCHIVE is the carve-out: member route + capability
  //                              authorization in the controller (human-admin OR an
  //                              agent holding workflows.write — the oracle) — see
  //                              the archive route below.
  //   workflows.propose agent  — covered via MCP (workflow_propose);
  //                              HTTP path is admin per the human contract.
  const member = requireRole(db, 'member');
  const admin  = requireRole(db, 'admin');
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);
  // IDENTITY-UNIFICATION.md §1.3 — direct workflow create/update/archive is the
  // HUMAN contract (agents propose via /workflows/proposals → human approves);
  // the route-boundary `requireHuman()` returns 403 `agent_forbidden` so an
  // agent trying the direct path gets a structured signal, not a generic 401.
  const humanOnly = requireHuman();

  // ── Static catalog: step-kind body schemas (JSON Schema 7) ─────────────
  // Powers the editor's auto-form for every step kind. Workspace-scoped for
  // auth + URL consistency only; the response is identical across workspaces.
  // Mounted BEFORE the dynamic `/workflows/:id` so the literal `step-kinds`
  // path segment can't be eaten by the param matcher.
  router.get('/workspaces/:workspaceId/workflows/step-kinds/schemas', authMiddleware, member, scoped, (req, res) =>
    controller.listStepKindSchemas(req, res),
  );
  // Built-in template spec by id — powers the recipes gallery "Start →
  // instantiate workflow" flow + template fork. Static path before /workflows/:id.
  router.get('/workspaces/:workspaceId/workflow-templates/:templateId', authMiddleware, member, scoped, (req, res) =>
    controller.getWorkflowTemplate(req, res),
  );

  // ── Workflows (read = member; write/archive = admin) ───────────────────
  router.get('/workspaces/:workspaceId/workflows', authMiddleware, member, scoped, (req, res) =>
    controller.listWorkflows(req, res),
  );
  router.post('/workspaces/:workspaceId/workflows', authMiddleware, admin, humanOnly, scoped, active, (req, res) =>
    controller.createWorkflow(req, res),
  );
  // Agent-callable proposal route — admits members (agents are seeded as
  // workspace_members.role='member' by agents-api migration 008). Writes the
  // workflow with authorKind='agent' and lets the MCP server's workflow_propose
  // mint the card.workflow_diff approval widget. The admin-only HTTP-direct
  // /workflows route stays as the human contract for direct creation.
  router.post('/workspaces/:workspaceId/workflows/proposals', authMiddleware, member, scoped, active, (req, res) =>
    controller.proposeWorkflow(req, res),
  );
  router.get('/workspaces/:workspaceId/workflows/:id', authMiddleware, member, scoped, (req, res) =>
    controller.getWorkflow(req, res),
  );
  router.get('/workspaces/:workspaceId/workflows/:id/versions', authMiddleware, member, scoped, (req, res) =>
    controller.listVersions(req, res),
  );
  router.patch('/workspaces/:workspaceId/workflows/:id', authMiddleware, admin, humanOnly, scoped, active, (req, res) =>
    controller.updateWorkflow(req, res),
  );
  // Archive (soft-delete). Member floor — the real authorization is the canonical
  // can(db, principal, 'workflows.write', ctx) decision in the controller (a single
  // route-boundary middleware can't express "human-admin OR agent-with-workflows.write"):
  //   • human → membership + minRole admin (archiving is a workspace-wide change)
  //   • agent → the workflows.write capability (the oracle; minted by
  //             listCapabilitiesForActor('oracle')). A specialist (propose/run only)
  //             cannot archive.
  // Without an agent path the oracle could create workflows (via proposals) but never
  // retire them — it hit agent_forbidden on the prior human-only route.
  // Deliberate asymmetry: PROPOSING/revising a spec is member-floor (any agent, via
  // /workflows/proposals) but ARCHIVING needs workflows.write — teardown is the
  // stronger control. (The propose path's own no-approval governance gap is tracked
  // separately in WorkflowsController.proposeWorkflow.)
  router.post('/workspaces/:workspaceId/workflows/:id/archive', authMiddleware, member, scoped, active, (req, res) =>
    controller.archiveWorkflow(req, res),
  );
  // Approve / Reject a proposed version (governance gate, migration 194) — what the
  // card.workflow_diff buttons hit. Member floor like archive; the REAL gate is the
  // can(db, principal, 'workflows.write') decision in the controller (human-admin OR
  // an agent holding the capability — a propose-only specialist cannot approve itself).
  router.post('/workspaces/:workspaceId/workflows/:id/versions/:version/promote', authMiddleware, member, scoped, active, (req, res) =>
    controller.promoteVersion(req, res),
  );
  router.post('/workspaces/:workspaceId/workflows/:id/versions/:version/reject', authMiddleware, member, scoped, active, (req, res) =>
    controller.rejectVersion(req, res),
  );

  // ── Triggers (migration 174) — mint a public signed hook URL or an internal
  // subject trigger (admin+human; the secret is returned ONCE); list is member.
  router.post('/workspaces/:workspaceId/workflows/:id/triggers', authMiddleware, admin, humanOnly, scoped, active, (req, res) =>
    controller.createTrigger(req, res),
  );
  router.get('/workspaces/:workspaceId/workflows/:id/triggers', authMiddleware, member, scoped, (req, res) =>
    controller.listTriggers(req, res),
  );
  // Delete a trigger — the remediation for a leaked webhook URL/secret (the
  // public hook route 404s the instant the row is gone). Admin+human, same as mint.
  router.delete('/workspaces/:workspaceId/workflows/:id/triggers/:triggerId', authMiddleware, admin, humanOnly, scoped, active, (req, res) =>
    controller.deleteTrigger(req, res),
  );

  // ── Runs (member can run + read + cancel their own work) ───────────────
  router.post('/workspaces/:workspaceId/workflow-runs', authMiddleware, member, scoped, active, (req, res) =>
    controller.createRun(req, res),
  );
  router.get('/workspaces/:workspaceId/workflow-runs', authMiddleware, member, scoped, (req, res) =>
    controller.listRuns(req, res),
  );
  router.get('/workspaces/:workspaceId/workflow-runs/:runId', authMiddleware, member, scoped, (req, res) =>
    controller.getRun(req, res),
  );
  router.get('/workspaces/:workspaceId/workflow-runs/:runId/steps', authMiddleware, member, scoped, (req, res) =>
    controller.listSteps(req, res),
  );
  router.post('/workspaces/:workspaceId/workflow-runs/:runId/cancel', authMiddleware, member, scoped, active, (req, res) =>
    controller.cancelRun(req, res),
  );
  // Replay-from-step: dispatch a new run with the same workflow + inputs,
  // tagging triggerSource + triggerPayload so the audit trail links replay
  // → source. v1 walks the workflow from scratch; prior-step output reuse
  // is a future runner enhancement.
  router.post('/workspaces/:workspaceId/workflow-runs/:runId/replay-from/:stepId', authMiddleware, member, scoped, active, (req, res) =>
    controller.replayFromStep(req, res),
  );
  // Resume a run that's parked in status='gated' (a step's on_error: 'gate'
  // policy fired and the workflow is awaiting human intervention). Member
  // floor — same as run/cancel, the person who triggered the work decides
  // whether the failure was resolved out-of-band.
  router.post('/workspaces/:workspaceId/workflow-runs/:runId/resume', authMiddleware, member, scoped, active, (req, res) =>
    controller.resumeRun(req, res),
  );

  return router;
}
