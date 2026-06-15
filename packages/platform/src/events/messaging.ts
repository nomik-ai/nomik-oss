// Agent messaging wire envelopes — the canonical shared contract for the NATS messages agents,
// humans, and tools exchange (AGENT-NATS-PROTOCOL §3 + Appendix A). These were defined inline in
// four+ files (agent-worker, the squad MCP, the gateway, the WS services) with three drifting
// shapes — the ROOT CAUSE of the DM/wake asymmetry (Gap 1), the wake/inbox race (Gap 2), and
// agent↔agent DMs being invisible. Promoting them here makes one contract every surface
// (workflows, connectors, voice) builds against, and gives a zod parse at the trust boundary.
//
// Canonical wire format is camelCase. Schemas are permissive (unknown keys stripped, not rejected)
// because several producers emit overlapping subsets of the same envelope; the FULL Block Kit
// widget dialect + TurnTrace shape live in @nomik/widgets and runtime-api respectively — typed
// loosely here so this module stays dependency-free.

import { z } from 'zod';

// ── Block Kit widget (rides Inbox/Channel envelopes; full dialect in @nomik/widgets) ──────────
// `source` mirrors @nomik/widgets WidgetSourceSchema: a producer identifies itself by ONE of
// connector / workflow / app (plus optional ref/run/version). Earlier this schema only accepted
// `{ connector }`, which silently dropped every app-sourced widget on the channel-history read
// path (`card.elicit` / `ask_user` is the visible case — source is `{ app: 'ask_user', ref }`).
export const WidgetDocSchema = z
  .object({
    schema: z.string(), // 'nomik.widget.v1'
    source: z
      .object({
        connector: z.string().optional(),
        workflow: z.string().optional(),
        app: z.string().optional(),
        ref: z.string().optional(),
        run: z.string().optional(),
        version: z.number().optional(),
      })
      .passthrough()
      .optional(),
    updateMode: z.enum(['replace', 'append']).optional(),
    blocks: z.array(z.unknown()),
  })
  .passthrough();
export type WidgetDoc = z.infer<typeof WidgetDocSchema>;

// ── Scoped-message audience (next-UX P1, NDB-3 — MESSAGE-AUDIENCE-AND-LEAK-PREVENTION §5) ─────
// ONE stored copy of every message; visibility is filter-on-read via `canViewMessage` at every
// egress seam (S1–S10, wiring/03-chat-messaging.md). Server-side invariants (enforced at the
// write seam, NEVER trusted from a model/client body):
//   - `mode` absent ⇒ 'channel' (everyone in the channel — the pre-P1 behavior, unchanged).
//   - 'scoped' ⇒ `visibleTo` is the complete reader set; the AUTHOR is always included at stamp
//     time so a sender can never lock themselves out.
//   - `visibleTo` holds `identity.principals.id` values — the SAME id axis as
//     `connector_binding.bound_principal_id` and the X-Waker-Assertion's actingPrincipalId.
//   - audience is IMMUTABLE once stamped; widening = posting a new message.
//   - model-supplied scoping is CLAMPED narrow-only at the write seam (⊆ the turn's authorized
//     principals); it can narrow visibility, never widen it.
export const MessageAudienceSchema = z
  .object({
    mode: z.enum(['channel', 'scoped']),
    /** identity.principals.id values — the complete reader set when mode='scoped'. */
    visibleTo: z.array(z.string().min(1)),
    /** Human-readable WHY for the recipient's lockbar ("Oracle read YOUR personal Stripe"). */
    reason: z.string(),
    /** Set when the scoping was AUTO-derived from a personal-connector touch. */
    provenance: z
      .object({
        connectorKind: z.string().optional(),
        boundPrincipalId: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
export type MessageAudience = z.infer<typeof MessageAudienceSchema>;

/** THE visibility predicate — the one rule every read/egress seam applies (S2–S10).
 *  Dep-free + total: a malformed/absent audience fails OPEN to channel-wide ONLY when mode is
 *  not 'scoped' (back-compat: every pre-P1 row has no audience). A 'scoped' row with a missing
 *  or empty visibleTo fails CLOSED (visible to no one) — a corrupt scoped row must never leak.
 *  `principalId` is the VIEWER's identity.principals.id (or agent wire id — both ride the same
 *  axis on `visibleTo`); pass undefined for an anonymous/unresolved viewer (sees channel-wide
 *  rows only). */
export function canViewMessage(
  principalId: string | undefined | null,
  msg: { from?: string; audience?: { mode?: string; visibleTo?: unknown } | null } | null | undefined,
): boolean {
  const audience = msg?.audience;
  if (!audience || audience.mode !== 'scoped') return true; // channel-wide (incl. every pre-P1 row)
  if (!principalId) return false;
  const visibleTo = Array.isArray(audience.visibleTo) ? audience.visibleTo : [];
  if (visibleTo.includes(principalId)) return true;
  // The author always sees their own message even if a buggy producer omitted them.
  return !!msg?.from && msg.from === principalId;
}

/** The WRITE-seam clamp (S1) — turns an untrusted scoping REQUEST into a stamped audience.
 *  Narrow-only, never widen:
 *   - not scoped ⇒ undefined (channel-wide, the default).
 *   - HUMAN sender: self-authorizing (they already see the content) — the request is honored
 *     and the sender is always included (can't lock themselves out).
 *   - AGENT sender: may scope ONLY to itself + its acting principal. Anything wider would be a
 *     covert channel hiding content from the operator; out-of-set principals are silently
 *     dropped (narrowed). An AUTONOMOUS turn (no acting principal) cannot scope at all ⇒
 *     channel-wide — personal data is unreachable on those turns anyway (connectors fail
 *     closed), and honoring it would hand agents operator-invisible messaging.
 *  A requested `provenance` is DROPPED — provenance is server-derived only (the
 *  personal-connector auto-derivation path stamps it). */
export function clampAudience(
  requested: unknown,
  ctx: { senderId: string; senderIsHuman: boolean; actingPrincipalId?: string },
): MessageAudience | undefined {
  const req = requested as { mode?: unknown; visibleTo?: unknown; reason?: unknown } | null | undefined;
  if (!req || req.mode !== 'scoped') return undefined;
  const want = Array.isArray(req.visibleTo)
    ? req.visibleTo.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : [];
  const reason = typeof req.reason === 'string' && req.reason.length > 0 ? req.reason : 'scoped by sender';
  if (ctx.senderIsHuman) {
    return { mode: 'scoped', visibleTo: [...new Set([ctx.senderId, ...want])], reason };
  }
  if (!ctx.actingPrincipalId) return undefined;
  const allowed = new Set([ctx.senderId, ctx.actingPrincipalId]);
  return {
    mode: 'scoped',
    visibleTo: [...new Set([ctx.senderId, ...want.filter((p) => allowed.has(p))])],
    reason,
  };
}

// ── A.1 InboxMessage — the work-queue unit (JS AGENT_INBOX) ────────────────────────────────────
// Producer: gateway deliverToInboxes (channel fan-out) + squad MCP deliverToInbox (DM/board).
// Consumer: the recipient agent's worker durable consumer.
export const InboxMessageSchema = z.object({
  id: z.string(),
  from: z.string(), // principalId | agentId | "system.<kind>" | "channel.<cid>"
  to: z.string(), // recipient agentId | human principalId
  threadId: z.string(),
  content: z.string(),
  timestamp: z.string(),
  thread: z.string().optional(), // Slack-thread root id
  broadcast: z.boolean().optional(),
  widget: WidgetDocSchema.optional(),
  // §4 single delivery+wake rule — an authorized sender's DM wakes a resting recipient. The worker
  // reads this at dispatch so the wake decision rides the message (no cross-transport race, Gap 2).
  wakeAuthorized: z.boolean().optional(),
  systemError: z.boolean().optional(), // styled as an error reply in the UI
  // Q4 (§12) — cross-hop correlation. A `traceId` propagates across delegate_task / spawn_subagent /
  // automation-trigger → agent → reply chains so the activity timeline unifies across multiple
  // agents/turns. Same id doubles as the OTel trace id when R3 lands (no schema change).
  traceId: z.string().optional(),
  // next-UX P1 (S6) — scoped-message visibility, stamped by the write seam. The fan-out wakes
  // only audience-authorized recipients and a reply inherits (clamps to) this audience.
  audience: MessageAudienceSchema.optional(),
  // next-UX gaps/12 A0+A2 — member-arrival typed fields (MemberArrivalNotifier → the Oracle's
  // inbox). `content` carries the per-door orientation directive; these ride alongside so
  // future consumers act on structure, not prose (the D-AP-12 typed-overlay precedent).
  // `member_arrival_context` (A2) is the owner-handoff CONTEXT UPDATE — an enrichment of the
  // arrival already delivered, never a second greeting.
  kind: z.enum(['member_arrived', 'member_arrival_context']).optional(),
  memberId: z.string().optional(),
  displayName: z.string().optional(),
  role: z.string().optional(),
  via: z.enum(['signup', 'invite']).optional(),
  invitedBy: z.string().optional(),
  template: z.string().optional(), // owner door — the squad template the wizard instantiated
  firstGoalSeeded: z.boolean().optional(), // owner door — wizard step 4 posted a goal to #general
  description: z.string().optional(), // owner door (D26) — the founder's one-line business description
});
export type InboxMessage = z.infer<typeof InboxMessageSchema>;

// ── A.2 ChannelMessage — channel/DM transcript + live emit (AGENT_CHANNELS / AGENT_MESSAGES) ───
// Two row families ride the same channel subject: human/agent chat and channel-mutation system
// rows (member added/removed/title/policy/archive). See
// docs/specs/AGENT-RUNTIME/CHANNEL-SYSTEM-MESSAGES.md. Back-compat: a row with no `kind` field is
// treated as `'chat'` on read (no NATS migration needed).
// `.passthrough()` keeps consumer-side enrichments (the runtime-api adds `seq` on history read,
// `threadSummary` on root messages; the FE adds `pending` to optimistic temps). Stripping them
// would erase data the FE depends on — the wire contract is "at least these fields", not "only".
export const ChatMessageSchema = z.object({
  kind: z.literal('chat').optional(),
  id: z.string(),
  // `channelId`, `fromAlias`, `mentions` are OPTIONAL because the DM transcript stream stores raw
  // `AgentMessage` envelopes (id/from/to/threadId/content/timestamp — see
  // services/runtime-api/src/domain/messaging/AgentMessage.ts) which do not carry any of these
  // three fields. The history-read boundary (ChannelService.getChannelHistory) re-derives them
  // before returning to clients: `channelId` from the URL path, `fromAlias` rendered against the
  // current roster, and `mentions` coerced via `coerceMentions` (which treats undefined as []).
  // Making the parse schema reflect that lets DM rows pass the trust boundary instead of being
  // dropped as malformed — the prior strict shape was a regression introduced when the read
  // boundary unified channel + DM paths.
  channelId: z.string().optional(),
  from: z.string(),
  fromAlias: z.string().optional(),
  // MENTIONS-PROTOCOL D-MEN-10 — wire carries `string[]` (legacy) OR `AgentRef[]` (post-migration)
  // OR is absent entirely (DM rows). The runtime-api's `coerceMentions` adaptor normalizes every
  // shape (including undefined → []) at READ time. Typed loosely here so this module stays
  // dep-free of @nomik/widgets and the AgentRef domain type.
  mentions: z.array(z.unknown()).optional(),
  content: z.string(),
  timestamp: z.string(),
  clientId: z.string().optional(), // optimistic-UI echo correlation
  threadRootId: z.string().optional(),
  broadcast: z.boolean().optional(),
  widget: WidgetDocSchema.optional(),
  trace: z.unknown().optional(), // embedded TurnTrace (runtime-api MessageTrace) — the durable record
  op: z.literal('update').optional(), // §11.2 edit-in-place (same id + new widget)
  traceId: z.string().optional(), // Q4 (§12) — propagated from the InboxMessage that produced this reply
  runId: z.string().optional(), // AGENT-TURN-AND-ORDERING.md §4 — turn id, binds trace to message
  via: z.literal('voice').optional(), // WS5 D-VOICE-32 — spoken (STT) voice-room turn; UI shows a 🎙️ glyph
  // MESSAGE-CORRECTION-SPEC — id of a prior message this one corrects/supersedes. A correction is a
  // NORMAL appended message; the UI links it back to the original (no mutation, no history rewrite).
  correctsId: z.string().optional(),
  // next-UX P1 — scoped-message visibility (one stored copy, filter-on-read at every seam via
  // canViewMessage). Stamped + clamped at the write seam; absent ⇒ channel-wide (pre-P1 rows).
  audience: MessageAudienceSchema.optional(),
}).passthrough();
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const SystemEventSchema = z.enum([
  'channel_created',
  'member_added',
  'member_removed',
  'member_joined',
  'member_left',
  'title_changed',
  'policy_changed',
  'archived',
  // MENTIONS-PROTOCOL D-MEN-4 — non-member pulled into a channel by an @mention under
  // `mentionPolicy: 'deliver-only'`. Wire-level event; renderer maps it to "@actor pulled in @target".
  'mention_pulled_in',
  // Live-only system row when a paused workspace drops an agent write at the bridge.
  // actorId = the agent whose write was suppressed; detail.reason = killswitch reason. Not persisted.
  'paused_drop',
]);
export type SystemEvent = z.infer<typeof SystemEventSchema>;

export const SystemMessageSchema = z.object({
  kind: z.literal('system'),
  id: z.string(),
  channelId: z.string(),
  timestamp: z.string(),
  event: SystemEventSchema,
  actorId: z.string(),
  targetIds: z.array(z.string()).optional(),
  detail: z
    .object({
      title: z.string().optional(),
      policy: z.unknown().optional(),
      archived: z.boolean().optional(),
    })
    .optional(),
}).passthrough(); // preserve consumer enrichments (e.g. `seq` attached on history read)
export type SystemMessage = z.infer<typeof SystemMessageSchema>;

// Union accepts either variant. Chat is matched first so legacy rows (no `kind`) hit the chat
// schema's optional discriminator. `z.discriminatedUnion` can't accept an optional discriminator
// on one arm, so we use `z.union` with a deliberate order.
export const ChannelMessageSchema = z.union([SystemMessageSchema, ChatMessageSchema]);
export type ChannelMessage = z.infer<typeof ChannelMessageSchema>;

// ── A.3 ControlMessage — core NATS, agents.control.<id> ────────────────────────────────────────
export const CONTROL_ACTIONS = ['cancel', 'wake', 'standby', 'resume', 'set_thread_budget'] as const;
export const ControlMessageSchema = z.object({
  from: z.string(), // operator principalId | "system.board"
  ts: z.number(), // epoch ms
  action: z.enum(CONTROL_ACTIONS),
  value: z.number().optional(), // set_thread_budget only
});
export type ControlMessage = z.infer<typeof ControlMessageSchema>;

// ── A.4 ActivityEvent — NDJSON worker log line (AGENT_ACTIVITY, "watch it think") ──────────────
// Sparse + event-dependent (session_init, assistant_text, thinking, tool_use, tool_result,
// turn_result, standby, wake, inbox_recv/skip, muted, …) — base fields are normative, the rest is
// passthrough so a new log field never breaks the boundary parse.
export const ActivityEventSchema = z
  .object({
    t: z.string(), // ISO-8601
    agent: z.string(),
    event: z.string(),
    thread: z.string().optional(),
  })
  .passthrough();
export type ActivityEvent = z.infer<typeof ActivityEventSchema>;

// Safe parsers for the consumer trust boundary (mirror events/index.ts safeParse* style).
export const parseInboxMessage = (raw: unknown) => InboxMessageSchema.safeParse(raw);
export const parseChannelMessage = (raw: unknown) => ChannelMessageSchema.safeParse(raw);
export const parseControlMessage = (raw: unknown) => ControlMessageSchema.safeParse(raw);
export const parseActivityEvent = (raw: unknown) => ActivityEventSchema.safeParse(raw);
