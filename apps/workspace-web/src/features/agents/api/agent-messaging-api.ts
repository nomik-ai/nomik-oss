import type {
  AgentEvent,
  AgentMessage,
  AgentSummary,
  Approval,
  BroadcastResult,
  Channel,
  ChannelMediaMode,
  ChannelMessage,
  ChannelPolicy,
  ChannelSummary,
  ChatMessage,
  ConversationRef,
  MessageAudience,
  Task,
  Workflow,
  ThreadDigest,
} from '../types'
// Import from the `/events` subpath — `@nomik/platform`'s root entry transitively pulls pg/winston/
// other Node-only modules whose util.inherits trips Vite's "externalized for browser" guard. The
// events subpath is a pure-data leaf (zod schemas + safe-parsers), browser-safe.
import { parseChannelMessage } from '@nomik/platform/events'
import { withAuth } from '@/shared/api/auth-headers'
import { runtimeConfig } from '../../../lib/runtimeConfig'

// Carries the server's machine-readable `error.code` and `details` to call sites that need
// to branch on them (e.g. FLEET_DORMANT → deep-link the user to /connectors). Plain
// `(e as Error).message` still works because ApiError extends Error.
export class ApiError extends Error {
  readonly code: string | undefined
  readonly details: Record<string, unknown> | undefined
  readonly status: number
  constructor(message: string, opts: { code?: string; details?: Record<string, unknown>; status: number }) {
    super(message)
    this.name = 'ApiError'
    this.code = opts.code
    this.details = opts.details
    this.status = opts.status
  }
}

// Closing the implicit-trust hole on the wire boundary: every history/thread read pipes the raw
// rows through the same discriminated schema the runtime-api uses at the NATS read boundary
// (packages/platform/src/events/messaging.ts). Drops malformed rows with a console warning
// instead of letting them poison MessageList rendering. The schema is `.passthrough()` so
// consumer-side enrichments (`seq`, `threadSummary`) survive.
function safeParseChannelMessages(raw: unknown): ChannelMessage[] {
  if (!Array.isArray(raw)) return []
  const out: ChannelMessage[] = []
  for (const r of raw) {
    const parsed = parseChannelMessage(r)
    if (parsed.success) {
      out.push(parsed.data as unknown as ChannelMessage)
    } else if (typeof console !== 'undefined') {
      console.warn('agent-messaging-api: dropping malformed channel row', { issues: parsed.error.issues, raw: r })
    }
  }
  return out
}

// Talks to the runtime-api agent-messaging bridge under /api/sandbox.
// Relative base URL leverages the Vite proxy in dev (and same-origin in prod).
class AgentMessagingApiClient {
  private baseUrl: string
  // agents-api origin for the /v1/agents/* lifecycle calls (start/stop). Empty in
  // dev (Vite proxy handles /v1/agents); the absolute origin in prod (no proxy).
  private agentsBase: string

  constructor() {
    this.baseUrl = import.meta.env.VITE_API_BASE_URL || ''
    this.agentsBase = runtimeConfig.agentsApiUrl
  }

  private async unwrap<T>(res: Response): Promise<T> {
    const body = await res.json().catch(() => null)
    if (!res.ok || !body?.success) {
      const message = body?.detail || body?.error?.message || `HTTP ${res.status}: ${res.statusText}`
      throw new ApiError(message, {
        code: typeof body?.error?.code === 'string' ? body.error.code : undefined,
        details: body?.error?.details && typeof body.error.details === 'object' ? body.error.details : undefined,
        status: res.status,
      })
    }
    return body.data as T
  }

  async listAgents(): Promise<AgentSummary[]> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents`, { headers: withAuth() })
    const data = await this.unwrap<{ agents: AgentSummary[] }>(res)
    return data.agents
  }

  async listConversations(agentId: string): Promise<ConversationRef[]> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/${encodeURIComponent(agentId)}/conversations`, { headers: withAuth() })
    const data = await this.unwrap<{ conversations: ConversationRef[] }>(res)
    return data.conversations
  }

  async getConversation(agentA: string, agentB: string, limit = 200): Promise<AgentMessage[]> {
    const res = await fetch(
      `${this.baseUrl}/api/sandbox/conversations/${encodeURIComponent(agentA)}/${encodeURIComponent(agentB)}?limit=${limit}`,
      { headers: withAuth() }
    )
    const data = await this.unwrap<{ messages: AgentMessage[] }>(res)
    return data.messages
  }

  async sendMessage(agentId: string, content: string): Promise<AgentMessage> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/${encodeURIComponent(agentId)}/messages`, {
      method: 'POST',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ content }),
    })
    const data = await this.unwrap<{ message: AgentMessage }>(res)
    return data.message
  }

  async broadcast(content: string): Promise<BroadcastResult> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/messages/broadcast`, {
      method: 'POST',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ content }),
    })
    return this.unwrap<BroadcastResult>(res)
  }

  // ── control plane: interrupt the current turn ───────────────────────────────
  async cancelAgent(agentId: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/${encodeURIComponent(agentId)}/cancel`, { method: 'POST', headers: withAuth() })
    await this.unwrap<{ cancelled: string }>(res)
  }

  // Pause = put the worker into standby (container keeps running, wakes on next message).
  // Pure runtime state, no metadata change → runtime-api direct (same pattern as cancelAgent).
  async pauseAgent(agentId: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/${encodeURIComponent(agentId)}/standby`, { method: 'POST', headers: withAuth() })
    await this.unwrap<{ standby: string }>(res)
  }

  // Wake from standby (instant; no container restart). Next operator message also auto-wakes.
  async wakeAgent(agentId: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/${encodeURIComponent(agentId)}/wake`, { method: 'POST', headers: withAuth() })
    await this.unwrap<{ woke: string }>(res)
  }

  // Stop = terminate the agent's container(s). Hits agents-api so metadata flips active→stopped.
  // The Vite dev proxy forwards /v1/agents to agents-api (port 3102); withAuth() adds X-Workspace-Id.
  async stopAgent(agentId: string): Promise<void> {
    const res = await fetch(`${this.agentsBase}/v1/agents/${encodeURIComponent(agentId)}/stop`, { method: 'POST', headers: withAuth() })
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { detail?: string; error?: { message?: string } } | null
      throw new Error(body?.detail || body?.error?.message || `HTTP ${res.status}`)
    }
  }

  // Start = bring the container back up after Stop. Same agents-api path.
  async startAgent(agentId: string): Promise<void> {
    const res = await fetch(`${this.agentsBase}/v1/agents/${encodeURIComponent(agentId)}/start`, { method: 'POST', headers: withAuth() })
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { detail?: string; error?: { message?: string } } | null
      throw new Error(body?.detail || body?.error?.message || `HTTP ${res.status}`)
    }
  }

  async cancelAll(): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/cancel-all`, { method: 'POST', headers: withAuth() })
    await this.unwrap<{ cancelled: string }>(res)
  }

  // Runtime control: 'resume' un-pauses a budget-muted agent; 'set_thread_budget' adjusts its
  // per-thread turn limit live (no rebuild). Published to the worker over NATS by the backend.
  async controlAgent(agentId: string, action: 'resume' | 'set_thread_budget', value?: number): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/${encodeURIComponent(agentId)}/control`, {
      method: 'POST',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action, ...(value !== undefined ? { value } : {}) }),
    })
    await this.unwrap(res)
  }

  // Rebuild an agent from scratch with the latest image (the sandbox-form path, one call).
  async recreateAgent(
    agentId: string,
    opts: { freshConversation?: boolean; wipeMemory?: boolean; purgeChat?: boolean; persona?: Record<string, unknown>; model?: string; name?: string } = {}
  ): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/${encodeURIComponent(agentId)}/recreate`, {
      method: 'POST',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(opts),
    })
    await this.unwrap(res)
  }

  // ── identity ──────────────────────────────────────────────────────────────
  async setAlias(agentId: string, alias: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/${encodeURIComponent(agentId)}`, {
      method: 'PATCH',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ alias }),
    })
    await this.unwrap(res)
  }

  // ── channels ──────────────────────────────────────────────────────────────
  async listChannels(): Promise<ChannelSummary[]> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/channels`, { headers: withAuth() })
    const data = await this.unwrap<{ channels: ChannelSummary[] }>(res)
    return data.channels
  }

  // WS5 (D-VOICE-34) — pass `media` to create a voice/video room (a grp. channel with a media block).
  async createGroup(
    title: string,
    memberIds: string[],
    policy?: Partial<ChannelPolicy>,
    media?: { mode: ChannelMediaMode; enabled?: boolean },
    isPrivate?: boolean,
  ): Promise<Channel> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/channels`, {
      method: 'POST',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ title, memberIds, policy, ...(media ? { media } : {}), ...(isPrivate ? { private: true } : {}) }),
    })
    const data = await this.unwrap<{ channel: Channel }>(res)
    return data.channel
  }

  async updateChannel(
    channelId: string,
    patch: { title?: string; memberIds?: string[]; policy?: Partial<ChannelPolicy>; quiet?: boolean }
  ): Promise<Channel> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/channels/${encodeURIComponent(channelId)}`, {
      method: 'PATCH',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(patch),
    })
    const data = await this.unwrap<{ channel: Channel }>(res)
    return data.channel
  }

  async deleteChannel(channelId: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/channels/${encodeURIComponent(channelId)}`, {
      method: 'DELETE',
      headers: withAuth(),
    })
    await this.unwrap(res)
  }

  async getChannelMessages(channelId: string, limit = 200): Promise<ChannelMessage[]> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/channels/${encodeURIComponent(channelId)}/messages?limit=${limit}`, { headers: withAuth() })
    const data = await this.unwrap<{ messages: unknown[] }>(res)
    return safeParseChannelMessages(data.messages)
  }

  // Cursor-paginated transcript page for reverse-infinite-scroll. Omit `before` for the newest page;
  // pass a prior `nextCursor` (a stream seq) to page OLDER. `nextCursor` is null when no older remain.
  async getChannelHistory(channelId: string, opts: { limit?: number; before?: number } = {}): Promise<{ messages: ChannelMessage[]; nextCursor: number | null }> {
    const q = new URLSearchParams()
    q.set('limit', String(opts.limit ?? 50))
    if (opts.before) q.set('before', String(opts.before))
    const res = await fetch(`${this.baseUrl}/api/sandbox/channels/${encodeURIComponent(channelId)}/messages?${q.toString()}`, { headers: withAuth() })
    const data = await this.unwrap<{ messages: unknown[]; nextCursor: number | null }>(res)
    return { messages: safeParseChannelMessages(data.messages), nextCursor: data.nextCursor }
  }

  // MENTIONS-PROTOCOL D-MEN-3 — optional `mentions` is the structured routing channel (agent ids
  // or reserved tokens). The server merges with body-parse; structured wins on conflict so the
  // operator's @-picker selection is immune to alias drift / multi-word display names.
  async postToChannel(channelId: string, content: string, clientId?: string, mentions?: ReadonlyArray<string>, correctsId?: string, audience?: MessageAudience): Promise<{ message: ChatMessage; delivered: string[] }> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/channels/${encodeURIComponent(channelId)}/messages`, {
      method: 'POST',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      // clientId is an idempotency/correlation key for optimistic dedup; the backend may echo it (G1).
      // MESSAGE-CORRECTION-SPEC — correctsId links this post to the message it corrects (server skips dispatch).
      // next-UX P1 (scoped messages) — audience is the operator's scoping REQUEST; the server clamps it.
      body: JSON.stringify({ content, clientId, ...(mentions && mentions.length ? { mentions } : {}), ...(correctsId ? { correctsId } : {}), ...(audience ? { audience } : {}) }),
    })
    // The server only ever returns chat from POST — system rows are emitted by the channel
    // mutation endpoints, not by message sends.
    return this.unwrap<{ message: ChatMessage; delivered: string[] }>(res)
  }

  // Slack `conversations.replies`: a thread's root + its replies (cursor-paginated like getChannelHistory).
  async getThread(
    channelId: string,
    rootId: string,
    opts: { limit?: number; before?: number } = {}
  ): Promise<{ root: ChannelMessage | null; messages: ChannelMessage[]; nextCursor: number | null }> {
    const q = new URLSearchParams()
    q.set('limit', String(opts.limit ?? 100))
    if (opts.before) q.set('before', String(opts.before))
    const res = await fetch(`${this.baseUrl}/api/sandbox/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(rootId)}?${q.toString()}`, { headers: withAuth() })
    const data = await this.unwrap<{ root: unknown; messages: unknown[]; nextCursor: number | null }>(res)
    const [rootParsed] = safeParseChannelMessages(data.root != null ? [data.root] : [])
    return {
      root: rootParsed ?? null,
      messages: safeParseChannelMessages(data.messages),
      nextCursor: data.nextCursor,
    }
  }

  // Operator reply in a thread; `broadcast` also surfaces it in the channel (Slack "Also send to #channel").
  async postThreadReply(
    channelId: string,
    rootId: string,
    content: string,
    clientId?: string,
    broadcast?: boolean,
    mentions?: ReadonlyArray<string>,
  ): Promise<{ message: ChatMessage; delivered: string[] }> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(rootId)}/messages`, {
      method: 'POST',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ content, clientId, broadcast, ...(mentions && mentions.length ? { mentions } : {}) }),
    })
    return this.unwrap<{ message: ChatMessage; delivered: string[] }>(res)
  }

  // The cross-channel "Threads" inbox: every thread across channels/DMs, newest activity first.
  async listThreads(): Promise<ThreadDigest[]> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/threads`, { headers: withAuth() })
    const data = await this.unwrap<{ threads: ThreadDigest[] }>(res)
    return data.threads
  }

  // ── operator drafts (unsent composer text; survives refresh + follows the operator across devices) ──
  async listDrafts(): Promise<Array<{ scope: string; text: string; updatedAt: number }>> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/drafts`, { headers: withAuth() })
    const data = await this.unwrap<{ drafts: Array<{ scope: string; text: string; updatedAt: number }> }>(res)
    return data.drafts
  }

  async putDraft(scope: string, text: string, updatedAt: number): Promise<void> {
    // keepalive lets the write complete even if it's fired during page unload (the pagehide flush).
    const res = await fetch(`${this.baseUrl}/api/sandbox/drafts/${encodeURIComponent(scope)}`, {
      method: 'PUT',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ text, updatedAt }),
      keepalive: true,
    })
    await this.unwrap(res)
  }

  async deleteDraft(scope: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/drafts/${encodeURIComponent(scope)}`, { method: 'DELETE', headers: withAuth(), keepalive: true })
    await this.unwrap(res)
  }

  // ── agent dashboard (profile / metrics / sessions / context — host-side observability) ──
  async getAgentProfile(agentId: string): Promise<import('../dashboardTypes').AgentProfile> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/${encodeURIComponent(agentId)}`, { headers: withAuth() })
    const data = await this.unwrap<{ profile: import('../dashboardTypes').AgentProfile }>(res)
    return data.profile
  }

  async getAgentMetrics(agentId: string): Promise<import('../dashboardTypes').AgentMetrics> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/${encodeURIComponent(agentId)}/metrics`, { headers: withAuth() })
    const data = await this.unwrap<{ metrics: import('../dashboardTypes').AgentMetrics }>(res)
    return data.metrics
  }

  async getAgentSessions(agentId: string): Promise<import('../dashboardTypes').SessionSummary[]> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/${encodeURIComponent(agentId)}/sessions`, { headers: withAuth() })
    const data = await this.unwrap<{ sessions: import('../dashboardTypes').SessionSummary[] }>(res)
    return data.sessions
  }

  async getSessionContext(agentId: string, tid: string): Promise<import('../dashboardTypes').ContextModel> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(tid)}/context`, { headers: withAuth() })
    const data = await this.unwrap<{ context: import('../dashboardTypes').ContextModel }>(res)
    return data.context
  }

  async clearSession(agentId: string, tid: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(tid)}`, { method: 'DELETE', headers: withAuth() })
    await this.unwrap(res)
  }

  async getAgentLedger(agentId: string): Promise<import('../dashboardTypes').LedgerEntry[]> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/agents/${encodeURIComponent(agentId)}/ledger`, { headers: withAuth() })
    const data = await this.unwrap<{ entries: import('../dashboardTypes').LedgerEntry[] }>(res)
    return data.entries
  }

  // ── event trace (durable history; live tap is WS /api/sandbox/events) ────────
  async getEvents(params?: { limit?: number; since?: string; agentId?: string }): Promise<AgentEvent[]> {
    const q = new URLSearchParams()
    if (params?.limit) q.set('limit', String(params.limit))
    if (params?.since) q.set('since', params.since)
    if (params?.agentId) q.set('agentId', params.agentId)
    const res = await fetch(`${this.baseUrl}/api/sandbox/events?${q.toString()}`, { headers: withAuth() })
    const data = await this.unwrap<{ events: AgentEvent[] }>(res)
    return data.events
  }

  // ── shared work board (live updates ride the events WS: kind board/approval/floor) ──
  async getBoard(): Promise<{ tasks: Task[]; approvals: Approval[] }> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/board`, { headers: withAuth() })
    return this.unwrap<{ tasks: Task[]; approvals: Approval[] }>(res)
  }

  // Operator creates a task/epic from the board (HITL; human-only enforced server-side). On success
  // the new task arrives over the events WS (kind 'board'), so callers don't refetch the board.
  async createTask(body: {
    title: string
    details?: string
    channelId?: string
    priority?: Task['priority']
    parentTaskId?: string
    dependsOn?: string[]
    acceptanceCriteria?: string[]
  }): Promise<Task> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/tasks`, {
      method: 'POST',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    })
    const data = await this.unwrap<{ task: Task }>(res)
    return data.task
  }

  // Operator edit/move of a board task (drag-drop state or field edits). The backend revision-checks
  // the write, appends a `by: operator` log entry, and notifies the task's channel + owner. The live
  // KV watch reflects the change back into the board, so no client refetch is needed.
  async updateTask(
    id: string,
    patch: { state?: Task['state']; title?: string; details?: string; priority?: Task['priority']; owners?: string[]; reviewers?: string[] }
  ): Promise<Task> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(patch),
    })
    const data = await this.unwrap<{ task: Task }>(res)
    return data.task
  }

  async resolveApproval(id: string, decision: 'approve' | 'deny', reason?: string): Promise<Approval> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/approvals/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ decision, reason }),
    })
    const data = await this.unwrap<{ approval: Approval }>(res)
    return data.approval
  }

  /**
   * W-5 — canonical doc for a living widget (widget_post/widget_update). The durable channel message
   * only carries the seed version; this hydrates the inline / ?widget= surface to the latest version
   * on load (in-session updates ride the events-WS `kind:'widget'` overlay). Null on unknown/purged.
   */
  async getWidget(id: string): Promise<{ doc: unknown; version: number } | null> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/widgets/${encodeURIComponent(id)}`, {
      headers: withAuth(),
    })
    if (res.status === 404) return null
    return this.unwrap<{ doc: unknown; version: number }>(res)
  }

  // ── feature pipelines (P4) ───────────────────────────────────────────────────
  async listWorkflows(): Promise<Workflow[]> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/workflows`, { headers: withAuth() })
    const data = await this.unwrap<{ workflows: Workflow[] }>(res)
    return data.workflows
  }

  async startWorkflow(title: string, details?: string, channelId?: string): Promise<Workflow> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/workflows`, {
      method: 'POST',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ title, details, channelId }),
    })
    const data = await this.unwrap<{ workflow: Workflow }>(res)
    return data.workflow
  }
}

export const agentMessagingApi = new AgentMessagingApiClient()
