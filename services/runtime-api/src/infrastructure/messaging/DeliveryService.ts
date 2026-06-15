// 🟡 INFRASTRUCTURE LAYER — Per-turn delivery + situation header + board notifier.
//
// Owns three flows that fan into agent inboxes:
//  • fireDeliver(channel, recipients, content, opts) — fire-and-forget wrapper
//    around deliverToInboxes (the original sync→async LATENCY-AUDIT F3 fix).
//  • deliverToInboxes — channel-level prefetch (rosterBlock + board) + parallel
//    per-recipient publish + situation header.
//  • notifyBoard(to, content, channelId?) — single-recipient async board
//    notification (used by hire/approval/board paths). Best-effort: any
//    resolver failure is swallowed because the enclosing op shouldn't roll
//    back over an undeliverable status line.
//
// Also owns the situation-header builder + its 3 component lines (rosterFor /
// boardLineFor / yourWorkLineFor). Board-line reads still go through the
// readTasks callback so a future BoardService extraction can take over without
// rewiring this class.

import { v4 as uuidv4 } from 'uuid';
import {
  jsPublishWithTrace,
  inboxSubject as buildInboxSubject,
  createLogger,
  canViewMessage,
  trySignInboxAuthority,
  type MessageAudience,
} from '@nomik/platform';
import type { AgentRef, AgentSummary } from '../../domain/messaging/AgentMessage';
import type { Channel } from '../../domain/messaging/Channel';
import { type Task, SYSTEM_BOARD_SENDER, taskOwners } from '../../domain/messaging/Board';
import type { NatsConnectionProvider } from './NatsConnectionProvider';
import { AGENT_WORKSPACE_RESOLVER } from '../../config/AgentWorkspaceResolver';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'DeliveryService' });

export interface DeliveryIdentity {
  wsId(): string;
  aliasOf(id: string): string;
  isHuman(id: string): boolean;
  listAgents(): Promise<AgentSummary[]>;
}

export interface DeliveryDeps {
  /** Read the workspace's board tasks — the situation header includes a board line.
   *  Callback so a future BoardService extraction can plug in without re-wiring. */
  readTasks: (wsId: string) => Promise<Task[]>;
  /** CONNECTOR-PRINCIPAL-BINDING §7.3 / §9.1 (LIVE-HARDENING D-CPBH-5) — mint the
   *  server-trusted X-Waker-Assertion so a recipient agent, woken by the HUMAN channel
   *  sender (`opts.senderId`, a canonical identity.principals.id already verified human
   *  by the isHuman gate), may use THAT human's PERSONAL connector bindings this turn —
   *  and no other member's. Mirrors ConversationDeps.mintWakerAssertion (the DM path).
   *  Returns undefined when unmintable (no S2S key / unresolvable agent) → the envelope
   *  carries no assertion → the agent's connector calls fail-closed to workspace scope.
   *  Wired by the gateway (holds the DB + runtime-api S2S key); absent in harnesses. */
  mintWakerAssertion?: (actingPrincipalId: string, agentId: string) => Promise<string | undefined>;
}

export type SituationOpts = {
  messageId?: string;
  threadRootId?: string;
  mentions?: ReadonlyArray<AgentRef>;
  senderId?: string;
  /** Set true so a RESTING recipient wakes to read it (D-NLD-1). The wake intent then rides the durable
   *  envelope (MESSAGING-DELIVERY-AUDIT §F3) instead of relying solely on the racy wakeViaControl control
   *  message. True for a directed @mention AND for the single accountable ambient responder under
   *  responder:'lead' (which may itself be resting — the lead has to stay reachable when idle). The
   *  responder:'all' war-room stays false: those recipients are awake-only by construction. */
  wakeAuthorized?: boolean;
  /** WS5 V-09 — set to 'voice' when this turn arrived through a voice/video room
   *  (the relay posts with via:'voice'). The situation header then instructs the
   *  agent to format its reply for SPEECH (the reply is read aloud by TTS), so it
   *  no longer dictates markdown/bullets/raw URLs onto the call. */
  via?: string;
  /** WS5 V-15 — a captured camera frame for THIS turn, placed as a STRUCTURED field
   *  on the inbox envelope (not the header text). The agent-worker reads `latest.image`
   *  and a vision-capable engine attaches it to the turn (and only that turn). */
  image?: { media_type: string; data: string };
  // next-UX P1 (S6) — the delivered message's scoped audience. The fan-out wakes ONLY
  // audience-authorized recipients (∩ visibleTo) and stamps it on each inbox envelope so a
  // reply inherits/clamps to it. Absent ⇒ channel-wide (every pre-P1 delivery).
  audience?: MessageAudience;
};

export class DeliveryService {
  constructor(
    private readonly pool: NatsConnectionProvider,
    private readonly identity: DeliveryIdentity,
    private readonly deps: DeliveryDeps,
  ) {}

  /** Synthetic sender used on the inbox envelope for channel deliveries. */
  channelSenderId(channelId: string): string {
    return `channel.${channelId}`;
  }

  /** Fire-and-forget wrapper around deliverToInboxes — the original LATENCY-AUDIT
   *  F3 fix made delivery async; this preserves the void-return semantics for
   *  callers that don't need to await. */
  fireDeliver(
    channel: Channel,
    recipients: string[],
    content: string,
    opts: SituationOpts = {},
  ): void {
    void this.deliverToInboxes(channel, recipients, content, opts).catch((err) => {
      logger.error('deliverToInboxes failed (async)', {
        channelId: channel.id,
        recipientCount: recipients.length,
        threadRootId: opts.threadRootId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }

  async deliverToInboxes(
    channel: Channel,
    recipients: string[],
    content: string,
    opts: SituationOpts = {},
  ): Promise<void> {
    // next-UX P1 (S6a/S6b) — a scoped message wakes ONLY agents in its audience. This is the single
    // fan-out chokepoint (every fireDeliver caller routes here), so filtering here gates ALL wakes
    // (the per-caller recipient calcs need no change). A non-recipient agent must never be woken to
    // read content it can't see (and its reply would carry the wrong acting principal — R3).
    const eligible = opts.audience?.mode === 'scoped'
      ? recipients.filter((to) => canViewMessage(to, { audience: opts.audience }))
      : recipients;
    if (eligible.length === 0) return;
    recipients = eligible;
    const wsId = this.identity.wsId();
    const ws = await this.pool.get(wsId);
    const sc = ws.sc;
    const js = ws.jetstream();
    const sender = this.channelSenderId(channel.id);
    // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-5 — the acting principal for this
    // turn is the HUMAN who posted (opts.senderId), NOT the synthetic `channel.<id>`
    // envelope `from`. Only a human sender is a valid waker for personal connectors; an
    // agent→agent channel post must NOT grant the recipient access to anyone's personal
    // binding. Gate on isHuman; the per-recipient assertion is minted in the loop below.
    const actingPrincipalId =
      opts.senderId && this.identity.isHuman(opts.senderId) ? opts.senderId : undefined;
    // Channel-level data is identical for every recipient; fetch it once instead of per-loop.
    // Pre-LATENCY-AUDIT this ran inside the recipient loop, costing N×(listAgents + readTasks).
    // See docs/specs/AGENT-RUNTIME/LATENCY-AUDIT-AND-FIXES.md F1+F2.
    const [rosterBlock, board] = await Promise.all([
      this.rosterFor(channel),
      this.boardLineFor(channel.id),
    ]);
    const prefetched = { rosterBlock, board };
    // Per-recipient publishes run in parallel — each writes to a different inbox subject,
    // so there's no cross-recipient ordering invariant to preserve.
    await Promise.all(recipients.map(async (to) => {
      const body = await this.buildSituationHeader(channel, to, content, opts, prefetched);
      // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-5 — per-recipient mint (the
      // assertion is bound to {workspace, this agent, this human}). Best-effort + fail-
      // closed: an unmintable assertion is omitted, so the agent falls back to workspace-
      // scope connectors. `actingPrincipalId` (advisory) rides for the worker's mixed-batch
      // grouping; `wakerAssertion` (signed) is the only value the connector resolver trusts.
      const wakerAssertion =
        actingPrincipalId && this.deps.mintWakerAssertion
          ? await this.deps.mintWakerAssertion(actingPrincipalId, to).catch(() => undefined)
          : undefined;
      const payload = {
        id: uuidv4(),
        from: sender,
        to,
        // Worker thread key: per Slack-thread for thread deliveries (so each thread coalesces into its
        // own scoped turn), else the legacy per-(channel,recipient) key.
        threadId: opts.threadRootId ? `${sender}.t.${opts.threadRootId}` : [sender, to].sort().join('.'),
        // D-ACT-CHANNEL-SCOPE — the worker echoes this on every activity event in the resulting turn
        // so the per-agent activity WS can be filtered by channel; without it, opening any channel
        // pollutes the timeline with replayed/concurrent activity from this agent's other channels.
        channelId: channel.id,
        // Slack-thread root id on the inbox envelope. The wire field is `thread` per
        // InboxMessageSchema — the worker reads it to pin the turn's activity scope to
        // <channelId>:t:<thread> from message #1.
        ...(opts.threadRootId ? { thread: opts.threadRootId } : {}),
        // WS5 V-09 — carry the voice marker on the envelope too (forward-compat: a
        // future engine-side voice mode can read it structurally). The per-turn
        // formatting steer is already baked into `body` (the situation header).
        ...(opts.via ? { via: opts.via } : {}),
        // MESSAGING-DELIVERY-AUDIT §F3 — explicit-@mention wake intent rides the durable envelope.
        ...(opts.wakeAuthorized ? { wakeAuthorized: true as const } : {}),
        // WS5 V-15 — the camera frame for this turn (vision-capable engines read
        // `latest.image`). Inbox-only; never persisted to the transcript or history.
        ...(opts.image ? { image: opts.image } : {}),
        // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-5 — the acting human (advisory)
        // + the server-signed waker assertion (security-bearing) for personal-connector use.
        ...(actingPrincipalId ? { actingPrincipalId } : {}),
        ...(wakerAssertion ? { wakerAssertion } : {}),
        // next-UX P1 (S6a) — carry the scoped audience so the woken agent's REPLY inherits/clamps
        // to it (clampAudience at the write seam), and the worker's wake/visibility stays consistent.
        ...(opts.audience ? { audience: opts.audience } : {}),
        content: body,
        timestamp: new Date().toISOString(),
        // SECURITY (inbox-authority) — an explicit-@mention delivery carries `wakeAuthorized:true`,
        // which rouses a self-rested recipient (a privilege). Sign the bound-claim authority so the
        // worker honors the wake; a forged `wakeAuthorized` from a peer can't produce this signature
        // and is stripped to no-wake. Non-wake fan-outs assert no authority, so no signature is
        // needed. Best-effort: no key ⇒ unsigned ⇒ worker fail-closes to no-wake (delivery unaffected).
        ...((sig) => sig ? { authoritySig: sig } : {})(
          opts.wakeAuthorized
            ? trySignInboxAuthority('runtime-api', { workspaceId: wsId, from: sender, to, wakeAuthorized: true })
            : undefined,
        ),
      };
      // Idempotent wake. consumeJetStream now FAILS SAFE (a transient handler error
      // nak→redelivers instead of ack→dropping), so a ChannelRelay redelivery re-runs the
      // mention/thread cascade that routes here. Dedup the peer wake by (recipient, source
      // message) within the AGENT_INBOX duplicate_window so a redelivery can't double-trigger
      // the recipient's turn — matching publishInbox's msgID convention (inboxEnvelope.ts §F4).
      // The payload's own `id` is freshly minted per call, so it can't serve as the dedup key;
      // `messageId` (the source message, passed by every fireDeliver caller) is redelivery-stable.
      // Fall back to undeduped when no source messageId is available (non-cascade callers).
      const wakeOpts = opts.messageId ? { msgID: `wake:${to}:${opts.messageId}` } : {};
      await jsPublishWithTrace(js, buildInboxSubject(wsId, to), sc.encode(JSON.stringify(payload)), wakeOpts);
    }));
  }

  /** Async single-recipient notification used by hire/approval/board paths.
   *  Resolves the recipient's workspace via the SECURITY DEFINER PG helper
   *  (`agent.workspace_for_agent`) rather than the sync wsIdFor cache, since
   *  paths running >60s after boot were silently throwing on cache-miss.
   *
   *  APPROVAL-FLOW-REDESIGN v0.2 Phase γ — accepts an optional
   *  `envelopeOverlay` (typed inbox-envelope fields per inboxEnvelope.ts'
   *  InboxDeliveryOpts). The approval resolve path passes `type:
   *  'approval_resolved'` + `approvalId` + `decision` + (when applicable)
   *  `result` / `failureDetail` / `approvalReason`. The worker's inbox-receive
   *  loop branches on `type` and renders the typed envelope as a STRUCTURED
   *  block in the model's context — closes A2/A3 (prose parsing + multi-
   *  pending confusion). Legacy callers (hire/board task notices) pass
   *  nothing; their messages stay prose-only and old subscribers keep working.
   */
  async notifyBoard(
    to: string,
    content: string,
    channelId?: string,
    envelopeOverlay?: Record<string, unknown>,
  ): Promise<void> {
    if (!to || this.identity.isHuman(to)) return;
    let wsId: string;
    try {
      wsId = await AGENT_WORKSPACE_RESOLVER.getOrLoad(to);
    } catch {
      // Agent unmapped (deleted, never created, or PG hiccup) — swallow; the notification is
      // best-effort. Throwing here would roll back the entire enclosing op (e.g. an approval
      // resolve) over a status message the recipient can't receive anyway.
      return;
    }
    const ws = await this.pool.get(wsId);
    const sc = ws.sc;
    const js = ws.jetstream();
    const overlay = envelopeOverlay ?? {};
    // SECURITY (inbox-authority) — `from: system.board` ALWAYS asserts authority (the worker
    // rate-exempts + admin-turn-classifies a system.* sender), and the Phase-γ overlay may add a
    // typed `approval_resolved`/`approval_expired` (+ approvalId), which is privileged typed
    // handling. Bind the actual envelope fields so a forged `system.board` / typed envelope from a
    // peer is stripped to untrusted prose. The overlay-derived values are coerced to the bound shape.
    const overlayType = typeof overlay.type === 'string' ? overlay.type : undefined;
    const overlayApprovalId = typeof overlay.approvalId === 'string' ? overlay.approvalId : undefined;
    const overlayWake = overlay.wakeAuthorized === true;
    // Best-effort: no key ⇒ unsigned ⇒ worker fail-closes to no-privilege (delivery unaffected).
    const authoritySig = trySignInboxAuthority('runtime-api', {
      workspaceId: wsId, from: SYSTEM_BOARD_SENDER, to,
      ...(overlayType ? { type: overlayType } : {}),
      ...(overlayApprovalId ? { approvalId: overlayApprovalId } : {}),
      wakeAuthorized: overlayWake,
    });
    const message = {
      id: uuidv4(), from: SYSTEM_BOARD_SENDER, to,
      threadId: `${SYSTEM_BOARD_SENDER}.${to}`, content, timestamp: new Date().toISOString(),
      // When the notice pertains to a channel (e.g. an approval raised there), scope it so the
      // woken agent's reply AND its live activity trace land back IN that channel — not the
      // invisible system.board DM. The worker derives its turn scope from `channelId`, and
      // reply tools default their channelId to that scope.
      ...(channelId ? { channelId } : {}),
      // Phase γ — typed-envelope overlay (approval_resolved / approval_expired).
      ...overlay,
      ...(authoritySig ? { authoritySig } : {}),
    };
    await jsPublishWithTrace(js, buildInboxSubject(wsId, to), sc.encode(JSON.stringify(message)));
  }

  /** The per-turn situation header (§6C.7): channel · live roster · open board · protocol ·
   *  thread context · MENTIONS-PROTOCOL D-MEN-5 "YOU WERE @-MENTIONED" line when applicable.
   *  Built by deliverToInboxes (channel fan-out, prefetched) AND sendMessage (operator DM,
   *  no prefetched — single recipient). */
  async buildSituationHeader(
    channel: Channel,
    recipientId: string,
    messageText: string,
    opts: SituationOpts = {},
    prefetched?: { rosterBlock: string; board: string },
  ): Promise<string> {
    const rosterBlock = prefetched?.rosterBlock ?? await this.rosterFor(channel);
    const board = prefetched?.board ?? await this.boardLineFor(channel.id);
    const you = this.identity.aliasOf(recipientId);
    const isDm = channel.kind === 'dm';
    // D-SOP-10 / SO-ORG-15 — fold the recipient's own open/claimed board tasks into the header
    // so an agent can answer "what are you doing / which channels" from its own state (no tool
    // hop). COST: a YOUR-WORK line needs the recipient's tasks across ALL channels — there's
    // no in-memory board projection. We compute it ONLY for DM deliveries (single recipient)
    // and skip on channel fan-out (the persona's board_task_list(owner=self) covers the rest).
    const yourWork = isDm ? await this.yourWorkLineFor(recipientId) : '';
    const replyTarget = isDm
      ? (channel.members.find((m) => m.id !== recipientId)?.id ?? recipientId)
      : this.channelSenderId(channel.id);
    let context: string;
    let routing = '';
    if (isDm) {
      if (opts.threadRootId) {
        context =
          `You are @${you}, in a THREAD of your DM with @${this.identity.aliasOf(replyTarget)}. ` +
          `Reply IN-THREAD: send_message to "${replyTarget}" with thread="${opts.threadRootId}".`;
        routing = `[routing: stay in this thread for the focused sub-conversation]\n`;
      } else {
        const msg = opts.messageId ?? '<this message id>';
        context =
          `You are @${you}. This is a DM with @${this.identity.aliasOf(replyTarget)} (channel="${channel.id}" msg="${msg}") — reply with send_message to "${replyTarget}". ` +
          `To open a focused sub-discussion, add thread="${msg}".`;
      }
    } else if (opts.threadRootId) {
      context =
        `You are @${you}, in THREAD "${opts.threadRootId}" of #${channel.title}. ` +
        `Reply IN-THREAD: send_message to "${replyTarget}" with thread="${opts.threadRootId}". ` +
        `Use broadcast=true ONLY if the whole channel needs the outcome.`;
      routing = `[routing: stay in this thread for the focused work; broadcast a decision the channel needs]\n`;
    } else {
      const msg = opts.messageId ?? '<this message id>';
      context =
        `You are @${you}, in MAIN of #${channel.title} (channel="${channel.id}" msg="${msg}"). ` +
        `Reply in MAIN: send_message to "${replyTarget}". ` +
        `To open a focused sub-discussion, add thread="${msg}".`;
      routing = `[routing: main = the whole channel needs it; thread = a focused reply/sub-task off one message]\n`;
    }
    // MENTIONS-PROTOCOL D-MEN-5 — when this recipient is in message.mentions, surface it as a
    // single, server-computed line. The persona's "act only if @mentioned" rule consumes this
    // signal directly; no body re-parse, no worker/server disagreement.
    const mentionLine = opts.senderId && opts.mentions?.some((r) => r.id === recipientId)
      ? `YOU WERE @-MENTIONED in this message by @${this.identity.aliasOf(opts.senderId)}.\n`
      : '';
    // WS5 V-09 — voice/video turn: the reply is read aloud by TTS, so steer the
    // agent to write for the EAR. Without this the agent answers in chat markdown
    // and Cartesia reads asterisks/bullets/raw URLs verbatim.
    const voiceLine = opts.via === 'voice'
      ? `[VOICE TURN: your reply will be SPOKEN ALOUD by text-to-speech. Write for the ear — short, natural sentences; NO markdown, asterisks, bullet lists, headings, or code blocks; say URLs/emails/symbols in words; keep it brief and conversational.]\n`
      : '';
    return (
      `${rosterBlock}\n` +
      `[BOARD: ${board}]\n` +
      yourWork +
      mentionLine +
      voiceLine +
      `${context}\n` +
      routing +
      `Follow your protocol: orient → (raise_hand) → decide → claim → act → announce.\n` +
      `---\n${messageText}`
    );
  }

  // ── header components ────────────────────────────────────────────────────

  /** Per-turn roster line(s) — live `@alias` handles (status !== offline). For GLOBAL channels
   *  (everyone is a member) and DMs (can't add members), a single `online:` list. For a GROUP
   *  channel, SPLIT it: who is actually a MEMBER of THIS channel vs who is merely online
   *  elsewhere — and name the tool to pull them in. Conflating made an orchestrator believe
   *  the whole fleet was "already here" when the group had two members. */
  private async rosterFor(channel: Channel): Promise<string> {
    // Sort by alias for a STABLE per-turn order (listAgents() order shifts with live status,
    // which otherwise churns the header every message — pure noise in history + cost).
    const live = (await this.identity.listAgents())
      .filter((a) => a.status !== 'offline')
      .sort((a, b) => (a.alias || '').localeCompare(b.alias || ''));
    const handle = (a: AgentSummary) => `@${a.alias}`;
    const title = channel.title;
    if (!live.length) return `[#${title} · online: (just you)]`;
    if (channel.kind !== 'group') return `[#${title} · online: ${live.map(handle).join(' ')}]`;
    const memberIds = new Set(channel.members.filter((m) => m.kind === 'agent').map((m) => m.id));
    const here = live.filter((a) => memberIds.has(a.id));
    const elsewhere = live.filter((a) => !memberIds.has(a.id));
    const hereLine = `[#${title} · members here: ${here.length ? here.map(handle).join(' ') : '(just you)'}]`;
    return elsewhere.length
      ? `${hereLine}\n[NOT in #${title} — these are online elsewhere; use channel_member_add to pull them into THIS channel: ${elsewhere.map(handle).join(' ')}]`
      : hereLine;
  }

  /** Open/active tasks for a channel (cap 5, newest first) — `(none)` when clear. */
  private async boardLineFor(channelId: string): Promise<string> {
    const rel = (await this.deps.readTasks(this.identity.wsId()))
      .filter((t) => t.channelId === channelId && t.state !== 'done')
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
      .slice(0, 5);
    if (!rel.length) return '(none)';
    const title = (s: string) => (s.length > 48 ? s.slice(0, 47) + '…' : s);
    return rel
      .map((t) => {
        const owners = taskOwners(t);
        const who = owners.length ? 'owner=' + owners.map((o) => '@' + this.identity.aliasOf(o)).join(',') : 'UNCLAIMED';
        return `${t.id} "${title(t.title)}" ${who} ${t.state}`;
      })
      .join(' · ');
  }

  /** D-SOP-10 / SO-ORG-15 — the recipient's OWN open/claimed/in-progress tasks (title + channel),
   *  cap 3 + "+N more", folded into the DM situation header. DM-only — see the cost note at the
   *  call site (full board scan; no in-memory projection to filter cheaply). */
  private async yourWorkLineFor(recipientId: string): Promise<string> {
    const mine = (await this.deps.readTasks(this.identity.wsId()))
      .filter((t) => t.state !== 'done' && taskOwners(t).includes(recipientId))
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    if (!mine.length) return `[YOUR WORK: nothing assigned]\n`;
    const title = (s: string) => (s.length > 40 ? s.slice(0, 39) + '…' : s);
    const shown = mine.slice(0, 3).map((t) => `"${title(t.title)}" (#${t.channelId})`).join(', ');
    const more = mine.length > 3 ? ` +${mine.length - 3} more` : '';
    return `[YOUR WORK: ${shown}${more}]\n`;
  }
}
