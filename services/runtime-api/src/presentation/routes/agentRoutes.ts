// 🔴 PRESENTATION LAYER - Agent Messaging + Channel Routes (mounted under /api/sandbox).
//
// Specific paths are declared before parameterized ones so e.g. `/agents/messages/broadcast`
// is never captured by `/agents/:id/...`.

import { Router } from 'express';
import { Database, requireRole, requireHuman, workspaceContext, requireWorkspaceActive } from '@nomik/platform';
import { AgentMessagingController } from '../controllers/AgentMessagingController';
import { requireFleetAuthority } from '../guards/fleetAuthority';
import type { RuntimeBuildController } from '../controllers/RuntimeBuildController';

export function createAgentRoutes(controller: AgentMessagingController, db: Database, runtimeBuild?: RuntimeBuildController): Router {
  const router = Router();

  router.use(requireRole(db, 'member'));
  router.use(workspaceContext(db));
  // Reads stay open while paused so the operator can keep watching during incidents.
  const active = requireWorkspaceActive(db);
  // Server-side authority for peer-management ops: a specialist agent's AGENT_API_TOKEN
  // is a workspace member, so member-gating alone let any agent control/delete a peer.
  // `fleet` restricts the belt to humans + the Oracle (specialists → self only). See
  // guards/fleetAuthority.ts. The sandbox-side isOracle() check is a UX hint, not a boundary.
  const fleet = requireFleetAuthority();

  // AGENT-RUNTIME-IMAGE-VERSIONING.md §7.2 + §8 — runtime image identity surface.
  // Declared before parameterized routes to avoid `/agents/:id` capture.
  if (runtimeBuild) {
    router.get('/runtime/build', (req, res) => runtimeBuild.getCurrent(req, res));
    router.post('/runtime/build/refresh', active, (req, res) => runtimeBuild.refresh(req, res));
  }

  // Global event trace (durable history; live tap is WS /api/sandbox/events)
  router.get('/events', (req, res) => controller.getEvents(req, res));

  // Cross-channel "Threads" inbox (every thread across channels/DMs, newest first)
  router.get('/threads', (req, res) => controller.listThreads(req, res));

  // Shared work board (tasks + approvals); live updates ride the events WS
  router.get('/board', (req, res) => controller.getBoard(req, res));
  // W-5 — canonical living-widget doc for FE hydrate-on-load; in-session updates ride the events WS.
  router.get('/widgets/:id', (req, res) => controller.getWidget(req, res));
  // Two-way binding Phase 1 — live widget DRAFT capture (FE streams the operator's in-progress input,
  // debounced) + read-back. The agent reads the same draft on its next turn via `widget_draft_get`.
  router.put('/widgets/:id/draft', active, (req, res) => controller.putWidgetDraft(req, res));
  router.get('/widgets/:id/draft', (req, res) => controller.getWidgetDraft(req, res));
  router.delete('/widgets/:id/draft', active, (req, res) => controller.deleteWidgetDraft(req, res));
  router.patch('/tasks/:id', active, (req, res) => controller.updateTask(req, res));
  router.post('/tasks', active, (req, res) => controller.createTask(req, res));
  // APPROVAL-SOTA ④ — the held-approval resolve route is RETIRED here. There is now ONE
  // resolve endpoint, on workspaces-api (the PG system-of-record): every inline card.approval
  // and the global Approvals views POST to /v1/workspaces/:ws/approvals/:id/resolve. The
  // legacy runtime-api KV resolve (controller.resolveApproval → BoardService.resolveApproval)
  // had no caller left and is deleted with the rest of the KV resolve chain.

  // AGENT-TOOL-PLANE.md §13 Phase 15 — ask_user answer endpoint. First-click-wins via KV CAS.
  router.post('/asks/:askId/answer', active, (req, res) => controller.answerAsk(req, res));

  // Feature pipelines (P4 deterministic supervisor over the board)
  router.get('/workflows', (req, res) => controller.listWorkflows(req, res));
  router.post('/workflows', active, (req, res) => controller.startWorkflow(req, res));

  // Operator message drafts (per-operator unsent composer text; survives refresh + follows devices)
  router.get('/drafts', (req, res) => controller.listDrafts(req, res));
  router.put('/drafts/:scope', active, (req, res) => controller.putDraft(req, res));
  router.delete('/drafts/:scope', active, (req, res) => controller.deleteDraft(req, res));

  // Agents & identity
  router.get('/agents', (req, res) => controller.listAgents(req, res));
  router.post('/agents/messages/broadcast', active, (req, res) => controller.broadcast(req, res));
  router.post('/agents/cancel-all', active, (req, res) => controller.cancelAll(req, res));
  router.get('/agents/:id/conversations', (req, res) => controller.getAgentConversations(req, res));
  router.get('/agents/:id/activity', (req, res) => controller.getAgentActivity(req, res));
  // Agent dashboard (profile / metrics / sessions / context) — observability read-path
  router.get('/agents/:id/ledger', (req, res) => controller.getAgentLedger(req, res));
  router.get('/agents/:id/sessions/:tid/context', (req, res) => controller.getSessionContext(req, res));
  router.delete('/agents/:id/sessions/:tid', active, (req, res) => controller.clearSession(req, res));
  router.get('/agents/:id/sessions', (req, res) => controller.getAgentSessions(req, res));
  router.get('/agents/:id/metrics', (req, res) => controller.getAgentMetrics(req, res));
  router.get('/agents/:id', (req, res) => controller.getAgentProfile(req, res));
  router.post('/agents/:id/messages', active, (req, res) => controller.sendMessage(req, res));
  router.post('/agents/:id/cancel', active, (req, res) => controller.cancel(req, res));
  router.post('/agents/:id/standby', fleet, active, (req, res) => controller.standby(req, res));
  router.post('/agents/:id/wake', fleet, active, (req, res) => controller.wake(req, res));
  router.post('/agents/:id/control', fleet, active, (req, res) => controller.control(req, res));
  // Oracle fleet-management belt — authority enforced SERVER-SIDE by `fleet`
  // (humans + the Oracle; a specialist agent → self only). Mirrored as a UX hint by
  // mcp-agent-server's isOracle(), which is NOT a security boundary (runs in-sandbox).
  router.post('/agents/:id/lifecycle', fleet, active, (req, res) => controller.lifecycle(req, res));
  router.patch('/agents/:id/profile', fleet, active, (req, res) => controller.updateProfile(req, res));
  router.delete('/agents/:id', fleet, active, (req, res) => controller.deleteAgent(req, res));
  router.patch('/agents/:id', active, (req, res) => controller.setAlias(req, res));

  // 1:1 conversation (back-compat)
  router.get('/conversations/:agentA/:agentB', (req, res) => controller.getConversation(req, res));

  // Channels (global / dm / group)
  router.get('/channels', (req, res) => controller.listChannels(req, res));
  router.post('/channels', active, (req, res) => controller.createGroup(req, res));
  router.get('/channels/:id/messages', (req, res) => controller.getChannelMessages(req, res));
  router.post('/channels/:id/messages', active, (req, res) => controller.postToChannel(req, res));
  // Threads (Slack-style): a thread = root + replies on the channel's .t.<rootId> sub-subject.
  router.get('/channels/:id/threads/:rootId', (req, res) => controller.getThread(req, res));
  router.post('/channels/:id/threads/:rootId/messages', active, (req, res) => controller.postThreadReply(req, res));
  router.get('/channels/:id', (req, res) => controller.getChannel(req, res));
  router.patch('/channels/:id', active, (req, res) => controller.updateChannel(req, res));
  router.delete('/channels/:id', active, (req, res) => controller.deleteChannel(req, res));

  return router;
}
