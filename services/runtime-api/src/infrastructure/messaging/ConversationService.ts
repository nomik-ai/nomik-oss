// 🟡 INFRASTRUCTURE LAYER — DM + thread conversations + broadcast.
//
// Third extractor of the R12 gateway split (WS-CONTAINER PR8c). Owns the
// DM / thread / broadcast surface that used to live on
// NatsAgentMessagingGateway, plus the two `fetchSubject*` JetStream
// subject-tail readers (used here AND by the gateway's remaining channel
// methods — exposed `public` so the gateway can call back through).
//
// Dependencies the extracted methods need (alias resolution, dmChannel
// shaping, the situation header, root-message lookup, group-for-caller
// gate, listAgents) come in as a small `deps` callback object built by
// the gateway constructor — same pattern RosterRepository uses for the
// onFirstBeat callback. Keeps the wiring 1-directional and avoids a
// circular import.
//
// Behavior is byte-equivalent to the prior gateway methods; this is a
// pure extraction with no logic changes.

import { DeliverPolicy } from 'nats';
import { v4 as uuidv4 } from 'uuid';
import {
  inboxSubject as buildInboxSubject,
  subjAnyWs,
  parseSubject,
  parseChannelMessage,
  canViewMessage,
  createLogger,
  jsPublishWithTrace,
  trySignInboxAuthority,
} from '@nomik/platform';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'ConversationService' });
import { currentOperator } from './operatorContext';
import { redactChannelMessageForViewer } from './messageVisibility';
import type { NatsConnectionProvider } from './NatsConnectionProvider';
import {
  AgentMessage,
  AgentSummary,
  BroadcastResult,
  ConversationRef,
} from '../../domain/messaging/AgentMessage';
import {
  Channel,
  ChannelMessage,
  ChatMessage,
  ThreadDigest,
  GLOBAL_CHANNEL_ID,
  coerceMentions,
  dmChannelId,
} from '../../domain/messaging/Channel';

import { MESSAGES_STREAM, CHANNELS_STREAM } from './agentStreams';

export interface ConversationDeps {
  wsId: () => string;
  aliasOf: (id: string) => string;
  dmSubject: (a: string, b: string) => string;
  channelSubject: (cid: string) => string;
  threadSubject: (cid: string, rootId: string) => string;
  isHuman: (id: string) => boolean;
  dmChannel: (cid: string) => Channel | null;
  buildSituationHeader: (
    channel: Channel,
    to: string,
    content: string,
    opts: { messageId: string },
  ) => Promise<string>;
  getRootMessage: (
    channelId: string,
    rootId: string,
  ) => Promise<ChannelMessage | undefined>;
  getGroupForCaller: (cid: string) => Promise<Channel | null>;
  listAgents: () => Promise<AgentSummary[]>;
  // D-SOP-6 / SO-REV-3 — a non-operator human's plain DM must wake a resting (standby) agent.
  // Agent→agent DMs already wake via the MCP server's `wakeAuthorized` stamp; only the human-DM
  // path lacked a wake trigger. `isResting` checks roster.standbyAt; `wakeAgent` mirrors the
  // gateway's @mention wake (controlPlane.wakeViaControl). Both threaded through the gateway so
  // ConversationService stays decoupled from the roster + control plane.
  isResting: (agentId: string) => boolean;
  wakeAgent: (agentId: string, by: string) => void;
  // CONNECTOR-PRINCIPAL-BINDING §7.3 / §9.1 — mint the server-trusted X-Waker-Assertion that lets
  // `agentId`, while serving the human `actingPrincipalId` (the message `from` — a canonical
  // identity.principals.id, already verified human by the isHuman gate), use that human's PERSONAL
  // connector bindings. Returns undefined when unmintable (no S2S key, unresolvable agent) → the
  // envelope carries no assertion → the agent's connector calls fail-closed to workspace scope.
  // Wired by the gateway (which holds the DB + the runtime-api S2S signing key); absent in harnesses.
  mintWakerAssertion?: (actingPrincipalId: string, agentId: string) => Promise<string | undefined>;
}

export class ConversationService {
  constructor(
    private readonly pool: NatsConnectionProvider,
    private readonly deps: ConversationDeps,
  ) {}

  // ── 1:1 conversations (back-compat) ───────────────────────────────────────
  async listConversations(agentId: string): Promise<ConversationRef[]> {
    const ws = await this.pool.get(this.deps.wsId());
    const jsm = ws.manager();
    // Workspace-scoped stream filter — the connection is account-pinned, so this only sees the
    // current workspace's dm subjects. parseSubject below discards anything that doesn't match.
    const info = await jsm.streams.info(MESSAGES_STREAM, { subjects_filter: subjAnyWs('dm') }).catch(() => null);
    const subjects: Record<string, number> = info?.state.subjects ?? {};
    const refs: ConversationRef[] = [];
    for (const [subject, count] of Object.entries(subjects)) {
      const parsed = parseSubject(subject);
      if (!parsed || parsed.type !== 'dm') continue;
      const parts = parsed.rest;
      if (parts.length !== 2) continue;
      const idx = parts.indexOf(agentId);
      if (idx === -1) continue;
      refs.push({ peerId: parts[idx === 0 ? 1 : 0], subject, messageCount: count });
    }
    refs.sort((a, b) => b.messageCount - a.messageCount);
    return refs;
  }

  // TAIL-read the newest `limit` messages for a subject. A default consumer delivers from the stream
  // START (oldest-first), so capping at `limit` would HIDE the most recent messages once a channel
  // exceeds `limit` — making freshly-sent messages "disappear" on reload. We instead window back from
  // the subject's newest stored sequence (StartSequence) and keep the tail (matches read_channel /
  // fetchActivityRaw). Other channels interleave in the same stream, hence the generous window.
  async fetchSubject<T>(stream: string, subject: string, limit: number): Promise<T[]> {
    const ws = await this.pool.get(this.deps.wsId());
    const jsm = ws.manager();
    const js = ws.jetstream();
    const sc = ws.sc;
    let last: number;
    try { last = (await jsm.streams.getMessage(stream, { last_by_subj: subject })).seq; } catch { return []; }
    if (!last) return [];
    // `streams.info()` was previously called here to get `first_seq` as a floor
    // for `start`. NATS handles an opt_start_seq below the stream's first_seq
    // gracefully (delivers from whatever's available), so dropping the
    // round-trip is safe. Worst case: we get fewer than the 20× window asked
    // for, which is fine — `.slice(-limit)` below trims to the requested
    // count regardless. -1 round-trip per call.
    const start = Math.max(1, last - Math.max(limit, 50) * 20);
    const out: T[] = [];
    try {
      const consumer = await js.consumers.get(stream, {
        filterSubjects: [subject],
        deliver_policy: DeliverPolicy.StartSequence,
        opt_start_seq: start,
        // R11 — every call to `js.consumers.get(stream, cfgObject)` creates a fresh
        // EPHEMERAL ordered consumer on the broker. With the default 5-minute
        // inactive_threshold, channel-history polls + sidebar prefetches stack up
        // to 1500+ consumers (live-audit evidence: 26 ephemerals on one channel).
        // We complete the fetch in <3s — 10s threshold is generous slack and cuts
        // steady-state consumer count ~30× without changing behavior.
        inactive_threshold: 10_000_000_000, // 10s in nanoseconds
      });
      const want = last - start + 1;
      // `expires` is the pull-fetch ceiling — fetch returns as soon as
      // `max_messages` are delivered (the common case, sub-30ms LAN). 1s
      // bounds tail latency if NATS is sluggish (was 3s — too long for a
      // user-facing transcript fetch; channel switch could block 3s waiting
      // for a message that never lands).
      const iter = await consumer.fetch({ max_messages: want, expires: 1000 });
      for await (const m of iter) {
        try { out.push(JSON.parse(sc.decode(m.data)) as T); } catch { /* skip */ }
        if (m.seq >= last) break;
      }
    } catch { /* transient — return what we have */ }
    return out.slice(-limit);
  }

  async getConversation(agentA: string, agentB: string, limit = 200): Promise<AgentMessage[]> {
    return this.fetchSubject<AgentMessage>(MESSAGES_STREAM, this.deps.dmSubject(agentA, agentB), limit);
  }

  // Cursor-paginated read for reverse-infinite-scroll: a page of the subject's messages ending just
  // before `beforeSeq` (or the newest page when omitted), plus `nextCursor` — the oldest returned
  // message's stream seq, to pass back as `beforeSeq` for the next (older) page. nextCursor is null
  // when the page isn't full (we've reached the beginning of this conversation).
  async fetchSubjectPage<T>(
    stream: string,
    subject: string,
    limit: number,
    beforeSeq?: number,
  ): Promise<{ items: Array<{ seq: number; value: T }>; nextCursor: number | null }> {
    const ws = await this.pool.get(this.deps.wsId());
    const jsm = ws.manager();
    const js = ws.jetstream();
    const sc = ws.sc;
    let upper: number;
    if (beforeSeq !== undefined) {
      if (beforeSeq <= 1) return { items: [], nextCursor: null };
      upper = beforeSeq - 1;
    } else {
      try { upper = (await jsm.streams.getMessage(stream, { last_by_subj: subject })).seq; } catch { return { items: [], nextCursor: null }; }
    }
    if (!upper || upper < 1) return { items: [], nextCursor: null };
    // See fetchSubject above — `streams.info()` round-trip dropped; NATS
    // handles a start_seq below the stream's first_seq gracefully.
    const start = Math.max(1, upper - Math.max(limit, 50) * 20);
    const collected: Array<{ seq: number; value: T }> = [];
    try {
      const consumer = await js.consumers.get(stream, {
        filterSubjects: [subject],
        deliver_policy: DeliverPolicy.StartSequence,
        opt_start_seq: start,
        // R11 — see fetchSubject above. 10s reaper instead of 5min default.
        inactive_threshold: 10_000_000_000,
      });
      const want = upper - start + 1;
      // 1s fetch ceiling — see fetchSubject above. Tightens tail latency on
      // a sluggish NATS without affecting the common-path return time.
      const iter = await consumer.fetch({ max_messages: want, expires: 1000 });
      for await (const m of iter) {
        const seq = m.seq;
        if (seq > upper) break;
        try { collected.push({ seq, value: JSON.parse(sc.decode(m.data)) as T }); } catch { /* skip */ }
        if (seq >= upper) break;
      }
    } catch { /* transient — return what we have */ }
    const page = collected.slice(-limit);
    // A full page means older messages probably remain → expose the oldest seq as the next cursor.
    const nextCursor = page.length >= limit && page.length > 0 ? page[0].seq : null;
    return { items: page, nextCursor };
  }

  // Slack `conversations.replies`: a thread = the root + its replies (on the .t.<rootId> sub-subject).
  // Replies carry an embedded trace (written by handleAgentChannelReply), so no reconstruction needed.
  async getThread(channelId: string, rootId: string, limit = 100, beforeSeq?: number): Promise<{ root: ChannelMessage | null; messages: ChannelMessage[]; nextCursor: number | null }> {
    // R2-HIGH-2 — same cross-tenant guard as ChannelService.getChannelHistory.
    if (!channelId.startsWith('dm.') && channelId !== GLOBAL_CHANNEL_ID && !(await this.deps.getGroupForCaller(channelId))) {
      throw new Error('Channel not found');
    }
    // Parse each raw row through the discriminated union. Threads logically only carry chat (system
    // rows are never thread roots and can't have replies), but a stray system row on the wire must
    // not crash the mapper — `parsed.success === false` and `kind === 'system'` are both filtered.
    // MENTIONS-PROTOCOL D-MEN-10 — historical rows may carry `mentions` as string[]; the runtime-api
    // `coerceMentions` adaptor normalizes on read.
    const { items, nextCursor } = await this.fetchSubjectPage<unknown>(CHANNELS_STREAM, this.deps.threadSubject(channelId, rootId), limit, beforeSeq);
    // next-UX P1 (S4a) — a scoped reply under a public root is ABSENT for non-recipients (omit,
    // not placeholder — a focused thread view shouldn't show collapsed noise). Viewer = the
    // request's operator principal.
    const viewer = currentOperator()?.principalId;
    const messages: ChannelMessage[] = [];
    for (const { value: raw } of items) {
      const parsed = parseChannelMessage(raw);
      if (!parsed.success) {
        logger.warn('getThread: dropping malformed thread row', { channelId, rootId, issues: parsed.error.issues });
        continue;
      }
      const m = parsed.data;
      if (m.kind === 'system') continue; // defensive: threads never carry system rows
      const reply: ChannelMessage = {
        kind: 'chat',
        id: m.id,
        channelId,
        from: m.from,
        fromAlias: this.deps.aliasOf(m.from),
        mentions: coerceMentions(m.mentions, this.deps.aliasOf, this.deps.isHuman),
        content: m.content,
        timestamp: m.timestamp,
        ...(m.trace !== undefined ? { trace: m.trace as ChatMessage['trace'] } : {}),
        threadRootId: m.threadRootId ?? rootId,
        ...(m.broadcast ? { broadcast: true } : {}),
        // MESSAGE-CORRECTION-SPEC — preserve the correction back-pointer on thread scroll-back.
        ...(m.correctsId ? { correctsId: m.correctsId } : {}),
        ...(m.audience ? { audience: m.audience } : {}),
      };
      if (canViewMessage(viewer, reply)) messages.push(reply);
    }
    // The root lives on the channel transcript (lean raw lookup; alias mapped for the UI header).
    // System rows are never thread roots; treat any unexpected system row from the lookup as not-found.
    const found = await this.deps.getRootMessage(channelId, rootId);
    const root =
      found && found.kind !== 'system'
        ? redactChannelMessageForViewer({ ...found, fromAlias: this.deps.aliasOf(found.from) }, viewer)
        : null;
    return { root, messages, nextCursor };
  }

  // The cross-channel "Threads" inbox: every thread (any channel or DM), newest activity first. One
  // streams.info enumerates the .t.<root> sub-subjects; roots are read once per channel (not per
  // thread), then each thread's tail fills repliers/last-reply. Derived on read; dev-scale.
  async listThreads(): Promise<ThreadDigest[]> {
    const ws = await this.pool.get(this.deps.wsId());
    const info = await ws.manager().streams.info(CHANNELS_STREAM, { subjects_filter: subjAnyWs('channel') }).catch(() => null);
    const subjects: Record<string, number> = info?.state.subjects ?? {};
    // t.<ws>.agents.channel.<cid>.t.<rootId>  — rootId is a uuid (no dots); cid may contain dots (dm.<a>.<b>).
    const re = /^t\.[^.]+\.agents\.channel\.(.+)\.t\.([^.]+)$/;
    const byChannel = new Map<string, Array<{ rootId: string; count: number }>>();
    for (const [subject, count] of Object.entries(subjects)) {
      const m = subject.match(re);
      if (!m) continue;
      const arr = byChannel.get(m[1]) ?? [];
      arr.push({ rootId: m[2], count });
      byChannel.set(m[1], arr);
    }
    // next-UX P1 (S4b sibling) — viewer for the per-thread visibility filter below.
    const viewer = currentOperator()?.principalId;
    const out: ThreadDigest[] = [];
    for (const [cid, threads] of byChannel) {
      // Carry `audience` (+ from/content) on the root record so canViewMessage can gate the
      // thread's root preview/existence.
      const rootRecords = new Map<string, { from: string; content: string; audience?: ChatMessage['audience'] }>();
      if (cid.startsWith('dm.')) {
        const parts = cid.slice('dm.'.length).split('.');
        if (parts.length === 2) {
          for (const m of await this.fetchSubject<AgentMessage>(MESSAGES_STREAM, this.deps.dmSubject(parts[0], parts[1]), 500)) rootRecords.set(m.id, { from: m.from, content: m.content });
        }
      } else {
        // Channel transcript carries chat AND system rows; parse each row through the same
        // discriminated schema we use at the history boundary. Only chat rows can be thread roots.
        for (const raw of await this.fetchSubject<unknown>(CHANNELS_STREAM, this.deps.channelSubject(cid), 500)) {
          const parsed = parseChannelMessage(raw);
          if (!parsed.success) continue;
          const m = parsed.data;
          if (m.kind === 'system') continue;
          rootRecords.set(m.id, { from: m.from, content: m.content, audience: m.audience });
        }
      }
      for (const { rootId } of threads) {
        const root = rootRecords.get(rootId);
        // next-UX P1 (S4b sibling) — the cross-channel Threads inbox is a derived-summary egress
        // too. Count over canView-filtered replies; OMIT a thread entirely when the viewer can see
        // neither the root nor any reply (no phantom "thread exists" row); redact the root preview
        // when the root is a scoped row the viewer can't see.
        const replies = (await this.fetchSubject<ChannelMessage>(CHANNELS_STREAM, this.deps.threadSubject(cid, rootId), 200))
          .filter((r): r is ChatMessage => r.kind !== 'system')
          .filter((r) => canViewMessage(viewer, r));
        const rootVisible = canViewMessage(viewer, root);
        if (!rootVisible && replies.length === 0) continue; // the whole thread is invisible
        out.push({
          channelId: cid,
          rootId,
          rootFrom: root?.from ?? '',
          rootFromAlias: this.deps.aliasOf(root?.from ?? ''),
          rootPreview: rootVisible ? (root?.content ?? '').replace(/\s+/g, ' ').slice(0, 140) : '',
          replyCount: replies.length,
          lastReplyAt: replies[replies.length - 1]?.timestamp,
          replyUsers: [...new Set(replies.map((r) => r.from))],
        });
      }
    }
    return out.sort((a, b) => (b.lastReplyAt || '').localeCompare(a.lastReplyAt || ''));
  }

  // Attach { replyCount, lastReplyAt, replyUsers } to each root that has a thread. One cheap
  // streams.info gives the per-thread counts; a small tail read per threaded root fills the rest.
  async attachThreadSummaries(channelId: string, roots: ChannelMessage[]): Promise<ChannelMessage[]> {
    const prefix = `${this.deps.channelSubject(channelId)}.t.`;
    const ws = await this.pool.get(this.deps.wsId());
    const info = await ws.manager().streams.info(CHANNELS_STREAM, { subjects_filter: `${prefix}>` }).catch(() => null);
    const subjects: Record<string, number> = info?.state.subjects ?? {};
    if (!Object.keys(subjects).length) return roots;
    const counts = new Map<string, number>();
    for (const [subject, count] of Object.entries(subjects)) if (subject.startsWith(prefix)) counts.set(subject.slice(prefix.length), count);
    // next-UX P1 (S4b) — the "N replies" footer + avatar stack is itself a content/existence
    // egress. Compute the summary over canView-filtered replies and SUPPRESS the whole summary
    // when the viewer can see ZERO of them (no footer at all).
    const viewer = currentOperator()?.principalId;
    return Promise.all(
      roots.map(async (m) => {
        // System rows can never have replies — they aren't valid thread roots.
        if (m.kind === 'system') return m;
        if (!counts.get(m.id)) return m;
        const visible = (await this.fetchSubject<ChannelMessage>(CHANNELS_STREAM, this.deps.threadSubject(channelId, m.id), 200))
          .filter((r): r is ChatMessage => r.kind !== 'system')
          .filter((r) => canViewMessage(viewer, r));
        if (visible.length === 0) return m; // suppress the entire threadSummary
        return {
          ...m,
          threadSummary: {
            rootId: m.id,
            replyCount: visible.length,
            lastReplyAt: visible[visible.length - 1]?.timestamp,
            replyUsers: [...new Set(visible.map((r) => r.from))],
          },
        };
      })
    );
  }

  async sendMessage(from: string, to: string, content: string, opts?: { correctsId?: string }): Promise<AgentMessage> {
    const wsId = this.deps.wsId();
    const ws = await this.pool.get(wsId);
    const js = ws.jetstream();
    const sc = ws.sc;
    const message: AgentMessage = {
      id: uuidv4(),
      from,
      to,
      threadId: [from, to].sort().join('.'),
      content,
      timestamp: new Date().toISOString(),
      // MESSAGE-CORRECTION-SPEC — persist the back-pointer on the DM transcript; the inbox copy below
      // spreads `...message`, so the worker receives it too. A DM correction routes normally otherwise.
      ...(opts?.correctsId ? { correctsId: opts.correctsId } : {}),
    };
    // D-ACT-CHANNEL-SCOPE: stamp the DM channel id on the inbox payload so the worker can echo
    // `channel` on every activity event in this turn (lets the per-agent activity WS be filtered
    // by channel — kills the cross-channel pollution where Oracle's prior thoughts in DM-A appear
    // in a brand-new DM-B's timeline).
    const channelId = dmChannelId(from, to);
    const transcriptPayload = sc.encode(JSON.stringify(message));
    // The transcript copy stays the raw message (the human sees their own clean text). The inbox
    // copy the worker consumes gets the situation header for human-originated DMs, so a DM turn
    // carries the same roster/board/protocol context a channel turn does (§6E.5).
    await jsPublishWithTrace(js,this.deps.dmSubject(from, to), transcriptPayload);
    let inboxJson: Record<string, unknown> = { ...message, channelId };
    if (this.deps.isHuman(from)) {
      const ch = this.deps.dmChannel(channelId);
      if (ch) {
        const body = await this.deps.buildSituationHeader(ch, to, content, { messageId: message.id });
        inboxJson = { ...inboxJson, content: body };
      }
      // D-SOP-6 / SO-REV-3 — a plain human DM (no @mention) wakes a resting recipient: a direct
      // 1:1 address is intent to engage, so the standby opt-out (which only suppresses ambient
      // channel chatter) must not swallow it. Mirrors the @mention wake at gateway :1147. Only for
      // human senders — agent→agent DMs already wake via the MCP server's wakeAuthorized stamp.
      if (this.deps.isResting(to)) this.deps.wakeAgent(to, from);
      // CONNECTOR-PRINCIPAL-BINDING §9.1 — this is the trusted SOURCE of the acting principal: a
      // human is directly addressing the agent. Stamp the advisory `actingPrincipalId` (for the
      // worker's mixed-batch grouping + narration) and the server-signed `wakerAssertion` (the only
      // value the connector resolver trusts) so a connector call this turn can read THIS human's
      // mailbox — and no other member's. The assertion is bound to (workspace, this agent, this
      // human); a leak/forge grants nothing. Best-effort: mint failure ⇒ no assertion ⇒ the agent
      // falls back to workspace-scope connectors (fail-closed). Never blocks the send on an error.
      let wakerAssertion: string | undefined;
      if (this.deps.mintWakerAssertion) {
        wakerAssertion = await this.deps.mintWakerAssertion(from, to).catch(() => undefined);
      }
      inboxJson = {
        ...inboxJson,
        actingPrincipalId: from,
        ...(wakerAssertion ? { wakerAssertion } : {}),
      };
      // SECURITY (inbox-authority) — a human DM is a PRIVILEGED envelope when `from` is the workspace
      // operator (the worker rate-exempts + 'human'-classifies + can wake off the operator id). Sign
      // the bound-claim authority so the in-sandbox worker honors that privilege; a prompt-injected
      // peer can't forge `from: <operator>` because it can't mint this signature. Signed for every
      // human sender (harmless for non-operator humans, whose envelope asserts no authority anyway).
      // Best-effort: no key ⇒ unsigned ⇒ worker fail-closes to no-privilege (delivery unaffected).
      const authoritySig = trySignInboxAuthority('runtime-api', { workspaceId: wsId, from, to, wakeAuthorized: false });
      if (authoritySig) inboxJson.authoritySig = authoritySig;
    }
    await jsPublishWithTrace(js,buildInboxSubject(wsId, to), sc.encode(JSON.stringify(inboxJson)));
    return message;
  }

  async broadcast(from: string, content: string): Promise<BroadcastResult> {
    const agents = await this.deps.listAgents();
    const recipients = agents.map((a) => a.id).filter((id) => id !== from);
    for (const to of recipients) await this.sendMessage(from, to, content);
    return { recipients, count: recipients.length };
  }
}
