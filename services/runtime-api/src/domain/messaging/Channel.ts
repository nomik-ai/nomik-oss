// 🔵 DOMAIN LAYER - Channel model.
//
// One primitive subsumes DMs, groups and the global room: a Channel is a member set
// + a behaviour policy + a single ordered transcript. See AGENT-MESSAGING-UI-SPEC.md.

export type ChannelKind = 'global' | 'dm' | 'group'

/** What a posted message does to channel members. */
export type ChannelTrigger = 'mention' | 'all' | 'cascade'

/**
 * For a `trigger:'all'` channel, who fields a FRESH (un-@mentioned) post:
 *   'lead' — a SINGLE accountable responder (the fitting specialist, else the oracle/lead) handles it
 *            and pulls others in if needed. This is the COST GUARANTEE — the operator pays one
 *            agent's turn per ambient ask, not N. The DEFAULT (incl. #general) and the value an unset
 *            responder takes (gateway ambientResponder picks deterministically).
 *   'all'   — every live member weighs in (a deliberate "war room" broadcast). EXPLICIT opt-in only —
 *            fanning an un-addressed post to N agents is N duplicate turns for one ask (the 2026-06-13
 *            prod pile-on). Set this only when you truly want the whole roster to respond.
 * @mentions always override the responder and go directly to the mentioned agents; @all/@here/@everyone
 * expand to concrete mentions, so "reach everyone once" works on any channel without responder:'all'.
 */
export type ChannelResponder = 'all' | 'lead'

/**
 * What happens when a non-member is @mentioned in this channel (MENTIONS-PROTOCOL D-MEN-4):
 *   'deliver-only' — inbox-deliver + wake + post a system notice ("@cfo pulled in @nomik"). No
 *                    membership change. Safe default — protects channel walls.
 *   'auto-add'     — the mentioned non-member is added as a channel member. Use for collaborative
 *                    rooms that want "pull them in for this thread" to upgrade to full membership.
 *   'reject'       — non-member mentions return `[mention_non_member]` to the sender; only existing
 *                    members can be mentioned. Use for walled rooms (legal, compliance).
 */
export type ChannelMentionPolicy = 'deliver-only' | 'auto-add' | 'reject'

export interface ChannelPolicy {
  trigger: ChannelTrigger
  maxFanout: number
  allowAgentCascade: boolean
  responder?: ChannelResponder
  // Who may wake a self-rested (standby) member by @mentioning them (AGENT-STANDBY-AND-WAKE-DESIGN.md):
  //   'lead' — only a structure-role/operator mention rouses a sleeper; a peer mention is recorded but
  //            doesn't wake it (the asker escalates via request_help). Default.
  //   'any'  — any @mention wakes (small/flat squads).
  wakeOnMention?: 'lead' | 'any'
  // How a mention of a non-member is handled. See ChannelMentionPolicy. Default 'deliver-only'.
  mentionPolicy?: ChannelMentionPolicy
}

export interface Member {
  id: string
  kind: 'human' | 'agent'
}

// WS5 voice/video (WS5-VOICE-CHANNEL-MEDIA §4.1). `mode` = audio-only vs audio+video; `status`
// tracks the live LiveKit session over the channel's lifetime.
export type ChannelMediaMode = 'voice' | 'video'
export type ChannelMediaStatus = 'idle' | 'opening' | 'active' | 'closing' | 'completed' | 'failed'

/**
 * Voice/video capability on a channel (D-VOICE-25/34): a room is an ordinary `grp.` channel with
 * this block — the transcript stays the chat, the live audio/video is an aside panel on top. Absent
 * → text-only. Rides the channel's KV metadata (alongside title/policy) so adding it needs no
 * migration; `livekitRoomName`/`defaultAgentId`/`origin` are server-derived at create time.
 */
export interface ChannelMedia {
  enabled: boolean // THE TOGGLE. false = capability kept but off; true = media allowed
  mode: ChannelMediaMode
  status: ChannelMediaStatus
  livekitRoomName: string // `ch-<channelId>` (D-VOICE-26)
  origin?: 'channel_live' | 'phone_inbound' | 'phone_outbound' | 'meeting'
  defaultAgentId?: string // the agent dispatched into the room (the responding member)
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
  // R2-HIGH-2 — set at create-time from the operator's workspace; the gateway rejects
  // cross-workspace reads/posts. Optional only for backwards-compat with chat metadata
  // persisted before this field existed; legacy undefined values stay visible to avoid
  // dropping pre-existing groups silently.
  workspaceId?: string
  // P5 private channel (#leadership) — when true, `members` is an explicit ACL: only members
  // may resolve/read/post, and every message is stamped `audience.visibleTo = members` so the
  // existing canViewMessage enforces it across EVERY seam (host reads, agent in-sandbox reads,
  // fan-out). Absent ⇒ an ordinary open channel (unchanged). Set at create-time and IMMUTABLE
  // (a channel can't flip private↔open after messages exist — that would retroactively change who
  // could see history). Only `kind:'group'` channels can be private; global/dm never are.
  private?: boolean
  // WS5 (D-VOICE-25/34) — present → the channel is voice/video capable (sidebar shows a 🔊/📹
  // badge, the room opens as an aside); absent → an ordinary text channel.
  media?: ChannelMedia
}

export interface ChannelSummary extends Channel {
  memberCount: number
  lastMessageAt?: string
  lastMessagePreview?: string
  // The last ≤10 non-system messages as {at, from} — lets the sidebar compute an unread COUNT against
  // the viewer's per-channel last-read time (capped at this window; the UI shows "9+" beyond it).
  // Cheap: reuses the recent-message fetch summarize already does for the preview.
  recentActivity?: { at: string; from: string }[]
}

import type { MessageTrace } from './AgentEvent'
import type { AgentRef } from './AgentMessage'
import type { MessageAudience } from '@nomik/platform'

// Slack-style thread summary, attached to a ROOT message on read (derived, never stored).
export interface ThreadSummary {
  rootId: string
  replyCount: number
  lastReplyAt?: string
  replyUsers: string[] // distinct repliers (for the avatar stack)
}

// One row of the cross-channel "Threads" inbox (Slack's global Threads view): a thread + where it
// lives + a root preview. Derived on read from the .t.<root> sub-subjects, never stored.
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

// The channel timeline carries two row families: human/agent chat (`ChatMessage`) and
// channel-mutation system rows (`SystemMessage`). System rows are emitted by `ChannelService`
// on every member/title/policy/archive change and ride the SAME JetStream subject as chat
// (`channelSubject(channelId)` → AGENT_CHANNELS), so subscribers and history readers deliver
// them for free. See docs/specs/AGENT-RUNTIME/CHANNEL-SYSTEM-MESSAGES.md.
//
// Discriminator: `kind: 'system'` is REQUIRED on system rows; `kind` is optional on chat (an
// absent `kind` on a historical NATS row read back is treated as 'chat' — no migration). Narrow
// downstream with `isSystemMessage(m)` / `if (m.kind === 'system')` before reading chat fields.

export type SystemEvent =
  | 'channel_created'
  | 'member_added'
  | 'member_removed'
  // self-action variants (mirror channelctl `join_channel` / `leave_channel`)
  | 'member_joined'
  | 'member_left'
  | 'title_changed'
  | 'policy_changed'
  | 'archived'
  // MENTIONS-PROTOCOL — emitted when a non-member is @mentioned under mentionPolicy:'deliver-only'.
  // actorId = sender; targetIds = non-member ids pulled in. Rendered as "@<actor> pulled in @<target>".
  | 'mention_pulled_in'
  // Live-only system row when a paused workspace drops an agent write at the bridge.
  // actorId = the agent whose write was suppressed; detail.reason = killswitch reason.
  | 'paused_drop'
  // SOTA delivery reliability — a channel reply that exhausted the relay consumer's redelivery
  // budget (a transient error that outlasted the retries, or a >budget outage) is surfaced here by
  // DlqDrainConsumer so a permanently-failed message is NEVER silently lost (and the agent's
  // optimistic "Sent" gets a visible correction). actorId = the agent whose reply failed;
  // detail.reason = the dead-letter cause.
  | 'delivery_failed'

export interface SystemDetail {
  title?: string
  policy?: ChannelPolicy
  archived?: boolean
  // delivery_failed — the dead-letter cause (debug/operator-facing; the row renders from actorId).
  reason?: string
}

// System rows carry the actor + targets + event by reference (no pre-rendered `content`); the
// viewer renders the display line against its own roster (multi-tenant + locale + alias-rename
// correct). Same principle as `AgentEvent`.
export interface SystemMessage {
  kind: 'system'
  id: string
  channelId: string
  timestamp: string
  event: SystemEvent
  actorId: string
  targetIds?: string[]
  detail?: SystemDetail
  // Stream sequence attached on read; same semantics as ChatMessage.seq.
  seq?: number
}

export interface ChatMessage {
  // Optional discriminator: absent on the wire stays back-compat with every row published before
  // this spec landed (no NATS migration). Reads default to chat; `isSystemMessage` is the only
  // positive narrow consumers should rely on.
  kind?: 'chat'
  id: string
  channelId: string
  from: string
  fromAlias?: string
  // MENTIONS-PROTOCOL (D-MEN-1, D-MEN-10) — typed routing refs, server-resolved exactly once.
  // Historical JetStream rows on the wire as `string[]` are coerced at READ time (see
  // coerceMentions below); the publish path always emits AgentRef[].
  mentions: AgentRef[]
  content: string
  timestamp: string
  // Transcript-stream sequence — the authoritative total order within a channel/DM feed.
  // Attached on READ (getChannelHistory) from the JetStream message seq; never published.
  // The UI orders by this, not by `timestamp` (host vs container clocks drift). Absent on
  // live/optimistic messages until the next history reconcile, which sort to the tail.
  seq?: number
  // Slack thread_ts: the ROOT message's id. A root has threadRootId omitted (or === id); a reply
  // carries the root's id. Flat (single-level) — replies always anchor to the root, never to a reply.
  threadRootId?: string
  // Slack reply_broadcast: a thread reply ALSO surfaced in the channel. The UI renders such a message
  // as a "↳ replied in thread" reference (in the channel) while normal thread replies stay in-thread.
  broadcast?: boolean
  // Reply summary, set on root messages when read (replyCount/lastReplyAt/replyUsers). Derived.
  threadSummary?: ThreadSummary
  // next-UX P1 — scoped-message visibility (one stored copy; filter-on-read via the platform's
  // canViewMessage at every egress seam, wiring/03). Stamped + clamped at the write seam
  // (postToChannel / handleAgentChannelReply); absent ⇒ channel-wide (every pre-P1 row).
  audience?: import('@nomik/platform').MessageAudience
  // Client-generated correlation id (operator optimistic send) — echoed back so the UI can
  // deterministically reconcile its pending bubble instead of matching on from+content.
  clientId?: string
  // The producing turn's runId (AGENT-TURN-AND-ORDERING.md §4). Stamped by the agent's reply
  // publish (deliverToInbox); lets the trace bind by EXACT match to the activity turn carrying the
  // same runId, instead of timestamp proximity. Absent on human posts and legacy messages.
  runId?: string
  // The agent turn that produced this message (thought · tools · cost). Embedded on
  // relay for channel replies; reconstructed from AGENT_ACTIVITY on read for DMs.
  trace?: MessageTrace
  // Block Kit widget envelope (WS-CONNECTORS-MARKETPLACE / WS-WORKFLOWS Phase 3).
  // Producers (oracle.suggest_connector, workflow_propose, workflow_run, action
  // handlers) attach a BlockKitDoc per @nomik/widgets v1 (`packages/widgets/
  // src/types.ts`). The runtime-api forwards it verbatim — Zod validation lives
  // at the renderer boundary in workspace-web. Untyped here so the chat
  // pipeline doesn't take a build-time dep on @nomik/widgets.
  widget?: unknown
  // WS5 D-VOICE-32 — this row originated from a spoken (STT) turn in a voice/video room, not typed.
  // The renderer marks it with a 🎙️ glyph; diarization is still the normal `from`/`fromAlias`. Set
  // by the voice relay's channel post; absent on typed messages.
  via?: 'voice'
  // MESSAGE-CORRECTION-SPEC — id of a prior message this one corrects. A correction is a normal
  // appended message carrying this back-pointer; the UI links the two and marks the original
  // "corrected". Advisory display metadata only — never authorization-bearing. It routes/dispatches
  // like any message, so correcting a message can re-engage the agent on the corrected text.
  correctsId?: string
  // 🧭 AUTO MODEL ROUTING — the model + reasoning effort the producing turn ran on (auto mode). The
  // chat UI shows this as a small per-message model badge so operators see which model wrote each
  // reply. Stamped by handleAgentChannelReply from the inbox envelope; absent on human posts +
  // legacy/pinned-mode rows. Advisory display metadata only.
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

export const DEFAULT_POLICY: ChannelPolicy = {
  trigger: 'mention',
  maxFanout: 25,
  allowAgentCascade: false,
  mentionPolicy: 'deliver-only',
}

// MENTIONS-PROTOCOL D-MEN-10 — read-path adaptor for historical JetStream rows that still carry
// `mentions` as a string[]. Coerces them to AgentRef[] using a roster lookup for alias resolution
// (caller supplies aliasOf so this stays a pure function). The publish path never produces this
// shape; this is one-way INWARD only, called from every `mentions` consumer that reads from a
// stream that may contain pre-cutover messages. Safe to call on already-typed input — returns it
// unchanged.
export function coerceMentions(
  raw: unknown,
  aliasOf: (id: string) => string,
  isHuman: (id: string) => boolean,
): AgentRef[] {
  if (!Array.isArray(raw)) return []
  const out: AgentRef[] = []
  for (const entry of raw) {
    if (typeof entry === 'string') {
      out.push({ kind: isHuman(entry) ? 'human' : 'agent', id: entry, alias: aliasOf(entry), source: 'merged' })
    } else if (entry && typeof entry === 'object' && typeof (entry as AgentRef).id === 'string') {
      const ref = entry as AgentRef
      out.push({
        kind: ref.kind === 'human' ? 'human' : 'agent',
        id: ref.id,
        alias: ref.alias || aliasOf(ref.id),
        source: ref.source === 'body' || ref.source === 'structured' || ref.source === 'merged' ? ref.source : 'merged',
      })
    }
  }
  return out
}

export const GLOBAL_CHANNEL_ID = 'global'

/** Stable id for the operator↔agent (or agent↔agent) direct channel. */
export function dmChannelId(a: string, b: string): string {
  return `dm.${[a, b].sort().join('.')}`
}

// ── P5 private-channel ACL (#leadership) ─────────────────────────────────────────────────────────
// Pure, total predicates — the WHOLE access-control rule for private channels lives here so it can
// be unit-tested without NATS/Docker and reused identically at every enforcement seam.

/** Is `principalId` a current member of `channel`? Undefined viewer ⇒ never a member (fail-closed). */
export function isChannelMember(channel: Pick<Channel, 'members'>, principalId: string | undefined | null): boolean {
  return !!principalId && channel.members.some((m) => m.id === principalId)
}

/** The channel-level read fence: an open channel is visible to anyone in the workspace (unchanged);
 *  a `private` channel is visible ONLY to its current members. This is the coarse gate that gives
 *  hard-revoke (a removed member fails it on ALL history at once) and existence-hiding (a non-member
 *  gets the same "not found" shape as a missing id). Per-message `canViewMessage` then narrows
 *  within the channel (post-join history granularity). */
export function canViewChannel(channel: Pick<Channel, 'private' | 'members'>, principalId: string | undefined | null): boolean {
  return !channel.private || isChannelMember(channel, principalId)
}

/** The audience stamped onto EVERY message posted to a private channel — server-derived from the
 *  current member set, overriding any sender-supplied scoping request. This is what makes the
 *  existing canViewMessage protect the seams the channel fence can't reach: the agent's in-sandbox
 *  raw-NATS read and the inbox/wake fan-out both key off `audience`, never channel membership. The
 *  sender is always included (an author can't be locked out of its own message); the member set is
 *  snapshotted at send time, which yields post-join-only history for free (a later-added member is
 *  absent from older rows' visibleTo). */
export function privateChannelAudience(channel: Pick<Channel, 'members'>, senderId: string): MessageAudience {
  const visibleTo = [...new Set([senderId, ...channel.members.map((m) => m.id)])]
  return { mode: 'scoped', visibleTo, reason: 'Private channel — members only' }
}
