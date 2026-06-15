// 🔴 PRESENTATION LAYER - Agent Messaging Controller (HTTP).

import { Request, Response } from 'express';
import type { Logger } from 'winston';
import { sliceGraphemes } from '@nomik/text';
import { AgentMessagingAppService } from '../../application/services/AgentMessagingAppService';
import { MentionRejectedError } from '../../infrastructure/messaging/NatsAgentMessagingGateway';
import { sanitizeStructuredMentions } from '../../infrastructure/messaging/mentions';
import { AGENT_WORKSPACE_RESOLVER } from '../../config/AgentWorkspaceResolver';
import { ApiResponse, type AuthzRequest } from '@nomik/platform';

// Agent / principal ids are UUIDs or short slugs; keep input bounded + safe.
const AGENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const CHANNEL_ID_RE = /^[A-Za-z0-9._-]{1,160}$/;
const MESSAGE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/; // a message/thread-root id (uuid)
const MAX_CONTENT_LEN = 8000;

function isMentionRejected(err: unknown): err is MentionRejectedError {
  return err instanceof MentionRejectedError;
}

export class AgentMessagingController {
  constructor(
    private readonly app: AgentMessagingAppService,
    private readonly logger: Logger,
  ) {}

  private ensureReady(res: Response): boolean {
    if (this.app.isReady()) return true;
    res.status(503).json(
      ApiResponse.problemDetails('service-unavailable', 'Service Unavailable', 503, 'Agent messaging transport (NATS) is not connected', res.req.path, { code: 'SERVICE_UNAVAILABLE' })
    );
    return false;
  }

  private validId(res: Response, field: string, value: string): boolean {
    if (value && AGENT_ID_RE.test(value)) return true;
    res.status(422).json(
      ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field, message: `Invalid ${field}`, value }] })
    );
    return false;
  }

  /** §7.4 of INCIDENT-2026-05-29-CROSS-WORKSPACE-AGENT-LEAK.md — reject any
   *  `:id`-bearing route where the resolved agent's workspace doesn't match
   *  the caller's workspace. Closes the silent 201/200 footgun where a known
   *  cross-workspace agentId (obtained out-of-band) used to succeed at the
   *  HTTP layer. 404 when the agent doesn't exist at all.
   *
   *  Caller workspace comes from `req.ctx.workspaceId` (set by requireRole +
   *  workspaceContext from the X-Workspace-Id header) — NOT operatorContext,
   *  which server.ts populates only for human `req.user`, leaving it empty for
   *  an agent's own AGENT_API_TOKEN. Reading operatorContext here used to make
   *  the check short-circuit to "allow" for every AGENT caller (callerWs
   *  undefined), so an agent in workspace A could read a known workspace-B
   *  agent's conversations/activity/ledger via these :id read routes. */
  private callerOwnsAgent(res: Response, agentId: string): boolean {
    const agentWs = AGENT_WORKSPACE_RESOLVER.get(agentId);
    if (!agentWs) {
      res.status(404).json(ApiResponse.notFoundProblem('agent', agentId, res.req.path));
      return false;
    }
    const callerWs = (res.req as AuthzRequest).ctx?.workspaceId;
    if (callerWs && callerWs !== agentWs) {
      res.status(403).json(ApiResponse.forbiddenProblem('You do not have permission to access this resource', res.req.path));
      return false;
    }
    return true;
  }

  // GET /api/sandbox/agents
  async listAgents(_req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    try {
      const agents = await this.app.listAgents();
      // Browser-side cache aligned with workspace-web's `useAgents` refetch interval (4s) —
      // absorbs duplicate fetches from re-renders, tab visibility flaps, and React Query's
      // mount-time prefetch stampede. `private` so a shared proxy never caches workspace-
      // scoped data. See docs/specs/AGENT-RUNTIME/LATENCY-AUDIT-AND-FIXES.md WIN-5.
      //
      // Vary on X-Workspace-Id is LOAD-BEARING: this endpoint's scope lives in the header, not
      // the URL, so every workspace hits the identical `/api/sandbox/agents`. `private` only stops
      // SHARED caches — the user's OWN browser still keys on URL alone, so without this Vary it
      // serves the previous workspace's agents for up to 4s after a switch (a cross-workspace cache
      // leak that sits below React Query and survives the client-side fix). Vary makes the browser
      // cache key include the workspace, so a switch is a cache miss → fresh fetch.
      res.vary('X-Workspace-Id');
      res.setHeader('Cache-Control', 'private, max-age=4');
      res.json(ApiResponse.success({ agents, total: agents.length }));
    } catch (error) {
      this.logger.error('messaging.agents.list.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list agents', res.req.path));
    }
  }

  // GET /api/sandbox/agents/:id/conversations
  async getAgentConversations(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    try {
      const conversations = await this.app.listConversations(id);
      res.json(ApiResponse.success({ agentId: id, conversations }));
    } catch (error) {
      this.logger.error('messaging.conversations.list.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list conversations', res.req.path));
    }
  }

  // GET /api/sandbox/conversations/:agentA/:agentB
  async getConversation(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const { agentA, agentB } = req.params;
    if (!this.validId(res, 'agentA', agentA) || !this.validId(res, 'agentB', agentB)) return;
    if (!this.callerOwnsAgent(res, agentA)) return;
    if (!this.callerOwnsAgent(res, agentB)) return;
    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 200, 1), 1000);
    try {
      const messages = await this.app.getConversation(agentA, agentB, limit);
      res.json(ApiResponse.success({ participants: [agentA, agentB], messages, total: messages.length }));
    } catch (error) {
      this.logger.error('messaging.conversation.get.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get conversation', res.req.path));
    }
  }

  // POST /api/sandbox/agents/:id/messages   body: { content, from? }
  async sendMessage(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const to = req.params.id;
    if (!this.validId(res, 'id', to)) return;
    if (!this.callerOwnsAgent(res, to)) return;

    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    if (!content.trim()) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'content', message: 'content is required' }] }));
      return;
    }
    if (content.length > MAX_CONTENT_LEN) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'content', message: `content exceeds ${MAX_CONTENT_LEN} chars` }] }));
      return;
    }
    const from = typeof req.body?.from === 'string' ? req.body.from : undefined;
    if (from && !AGENT_ID_RE.test(from)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'from', message: 'Invalid from', value: from }] }));
      return;
    }
    try {
      const message = await this.app.sendMessage(to, content, from);
      res.status(201).json(ApiResponse.success({ message }));
    } catch (error) {
      this.logger.error('messaging.message.send.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to send message', res.req.path));
    }
  }

  // POST /api/sandbox/agents/messages/broadcast   body: { content, from? }
  async broadcast(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    if (!content.trim()) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'content', message: 'content is required' }] }));
      return;
    }
    if (content.length > MAX_CONTENT_LEN) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'content', message: `content exceeds ${MAX_CONTENT_LEN} chars` }] }));
      return;
    }
    const from = typeof req.body?.from === 'string' ? req.body.from : undefined;
    if (from && !AGENT_ID_RE.test(from)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'from', message: 'Invalid from', value: from }] }));
      return;
    }
    try {
      const result = await this.app.broadcast(content, from);
      res.status(201).json(ApiResponse.success(result));
    } catch (error) {
      this.logger.error('messaging.broadcast.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to broadcast', res.req.path));
    }
  }

  // POST /api/sandbox/agents/:id/cancel — interrupt the agent's current turn
  async cancel(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    try {
      await this.app.cancel(id);
      res.json(ApiResponse.success({ cancelled: id }));
    } catch (error) {
      this.logger.error('agent.cancel.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to cancel', res.req.path));
    }
  }

  // POST /api/sandbox/agents/:id/standby — put the worker into standby (sleep): the container keeps
  // running but the worker stops accepting turns until woken. Cheap to resume (no container restart).
  // Distinct from /cancel (interrupt current turn) and /stop (terminate the container).
  async standby(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    try {
      await this.app.control(id, 'standby');
      res.json(ApiResponse.success({ standby: id }));
    } catch (error) {
      this.logger.error('agent.standby.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to put into standby', res.req.path));
    }
  }

  // POST /api/sandbox/agents/:id/wake — wake the worker from standby (instant; no container restart).
  async wake(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    try {
      await this.app.control(id, 'wake');
      res.json(ApiResponse.success({ woke: id }));
    } catch (error) {
      this.logger.error('agent.wake.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to wake', res.req.path));
    }
  }

  // POST /api/sandbox/agents/:id/control — runtime control: resume a paused agent or adjust its per-thread turn budget
  async control(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    const action = String(req.body?.action ?? '');
    if (action !== 'resume' && action !== 'set_thread_budget') {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'action', message: 'must be "resume" or "set_thread_budget"', value: action }] }));
      return;
    }
    let value: number | undefined;
    if (action === 'set_thread_budget') {
      value = Number(req.body?.value);
      if (!Number.isFinite(value) || value <= 0) {
        res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'value', message: 'must be a positive number', value: String(req.body?.value) }] }));
        return;
      }
    }
    try {
      await this.app.control(id, action, value);
      res.json(ApiResponse.success({ agentId: id, action, value }));
    } catch (error) {
      this.logger.error('agent.control.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to control agent', res.req.path));
    }
  }

  // ── Oracle fleet management (NomiOracle "full tool belt") ───────────────────
  // Authority (Oracle-only) is enforced upstream in mcp-agent-server's isOracle()
  // gate; here we enforce the workspace-ownership boundary (callerOwnsAgent) and
  // proxy to the AppService, which composes the runtime effect with the durable
  // agents-api write. `currentOperator()` carries the per-request workspace.

  // Workspace + actor come from req.ctx / req.principal (set by requireRole +
  // workspaceContext from the X-Workspace-Id header) — NOT operatorContext, which
  // server.ts only populates for human `req.user`, leaving it empty for the
  // agent's own AGENT_API_TOKEN (the caller for these Oracle tools).
  private callerWorkspace(req: Request, res: Response): string | undefined {
    const ws = (req as AuthzRequest).ctx?.workspaceId;
    if (!ws) {
      res.status(400).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 400, 'No active workspace on this request', req.path, { code: 'BAD_REQUEST' }));
      return undefined;
    }
    return ws;
  }

  // DELETE /api/sandbox/agents/:id — hard delete: tear down the sandbox then drop
  // the durable agents-api row. Irreversible (operator-chosen semantics).
  async deleteAgent(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    const workspaceId = this.callerWorkspace(req, res);
    if (!workspaceId) return;
    try {
      await this.app.deleteAgentFully(id, workspaceId);
      res.json(ApiResponse.success({ agentId: id, deleted: true }));
    } catch (error) {
      this.logger.error('agent.delete.error', { agentId: id, err: error instanceof Error ? error.message : String(error) });
      res.status(502).json(ApiResponse.problemDetails('agent-delete-failed', 'Agent Delete Failed', 502, 'Failed to delete agent', req.path, { code: 'AGENT_DELETE_FAILED' }));
    }
  }

  // PATCH /api/sandbox/agents/:id/profile  body: { name?, role?, reason? }
  // Rename (name) / retitle (role) — durable columns + persona JSONB + hot-reload.
  async updateProfile(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    const workspaceId = this.callerWorkspace(req, res);
    if (!workspaceId) return;
    const name = typeof req.body?.name === 'string' ? req.body.name : undefined;
    const role = typeof req.body?.role === 'string' ? req.body.role : undefined;
    if (name === undefined && role === undefined) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'name|role', message: 'at least one of name or role is required' }] }));
      return;
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    try {
      const agent = await this.app.updateAgentProfile({
        agentId: id, workspaceId, name, role, reason, actorAgentId: (req as AuthzRequest).principal?.id,
      });
      res.json(ApiResponse.success({ agent }));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error('agent.profile.error', { agentId: id, err: msg });
      if (/VALIDATION_FAILED|invalid agent (name|role)/i.test(msg)) {
        res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'name|role', message: 'Invalid name or role' }] }));
        return;
      }
      res.status(502).json(ApiResponse.problemDetails('agent-profile-failed', 'Agent Profile Failed', 502, 'Failed to update agent profile', req.path, { code: 'AGENT_PROFILE_FAILED' }));
    }
  }

  // POST /api/sandbox/agents/:id/lifecycle  body: { action: stop|start|standby|wake, requestedBy? }
  async lifecycle(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    const workspaceId = this.callerWorkspace(req, res);
    if (!workspaceId) return;
    const action = String(req.body?.action ?? '');
    if (!['stop', 'start', 'standby', 'wake'].includes(action)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'action', message: 'must be stop | start | standby | wake', value: action }] }));
      return;
    }
    let requestedBy: { userId: string; displayName: string; email?: string } | undefined;
    if (action === 'start') {
      const rb = req.body?.requestedBy;
      if (!rb?.userId || !rb?.displayName) {
        res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'requestedBy', message: 'action=start requires requestedBy.{userId, displayName}' }] }));
        return;
      }
      requestedBy = { userId: String(rb.userId), displayName: String(rb.displayName), email: rb.email ? String(rb.email) : undefined };
    }
    try {
      const r = await this.app.setLifecycleState({ agentId: id, workspaceId, action: action as 'stop' | 'start' | 'standby' | 'wake', requestedBy });
      res.json(ApiResponse.success({ agentId: id, action, status: r.status }));
    } catch (error) {
      this.logger.error('agent.lifecycle.error', { agentId: id, action, err: error instanceof Error ? error.message : String(error) });
      res.status(502).json(ApiResponse.problemDetails('agent-lifecycle-failed', 'Agent Lifecycle Failed', 502, `Failed to ${action} agent`, req.path, { code: 'AGENT_LIFECYCLE_FAILED' }));
    }
  }

  // POST /api/sandbox/agents/cancel-all — interrupt every busy agent
  async cancelAll(_req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    try {
      await this.app.cancelAll();
      res.json(ApiResponse.success({ cancelled: 'all' }));
    } catch (error) {
      this.logger.error('agent.cancel_all.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to cancel all', res.req.path));
    }
  }

  private parseSince(value: unknown): string | undefined {
    if (typeof value !== 'string' || !value) return undefined;
    const t = Date.parse(value);
    return Number.isNaN(t) ? undefined : new Date(t).toISOString();
  }

  // GET /api/sandbox/agents/:id/activity?limit&since — durable per-agent event history
  async getAgentActivity(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 200, 1), 1000);
    const sinceISO = this.parseSince(req.query.since);
    try {
      const events = await this.app.getAgentActivity(id, { limit, sinceISO });
      res.json(ApiResponse.success({ agentId: id, events, total: events.length }));
    } catch (error) {
      this.logger.error('agent.activity.get.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get agent activity', res.req.path));
    }
  }

  // GET /api/sandbox/events?limit&since&agentId — global durable event history (panel backfill)
  async getEvents(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 300, 1), 2000);
    const sinceISO = this.parseSince(req.query.since);
    const agentId = typeof req.query.agentId === 'string' ? req.query.agentId : undefined;
    if (agentId && !AGENT_ID_RE.test(agentId)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'agentId', message: 'Invalid agentId', value: agentId }] }));
      return;
    }
    try {
      const events = await this.app.getEvents({ limit, sinceISO, agentId });
      res.json(ApiResponse.success({ events, total: events.length }));
    } catch (error) {
      this.logger.error('events.get.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get events', res.req.path));
    }
  }

  // PATCH /api/sandbox/agents/:id  body: { alias }
  async setAlias(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    const alias = typeof req.body?.alias === 'string' ? req.body.alias : '';
    if (alias.length > 64) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'alias', message: 'alias too long' }] }));
      return;
    }
    try {
      this.app.setAlias(id, alias);
      res.json(ApiResponse.success({ id, alias: alias.trim() || undefined }));
    } catch (error) {
      this.logger.error('agent.alias.set.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to set alias', res.req.path));
    }
  }

  private validChannelId(res: Response, value: string): boolean {
    if (value && CHANNEL_ID_RE.test(value)) return true;
    res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'channelId', message: 'Invalid channelId', value }] }));
    return false;
  }

  private validContent(res: Response, content: unknown): content is string {
    if (typeof content !== 'string' || !content.trim()) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'content', message: 'content is required' }] }));
      return false;
    }
    if (content.length > MAX_CONTENT_LEN) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'content', message: `content exceeds ${MAX_CONTENT_LEN} chars` }] }));
      return false;
    }
    return true;
  }

  // GET /api/sandbox/channels
  async listChannels(_req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    try {
      const channels = await this.app.listChannels();
      // Browser-side cache aligned with `useChannels` refetch interval (5s). Same rationale
      // as listAgents — see WIN-5 in the latency spec. Vary on X-Workspace-Id is LOAD-BEARING:
      // the workspace scope is in the header, not the URL, so without it the browser serves the
      // previous workspace's channels for up to 5s after a switch (cross-workspace cache leak).
      res.vary('X-Workspace-Id');
      res.setHeader('Cache-Control', 'private, max-age=5');
      res.json(ApiResponse.success({ channels, total: channels.length }));
    } catch (error) {
      this.logger.error('channels.list.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list channels', res.req.path));
    }
  }

  // POST /api/sandbox/channels  body: { title, memberIds[], policy? }
  async createGroup(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const title = typeof req.body?.title === 'string' ? req.body.title : '';
    const memberIds = Array.isArray(req.body?.memberIds) ? req.body.memberIds : [];
    if (!title.trim()) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'title', message: 'title is required' }] }));
      return;
    }
    if (!memberIds.every((m: unknown) => typeof m === 'string' && AGENT_ID_RE.test(m))) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'memberIds', message: 'invalid member id' }] }));
      return;
    }
    // WS5 (D-VOICE-34) — optional media block makes the new channel a voice/video room. Only the
    // client-supplied hint (mode + enabled) is accepted; the server derives the rest in createGroup.
    const mediaRaw = req.body?.media;
    let media: { mode: 'voice' | 'video'; enabled?: boolean } | undefined;
    if (mediaRaw !== undefined) {
      if (typeof mediaRaw !== 'object' || mediaRaw === null || (mediaRaw.mode !== 'voice' && mediaRaw.mode !== 'video')) {
        res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'media.mode', message: "must be 'voice' or 'video'" }] }));
        return;
      }
      media = { mode: mediaRaw.mode, ...(typeof mediaRaw.enabled === 'boolean' ? { enabled: mediaRaw.enabled } : {}) };
    }
    // P5 — create a private (#leadership) channel: memberIds becomes the explicit read/write ACL.
    const isPrivate = req.body?.private === true;
    try {
      const channel = await this.app.createGroup({ title, memberIds, policy: req.body?.policy, media, private: isPrivate });
      res.status(201).json(ApiResponse.success({ channel }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to create group';
      // A private channel must be founded by a person — surface that as a 422, not a 500.
      if (/private channel must be created by a person/i.test(message)) {
        res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, message, req.path, { code: 'VALIDATION_ERROR' }));
        return;
      }
      this.logger.error('channel.create.error', { err: message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to create group', res.req.path));
    }
  }

  // GET /api/sandbox/channels/:id
  async getChannel(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validChannelId(res, id)) return;
    try {
      const channel = await this.app.getChannel(id);
      if (!channel) {
        res.status(404).json(ApiResponse.notFoundProblem('Channel', id, res.req.path));
        return;
      }
      res.json(ApiResponse.success({ channel }));
    } catch (error) {
      this.logger.error('channel.get.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get channel', res.req.path));
    }
  }

  // PATCH /api/sandbox/channels/:id  body: { title?, memberIds?, policy?, quiet? }
  async updateChannel(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validChannelId(res, id)) return;
    const { title, memberIds, policy, quiet } = req.body ?? {};
    if (memberIds !== undefined && !(Array.isArray(memberIds) && memberIds.every((m: unknown) => typeof m === 'string' && AGENT_ID_RE.test(m)))) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'memberIds', message: 'invalid member id' }] }));
      return;
    }
    try {
      const channel = await this.app.updateChannel(id, { title, memberIds, policy, quiet });
      res.json(ApiResponse.success({ channel }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to update channel';
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, message, req.path, { code: 'VALIDATION_ERROR' }));
    }
  }

  // DELETE /api/sandbox/channels/:id
  async deleteChannel(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validChannelId(res, id)) return;
    try {
      await this.app.deleteChannel(id);
      res.json(ApiResponse.success({ id, deleted: true }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to delete channel';
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, message, req.path, { code: 'VALIDATION_ERROR' }));
    }
  }

  // GET /api/sandbox/channels/:id/messages?limit=&before=<seq>
  // `before` (a stream seq from a prior nextCursor) pages OLDER for reverse-infinite-scroll; omit
  // for the newest page. Response carries `nextCursor` (oldest seq, null when no older remain).
  async getChannelMessages(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validChannelId(res, id)) return;
    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 200, 1), 1000);
    const beforeRaw = parseInt(req.query.before as string);
    const before = Number.isFinite(beforeRaw) && beforeRaw > 0 ? beforeRaw : undefined;
    try {
      const { messages, nextCursor } = await this.app.getChannelHistory(id, limit, before);
      res.json(ApiResponse.success({ channelId: id, messages, total: messages.length, nextCursor }));
    } catch (error) {
      if (error instanceof Error && error.message === 'Channel not found') {
        res.status(404).json(ApiResponse.notFoundProblem('channel', id, res.req.path));
        return;
      }
      this.logger.error('channel.messages.get.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get channel messages', res.req.path));
    }
  }

  // POST /api/sandbox/channels/:id/messages  body: { content, clientId?, threadRootId?, broadcast?, mentions? }
  // MENTIONS-PROTOCOL D-MEN-3 — `mentions: string[]` is the optional structured channel for agent
  // ids / reserved tokens; merges with body-parse in the canonical server resolver.
  async postToChannel(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validChannelId(res, id)) return;
    if (!this.validContent(res, req.body?.content)) return;
    const threadRootId = typeof req.body?.threadRootId === 'string' ? req.body.threadRootId : undefined;
    const broadcast = req.body?.broadcast === true;
    const mentions = sanitizeStructuredMentions(req.body?.mentions);
    // MESSAGE-CORRECTION-SPEC — a correction is a normal message carrying the id of the one it
    // corrects. Validated against the message-id shape; the post path links them and skips dispatch.
    const correctsId = typeof req.body?.correctsId === 'string' && MESSAGE_ID_RE.test(req.body.correctsId) ? req.body.correctsId : undefined;
    // next-UX P1 (scoped messages, frame 08) — the composer scope-picker's audience REQUEST.
    // Passed through UNTRUSTED: the gateway clamps it (clampAudience, senderIsHuman) before the
    // single stored copy is stamped — narrowing-only by construction, sender always included.
    const audience = req.body?.audience;
    try {
      const result = await this.app.postToChannel(id, req.body.content, undefined, { clientId: req.body?.clientId, threadRootId, broadcast, structuredMentions: mentions, correctsId, audience });
      res.status(201).json(ApiResponse.success(result));
    } catch (error) {
      if (isMentionRejected(error)) {
        res.status(400).json(ApiResponse.problemDetails('mention-non-member', 'Mention Non Member', 400, error.message, req.path, { code: 'mention_non_member' }));
        return;
      }
      const message = error instanceof Error ? error.message : 'Failed to post message';
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, message, req.path, { code: 'VALIDATION_ERROR' }));
    }
  }

  // GET /api/sandbox/channels/:id/threads/:rootId?limit&before — a thread (root + replies + nextCursor)
  async getThread(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    const rootId = req.params.rootId;
    if (!this.validChannelId(res, id)) return;
    if (!rootId || !MESSAGE_ID_RE.test(rootId)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'rootId', message: 'Invalid rootId', value: rootId }] }));
      return;
    }
    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 100, 1), 1000);
    const beforeRaw = parseInt(req.query.before as string);
    const before = Number.isFinite(beforeRaw) && beforeRaw > 0 ? beforeRaw : undefined;
    try {
      const { root, messages, nextCursor } = await this.app.getThread(id, rootId, limit, before);
      res.json(ApiResponse.success({ channelId: id, rootId, root, messages, total: messages.length, nextCursor }));
    } catch (error) {
      if (error instanceof Error && error.message === 'Channel not found') {
        res.status(404).json(ApiResponse.notFoundProblem('channel', id, res.req.path));
        return;
      }
      this.logger.error('thread.get.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get thread', res.req.path));
    }
  }

  // GET /api/sandbox/threads — the cross-channel "Threads" inbox (all threads, newest activity first)
  async listThreads(_req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    try {
      const threads = await this.app.listThreads();
      res.json(ApiResponse.success({ threads, total: threads.length }));
    } catch (error) {
      this.logger.error('threads.list.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list threads', res.req.path));
    }
  }

  // POST /api/sandbox/channels/:id/threads/:rootId/messages  body: { content, clientId?, broadcast?, mentions? }
  async postThreadReply(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    const rootId = req.params.rootId;
    if (!this.validChannelId(res, id)) return;
    if (!rootId || !MESSAGE_ID_RE.test(rootId)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'rootId', message: 'Invalid rootId', value: rootId }] }));
      return;
    }
    if (!this.validContent(res, req.body?.content)) return;
    const broadcast = req.body?.broadcast === true;
    const mentions = sanitizeStructuredMentions(req.body?.mentions);
    // MESSAGE-CORRECTION-SPEC — corrections are allowed inside threads too.
    const correctsId = typeof req.body?.correctsId === 'string' && MESSAGE_ID_RE.test(req.body.correctsId) ? req.body.correctsId : undefined;
    try {
      const result = await this.app.postToChannel(id, req.body.content, undefined, { clientId: req.body?.clientId, threadRootId: rootId, broadcast, structuredMentions: mentions, correctsId });
      res.status(201).json(ApiResponse.success(result));
    } catch (error) {
      if (isMentionRejected(error)) {
        res.status(400).json(ApiResponse.problemDetails('mention-non-member', 'Mention Non Member', 400, error.message, req.path, { code: 'mention_non_member' }));
        return;
      }
      const message = error instanceof Error ? error.message : 'Failed to post reply';
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, message, req.path, { code: 'VALIDATION_ERROR' }));
    }
  }

  // A draft scope is a channelId or `${channelId}:t:${rootId}`, prefixed by the
  // client with `${workspaceId}/` for per-workspace isolation (workspaceScopedKey)
  // — so allow ':' AND '/' on top of the channel charset. The scope is base64url-
  // encoded into the KV key downstream, so '/' is opaque to storage.
  private validScope(res: Response, value: string): boolean {
    if (value && /^[A-Za-z0-9._:/-]{1,256}$/.test(value)) return true;
    res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'scope', message: 'Invalid scope', value }] }));
    return false;
  }

  // GET /api/sandbox/drafts — the operator's unsent message drafts (for cross-device hydration)
  async listDrafts(_req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    try {
      const drafts = await this.app.listDrafts();
      res.json(ApiResponse.success({ drafts, total: drafts.length }));
    } catch (error) {
      this.logger.error('drafts.list.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list drafts', res.req.path));
    }
  }

  // PUT /api/sandbox/drafts/:scope  body: { text, updatedAt? }  (empty text clears the draft)
  async putDraft(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const scope = req.params.scope;
    if (!this.validScope(res, scope)) return;
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    if (text.length > MAX_CONTENT_LEN) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'text', message: `must be ≤ ${MAX_CONTENT_LEN} chars`, value: `${text.length}` }] }));
      return;
    }
    const updatedAt = Number(req.body?.updatedAt) || Date.now();
    try {
      if (!text.trim()) {
        await this.app.deleteDraft(scope);
        res.json(ApiResponse.success({ scope, cleared: true }));
        return;
      }
      const draft = await this.app.putDraft(scope, text, updatedAt);
      res.json(ApiResponse.success({ draft }));
    } catch (error) {
      this.logger.error('draft.save.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to save draft', res.req.path));
    }
  }

  // DELETE /api/sandbox/drafts/:scope — clear one draft (on send)
  async deleteDraft(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const scope = req.params.scope;
    if (!this.validScope(res, scope)) return;
    try {
      await this.app.deleteDraft(scope);
      res.json(ApiResponse.success({ scope, cleared: true }));
    } catch (error) {
      this.logger.error('draft.delete.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to delete draft', res.req.path));
    }
  }

  // GET /api/sandbox/agents/:id — profile bundle (identity + runtime + inbox depth)
  async getAgentProfile(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    try {
      res.json(ApiResponse.success({ profile: await this.app.getAgentProfile(id) }));
    } catch (error) {
      this.logger.error('agent.profile.get.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get agent profile', res.req.path));
    }
  }

  // GET /api/sandbox/agents/:id/metrics — resource + disk + tokens + cost + inbox (§6)
  async getAgentMetrics(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    try {
      res.json(ApiResponse.success({ metrics: await this.app.getAgentMetrics(id) }));
    } catch (error) {
      this.logger.error('agent.metrics.get.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get agent metrics', res.req.path));
    }
  }

  // GET /api/sandbox/agents/:id/sessions — per-thread session summaries (ContextModel summaries)
  async getAgentSessions(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    try {
      const sessions = await this.app.getAgentSessions(id);
      res.json(ApiResponse.success({ sessions, total: sessions.length }));
    } catch (error) {
      this.logger.error('agent.sessions.get.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get agent sessions', res.req.path));
    }
  }

  // GET /api/sandbox/agents/:id/sessions/:tid/context — full ContextModel for one session
  async getSessionContext(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    const tid = req.params.tid;
    if (!tid || !/^[A-Za-z0-9._:-]{1,256}$/.test(tid)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'tid', message: 'Invalid tid', value: tid }] }));
      return;
    }
    try {
      const context = await this.app.getSessionContext(id, tid);
      if (!context) { res.status(404).json(ApiResponse.notFoundProblem('session', tid, res.req.path)); return; }
      res.json(ApiResponse.success({ context }));
    } catch (error) {
      this.logger.error('session.context.get.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get session context', res.req.path));
    }
  }

  // GET /api/sandbox/agents/:id/ledger — the agent's decision ledger (newest-first)
  async getAgentLedger(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    try {
      const entries = await this.app.getAgentLedger(id);
      res.json(ApiResponse.success({ entries, total: entries.length }));
    } catch (error) {
      this.logger.error('agent.ledger.get.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get agent ledger', res.req.path));
    }
  }

  // DELETE /api/sandbox/agents/:id/sessions/:tid — clear a session's durable context (resume + transcript)
  async clearSession(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (!this.validId(res, 'id', id)) return;
    if (!this.callerOwnsAgent(res, id)) return;
    const tid = req.params.tid;
    if (!tid || !/^[A-Za-z0-9._:-]{1,256}$/.test(tid)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'tid', message: 'Invalid tid', value: tid }] }));
      return;
    }
    try {
      await this.app.clearSession(id, tid);
      res.json(ApiResponse.success({ cleared: tid }));
    } catch (error) {
      this.logger.error('session.clear.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to clear session', res.req.path));
    }
  }

  // GET /api/sandbox/board — the shared work board: tasks + approvals (live updates ride WS /events)
  async getBoard(_req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    try {
      const [tasks, approvals] = await Promise.all([this.app.listTasks(), this.app.listApprovals()]);
      res.json(ApiResponse.success({ tasks, approvals, total: tasks.length }));
    } catch (error) {
      this.logger.error('board.get.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get board', res.req.path));
    }
  }

  // GET /api/sandbox/widgets/:id — canonical doc for a living widget (W-5). The FE hydrates the
  // inline / ?widget= surface from here on load; in-session updates ride the events-WS `kind:'widget'`
  // overlay. 404 when unknown/purged → the caller falls back to the durable seed doc on the message.
  async getWidget(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(id)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'id', message: 'invalid widget id', value: String(id) }] }));
      return;
    }
    try {
      const widget = await this.app.getWidget(id);
      if (!widget) {
        res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, `No widget ${id}`, res.req.path, { code: 'NOT_FOUND' }));
        return;
      }
      res.json(ApiResponse.success(widget));
    } catch (error) {
      this.logger.error('widget.get.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get widget', res.req.path));
    }
  }

  // PUT /api/sandbox/widgets/:id/draft  body: { fields: {<name>: <value>} }
  // Two-way binding Phase 1 — the FE streams the operator's in-progress widget input here (debounced).
  // Merge-on-write; TTL-reaped. The agent reads it on its next turn via the `widget_draft_get` tool.
  private validWidgetId(res: Response, id: string): boolean {
    if (typeof id === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(id)) return true;
    res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'id', message: 'invalid widget id', value: String(id) }] }));
    return false;
  }

  async putWidgetDraft(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const workspaceId = this.callerWorkspace(req, res);
    if (!workspaceId) return;
    const id = req.params.id;
    if (!this.validWidgetId(res, id)) return;
    const fields = (req.body as { fields?: unknown })?.fields;
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'fields', message: 'fields must be an object', value: String(fields) }] }));
      return;
    }
    try {
      const draft = await this.app.putWidgetDraft(workspaceId, id, fields as Record<string, unknown>);
      res.json(ApiResponse.success(draft));
    } catch (error) {
      this.logger.error('widget.draft.put.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to save widget draft', res.req.path));
    }
  }

  async getWidgetDraft(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const workspaceId = this.callerWorkspace(req, res);
    if (!workspaceId) return;
    const id = req.params.id;
    if (!this.validWidgetId(res, id)) return;
    try {
      const draft = await this.app.getWidgetDraft(workspaceId, id);
      res.json(ApiResponse.success(draft ?? { widgetId: id, fields: {}, updatedAt: 0 }));
    } catch (error) {
      this.logger.error('widget.draft.get.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get widget draft', res.req.path));
    }
  }

  // DELETE /api/sandbox/widgets/:id/draft — clear the draft (the FE calls this on a successful submit;
  // the TTL is the safety net). Idempotent.
  async deleteWidgetDraft(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const workspaceId = this.callerWorkspace(req, res);
    if (!workspaceId) return;
    const id = req.params.id;
    if (!this.validWidgetId(res, id)) return;
    try {
      await this.app.clearWidgetDraft(workspaceId, id);
      res.json(ApiResponse.success({ widgetId: id, cleared: true }));
    } catch (error) {
      this.logger.error('widget.draft.delete.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to clear widget draft', res.req.path));
    }
  }

  // PATCH /api/sandbox/tasks/:id  body: { state?, title?, details?, priority?, owner?, reviewer? }
  // Operator edit/move of a board task (HITL); revision-checked, notifies the task's channel + owner.
  async updateTask(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const id = req.params.id;
    if (typeof id !== 'string' || !/^t-[\w-]+$/.test(id)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'id', message: 'invalid task id', value: String(id) }] }));
      return;
    }
    const b = (req.body ?? {}) as Record<string, unknown>;
    const STATES = ['open', 'claimed', 'in_progress', 'in_review', 'done', 'blocked'];
    const PRIORITIES = ['low', 'medium', 'high'];
    if (b.state !== undefined && !STATES.includes(b.state as string)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'state', message: `must be one of: ${STATES.join(', ')}`, value: String(b.state) }] }));
      return;
    }
    if (b.priority !== undefined && !PRIORITIES.includes(b.priority as string)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'priority', message: `must be one of: ${PRIORITIES.join(', ')}`, value: String(b.priority) }] }));
      return;
    }
    const patch: Parameters<AgentMessagingAppService['updateTask']>[1] = {};
    if (b.state !== undefined) patch.state = b.state as typeof patch.state;
    if (b.priority !== undefined) patch.priority = b.priority as typeof patch.priority;
    if (typeof b.title === 'string') patch.title = sliceGraphemes(b.title, 200);
    if (typeof b.details === 'string') patch.details = sliceGraphemes(b.details, MAX_CONTENT_LEN);
    const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 128)) : []);
    if (b.owners !== undefined) patch.owners = ids(b.owners);
    if (b.reviewers !== undefined) patch.reviewers = ids(b.reviewers);
    if (b.dependsOn !== undefined) patch.dependsOn = ids(b.dependsOn);
    try {
      const task = await this.app.updateTask(id, patch);
      res.json(ApiResponse.success({ task }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to update task';
      const status = /no task/i.test(message) ? 404 : 422;
      res.status(status).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', status, message, req.path, { code: 'VALIDATION_ERROR' }));
    }
  }

  // POST /api/sandbox/tasks  body: { title, details?, channelId?, priority?, parentTaskId?, dependsOn?, acceptanceCriteria? }
  // Operator seeds a board task/epic (HITL). channelId defaults to the GLOBAL board; the fleet decomposes + claims.
  async createTask(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const title = typeof b.title === 'string' ? b.title.trim() : '';
    if (!title) { res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'title', message: 'title is required' }] })); return; }
    const PRIORITIES = ['low', 'medium', 'high'];
    if (b.priority !== undefined && !PRIORITIES.includes(b.priority as string)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'priority', message: `must be one of: ${PRIORITIES.join(', ')}`, value: String(b.priority) }] }));
      return;
    }
    const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 256)) : []);
    try {
      const task = await this.app.createTask({
        title: sliceGraphemes(title, 200),
        details: typeof b.details === 'string' ? sliceGraphemes(b.details, MAX_CONTENT_LEN) : '',
        channelId: typeof b.channelId === 'string' && b.channelId.trim() ? b.channelId.trim() : undefined,
        priority: b.priority as 'low' | 'medium' | 'high' | undefined,
        parentTaskId: typeof b.parentTaskId === 'string' ? b.parentTaskId : undefined,
        dependsOn: strs(b.dependsOn),
        acceptance: strs(b.acceptanceCriteria),
        // next-UX P2 (goal spine) — attribute the task to a goal (HITL/harness seed surface; the
        // agent path stamps goalId via asTools on the MCP tool, this is the HTTP create equivalent
        // so a seeded board task lights up the goal's hub/rollup). Maps to board_task.goal_id.
        ...(typeof b.goalId === 'string' && b.goalId ? { goalId: b.goalId } : {}),
      });
      res.status(201).json(ApiResponse.success({ task }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to create task';
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, message, req.path, { code: 'VALIDATION_ERROR' }));
    }
  }

  // GET /api/sandbox/workflows — feature pipelines (live updates ride the events WS)
  async listWorkflows(_req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    try {
      const workflows = await this.app.listWorkflows();
      res.json(ApiResponse.success({ workflows, total: workflows.length }));
    } catch (error) {
      this.logger.error('workflows.list.error', { err: error instanceof Error ? error.message : String(error) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list workflows', res.req.path));
    }
  }

  // POST /api/sandbox/workflows  body: { title, details?, channelId? } — start a feature pipeline
  async startWorkflow(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const title = typeof req.body?.title === 'string' ? req.body.title : '';
    if (!title.trim()) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'title', message: 'title is required' }] }));
      return;
    }
    if (title.length > 200) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'title', message: 'title too long' }] }));
      return;
    }
    const details = typeof req.body?.details === 'string' ? req.body.details.slice(0, MAX_CONTENT_LEN) : undefined;
    const channelId = typeof req.body?.channelId === 'string' && CHANNEL_ID_RE.test(req.body.channelId) ? req.body.channelId : undefined;
    try {
      const workflow = await this.app.startWorkflow({ title: title.trim(), details, channelId });
      res.status(201).json(ApiResponse.success({ workflow }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to start workflow';
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, message, req.path, { code: 'VALIDATION_ERROR' }));
    }
  }

  // APPROVAL-SOTA ④ — resolveApproval removed. There is ONE resolve endpoint, on
  // workspaces-api (the PG system-of-record); the legacy runtime-api KV resolve route +
  // its app/gateway/BoardService chain are deleted (no caller remained).

  // AGENT-TOOL-PLANE.md §13 Phase 15 — POST /api/sandbox/asks/:askId/answer
  //   body: { value?: unknown, declined?: true }
  // First-click-wins (D-ASK-3) via KV CAS at the gateway; replay returns 200 with
  // `{changed:false}` so the operator UI can show "answered by X" silently. Body shape is
  // discriminated: `{declined:true}` → operator skipped (only valid when the widget shipped a
  // skip_action_id); anything else → `{value}` is the answer.
  async answerAsk(req: Request, res: Response): Promise<void> {
    if (!this.ensureReady(res)) return;
    const askId = req.params.askId;
    if (!askId || !/^[A-Za-z0-9._-]{4,80}$/.test(askId)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', res.req.path, { errors: [{ field: 'askId', message: 'Invalid ask id', value: askId }] }));
      return;
    }
    const declined = req.body?.declined === true;
    const value = declined ? null : req.body?.value;
    try {
      const result = await this.app.answerAsk(askId, value, declined);
      // D-ASK-4 audit: log the resolution. platform.request_log middleware captures the line so
      // the audit trail persists even when the KV record TTLs out at 5 min.
      this.logger.info('ask_answered', {
        askId,
        status: result.status,
        changed: result.changed,
        askerAgentId: result.askerAgentId,
      });
      res.json(ApiResponse.success(result));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to answer ask';
      if (/^No ask /.test(message)) {
        res.status(404).json(ApiResponse.problemDetails('ask-not-found', 'Ask Not Found', 404, message, req.path, { code: 'ASK_NOT_FOUND' }));
        return;
      }
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, message, req.path, { code: 'VALIDATION_ERROR' }));
    }
  }
}
