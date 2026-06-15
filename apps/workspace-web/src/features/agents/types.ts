// Agent-messaging domain types (mirror of the runtime-api bridge contract).

import { getOperatorId } from '@/features/auth/operator'

export type AgentLiveStatus = 'working' | 'online' | 'standby' | 'connecting' | 'offline'

export interface AgentSummary {
  id: string
  alias?: string
  status: AgentLiveStatus
  autonomous: boolean
  containerId?: string
  sessionStatus?: string
  lastActivityAt?: string
  lastHeartbeatAt?: string
  lastSeenAt?: string
  /** PR4 fix-forward — agent exists in PG (status='active') but has no
   *  runtime session. Renders the amber "Needs LLM connector" badge.
   *  Typically a hire that hit BLOCKED_FLEET_DORMANT (workspace lacks an
   *  active LLM connector); resolves when a connector activates. */
  stuckOnProvider?: boolean
}

export type ChannelKind = 'global' | 'dm' | 'group'
export type ChannelTrigger = 'mention' | 'all' | 'cascade'

// MENTIONS-PROTOCOL D-MEN-4 — non-member @mention behavior. Mirrors the server's ChannelMentionPolicy.
export type ChannelMentionPolicy = 'deliver-only' | 'auto-add' | 'reject'

export interface ChannelPolicy {
  trigger: ChannelTrigger
  maxFanout: number
  allowAgentCascade: boolean
  responder?: 'all' | 'lead'
  // How a mention of a non-member is handled. Default is 'deliver-only' (server-side fallback).
  mentionPolicy?: ChannelMentionPolicy
}

export interface Member {
  id: string
  kind: 'human' | 'agent'
}

// WS5 voice/video (mirror of runtime-api domain/messaging/Channel.ts ChannelMedia).
export type ChannelMediaMode = 'voice' | 'video'
export type ChannelMediaStatus = 'idle' | 'opening' | 'active' | 'closing' | 'completed' | 'failed'

export interface ChannelMedia {
  enabled: boolean
  mode: ChannelMediaMode
  status: ChannelMediaStatus
  livekitRoomName: string
  origin?: 'channel_live' | 'phone_inbound' | 'phone_outbound' | 'meeting'
  defaultAgentId?: string
  openedAt?: string
  closedAt?: string
}

export interface Channel {
  id: string
  kind: ChannelKind
  title: string
  members: Member[]
  policy: ChannelPolicy
  quiet?: boolean
  createdAt: string
  createdBy: string
  // WS5 (D-VOICE-34) — present → a voice/video room (sidebar badge + media aside); absent → text.
  media?: ChannelMedia
  // P5 — a private (#leadership) channel: `members` is the explicit ACL; the header shows a 🔒 and
  // the composer/transcript drop the per-message lock chrome (the whole channel is the scope).
  private?: boolean
}

export interface ChannelSummary extends Channel {
  memberCount: number
  lastMessageAt?: string
  lastMessagePreview?: string
  // Last ≤10 non-system messages {at, from} — the sidebar's unread COUNT vs the viewer's last-read.
  recentActivity?: { at: string; from: string }[]
}

/** A team skill applied to a turn (slug + human title) — rendered as a "skill used" chip on the agent's
 *  reply. Mirrors the runtime-api SkillRef; populated from skill_applied + skill_load. */
export interface SkillRef {
  name: string
  title: string
}

export interface TraceLine {
  // 'skill' — a team skill was applied/loaded this turn (distinct dot color from a plain tool call).
  kind: 'tool' | 'text' | 'result' | 'skill'
  label: string
  detail?: string
  /** result lines only — true=ok, false=error. Drives the dot color (info vs negative). */
  ok?: boolean
  /** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — the human this connector
   *  tool_use acts on behalf of (advisory principal id, from the worker's run snapshot). Rendered as
   *  the in-chat provenance chip "acting as {name}" (the name resolved against the viewer's roster). */
  actingPrincipalId?: string
}

// The agent turn that produced a message (thought · tools · cost). Mirrors the
// runtime-api MessageTrace; embedded on relay, reconstructed from AGENT_ACTIVITY.
export interface MessageTrace {
  lines: TraceLine[]
  tools: number
  costUsd?: number
  startedAt?: string
  endedAt?: string
  // The turn's runId (AGENT-TURN-AND-ORDERING.md §4) — binds this trace to its message by exact match.
  runId?: string
  // Per-turn reliability telemetry — emitted by the engine on `turn_result`. Surfaced under each
  // agent reply so the operator distinguishes "model thinking" from "scaffolding overhead". See
  // docs/specs/AGENT-RUNTIME/LATENCY-AUDIT-AND-FIXES.md F6.
  latencyMs?: number
  ttftMs?: number
  cacheHitRate?: number // 0–1
  // Team skills applied to this turn (influence path `skill_applied` + pull path `skill_load`).
  // Surfaced as "skill used" chips on the agent's reply, next to the model badge.
  skills?: SkillRef[]
}

// Slack-style thread summary, attached to a ROOT message on read (derived server-side).
export interface ThreadSummary {
  rootId: string
  replyCount: number
  lastReplyAt?: string
  replyUsers: string[] // distinct repliers (for the avatar stack)
}

// One row of the cross-channel "Threads" inbox.
export interface ThreadDigest {
  channelId: string
  rootId: string
  rootFrom: string
  rootFromAlias: string
  rootPreview: string
  replyCount: number
  lastReplyAt?: string
  replyUsers: string[]
}

// next-UX P1 (scoped messages) — per-message audience. `channel` = everyone in the channel
// (the default; absent on pre-spec rows). `scoped` = visible only to `visibleTo` (party principal
// ids) + the author. The SERVER redacts non-recipient rows on read (body/mentions/widget stripped,
// `visibleTo` blanked to []), so a browser row is always already safe; the FE renders by branch
// (recipient lockbar vs. collapsed placeholder). `provenance` is server-only — never model-set.
export interface MessageAudience {
  mode: 'channel' | 'scoped'
  visibleTo: string[]
  reason?: string
  provenance?: { connectorKind?: string; boundPrincipalId?: string }
}

// Two row families ride the channel timeline: human/agent chat (`ChatMessage`) and
// channel-mutation system rows (`SystemMessage`). System rows are emitted by the runtime-api on
// member/title/policy/archive changes, ride the same channel subject as chat, and render as a
// centered, faded one-liner via SystemRow. See docs/specs/AGENT-RUNTIME/CHANNEL-SYSTEM-MESSAGES.md.

export type SystemEvent =
  | 'channel_created'
  | 'member_added'
  | 'member_removed'
  | 'member_joined'
  | 'member_left'
  | 'title_changed'
  | 'policy_changed'
  | 'archived'
  // MENTIONS-PROTOCOL — non-member pulled in by an @mention under `mentionPolicy: 'deliver-only'`.
  | 'mention_pulled_in'
  // SOTA delivery reliability — a channel reply that exhausted the relay's redelivery budget is
  // surfaced here (by runtime-api's DlqDrainConsumer) so a permanently-failed message is never
  // silently lost. actorId = the agent whose reply failed.
  | 'delivery_failed'

// MENTIONS-PROTOCOL.md — server-resolved typed mention. Reserved tokens (@nomik/@everyone/…)
// expand to concrete kind:'agent' / 'human' refs server-side, so this wire shape never carries
// the parse-time 'reserved' kind. Matches services/runtime-api/src/domain/messaging/AgentMessage.ts.
export type AgentRefKind = 'agent' | 'human'
export interface AgentRef {
  readonly kind: AgentRefKind
  readonly id: string
  readonly alias: string
  readonly source: 'body' | 'structured' | 'merged'
}

export interface SystemDetail {
  title?: string
  policy?: ChannelPolicy
  archived?: boolean
  // delivery_failed — the dead-letter cause (debug/operator-facing; the row renders from actorId).
  reason?: string
}

export interface SystemMessage {
  kind: 'system'
  id: string
  channelId: string
  timestamp: string
  event: SystemEvent
  actorId: string
  targetIds?: string[]
  detail?: SystemDetail
  seq?: number
}

export interface ChatMessage {
  // Optional discriminator: absent on the wire stays back-compat with rows persisted before this
  // spec landed. Narrow with `isSystemMessage(m)` / `m.kind === 'system'` before reading chat-only
  // fields.
  kind?: 'chat'
  id: string
  channelId: string
  from: string
  fromAlias?: string
  // MENTIONS-PROTOCOL D-MEN-1 — typed routing refs, server-resolved. Historical wire rows persisted
  // as string[] are coerced by the runtime-api on read, so renderers always see AgentRef[].
  mentions: AgentRef[]
  content: string
  timestamp: string
  // Transcript-stream sequence — the authoritative feed order (host and agent-container clocks drift,
  // so `timestamp` is display-only). Attached by the server on history read; absent on live/optimistic
  // messages until the next reconcile, which sort to the tail. See AGENT-TURN-AND-ORDERING.md §3.
  seq?: number
  // The producing turn's runId (AGENT-TURN-AND-ORDERING.md §4) — binds the live activity trace to
  // this message by exact match instead of author+timing heuristics. Absent on human/legacy messages.
  runId?: string
  trace?: MessageTrace
  // Slack thread_ts: the root message's id. Root: omitted/=== id. Reply: the root's id. Flat (no nesting).
  threadRootId?: string
  // A thread reply ALSO surfaced in the channel (Slack reply_broadcast) → rendered as a "↳ in thread" ref.
  broadcast?: boolean
  // Reply summary on a root message (set on read). Drives the "N replies" footer.
  threadSummary?: ThreadSummary
  // Optimistic-send bookkeeping: a client-generated id for the pending bubble, and the flag that
  // marks it as not-yet-acked (reconciled against the server message by clientId, then cleared).
  clientId?: string
  pending?: boolean
  // Block Kit widget envelope — @nomik/widgets v1 BlockKitDoc. Posted by
  // mcp-agent-server producers (oracle.suggest_connector, workflow_propose,
  // workflow_run, connector action handlers). MessageRow mounts the
  // BlockKitRenderer below the markdown content when this is present.
  // Typed as `unknown` here so this types file stays free of the @nomik/widgets
  // import; consumers narrow via BlockKitDocSchema at render time.
  widget?: unknown
  // WS5 D-VOICE-32 — spoken (STT) voice-room turn; MessageRow renders a 🎙️ glyph. Absent on typed.
  via?: 'voice'
  // MESSAGE-CORRECTION-SPEC — id of a prior message this one corrects. A correction is a normal
  // appended message; the UI renders a "↳ Correction to …" header on it and a subtle "✎ corrected"
  // chip on the original (both derived purely from the loaded array — no mutation, no live-patch).
  correctsId?: string
  // next-UX P1 (scoped messages, S7) — audience scope. Absent ⇒ channel-wide (back-compat).
  // A non-recipient receives this as a server-redacted placeholder (content '', visibleTo []).
  audience?: MessageAudience
  // 🧭 AUTO MODEL ROUTING — the model + reasoning effort this reply was produced with (auto mode).
  // MessageRow renders a small model badge so operators see which model wrote each message. Absent
  // on human posts + legacy/pinned-mode rows. See docs/specs/AUTO-MODEL-ROUTING.md.
  model?: string
  effort?: string
}

export type ChannelMessage = ChatMessage | SystemMessage

export function isSystemMessage(m: ChannelMessage): m is SystemMessage {
  return m.kind === 'system'
}

export function isChatMessage(m: ChannelMessage): m is ChatMessage {
  return m.kind !== 'system'
}

export interface AgentMessage {
  id: string
  from: string
  to: string
  threadId: string
  content: string
  timestamp: string
}

export interface ConversationRef {
  peerId: string
  subject: string
  messageCount: number
}

export interface BroadcastResult {
  recipients: string[]
  count: number
}

// One line of an agent's live activity feed (NDJSON emitted by the worker), plus the
// WS "connected" hello frame. Fields are sparse and depend on `event`.
export interface ActivityEvent {
  // hello frame
  type?: 'connected'
  agentId?: string
  // worker NDJSON
  t?: string
  agent?: string
  event?:
    | 'worker_start'
    | 'session_init'
    | 'inbox_recv'
    | 'inbox_skip'
    | 'assistant_text'
    | 'tool_use'
    | 'tool_result'
    | 'turn_result'
    // A team skill governed this turn via the influence path (RULES inline-pushed) — carries `skill`
    // (slug) + `title`. The pull path rides a normal tool_use (`skill_load`).
    | 'skill_applied'
    | 'resume_failed'
    // D-ACT-CHANNEL-SCOPE handoff — emitted on the OLD channel when a turn's send_message
    // routes its reply to a thread, so the channel UI can drop its in-flight LiveRow
    // immediately (subsequent events for the turn flow to the thread's scope key).
    | 'scope_handoff'
    // AGENT-RUNTIME-IMAGE-VERSIONING.md §5 — worker's per-sandbox-boot identity self-report.
    | 'runtime_identity'
    | string
  from?: string
  thread?: string
  run?: string // turn runId (AGENT-TURN-AND-ORDERING.md §4) — binds a live turn to its message by exact id
  seq?: number // D-RFS-1 — per-turn assistant_delta sequence (reorder + drop-detection guard)
  emit_ms?: number // REPLY-FEEL P0 — worker-side Date.now() at publish; client uses for wire-arrival jitter
  content?: string
  session?: string
  tools?: number
  text?: string
  tool?: string
  input?: unknown
  /** skill_applied (influence path) — the governing team skill's slug + human title. */
  skill?: string
  title?: string
  /** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — on a connector tool_use, the
   *  human the agent acts on behalf of (advisory id, stamped by the worker). Drives the "acting as
   *  {name}" provenance chip on the live trace. */
  actingPrincipalId?: string
  /** tool_result outcome — true=ok, false=error. */
  ok?: boolean
  /** tool_result — typed payload per MCP spec (preferred over `content` for rendering). */
  structuredContent?: unknown
  subtype?: string
  // scope_handoff target — the new channel-scope key the turn moved to.
  to?: string
  cost_usd?: number
  // Per-turn reliability telemetry — present only on `turn_result` (M3/M8/M9). Wire shape stays
  // snake_case to match the worker NDJSON emit. See LATENCY-AUDIT-AND-FIXES.md F6.
  latency_ms?: number
  ttft_ms?: number
  cache_hit_rate?: number
  // REPLY-FEEL P0 streaming-smoothness aggregates (per turn). Lets the client log a worker-side
  // vs render-side gap comparison on turn_result. Undefined for tool-only turns.
  delta_gap_p50_ms?: number
  delta_gap_p95_ms?: number
  delta_gap_p99_ms?: number
  chars_per_sec?: number
  reason?: string
  resume?: boolean
  detail?: string
  // per-thread turn budget (inbox_recv carries live count, muted carries the cap)
  threadTurn?: number
  threadMax?: number
  limit?: number
  // AGENT-RUNTIME-IMAGE-VERSIONING.md §5 — runtime_identity payload (flat to match worker NDJSON).
  semver?: string
  gitSha?: string
  builtAt?: string
}

// AGENT-RUNTIME-IMAGE-VERSIONING.md §3 — five-field identity of a sandbox runtime image.
export interface ImageIdentity {
  semver: string
  gitSha: string
  builtAt: string
  digest: string
  ref: string
}

// Shared work-board (mirror of runtime-api domain/messaging/Board.ts).
export type TaskState = 'open' | 'claimed' | 'in_progress' | 'in_review' | 'done' | 'blocked'

export interface TaskLogEntry {
  ts: string
  by: string
  event: string
  note?: string
}

export interface Task {
  id: string
  title: string
  details: string
  acceptanceCriteria: string[]
  channelId: string
  parentTaskId?: string
  // Cross-board dependency: task ids that must reach 'done' before THIS task may be marked done
  // ("blocked by"). Mirror of runtime-api domain/messaging/Board.ts Task.dependsOn.
  dependsOn?: string[]
  owners?: string[]
  reviewers?: string[]
  state: TaskState
  priority: 'low' | 'medium' | 'high'
  artifacts: string[]
  log: TaskLogEntry[]
  createdBy: string
  createdAt: string
  updatedAt: string
}

// APPROVAL-FLOW-REDESIGN v0.2 Phase ζ — frontend Approval shape == canonical
// Approval from @nomik/platform. The legacy wire-shape projection in
// HireController.projectApprovalToLegacyWire is DELETED; the controller
// emits canonical Approval directly and the frontend consumes it 1:1.
export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'denied'
  | 'expired'
  | 'executed'
  | 'failed'
  | 'carrying-out'
  | 'cancelled'

export interface ApprovalAuditEntry {
  at: string
  event: 'requested' | 'approved' | 'denied' | 'expired' | 'executed' | 'failed' | 'carrying-out' | 'cancelled'
  by?: string
  detail?: string
}

export interface Approval {
  id: string
  workspaceId: string
  requesterId: string
  approverId?: string
  action: {
    kind: 'connector.action' | 'agent.hire' | 'workflow.activate' | 'adhoc'
    connectorKind?: string
    bindingId?: string
    actionName?: string
    input?: unknown
    summary?: string
    // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — whose account this connector
    // action touches, so the approver sees it before saying yes. 'personal' ⇒ a member's own binding
    // (actingAccountEmail = the provider account); 'workspace' ⇒ shared. Set by the dispatcher.
    actingScope?: 'personal' | 'workspace'
    actingAccountEmail?: string
  }
  riskCategory: 'money' | 'outbound' | 'destructive' | 'access' | 'org' | 'release' | 'data'
  gateLevel: 'review' | 'approval' | 'human-only'
  evidence: { summary: string; preview?: unknown }
  channelId?: string
  threadId?: string
  messageId?: string
  status: ApprovalStatus
  decidedAt?: string
  carryingOutStartedAt?: string
  executedAt?: string
  failedAt?: string
  expiredAt?: string
  cancelledAt?: string
  cancelReason?: string
  expiresAt: string
  result?: unknown
  failureDetail?: string
  idempotencyKey?: string
  backend?: 'kv' | 'pg'
  hire?: {
    role: string
    expertise: string[]
    hireId?: string
  }
  audit: ApprovalAuditEntry[]
  createdAt: string
}

// APPROVAL-SOTA ⑤ — the HireLifecycleState / HireStateProjection / ApprovalStateResponse
// types backed the deleted GET /api/sandbox/approvals/:id (runtime-api KV) read. The card
// now derives the hire lifecycle from the PG approval record (useActionApprovalRecord); the
// dead KV-projection types are removed.

export interface FloorToken {
  channelId: string
  holder: string
  intent: string
  expiresAt: string
}

// Feature pipeline (P4) — mirror of runtime-api domain/messaging/Workflow.ts.
export type WorkflowStageName = 'spec' | 'build' | 'review'
export type WorkflowStageState = 'pending' | 'active' | 'done'

export interface WorkflowStage {
  name: WorkflowStageName
  roleMatch: string
  taskId?: string
  state: WorkflowStageState
}

export interface Workflow {
  id: string
  title: string
  details: string
  channelId: string
  stages: WorkflowStage[]
  currentStage: number
  state: 'running' | 'done'
  createdAt: string
  updatedAt: string
}

// Normalized event for the global trace + read-only trace channels (mirror of the
// runtime-api AgentEvent — server emits raw fields ONLY; the frontend renders the display label
// against its own roster (multi-tenant correct + per-viewer rendering). Use `formatEventLabel` to
// render the one-liner that used to live on `summary`.
export type AgentEventKind = 'activity' | 'presence' | 'message' | 'inbox' | 'board' | 'approval' | 'floor' | 'workflow' | 'orchestration' | 'channel' | 'widget' | 'connector' | 'record'

export interface AgentEvent {
  ts: string
  kind: AgentEventKind
  agentId?: string
  channelId?: string
  event?: string
  detail?: unknown
  costUsd?: number
}

export const GLOBAL_CHANNEL_ID = 'global'

export function dmChannelId(a: string, b: string): string {
  return `dm.${[a, b].sort().join('.')}`
}

// `alias` is the roster-resolved name (agents). `fallbackAlias` is the server-stamped `fromAlias`
// on the message — the resolved name for senders with no roster entry, i.e. OTHER human operators.
// Without it a human peer falls through to a raw id-slice. Order: operator → "you"; voice → number;
// roster alias → fallback alias → short id.
export function agentLabel(id: string, alias?: string, fallbackAlias?: string): string {
  if (id === getOperatorId()) return 'you'
  // WS5 — a phone caller is a synthetic `voice:<e164>` principal (no roster entry); render it as the
  // bare number rather than the "voice:+1" id-slice. Durable (no cache dependency).
  if (id.startsWith('voice:')) return id.slice('voice:'.length)
  return alias || fallbackAlias?.trim() || (id.length > 12 ? id.slice(0, 8) : id)
}

// Render the one-line display label for an AgentEvent. The server emits raw fields only
// (no pre-rendered `summary`); this helper produces the text that used to live on `summary`,
// resolved against the receiver's roster — so multi-tenant viewers see their own names.
export function formatEventLabel(e: AgentEvent, labelOf: (id: string) => string): string {
  const ago = (s?: string) => s || ''
  switch (e.kind) {
    case 'presence':
      return `${labelOf(e.agentId ?? '')} ${e.event ?? ''}`
    case 'orchestration': {
      const d = (e.detail as { target?: string; topic?: string } | undefined) ?? {}
      const tgt = d.target ? ` @${labelOf(d.target)}` : d.topic ? ` "${d.topic}"` : e.channelId ? ` #${e.channelId}` : ''
      return `[self-org] @${labelOf(e.agentId ?? '')} ${e.event ?? ''}${tgt}`
    }
    case 'workflow': {
      const wf = (e.detail as { workflow?: { id: string; title: string; currentStage: number; stages: unknown[]; state: string } } | undefined)?.workflow
      if (!wf) return `[pipeline] ${e.event ?? ''}`
      return `[pipeline] ${wf.id} "${wf.title}" — ${e.event ?? ''} (stage ${wf.currentStage + 1}/${wf.stages.length}, ${wf.state})`
    }
    case 'board': {
      const t = e.detail as { id: string; title: string; state: string; owners?: string[]; owner?: string } | undefined
      if (!t) return `[board] ${e.event ?? ''}`
      const owners = t.owners ?? (t.owner ? [t.owner] : [])
      return `[board] ${t.id} "${t.title}" → ${t.state}${owners.length ? ' (' + owners.map((o) => '@' + labelOf(o)).join(',') + ')' : ' UNCLAIMED'}`
    }
    case 'approval': {
      // β2c — canonical Approval shape: `action.summary` (was action: string),
      // `approverId` (was approver, set only on resolve).
      const ap = e.detail as Approval | undefined
      if (!ap) return `[approval] ${e.event ?? ''}`
      const title = ap.action?.summary || ap.evidence?.summary || ap.id
      const approverLabel = ap.approverId ? '@' + labelOf(ap.approverId) : 'unassigned'
      return `[approval] ${ap.id} "${title}" → ${ap.status} (approver: ${approverLabel})`
    }
    case 'floor': {
      if (e.event === 'released') return `[floor] #${e.channelId ?? ''} released`
      const tk = e.detail as { channelId: string; holder: string; intent: string } | undefined
      if (!tk) return `[floor] ${e.event ?? ''}`
      return `[floor] @${labelOf(tk.holder)} holds #${tk.channelId} ("${tk.intent}")`
    }
    case 'message': {
      const d = (e.detail as { from?: string; content?: string } | undefined) ?? {}
      return `[#${e.channelId ?? ''}] ${labelOf(d.from ?? '')}: ${d.content ?? ''}`
    }
    case 'widget': {
      // W-5 — a living widget changed; the overlay rides this, the trace just notes it.
      const d = e.detail as { id?: string; version?: number } | undefined
      return `[widget] ${d?.id ?? ''}${d?.version ? ` → v${d.version}` : ''}`
    }
    case 'channel':
      // Membership-blind channel-lifecycle signal (create/rename/archive/member change) — drives the
      // live sidebar refetch; carries no agent, so render the channel + the system event name.
      return `[channel] #${e.channelId ?? ''} ${e.event ?? ''}`
    case 'activity':
    case 'inbox':
    default:
      return `${labelOf(e.agentId ?? '')} ${e.event ?? ''}${ago(e.ts)}`
  }
}
