// 🔵 DOMAIN LAYER - Agent Messaging Port
//
// The contract the application layer depends on. The infrastructure layer
// implements this against NATS JetStream; the presentation/WS layer consumes it.

import { AgentMessage, AgentSummary, BroadcastResult, ConversationRef } from './AgentMessage';
import { Channel, ChannelMediaMode, ChannelMessage, ChannelPolicy, ChannelSummary, Member, ThreadDigest } from './Channel';
import { AgentEvent, ActivityQuery } from './AgentEvent';
import { Task } from './Board';
import type { Approval } from '@nomik/platform';
import { Draft } from './Draft';
import { AgentProfile, AgentMetrics, SessionSummary, ContextModel, LedgerEntry } from './AgentProfile';
import { Workflow } from './Workflow';

export type ActivityListener = (line: string) => void;
/**
 * Channel transcript listener.
 * @param channelId  the channel id (mirrors message.channelId).
 * @param message    the typed ChannelMessage (chat or system row).
 * @param rawFrame   pre-serialized JSON of the wire frame `{type:'message', message}`,
 *                   computed ONCE per emit by the gateway and shared across all
 *                   subscribers (was N× per emit pre-PERF-HOT-PATH §5.1). Listeners
 *                   that need a string for `ws.send` should use this directly.
 *                   TypeScript bivariance means existing 2-arg `(id, m) => void`
 *                   implementations satisfy this type unchanged.
 */
export type ChannelMessageListener = (channelId: string, message: ChannelMessage, rawFrame: string) => void;
export type EventListener = (event: AgentEvent) => void;

export interface CreateGroupInput {
  title: string;
  memberIds: string[];
  policy?: Partial<ChannelPolicy>;
  // WS5 (D-VOICE-34) — when set, the new `grp.` channel is voice/video capable. The
  // server fills the derived ChannelMedia fields (livekitRoomName, status, defaultAgentId).
  media?: { mode: ChannelMediaMode; enabled?: boolean };
  // P5 — create a private (#leadership) channel: `memberIds` becomes the explicit read/write ACL.
  // Must be created by a person; the server defaults its mention policy to 'reject' (walled room).
  private?: boolean;
}

/**
 * WS5 (D-VOICE-26/32/34) — materialize a real `grp.` channel for a PHONE call so it shows in the
 * sidebar with a live transcript, exactly like a browser room. Distinct from `createGroup`: a phone
 * call has NO operator (the members are the SIP caller + the agent), and the channel id is
 * deterministic (idempotent create-or-get across re-entrant webhooks). The SIP caller is a synthetic
 * `voice:<e164>` human principal.
 */
export interface CreateMediaRoomChannelInput {
  channelId: string; // deterministic `grp.<slug>` (caller derives from the stable SIP call id)
  title: string;
  humanMemberId: string; // `voice:<e164>` — the SIP caller as a synthetic human
  agentId: string; // the responding agent (also media.defaultAgentId)
  media: { mode: ChannelMediaMode; origin: 'phone_inbound' | 'phone_outbound' };
}

/**
 * Optional fields for {@link AgentMessagingGateway.postToChannel}. Bundled into one object so the
 * required positionals (channelId/from/content) stay readable and adding a flag (e.g. WS5 `via`)
 * doesn't grow an already-long signature.
 */
export interface PostToChannelOptions {
  clientId?: string;
  // next-UX P1 (S1) — the sender's scoping REQUEST ({mode:'scoped', visibleTo, reason}).
  // Untrusted: the write seam clamps it (clampAudience) before stamping. Human senders are
  // self-authorizing; the composer scope-picker (P2) will populate this.
  audience?: unknown;
  threadRootId?: string;
  broadcast?: boolean;
  // MENTIONS-PROTOCOL D-MEN-3 — canonical agent ids / reserved tokens merged with the body-parse
  // by the server resolver (structured wins on conflict).
  structuredMentions?: ReadonlyArray<string>;
  // WS5 D-VOICE-32 — marks a row as a spoken (STT) voice-room turn (renders a 🎙️ glyph).
  via?: 'voice';
  // WS5 V-15 — a captured camera frame for THIS turn. Delivered on the responding agent's
  // INBOX envelope ONLY (so a vision-capable engine can see it) — NEVER written to the
  // durable channel transcript (which stays text), and never persisted in agent history.
  image?: { media_type: string; data: string };
  // MESSAGE-CORRECTION-SPEC — id of the message this post corrects. Stamped onto the published
  // ChatMessage so the UI links the two; the post otherwise routes/dispatches as a normal message.
  correctsId?: string;
}

export interface UpdateChannelInput {
  title?: string;
  memberIds?: string[];
  policy?: Partial<ChannelPolicy>;
  quiet?: boolean;
}

export interface AgentMessagingGateway {
  /** True when the underlying transport (NATS) is connected and usable. */
  isReady(): boolean;

  // ── Agents & identity ────────────────────────────────────────────────────
  listAgents(): Promise<AgentSummary[]>;
  setAlias(agentId: string, alias: string): void;
  /** Register an authenticated human principal so background paths can classify senders/recipients
   *  without a request context. Called by the auth middleware on every authenticated request.
   *  `principalId` is the canonical identity.principals.id — same id that flows through
   *  `operatorContext.principalId`, message `from` fields, and persisted channel members.
   *  Request-path methods read the *current* operator from the per-request ALS (`operatorContext`),
   *  not from here — there is no singleton operator. */
  recordHuman(principalId: string, displayName: string): void;

  // ── 1:1 conversations (legacy/back-compat) ────────────────────────────────
  listConversations(agentId: string): Promise<ConversationRef[]>;
  getConversation(agentA: string, agentB: string, limit?: number): Promise<AgentMessage[]>;
  sendMessage(from: string, to: string, content: string): Promise<AgentMessage>;
  broadcast(from: string, content: string): Promise<BroadcastResult>;

  // ── Control plane (interrupt the current turn) ─────────────────────────────
  cancel(agentId: string): Promise<void>;
  cancelAll(): Promise<void>;
  /** Generic runtime control to one agent (resume a paused thread, set_thread_budget, …). */
  control(agentId: string, action: string, value?: number): Promise<void>;

  /** Purge an agent's chat history + alias without teardown/tombstone (recreate wipe). */
  purgeAgentChat(agentId: string): Promise<void>;

  /** Permanently tear down an agent's runtime footprint — container, sessions,
   *  host dir, NATS state, alias, roster tombstone. The durable agents-api row is
   *  dropped separately (the AppService orchestrates the row delete after this). */
  forgetAgent(agentId: string): Promise<void>;

  /** Fire the persona hot-reload signal (D-PERS-4) for one agent so its running
   *  worker re-fetches + re-renders without a recreate — used after a rename/retitle. */
  publishPersonaUpdated(agentId: string): Promise<void>;

  // ── Channels (global / dm / group) ────────────────────────────────────────
  listChannels(): Promise<ChannelSummary[]>;
  getChannel(channelId: string): Promise<Channel | null>;
  createGroup(input: CreateGroupInput, createdBy: string): Promise<Channel>;
  /** WS5 — create-or-get the `grp.` channel that backs a phone call (idempotent). See {@link CreateMediaRoomChannelInput}. */
  createOrGetMediaRoomChannel(input: CreateMediaRoomChannelInput): Promise<Channel>;
  updateChannel(channelId: string, patch: UpdateChannelInput): Promise<Channel>;
  deleteChannel(channelId: string): Promise<void>;
  getChannelMessages(channelId: string, limit?: number): Promise<ChannelMessage[]>;
  /** Cursor-paginated transcript page (newest, or older via `beforeSeq`) for reverse-infinite-scroll. */
  getChannelHistory(channelId: string, limit?: number, beforeSeq?: number): Promise<{ messages: ChannelMessage[]; nextCursor: number | null }>;
  /** Post a message to a channel/DM. Optional fields ride {@link PostToChannelOptions}. */
  postToChannel(channelId: string, from: string, content: string, opts?: PostToChannelOptions): Promise<{ message: ChannelMessage; delivered: string[] }>;
  /** Slack `conversations.replies`: a thread's root + its replies (cursor-paginated like getChannelHistory). */
  getThread(channelId: string, rootId: string, limit?: number, beforeSeq?: number): Promise<{ root: ChannelMessage | null; messages: ChannelMessage[]; nextCursor: number | null }>;
  /** The cross-channel "Threads" inbox: every thread across all channels/DMs, newest activity first. */
  listThreads(): Promise<ThreadDigest[]>;

  /** Resolve a channel's current member set (global expands to all live agents). */
  resolveMembers(channelId: string): Promise<Member[]>;

  // ── Live feeds ─────────────────────────────────────────────────────────────
  subscribeActivity(agentId: string, listener: ActivityListener): () => void;
  /**
   * Wave D — channel-scoped activity tap. Subscribes to the workspace-wide
   * activity wildcard `t.<ws>.agents.activity.>` and forwards only events
   * whose payload `channel` field matches (or channel-less lifecycle events).
   * Replaces N per-agent sockets with ONE per-channel socket on the frontend.
   * See `docs/specs/WORKSPACE-WEB-PERFORMANCE.md` §6.4 D1.
   */
  subscribeChannelActivity(workspaceId: string, channelId: string, listener: ActivityListener): () => void;
  subscribeChannel(workspaceId: string, channelId: string, listener: ChannelMessageListener): () => void;

  // ── Durable activity history & global event trace (AGENT_ACTIVITY) ──────────
  getAgentActivity(agentId: string, opts?: { limit?: number; sinceISO?: string }): Promise<AgentEvent[]>;
  // Raw NDJSON replay lines for the activity WS backfill-on-connect (App D.1).
  getAgentActivityReplay(agentId: string, opts?: { limit?: number; sinceISO?: string }): Promise<string[]>;
  /** Wave D — workspace-wide activity replay filtered by channel. */
  getChannelActivityReplay(workspaceId: string, channelId: string, opts?: { limit?: number; sinceISO?: string }): Promise<string[]>;
  getEvents(query: ActivityQuery): Promise<AgentEvent[]>;
  subscribeEvents(listener: EventListener): () => void;

  // ── Shared work board (AGENT_TASKS / AGENT_APPROVALS KV) ─────────────────────
  listTasks(): Promise<Task[]>;
  /** Operator edit of a task (drag-to-move state or field edits); revision-checked, notifies channel + owner. */
  updateTask(id: string, patch: Partial<Pick<Task, 'state' | 'title' | 'details' | 'priority' | 'owners' | 'reviewers' | 'dependsOn'>>, by: string): Promise<Task>;
  /** Operator-seeded board task/epic (HITL). channelId defaults to the GLOBAL board when omitted. */
  createTask(input: { title: string; details?: string; acceptance?: string[]; channelId?: string; priority?: 'low' | 'medium' | 'high'; parentTaskId?: string; dependsOn?: string[] }, by: string): Promise<Task>;
  listApprovals(): Promise<Approval[]>;
  /** W-5 — canonical doc for a living widget (widget_post/widget_update), for FE hydrate-on-load. */
  getWidget(widgetId: string): Promise<{ doc: unknown; version: number } | null>;
  // APPROVAL-SOTA ④ — resolveApproval removed from the gateway contract (one resolve endpoint, on workspaces-api PG).

  // ── Asks (AGENT-TOOL-PLANE.md §13 Phase 15 — ask_user adaptive elicitation) ────
  /** Operator answer to a pending `ask_user` widget. First-click-wins via KV CAS (D-ASK-3) —
   *  if another operator already answered, returns `{ changed:false }` with the current record.
   *  On a fresh answer, publishes a `user_answer` inbox envelope to the asker's thread. */
  answerAsk(askId: string, value: unknown, declined: boolean, by: string): Promise<{ changed: boolean; askerAgentId: string; thread: string | undefined; status: 'answered' | 'declined' | 'already_resolved' }>;

  // ── Feature pipelines (P4 — deterministic supervisor over the board) ─────────
  startWorkflow(input: { title: string; details?: string; channelId?: string }): Promise<Workflow>;
  listWorkflows(): Promise<Workflow[]>;

  // ── Operator drafts (AGENT_DRAFTS KV; unsent composer text, per operator) ────
  listDrafts(operatorId: string): Promise<Draft[]>;
  putDraft(operatorId: string, scope: string, text: string, updatedAt: number): Promise<Draft>;
  deleteDraft(operatorId: string, scope: string): Promise<void>;

  // ── Agent dashboard (host-side observability: profile / metrics / sessions / context) ──
  getAgentProfile(agentId: string): Promise<AgentProfile>;
  getAgentMetrics(agentId: string): Promise<AgentMetrics>;
  getAgentSessions(agentId: string): Promise<SessionSummary[]>;
  getSessionContext(agentId: string, tid: string): Promise<ContextModel | null>;
  /** Drop one session's durable resume id + transcript so the thread starts fresh next time. */
  clearSession(agentId: string, tid: string): Promise<void>;
  /** The agent's decision ledger (.memory/decisions/ledger.ndjson), newest-first. */
  getAgentLedger(agentId: string, limit?: number): Promise<LedgerEntry[]>;
}
