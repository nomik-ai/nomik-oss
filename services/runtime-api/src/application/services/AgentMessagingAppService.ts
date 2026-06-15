// 🟢 APPLICATION LAYER - Agent messaging use cases.
//
// Consumes the AgentMessagingGateway port. Owns the operator identity and input
// normalization; request-shape validation stays in the controller (presentation).

import {
  AgentMessagingGateway,
  ChannelMessageListener,
  EventListener,
  CreateGroupInput,
  CreateMediaRoomChannelInput,
  PostToChannelOptions,
  UpdateChannelInput,
} from '../../domain/messaging/AgentMessagingGateway';
import { requireOperator } from '../../infrastructure/messaging/operatorContext';
import { AgentMessage, AgentSummary, BroadcastResult, ConversationRef } from '../../domain/messaging/AgentMessage';
import { Channel, ChannelMessage, ChannelSummary, ThreadDigest } from '../../domain/messaging/Channel';
import { AgentEvent, ActivityQuery } from '../../domain/messaging/AgentEvent';
import { Task } from '../../domain/messaging/Board';
import type { Approval } from '@nomik/platform';
import { Draft } from '../../domain/messaging/Draft';
import { AgentProfile, AgentMetrics, SessionSummary, ContextModel, LedgerEntry } from '../../domain/messaging/AgentProfile';
import { Workflow } from '../../domain/messaging/Workflow';
import type { AgentsApiAdminHttpClient, AgentPublicProfile } from '../../infrastructure/http/AgentsApiAdminHttpClient';
import type { WidgetDraftStore, WidgetDraft } from '../../infrastructure/messaging/WidgetDraftStore';

export class AgentMessagingAppService {
  constructor(
    private readonly gateway: AgentMessagingGateway,
    // Oracle fleet-management s2s client (rename/retitle/lifecycle/delete on agents-api).
    private readonly agentsAdmin: AgentsApiAdminHttpClient,
    // Two-way binding Phase 1 — live widget-draft capture (kept off the messaging gateway).
    private readonly widgetDrafts: WidgetDraftStore,
  ) {}

  isReady(): boolean {
    return this.gateway.isReady();
  }

  // agents & identity
  listAgents(): Promise<AgentSummary[]> {
    return this.gateway.listAgents();
  }
  setAlias(agentId: string, alias: string): void {
    this.gateway.setAlias(agentId, alias);
  }

  // Operator identity is per-request, carried by `operatorContext` (AsyncLocalStorage). Callers
  // that need the *current* operator read it from that ALS directly. `recordHuman` is the
  // background-path hook: the auth middleware tells the gateway which principals are humans so
  // its NATS consumers / KV watchers can classify senders/recipients without a request context.
  // `principalId` is the canonical identity.principals.id (NOT auth.users.id).
  recordHuman(principalId: string, displayName: string): void {
    this.gateway.recordHuman(principalId, displayName);
  }

  // 1:1 (back-compat)
  listConversations(agentId: string): Promise<ConversationRef[]> {
    return this.gateway.listConversations(agentId);
  }
  getConversation(agentA: string, agentB: string, limit?: number): Promise<AgentMessage[]> {
    return this.gateway.getConversation(agentA, agentB, limit);
  }
  sendMessage(to: string, content: string, from: string = requireOperator().principalId): Promise<AgentMessage> {
    return this.gateway.sendMessage(from, to, content.trim());
  }
  broadcast(content: string, from: string = requireOperator().principalId): Promise<BroadcastResult> {
    return this.gateway.broadcast(from, content.trim());
  }

  // control plane — interrupt the current turn
  cancel(agentId: string): Promise<void> {
    return this.gateway.cancel(agentId);
  }
  cancelAll(): Promise<void> {
    return this.gateway.cancelAll();
  }
  control(agentId: string, action: string, value?: number): Promise<void> {
    return this.gateway.control(agentId, action, value);
  }
  purgeAgentChat(agentId: string): Promise<void> {
    return this.gateway.purgeAgentChat(agentId);
  }

  // ── Oracle fleet management (NomiOracle "full tool belt") ───────────────────
  // Each method composes the runtime-side effect (Docker/NATS, owned here) with
  // the durable agents-api write (owned by the schema service, over s2s). The MCP
  // layer has already enforced Oracle-only authority before these are reached.

  /** Hard-delete: tear down the sandbox (container/sessions/host-dir/NATS/roster)
   *  THEN drop the durable agents-api row. Teardown first so a deleted row can
   *  never leave the reconciler trying to keep a now-unbacked agent alive. */
  async deleteAgentFully(agentId: string, workspaceId: string): Promise<void> {
    await this.gateway.forgetAgent(agentId);
    await this.agentsAdmin.deleteRow({ agentId, workspaceId });
  }

  /** Rename (name) / retitle (role): write the durable columns + persona JSONB,
   *  then fire the persona hot-reload so the running worker re-renders live. */
  async updateAgentProfile(input: {
    agentId: string; workspaceId: string; name?: string; role?: string; reason?: string; actorAgentId?: string;
  }): Promise<AgentPublicProfile> {
    const agent = await this.agentsAdmin.updateProfile(input);
    // Best-effort: a NATS hiccup must not fail a write that already committed —
    // the change lands on the next session boot regardless.
    await this.gateway.publishPersonaUpdated(input.agentId).catch(() => { /* hot-reload best-effort */ });
    return agent;
  }

  /** stop | start | standby | wake. For the reversible pair (standby/wake) drive
   *  the live worker quiesce/resume too; stop releases + start re-provisions the
   *  session on the agents-api side. */
  async setLifecycleState(input: {
    agentId: string; workspaceId: string; action: 'stop' | 'start' | 'standby' | 'wake';
    requestedBy?: { userId: string; displayName: string; email?: string };
  }): Promise<{ status: string }> {
    if (input.action === 'standby' || input.action === 'wake') {
      await this.gateway.control(input.agentId, input.action);
    }
    return this.agentsAdmin.lifecycleState(input);
  }

  // channels
  listChannels(): Promise<ChannelSummary[]> {
    return this.gateway.listChannels();
  }
  getChannel(channelId: string): Promise<Channel | null> {
    return this.gateway.getChannel(channelId);
  }
  createGroup(input: CreateGroupInput, createdBy: string = requireOperator().principalId): Promise<Channel> {
    return this.gateway.createGroup(input, createdBy);
  }
  createOrGetMediaRoomChannel(input: CreateMediaRoomChannelInput): Promise<Channel> {
    return this.gateway.createOrGetMediaRoomChannel(input);
  }
  updateChannel(channelId: string, patch: UpdateChannelInput): Promise<Channel> {
    return this.gateway.updateChannel(channelId, patch);
  }
  deleteChannel(channelId: string): Promise<void> {
    return this.gateway.deleteChannel(channelId);
  }
  getChannelMessages(channelId: string, limit?: number): Promise<ChannelMessage[]> {
    return this.gateway.getChannelMessages(channelId, limit);
  }
  getChannelHistory(channelId: string, limit?: number, beforeSeq?: number): Promise<{ messages: ChannelMessage[]; nextCursor: number | null }> {
    return this.gateway.getChannelHistory(channelId, limit, beforeSeq);
  }
  postToChannel(channelId: string, content: string, from: string = requireOperator().principalId, opts?: PostToChannelOptions): Promise<{ message: ChannelMessage; delivered: string[] }> {
    return this.gateway.postToChannel(channelId, from, content.trim(), opts);
  }
  getThread(channelId: string, rootId: string, limit?: number, beforeSeq?: number): Promise<{ root: ChannelMessage | null; messages: ChannelMessage[]; nextCursor: number | null }> {
    return this.gateway.getThread(channelId, rootId, limit, beforeSeq);
  }
  listThreads(): Promise<ThreadDigest[]> {
    return this.gateway.listThreads();
  }

  // live feeds
  subscribeActivity(agentId: string, listener: (line: string) => void): () => void {
    return this.gateway.subscribeActivity(agentId, listener);
  }
  // Wave D — workspace-wide activity subscription filtered by channel. One
  // server-side wildcard subscription replaces N per-agent client sockets.
  subscribeChannelActivity(workspaceId: string, channelId: string, listener: (line: string) => void): () => void {
    return this.gateway.subscribeChannelActivity(workspaceId, channelId, listener);
  }
  subscribeChannel(workspaceId: string, channelId: string, listener: ChannelMessageListener): () => void {
    return this.gateway.subscribeChannel(workspaceId, channelId, listener);
  }

  // durable activity history & global event trace
  getAgentActivity(agentId: string, opts?: { limit?: number; sinceISO?: string }): Promise<AgentEvent[]> {
    return this.gateway.getAgentActivity(agentId, opts);
  }
  // Raw NDJSON replay lines for the activity WS backfill-on-connect (App D.1).
  getAgentActivityReplay(agentId: string, opts?: { limit?: number; sinceISO?: string }): Promise<string[]> {
    return this.gateway.getAgentActivityReplay(agentId, opts);
  }
  // Wave D — workspace-wide replay filtered by channel.
  getChannelActivityReplay(workspaceId: string, channelId: string, opts?: { limit?: number; sinceISO?: string }): Promise<string[]> {
    return this.gateway.getChannelActivityReplay(workspaceId, channelId, opts);
  }
  getEvents(query: ActivityQuery): Promise<AgentEvent[]> {
    return this.gateway.getEvents(query);
  }
  subscribeEvents(listener: EventListener): () => void {
    return this.gateway.subscribeEvents(listener);
  }

  // shared work board
  listTasks(): Promise<Task[]> {
    return this.gateway.listTasks();
  }
  updateTask(
    id: string,
    patch: Partial<Pick<Task, 'state' | 'title' | 'details' | 'priority' | 'owners' | 'reviewers' | 'dependsOn'>>,
    by: string = requireOperator().principalId
  ): Promise<Task> {
    return this.gateway.updateTask(id, patch, by);
  }
  createTask(
    input: { title: string; details?: string; acceptance?: string[]; channelId?: string; priority?: 'low' | 'medium' | 'high'; parentTaskId?: string; dependsOn?: string[]; goalId?: string },
    by: string = requireOperator().principalId
  ): Promise<Task> {
    return this.gateway.createTask(input, by);
  }
  listApprovals(): Promise<Approval[]> {
    return this.gateway.listApprovals();
  }
  /** W-5 — canonical living-widget doc for FE hydrate-on-load (inline / `?widget=`). */
  getWidget(widgetId: string): Promise<{ doc: unknown; version: number } | null> {
    return this.gateway.getWidget(widgetId);
  }

  // Two-way binding Phase 1 — capture/read the operator's in-progress widget input. Workspace is
  // passed explicitly (the controller reads it off req.ctx); merge-on-write is in the store.
  putWidgetDraft(workspaceId: string, widgetId: string, fields: Record<string, unknown>): Promise<WidgetDraft> {
    return this.widgetDrafts.upsert(workspaceId, widgetId, fields, Date.now());
  }
  getWidgetDraft(workspaceId: string, widgetId: string): Promise<WidgetDraft | null> {
    return this.widgetDrafts.get(workspaceId, widgetId);
  }
  // Clear a draft once the form is submitted/dismissed (the FE calls this on a successful submit;
  // the TTL is the safety net). Completes the PUT/GET/DELETE lifecycle.
  clearWidgetDraft(workspaceId: string, widgetId: string): Promise<void> {
    return this.widgetDrafts.clear(workspaceId, widgetId);
  }
  // APPROVAL-SOTA ④ — resolveApproval delegator removed (one resolve endpoint, on workspaces-api PG).

  // AGENT-TOOL-PLANE.md §13 Phase 15 — ask_user answer endpoint delegator.
  answerAsk(askId: string, value: unknown, declined: boolean, by: string = requireOperator().principalId): Promise<{ changed: boolean; askerAgentId: string; thread: string | undefined; status: 'answered' | 'declined' | 'already_resolved' }> {
    return this.gateway.answerAsk(askId, value, declined, by);
  }

  // feature pipelines (P4)
  startWorkflow(input: { title: string; details?: string; channelId?: string }): Promise<Workflow> {
    return this.gateway.startWorkflow(input);
  }
  listWorkflows(): Promise<Workflow[]> {
    return this.gateway.listWorkflows();
  }

  // operator drafts — unsent composer text, per operator (default operator identity)
  listDrafts(operatorId: string = requireOperator().principalId): Promise<Draft[]> {
    return this.gateway.listDrafts(operatorId);
  }
  putDraft(scope: string, text: string, updatedAt: number, operatorId: string = requireOperator().principalId): Promise<Draft> {
    return this.gateway.putDraft(operatorId, scope, text.slice(0, 8000), updatedAt);
  }
  deleteDraft(scope: string, operatorId: string = requireOperator().principalId): Promise<void> {
    return this.gateway.deleteDraft(operatorId, scope);
  }

  // agent dashboard (host-side observability)
  getAgentProfile(agentId: string): Promise<AgentProfile> {
    return this.gateway.getAgentProfile(agentId);
  }
  getAgentMetrics(agentId: string): Promise<AgentMetrics> {
    return this.gateway.getAgentMetrics(agentId);
  }
  getAgentSessions(agentId: string): Promise<SessionSummary[]> {
    return this.gateway.getAgentSessions(agentId);
  }
  getSessionContext(agentId: string, tid: string): Promise<ContextModel | null> {
    return this.gateway.getSessionContext(agentId, tid);
  }
  clearSession(agentId: string, tid: string): Promise<void> {
    return this.gateway.clearSession(agentId, tid);
  }
  getAgentLedger(agentId: string, limit?: number): Promise<LedgerEntry[]> {
    return this.gateway.getAgentLedger(agentId, limit);
  }
}
