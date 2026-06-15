// 🟡 INFRASTRUCTURE LAYER — Channel ops + lead/expertise routing.
//
// Fourth extractor of the R12 gateway split (WS-CONTAINER PR8d). Owns the
// channel resolution + listing + create/update/delete + lead/expertise/help
// routing surface that used to live on NatsAgentMessagingGateway. Largest
// behavioral carve-out so far (~440 LOC across 18 methods).
//
// Dependencies the extracted methods need flow in two channels:
//  • Direct collaborators (`pool`, `store`, `roster`, `conversations`) — the
//    other R12 extractors plus the workspace-NATS pool. Passed as direct
//    constructor params, used straight.
//  • Gateway callbacks (`wsId`, `aliasOf`, `isHuman`, `listAgents`,
//    `channelSubject`, `notifyBoard`, `attachReconstructedTraces`,
//    `forgetAgent`) — gateway-internal helpers we don't move yet. Same
//    callback pattern PR8c uses for ConversationDeps.

import { v4 as uuidv4 } from 'uuid';
import { sliceGraphemes } from '@nomik/text';
import { appEnv } from '../config/environment';
import {
  dmSubject as buildDmSubject,
  subjAnyWs,
  parseSubject,
  parseChannelMessage,
  canViewMessage,
  createLogger,
} from '@nomik/platform';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'ChannelService' });

/** Best-effort cleanup — see AgentLifecycleService for full rationale. Logged at DEBUG. */
const silentTeardown = (op: string) => (err: unknown) => {
  logger.debug(`${op} failed during teardown (ignored)`, {
    err: err instanceof Error ? err.message : String(err),
  });
};
import type { NatsConnectionProvider } from './NatsConnectionProvider';
import type { ChannelStore } from './ChannelStore';
import type { RosterRepository } from './RosterRepository';
import type { ConversationService } from './ConversationService';
import { currentOperator, requireOperator } from './operatorContext';
import { redactChannelMessageForViewer } from './messageVisibility';
import { AgentSummary } from '../../domain/messaging/AgentMessage';
import {
  Channel,
  ChannelMediaMode,
  ChannelMessage,
  ChannelPolicy,
  ChannelSummary,
  ChatMessage,
  Member,
  DEFAULT_POLICY,
  GLOBAL_CHANNEL_ID,
  SystemMessage,
  coerceMentions,
  dmChannelId,
  isSystemMessage,
  canViewChannel,
  isChannelMember,
} from '../../domain/messaging/Channel';
import { diffChannel } from '../../domain/messaging/diffChannel';
import type {
  CreateGroupInput,
  UpdateChannelInput,
} from '../../domain/messaging/AgentMessagingGateway';

import { MESSAGES_STREAM, CHANNELS_STREAM } from './agentStreams';

// Role taxonomy — mirrors the gateway's (extracted from there in PR8d). One
// config, env-overridable; the gateway re-imports these via the deps it passes
// in for fan-out logic that still lives there (postToChannel + relays).
const ORCHESTRATOR_ROLE_RE = new RegExp(appEnv.squad.orchestratorRoles, 'i');
const ROLE_TIERS = appEnv.squad.roleTiers.split(';').map((p) => new RegExp(p, 'i'));
const roleRank = (r = ''): number => { const i = ROLE_TIERS.findIndex((re) => re.test(r)); return i < 0 ? ROLE_TIERS.length : i; };

// Lexical matching primitives for expertise routing (matchExperts). Tokenize on Unicode word
// boundaries — language-agnostic, NOT an English stopword list — and keep tokens ≥3 chars: 1-2 char
// tokens carry little signal in any language and would prefix-match any field token sharing their
// first letters. Two tokens STEM-MATCH when they are equal, one is the other's prefix (plurals/
// suffixes: invoice↔invoices, deploy↔deployment, account↔accountant), or they share a ≥4-char common
// prefix (drop-e + suffix, which prefix-matching misses: invoice↔invoicing, reconcile↔reconciliation,
// schedule↔scheduling). This is whole-token comparison, so the old substring defect — the word "a"
// matching st·a·ff, "on" matching pers·on, firing a spurious expert hit on EVERY message — is removed
// structurally. No curated stopword list (the band-aid it replaces); works in any language.
const TOKEN_MIN = 3;
const STEM_PREFIX_MIN = 4;
const tokenize = (s: unknown): string[] =>
  String(s ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= TOKEN_MIN);
const commonPrefixLen = (a: string, b: string): number => {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
};
const stemMatch = (a: string, b: string): boolean =>
  a === b || a.startsWith(b) || b.startsWith(a) || commonPrefixLen(a, b) >= STEM_PREFIX_MIN;
const stemOverlap = (word: string, fieldTokens: string[]): boolean =>
  fieldTokens.some((t) => stemMatch(t, word));

export interface ChannelDeps {
  wsId: () => string;
  aliasOf: (id: string) => string;
  isHuman: (id: string) => boolean;
  listAgents: () => Promise<AgentSummary[]>;
  channelSubject: (cid: string) => string;
  notifyBoard: (to: string, content: string) => Promise<void>;
  attachReconstructedTraces: (msgs: ChannelMessage[]) => Promise<ChannelMessage[]>;
  forgetAgent: (agentId: string) => Promise<void>;
  // Channel-mutation system rows (member added/removed/joined/left, title/policy/archive). Rides
  // the same channelSubject(channelId) → AGENT_CHANNELS subject as chat so subscribers and
  // history reads pick it up for free. See diffChannel + CHANNEL-SYSTEM-MESSAGES.md.
  publishSystem: (channelId: string, msg: SystemMessage) => Promise<void>;
}

export class ChannelService {
  // Per-channel last-message preview cache. Sidebar polling (`/channels` every
  // 5-20s) was paying 1× `fetchSubject(channelId, 10)` per channel per poll
  // — 2 NATS RTTs each, even after BE-FIX-6 parallelized the loop. This
  // cache memoizes the preview for 30s, so the sidebar refresh becomes
  // ~1ms instead of N × 5-30ms. Worst-case staleness: 30s lag for an inbound
  // message to surface in another tab's sidebar — acceptable vs the gain.
  // The active channel's transcript itself updates via the live WS, so the
  // operator's CURRENT view is always fresh; only the OTHER channels' preview
  // strings lag.
  //
  // CROSS-WORKSPACE LEAK FIX (§6a.2 of INCIDENT-2026-05-29-CROSS-WORKSPACE-AGENT-LEAK.md):
  // Key is `${wsId}:${channelId}` because the GLOBAL_CHANNEL_ID literal 'global' is the
  // same string for every workspace's #general — a bare channelId key let workspace A's
  // preview ("Admin: budget approved …") show up in workspace B's sidebar for 30s after
  // each #general post. UUID group channels never collided; the wsId prefix keeps them
  // safe trivially.
  private readonly previewCache = new Map<string, { at: string; preview: string; recent: { at: string; from: string }[]; expiresAt: number }>();
  private static readonly PREVIEW_TTL_MS = 30_000;
  private cacheKey(wsId: string, channelId: string): string {
    return `${wsId}:${channelId}`;
  }

  constructor(
    private readonly pool: NatsConnectionProvider,
    private readonly store: ChannelStore,
    private readonly roster: RosterRepository,
    private readonly conversations: ConversationService,
    private readonly deps: ChannelDeps,
  ) {}

  /** Invalidate the cached preview for a channel — call from post/delete paths
   *  in the same process so the operator's own message appears in their own
   *  sidebar without 30s lag. wsId is required to scope the invalidation to
   *  the right workspace (see §6a.2 cross-workspace leak fix). */
  invalidatePreview(wsId: string, channelId: string): void {
    this.previewCache.delete(this.cacheKey(wsId, channelId));
  }

  /** Per-workspace #general. Slack-faithful:
   *   - The Channel record (id/title/policy/createdAt/createdBy) is persisted
   *     in the workspace's CHAT_GROUPS bucket — owns the channel-as-entity
   *     semantics. workspaces-api writes it at workspace-create + maintains
   *     the persisted member list on every membership add/remove.
   *   - Agent members are merged LIVE from `listAgents()` so a newly-spawned
   *     agent shows up in #general's roster on the next listChannels call
   *     without requiring an agents-api → workspaces-api round-trip.
   *   - Legacy workspaces (pre-fix, no persisted record) get a lazy-create:
   *     we synthesize the default record AND persist it so subsequent reads
   *     are cheap and workspaces-api's add/remove can mutate it. */
  async globalChannel(): Promise<Channel> {
    const wsId = this.deps.wsId();
    const agents = await this.deps.listAgents();
    const liveAgentMembers = agents.map((a) => ({ id: a.id, kind: 'agent' as const }));

    const persisted = await this.store.getGroup(wsId, GLOBAL_CHANNEL_ID);
    if (persisted) {
      // Reconcile persisted kinds, then drop agents no longer live and merge in any newly-spawned
      // agents the persisted record hasn't caught up with yet (#general roster tracks the workspace).
      const reconciled = this.reconcileMembers(persisted);
      const liveAgentIds = new Set(liveAgentMembers.map((m) => m.id));
      const humans = reconciled.members.filter((m) => m.kind === 'human').map((m) => m.id);
      const persistedLiveAgents = reconciled.members.filter((m) => m.kind === 'agent' && liveAgentIds.has(m.id)).map((m) => m.id);
      return {
        ...reconciled,
        kind: 'global',
        // #general is lead-first: a fresh, un-@mentioned post resolves to ONE accountable responder
        // (responder:'lead' → the fitting specialist or the oracle), NOT the whole roster. This is the
        // platform COST GUARANTEE — the operator pays one agent's turn per ambient ask, not N. The old
        // responder:'all' "town square" fanned an un-addressed post to every live member, so with 2+
        // agents the operator got N duplicate triages for one ask (prod pile-on, 2026-06-13:
        // "catch up on my inbox" answered by both Nomik AND Lin). Reaching EVERYONE on purpose is the
        // explicit @all/@here path (those expand to concrete mentions → the directed fan-out branch).
        // Pinned here on read so every persisted record heals without a NATS KV migration —
        // globalChannel() is the single read chokepoint (resolveChannel for routing AND listChannels
        // for the UI). See T-fleet-undirected-ambient-single-responder + CR-undirected-ambient-narrows-to-lead.
        policy: { ...reconciled.policy, trigger: 'all', responder: 'lead' },
        members: this.composeMembers(humans, [...persistedLiveAgents, ...liveAgentIds]),
      };
    }

    const operator = currentOperator();
    const synthesized: Channel = {
      id: GLOBAL_CHANNEL_ID,
      kind: 'global',
      title: 'general',
      members: this.composeMembers(
        operator?.principalId ? [operator.principalId] : [],
        liveAgentMembers.map((m) => m.id),
      ),
      policy: { ...DEFAULT_POLICY, trigger: 'all', responder: 'lead' }, // lead-first cost guarantee (see globalChannel persisted path)
      createdAt: new Date().toISOString(),
      createdBy: operator?.principalId ?? 'system',
      workspaceId: wsId,
    };
    try {
      await this.store.upsertGroup(wsId, synthesized);
    } catch (e) {
      logger.warn(`globalChannel lazy-create persist failed for ws=${wsId}`, e);
    }
    return synthesized;
  }

  async liveAgentIds(prefetched?: AgentSummary[]): Promise<Set<string>> {
    // `prefetched` lets postToChannel pass its single canonical listAgents() result through,
    // saving a second cache-hit lookup per send. Other callers (leadAgentId / channelLead / etc.)
    // pass nothing and we lean on the F4 cache. See LATENCY-AUDIT-AND-FIXES.md WIN-6.
    const agents = prefetched ?? await this.deps.listAgents();
    return new Set(agents.filter((a) => a.status !== 'offline').map((a) => a.id));
  }

  // The global lead for lead-first fan-out (#general's accountable responder for an un-addressed ask).
  async leadAgentId(): Promise<string | undefined> {
    const wsId = this.deps.wsId();
    const live = await this.liveAgentIds();
    // 1. The workspace ORACLE owns #general — it IS the chief-of-staff / global lead. Detect it by its
    //    STRUCTURAL identity (role/kind 'oracle' in the AGENT_REGISTRY), NOT by display alias: aliasOf()
    //    falls back to a hash handle when displayName isn't projected (the fresh-display-name registry
    //    gap), so an alias match silently MISSED Nomik and the lead collapsed onto a role='lead'
    //    specialist (observed live: "catch up on my inbox" → Eng Manager, not Nomik). role='oracle'
    //    does NOT match ORCHESTRATOR_ROLE_RE (/orchestrat|lead/), so the oracle must be found here
    //    first. Unique per ws → deterministic. A fitting SPECIALIST still drives a DOMAIN ask because
    //    ambientResponder tries matchExperts BEFORE the lead.
    for (const id of live) {
      if (this.roster.roleOf(wsId, id) === 'oracle' || this.roster.personaOf(wsId, id)?.kind === 'oracle') return id;
    }
    // 2. No live oracle → an operator-designated orchestrator/lead ROLE, DETERMINISTICALLY: the lowest
    //    id among matches, NOT the first in iteration order. listAgents() order isn't stable, so a
    //    first-in-iteration pick made the cost-guarantee responder flip between identical calls
    //    (observed live: Backend Eng one call, Eng Manager the next) — C3 requires the SAME owner
    //    every run. A stable id tiebreak makes the choice invariant to roster ordering.
    const orchestrators = [...live].filter((id) => { const r = this.roster.roleOf(wsId, id); return !!r && ORCHESTRATOR_ROLE_RE.test(r); });
    return orchestrators.sort()[0];
  }

  /** The SINGLE accountable responder for an UN-ADDRESSED ambient post (the no-pile-on cost
   *  guarantee). Precedence: (1) the best-matching SPECIALIST drives a domain ask — composes with
   *  T-oracle-defers-to-specialist-in-room (a fitting specialist owns it, the oracle steps back);
   *  (2) else the LEAD/oracle owns a generic ask; (3) else a deterministic top-role-tier fallback
   *  (stable id tiebreak) so exactly one always resolves. `candidates` is the gateway's vetted set
   *  (channel member ∩ live ∩ not-resting) — the pick is bounded to it. Returns undefined only when
   *  `candidates` is empty. See CR-undirected-ambient-narrows-to-lead. */
  async ambientResponder(channel: Channel, content: string, from: string, candidates: string[]): Promise<string | undefined> {
    if (candidates.length <= 1) return candidates[0];
    const set = new Set(candidates);
    const wsId = this.deps.wsId();
    // 1. A fitting specialist drives a domain ask (matchExperts is already live-scored, highest first).
    const experts = await this.matchExperts(content, from);
    const expert = experts.find((id) => set.has(id));
    if (expert) return expert;
    // 2. Else the lead/oracle owns the generic ambient ask.
    const lead = channel.kind === 'global' ? await this.leadAgentId() : await this.channelLead(channel);
    if (lead && set.has(lead)) return lead;
    // 3. Deterministic fallback — highest role-tier candidate, stable id tiebreak (never a coin-flip).
    return [...candidates].sort((a, b) => {
      const r = roleRank(this.roster.roleOf(wsId, a) ?? '') - roleRank(this.roster.roleOf(wsId, b) ?? '');
      return r !== 0 ? r : a < b ? -1 : a > b ? 1 : 0;
    })[0];
  }

  /** The lead for a SPECIFIC channel: the highest-tier live MEMBER (principal/orchestrator > lead/manager
   *  > senior > junior), falling back to the global orchestrator, then any live member. Lets each squad
   *  self-triage instead of funnelling every channel through the one global orchestrator (P1.2). */
  async channelLead(channel: Channel): Promise<string | undefined> {
    const wsId = this.deps.wsId();
    const live = await this.liveAgentIds();
    const members = channel.members.filter((mm) => mm.kind === 'agent' && live.has(mm.id)).map((mm) => mm.id);
    members.sort((a, b) => roleRank(this.roster.roleOf(wsId, a) ?? '') - roleRank(this.roster.roleOf(wsId, b) ?? ''));
    return members[0] ?? (await this.leadAgentId());
  }

  /** Live peers whose role/identity_text/tags best match a need (token stem-overlap score, highest
   *  first). Identity-collapse Phase 3: scores against the post-collapse persona surface — role (the
   *  operator-facing label), identity_text (the operator's free-text "who you are" blob, the primary
   *  signal post-mig-021), and tags (structured keywords on agents.agents, folded into the persona
   *  JSON by mig 024). Tags are a stronger signal than free-text — weight them 2× so a single tag-hit
   *  beats two identity_text noise-words. Matching is whole-token + stem (see tokenize/stemOverlap):
   *  a generic ask with no real expertise term scores nothing and falls through to the lead, while
   *  "chase the invoices" still hits a tag "invoicing". Replaces the pre-collapse expertise[] +
   *  contactFor signals (both retired in mig 021). */
  async matchExperts(need: string, exclude: string): Promise<string[]> {
    const needTokens = tokenize(need);
    if (!needTokens.length) return [];
    const wsId = this.deps.wsId();
    const live = await this.liveAgentIds();
    const scored: Array<{ id: string; score: number }> = [];
    for (const id of live) {
      if (id === exclude) continue;
      const p = this.roster.personaOf(wsId, id); if (!p) continue;
      const roleTokens = tokenize(p.role);
      const identityTokens = tokenize(p.identity_text);
      // Tags may themselves be multi-word ("financial reporting") — tokenize each so a need term
      // matches the relevant word, not the whole phrase.
      const tagTokens = Array.isArray(p.tags) ? p.tags.flatMap((t: unknown) => tokenize(t)) : [];
      let roleScore = 0, tagScore = 0, identityHits = 0;
      for (const w of needTokens) {
        if (stemOverlap(w, roleTokens)) roleScore += 1;
        // Tags are CURATED keywords (operator-set) — the strong, precise routing signal. 2× weight
        // keeps a single tag hit decisive.
        if (stemOverlap(w, tagTokens)) tagScore += 2;
        if (stemOverlap(w, identityTokens)) identityHits += 1;
      }
      // identity_text is free-form self-description PROSE, not curated routing metadata — so a SINGLE
      // shared token is usually a common-word coincidence, not expertise (live: "what NEEDS a reply"
      // stem-matched "NEEDED" in a manager's bio and routed a generic inbox ask to them instead of the
      // oracle). Require >=2 distinct identity matches before prose counts: a genuine expertise overlap
      // clears that easily, a lone noise word doesn't. Curated tags/role always count immediately.
      const score = roleScore + tagScore + (identityHits >= 2 ? identityHits : 0);
      if (score > 0) scored.push({ id, score });
    }
    // Sort by score desc, then a STABLE id tiebreak so a tie never resolves by listAgents() iteration
    // order (which isn't stable) — keeps ambientResponder's specialist pick deterministic across calls.
    return scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((s) => s.id);
  }

  async routeHelp(req: any, from: string): Promise<unknown> {
    const topic = String(req.topic || req.skill || '').trim();
    const targets = (await this.matchExperts(req.skill || topic, from)).slice(0, 2);
    if (targets.length) {
      for (const id of targets) await this.deps.notifyBoard(id, `🆘 @${this.deps.aliasOf(from)} needs help: "${topic}"${req.channelId ? ` (in #${req.channelId})` : ''}. If it's your expertise and you're free, jump in.`);
      return { notified: targets.map((id) => this.deps.aliasOf(id)) };
    }
    const lead = await this.leadAgentId();
    if (lead) await this.deps.notifyBoard(lead, `🆘 @${this.deps.aliasOf(from)} needs help with "${topic}" — no live specialist matched. Triage, or request_agent to hire one.`);
    return { escalatedToLead: lead ? this.deps.aliasOf(lead) : null, suggestion: 'no live specialist matched — consider request_agent' };
  }

  dmChannel(channelId: string): Channel | null {
    const parts = channelId.slice('dm.'.length).split('.');
    if (parts.length !== 2) return null;
    const [a, b] = parts;
    const lbl = (id: string) => this.deps.aliasOf(id) ?? id.slice(0, 8);
    return {
      id: channelId,
      kind: 'dm',
      title: this.deps.isHuman(a) ? lbl(b) : this.deps.isHuman(b) ? lbl(a) : `${lbl(a)} ↔ ${lbl(b)}`,
      members: [a, b].map((id) => ({ id, kind: this.deps.isHuman(id) ? 'human' : 'agent' })) as Member[],
      policy: { ...DEFAULT_POLICY },
      createdAt: new Date(0).toISOString(),
      createdBy: 'system',
    };
  }

  // CHAT-LEAK fix — single chokepoint for group lookups; fail-closed on any
  // missing piece. Post-Phase-2 the store is per-workspace KV inside the
  // workspace's NATS account (account-boundary-enforced at the broker), so
  // a cross-tenant read is structurally impossible. We additionally verify
  // group.workspaceId === callerWs as defense-in-depth — catches the case
  // where a malformed legacy KV value slipped past migration.
  // Returns null for missing caller context, missing group, or any tenant
  // mismatch (treated as "not found" — same shape as a genuinely missing id,
  // doesn't leak existence).
  private async getGroupRaw(channelId: string): Promise<Channel | null> {
    const callerWs = currentOperator()?.workspaceId;
    if (!callerWs) return null;
    const group = await this.store.getGroup(callerWs, channelId);
    if (!group) return null;
    if (!group.workspaceId || group.workspaceId !== callerWs) return null;
    return this.reconcileMembers(group);
  }

  // Workspace-scoped group lookup for a HUMAN-facing read (history, live-WS upgrade, getChannel,
  // member-mgmt) + the operator post path. Adds the P5 private-channel read fence on top of the
  // tenant check: a `private` channel is "not found" for any principal that is not a current member
  // (hard-revoke + existence-hiding). The viewer is the request operator — set to the human on the
  // HTTP/WS paths (server.ts wraps both in operatorContext with the caller's principalId).
  async getGroupForCaller(channelId: string): Promise<Channel | null> {
    const group = await this.getGroupRaw(channelId);
    if (!group) return null;
    if (!canViewChannel(group, currentOperator()?.principalId)) return null;
    return group;
  }

  async resolveChannel(channelId: string): Promise<Channel | null> {
    if (channelId === GLOBAL_CHANNEL_ID) return this.globalChannel();
    if (channelId.startsWith('dm.')) return this.dmChannel(channelId);
    return await this.getGroupForCaller(channelId);
  }

  // Resolve for the agent-relay WRITE path (handleAgentChannelReply). The relay runs under the
  // SYSTEM_BOARD_SENDER operator (ChannelRelayConsumer), NOT the member agent, so the per-viewer
  // privacy fence in getGroupForCaller would wrongly drop a member agent's reply. This skips that
  // fence (tenant scoping still applies via getGroupRaw); the caller re-checks membership against the
  // explicit `from` sender before posting into a private channel.
  async resolveChannelForRelay(channelId: string): Promise<Channel | null> {
    if (channelId === GLOBAL_CHANNEL_ID) return this.globalChannel();
    if (channelId.startsWith('dm.')) return this.dmChannel(channelId);
    return await this.getGroupRaw(channelId);
  }

  async getChannel(channelId: string): Promise<Channel | null> {
    return this.resolveChannel(channelId);
  }

  async resolveMembers(channelId: string): Promise<Member[]> {
    const channel = await this.resolveChannel(channelId);
    return channel?.members ?? [];
  }

  async listChannels(): Promise<ChannelSummary[]> {
    const wsId = this.deps.wsId();
    const agents = await this.deps.listAgents();
    const summaries: ChannelSummary[] = [];

    // Parallelize the `summarize()` calls — each one walks NATS for the
    // channel's last-message preview (fetchSubject → 2 round-trips), so a
    // workspace with 8 groups was serializing 9 channels × 2 RTTs = 18 RTTs
    // on the critical path of every sidebar render + every 5s sidebar refresh.
    // Promise.all bounds the wait by max RTT (NATS handles parallel requests
    // on the workspace's connection fine), turning O(N) into O(1) wall-clock.
    //
    // CHAT-LEAK fix — listGroups now reads the per-workspace CHAT_META KV
    // bucket inside the workspace's NATS account. Account boundary makes a
    // cross-tenant return structurally impossible; no per-group filter needed.
    // P5 private-channel existence fence — a private channel must NOT surface in a non-member's
    // sidebar (it would leak its title + member count, and offer a dead "open" affordance). Reconcile
    // member kinds once, then drop private channels the viewer isn't a member of. The account boundary
    // already prevents cross-tenant rows; this is the intra-workspace membership filter.
    const viewer = currentOperator()?.principalId;
    const groups = (await this.store.listGroups(wsId))
      .map((g) => this.reconcileMembers(g))
      .filter((g) => canViewChannel(g, viewer));
    const summarized = await Promise.all([
      this.globalChannel().then((c) => this.summarize(c)),
      ...groups.map((g) => this.summarize(g)),
    ]);
    summaries.push(...summarized);

    // One operator↔agent DM per agent (transcript lives in agents.dm).
    const me = requireOperator().principalId;
    const dmIds = new Set<string>();
    for (const a of agents) {
      const id = dmChannelId(a.id, me);
      dmIds.add(id);
      const ch = this.dmChannel(id);
      if (ch) summaries.push({ ...ch, title: a.alias ?? a.id.slice(0, 8), memberCount: 2 });
    }

    // Agent↔agent threads: direct dm subjects where neither party is a human.
    // (Cascade/relay dm subjects involve a `channel.<id>` party → >2 tokens → skipped.)
    const ws = await this.pool.get(this.deps.wsId());
    const jsm = ws.manager();
    const info = await jsm.streams.info(MESSAGES_STREAM, { subjects_filter: subjAnyWs('dm') }).catch(() => null);
    const subjects: Record<string, number> = info?.state.subjects ?? {};
    for (const [subject, count] of Object.entries(subjects)) {
      const parsed = parseSubject(subject);
      if (!parsed || parsed.type !== 'dm') continue;
      const parts = parsed.rest;
      if (parts.length !== 2) continue;
      const [x, y] = parts;
      if (this.deps.isHuman(x) || this.deps.isHuman(y)) continue;
      const id = `dm.${[x, y].sort().join('.')}`;
      if (dmIds.has(id)) continue;
      dmIds.add(id);
      const ch = this.dmChannel(id);
      if (ch) summaries.push({ ...ch, memberCount: 2, lastMessagePreview: `${count} messages` });
    }
    return summaries;
  }

  async summarize(channel: Channel): Promise<ChannelSummary> {
    let lastMessageAt: string | undefined;
    let lastMessagePreview: string | undefined;
    let recentActivity: { at: string; from: string }[] | undefined;
    if (channel.kind !== 'dm') {
      // Cache lookup — 30s TTL absorbs the 5-20s sidebar polling cadence so a
      // workspace with 8 groups serves the preview row from memory for ~6
      // consecutive polls before re-fetching. Cache populated lazily on miss
      // by the existing NATS read below; invalidated explicitly on local
      // post/delete via `invalidatePreview(channelId)`.
      const wsId = this.deps.wsId();
      const key = this.cacheKey(wsId, channel.id);
      const cached = this.previewCache.get(key);
      const now = Date.now();
      if (cached && cached.expiresAt > now) {
        return {
          ...channel,
          memberCount: channel.members.length,
          lastMessageAt: cached.at,
          lastMessagePreview: cached.preview,
          recentActivity: cached.recent,
        };
      }
      // Skip system rows ("Nomik added @CFO" would bury the real conversation in the preview).
      // `getChannelMessages` returns oldest→newest; collect the non-system tail as {at, from} for the
      // sidebar's unread COUNT, and keep the last chat for the preview line.
      const recent = await this.getChannelMessages(channel.id, 10);
      const acts: { at: string; from: string }[] = [];
      let lastChat: { timestamp: string; from: string; content: string; audience?: { mode?: string } } | undefined;
      for (const m of recent) {
        if (isSystemMessage(m)) continue;
        acts.push({ at: m.timestamp, from: m.from });
        lastChat = m;
      }
      recentActivity = acts;
      if (lastChat) {
        lastMessageAt = lastChat.timestamp;
        // next-UX P1 (S10a) — the preview cache is workspace-KEYED (one row served to EVERY member),
        // so a scoped message's body must NEVER become the preview. Substitute a lock placeholder;
        // the cached value is then safe (no PII, identical for all viewers). Verified leaking before:
        // a 60-char body slice landed in every member's sidebar.
        const senderLabel = this.deps.aliasOf(lastChat.from) ?? lastChat.from.slice(0, 8);
        // In a PRIVATE channel every row is stamped scoped, but the preview cache is served ONLY to
        // members (listChannels filters non-members out above), so the body is safe to show — and the
        // channel's own lock conveys privacy. The 🔒 substitution stays for a scoped row in an OPEN
        // channel, where the workspace-shared cache could otherwise leak a body to a non-recipient.
        lastMessagePreview = !channel.private && (lastChat as { audience?: { mode?: string } }).audience?.mode === 'scoped'
          ? `${senderLabel}: 🔒 replied privately`
          : `${senderLabel}: ${sliceGraphemes(lastChat.content, 60)}`;
        this.previewCache.set(key, {
          at: lastMessageAt,
          preview: lastMessagePreview,
          recent: acts,
          expiresAt: now + ChannelService.PREVIEW_TTL_MS,
        });
      }
    }
    return { ...channel, memberCount: channel.members.length, lastMessageAt, lastMessagePreview, recentActivity };
  }

  async getChannelMessages(channelId: string, limit = 200): Promise<ChannelMessage[]> {
    if (channelId.startsWith('dm.')) {
      const parts = channelId.slice('dm.'.length).split('.');
      if (parts.length !== 2) return [];
      const msgs = await this.conversations.getConversation(parts[0], parts[1], limit);
      const mapped = msgs.map((m) => ({
        id: m.id,
        channelId,
        from: m.from,
        fromAlias: this.deps.aliasOf(m.from),
        mentions: [],
        content: m.content,
        timestamp: m.timestamp,
        ...((m as { runId?: string }).runId ? { runId: (m as { runId?: string }).runId } : {}),
        // 🧭 AUTO MODEL ROUTING — carry the per-message model + effort on the DM read path too, so the
        // model badge survives DM scroll-back exactly like the channel path (getChannelHistory). The
        // channel branch below rides ChatMessageSchema.passthrough(); this hand-map must list them.
        ...((m as { model?: string }).model ? { model: String((m as { model?: string }).model) } : {}),
        ...((m as { effort?: string }).effort ? { effort: String((m as { effort?: string }).effort) } : {}),
        // Block Kit widget envelope rides on the DM message body (the
        // mcp-agent-server's deliverToInbox stamps it on AgentMessage when
        // present). Pass through verbatim — workspace-web validates via
        // @nomik/widgets at render time.
        ...((m as { widget?: unknown }).widget !== undefined ? { widget: (m as { widget?: unknown }).widget } : {}),
        // MESSAGE-CORRECTION-SPEC — surface the DM correction back-pointer so the "✎ corrected" /
        // "↳ Correction to" markers render on DM scroll-back, same as the channel path.
        ...((m as { correctsId?: string }).correctsId ? { correctsId: (m as { correctsId?: string }).correctsId } : {}),
      }));
      return this.deps.attachReconstructedTraces(mapped);
    }
    // Same discriminated-parse pattern as getChannelHistory — malformed rows can't slip through
    // to consumers. System rows pass through unchanged (no `from` to re-alias); chat rows get the
    // fresh alias rendered against the current roster.
    const raw = await this.conversations.fetchSubject<unknown>(CHANNELS_STREAM, this.deps.channelSubject(channelId), limit);
    const mapped: ChannelMessage[] = [];
    for (const r of raw) {
      const parsed = parseChannelMessage(r);
      if (!parsed.success) {
        logger.warn('getChannelMessages: dropping malformed row', { channelId, issues: parsed.error.issues });
        continue;
      }
      const m = parsed.data;
      if (m.kind === 'system') {
        mapped.push(m as ChannelMessage);
      } else {
        mapped.push({ ...(m as ChatMessage), fromAlias: this.deps.aliasOf(m.from) });
      }
    }
    return this.deps.attachReconstructedTraces(mapped);
  }

  // A page of a channel/DM transcript (newest page, or older via `beforeSeq`) for infinite scroll-up.
  async getChannelHistory(channelId: string, limit = 50, beforeSeq?: number): Promise<{ messages: ChannelMessage[]; nextCursor: number | null }> {
    let stream: string;
    let subject: string;
    let isPrivate = false;
    if (channelId.startsWith('dm.')) {
      const parts = channelId.slice('dm.'.length).split('.');
      if (parts.length !== 2) return { messages: [], nextCursor: null };
      stream = MESSAGES_STREAM;
      // dm subject built from the workspace's id + the two parties, matching
      // gateway's `dmSubject(a, b) = buildDmSubject(wsId(), a, b)`.
      subject = buildDmSubject(this.deps.wsId(), parts[0], parts[1]);
    } else {
      // R2-HIGH-2 — refuse reads on group channels that don't belong to the
      // caller's workspace. Account scoping already prevents the leak; this
      // throw is UX hardening so the controller emits a 4xx instead of a
      // confusing 200/empty. getGroupForCaller ALSO applies the P5 private fence,
      // so a non-member of a private channel gets the same "not found" 404.
      if (channelId !== GLOBAL_CHANNEL_ID) {
        const group = await this.getGroupForCaller(channelId);
        if (!group) throw new Error('Channel not found');
        isPrivate = group.private === true;
      }
      stream = CHANNELS_STREAM;
      subject = this.deps.channelSubject(channelId);
    }
    // Parse every raw row through the discriminated union (chat | system). Replaces the prior
    // `fetchSubjectPage<any>` + assumed-chat mapper that crashed on system rows by reading `from`/
    // `content`/`mentions` (undefined for system) — the read boundary now branches on `kind` so
    // each variant is constructed correctly. Malformed rows that don't match either arm are dropped
    // with a warning rather than poisoning the page.
    const { items, nextCursor } = await this.conversations.fetchSubjectPage<unknown>(stream, subject, limit, beforeSeq);
    const mapped: ChannelMessage[] = [];
    for (const { seq, value: raw } of items) {
      const parsed = parseChannelMessage(raw);
      if (!parsed.success) {
        logger.warn('getChannelHistory: dropping malformed channel row', { channelId, seq, issues: parsed.error.issues });
        continue;
      }
      const m = parsed.data;
      if (m.kind === 'system') {
        // System row envelope — no `from`/`content`/`mentions`. Pass through unchanged + attach seq.
        mapped.push({
          kind: 'system',
          id: m.id,
          channelId,
          timestamp: m.timestamp,
          event: m.event,
          actorId: m.actorId,
          ...(m.targetIds && m.targetIds.length > 0 ? { targetIds: [...m.targetIds] } : {}),
          ...(m.detail
            ? {
                detail: {
                  ...(m.detail.title !== undefined ? { title: m.detail.title } : {}),
                  // `policy` is `z.unknown()` on the wire schema; cast back to ChannelPolicy at the
                  // domain boundary. Producer is `diffChannel`, which always emits a valid policy.
                  ...(m.detail.policy !== undefined ? { policy: m.detail.policy as ChannelPolicy } : {}),
                  ...(m.detail.archived !== undefined ? { archived: m.detail.archived } : {}),
                },
              }
            : {}),
          seq,
        });
        continue;
      }
      // Chat row — existing enrichment path. `aliasOf(m.from)` is now safe because `m.from` is
      // typed `string` (the chat arm of the discriminated union).
      mapped.push({
        kind: 'chat',
        id: m.id,
        channelId,
        from: m.from,
        fromAlias: this.deps.aliasOf(m.from),
        // MENTIONS-PROTOCOL D-MEN-10 — coerce historical string[] mentions to AgentRef[] on read.
        mentions: coerceMentions(m.mentions, this.deps.aliasOf, this.deps.isHuman),
        content: m.content,
        timestamp: m.timestamp,
        // The JetStream sequence is the authoritative feed order (see ChannelMessage.seq).
        seq,
        ...(m.runId ? { runId: m.runId } : {}),
        ...(m.trace !== undefined ? { trace: m.trace as ChatMessage['trace'] } : {}),
        ...(m.threadRootId ? { threadRootId: m.threadRootId } : {}),
        ...(m.broadcast ? { broadcast: true } : {}),
        // Block Kit widget envelope — see ChannelMessage in domain/messaging/Channel.ts.
        // Pass through verbatim; renderer-side validates via @nomik/widgets schemas.
        ...(m.widget !== undefined ? { widget: m.widget } : {}),
        // WS5 D-VOICE-32 — preserve the spoken-turn marker on durable scroll-back so the 🎙️ glyph
        // survives reload (the live emit already carries it; this reconstruction must too).
        ...(m.via === 'voice' ? { via: 'voice' as const } : {}),
        // MESSAGE-CORRECTION-SPEC — preserve the correction back-pointer on scroll-back so the UI
        // links the correction to its original after reload (live emit carries it; read must too).
        ...(m.correctsId ? { correctsId: m.correctsId } : {}),
        // next-UX P1 (S2) — carry the scoped audience through so a RECIPIENT's FE renders the
        // lockbar; the redaction below collapses it for NON-recipients.
        ...(m.audience ? { audience: m.audience } : {}),
        // 🧭 AUTO MODEL ROUTING — preserve the per-message model + effort on scroll-back so the
        // chat-history model badge survives reload (live emit carries it; this reconstruction must too).
        ...(m.model ? { model: String(m.model) } : {}),
        ...(m.effort ? { effort: String(m.effort) } : {}),
      });
    }
    // next-UX P1 (S2) — filter-on-read: the viewer is the request's operator principal. A scoped
    // row a non-recipient can't see collapses to the placeholder (single shared redactor); a
    // recipient's row passes through with its audience. (S3 live-WS + S4 thread apply the same.)
    const viewer = currentOperator()?.principalId;
    // P5 — in a PRIVATE channel a non-visible row is OMITTED, not placeholdered: a collapsed "🔒"
    // stub would leak pre-join metadata (author + count + timing) of confidential history. The
    // channel fence above already proved current membership; this drops pre-join rows so a newly
    // added member sees post-join history only. Membership system rows still pass through. An OPEN
    // channel keeps the collapse-to-placeholder behavior for an individually-scoped row.
    const visible = isPrivate
      ? mapped.filter((row) => isSystemMessage(row) || canViewMessage(viewer, row))
      : mapped.map((row) => redactChannelMessageForViewer(row, viewer));
    const messages = await this.deps.attachReconstructedTraces(visible);
    // Attach Slack-style reply summaries to root messages (this is the channel-page read path the UI
    // uses; works for channels AND DMs — thread replies live on agents.channel.<id>.t.> either way).
    // Only here — getChannelMessages (internal/read_channel) stays summary-free for speed.
    const withSummaries = await this.conversations.attachThreadSummaries(channelId, messages);
    return { messages: withSummaries, nextCursor };
  }

  async createGroup(input: CreateGroupInput, createdBy: string): Promise<Channel> {
    const operator = requireOperator();
    // R2-HIGH-2 — every new group is workspace-tagged. Refusing the call
    // without a workspace prevents accidentally creating an untagged
    // "legacy" group visible across tenants.
    if (!operator.workspaceId) throw new Error('createGroup requires an active workspace context');
    // P5 — a private channel's ACL must be founded by a PERSON (an agent-created private channel would
    // seed itself off the workspace's humans and could exclude the owner). The explicit member list
    // becomes the read/write ACL; agents are never auto-merged in (createGroup never auto-merges, and
    // a private channel additionally defaults to mentionPolicy:'reject' so a mention can't pull one in).
    if (input.private && !this.deps.isHuman(createdBy)) {
      throw new Error('A private channel must be created by a person');
    }
    const agents = await this.deps.listAgents();
    const id = `grp.${uuidv4()}`;
    // CHANNEL-MEMBERSHIP — a focused channel an AGENT opens for a project MUST include the
    // workspace's HUMAN members, or the operator who asked never sees it. channelctl runs
    // operatorContext as the AGENT (principalId = from = the agent id; "Background loop — no
    // human operator"), so `operator.principalId` here is the agent — composing on it alone
    // yields a channel with ZERO humans. That is the live bug: "Nomik spun up #unpaid-invoice-
    // dunning to keep #general clean, but I'm not in it and never see the plan / connect cards."
    // Human-created channels seed on the creator (a human); agent-created channels inherit the
    // workspace's humans from #general (the people who'd otherwise see the work in the town square).
    const humanSeed = this.deps.isHuman(createdBy) ? [operator.principalId] : await this.workspaceHumanIds();
    const members = this.composeMembers(humanSeed, this.resolveMemberCandidates([createdBy, ...input.memberIds], agents));
    // An AGENT-created working channel (e.g. Nomik spins up #email-digest) should field plain,
    // un-@mentioned posts via its lead — otherwise the human is effectively in a 1-on-1 with the
    // agent yet has to @mention every line (the default trigger:'mention' pings nobody). Route
    // fresh posts to the lead (responder:'lead' = the channel's lead, here the creating agent) so
    // it triages without a thundering herd. Operator-created groups keep the mention-gated default
    // (the CreateGroupDialog lets the human pick a policy explicitly). @mentions override either way.
    // An explicit input.policy still wins over this default.
    // A private channel is a walled room (legal/compliance precedent): default mentionPolicy:'reject'
    // so an @mention can't pull a non-member in (membership changes go through explicit add only).
    const basePolicy: ChannelPolicy = input.private
      ? { ...DEFAULT_POLICY, mentionPolicy: 'reject' }
      : this.deps.isHuman(createdBy)
        ? DEFAULT_POLICY
        : { ...DEFAULT_POLICY, trigger: 'all', responder: 'lead' };
    const channel: Channel = {
      id,
      kind: 'group',
      title: input.title.trim() || 'group',
      members,
      policy: { ...basePolicy, ...(input.policy ?? {}) },
      createdAt: new Date().toISOString(),
      createdBy,
      workspaceId: operator.workspaceId,
      ...(input.private ? { private: true } : {}),
      // WS5 (D-VOICE-34) — voice/video room: derive the canonical media fields here (the channel id
      // is minted above, so `livekitRoomName` = ch-<id>; the responding agent = the first agent member).
      ...(input.media
        ? {
            media: {
              enabled: input.media.enabled ?? true,
              mode: input.media.mode,
              status: 'idle' as const,
              livekitRoomName: `ch-${id}`,
              origin: 'channel_live' as const,
              ...((): { defaultAgentId?: string } => {
                const agent = members.find((m) => m.kind === 'agent');
                return agent ? { defaultAgentId: agent.id } : {};
              })(),
            },
          }
        : {}),
    };
    await this.store.upsertGroup(operator.workspaceId, channel);
    // diffChannel(null, channel, …) → single channel_created row carrying the founding member list.
    for (const ev of diffChannel(null, channel, createdBy)) {
      await this.publishSystemSafe(channel.id, ev);
    }
    // CHANNEL-INVITE NOTIFICATION (operator-reported "I never get invited to this channel",
    // 2026-06-11): an AGENT-created channel silently seeds the workspace's humans (workspaceHumanIds())
    // — they never asked to be added and the chat says nothing, so the channel just appears unread in
    // their sidebar (or, if the agent's pointer link is wrong, is missed entirely). Fire ONE
    // channel.member_added event so the WS8 notifications spine surfaces a bell + "X added you to #Y"
    // toast with an Open-this-channel jump. A HUMAN-created channel is the creator's own act → silent.
    if (!this.deps.isHuman(createdBy) && members.some((m) => m.kind === 'human')) {
      await this.publishChannelInvite(channel, createdBy);
    }
    return channel;
  }

  /** CHANNEL-INVITE NOTIFICATION — see createGroup. Publishes a `channel.member_added.<ws>` event
   *  (the @nomik/platform/events EventEnvelopeSchema shape; class='mention' so the operator toast +
   *  bell + Open click-through fire — useOperatorNotifications routes every mention-class entry that
   *  way). Best-effort on the workspace's own NATS account — the same account workspaces-api's
   *  NotificationsNatsSubscriber fans in on. Mirrors AgentLifecycleService.publishAgentOnlineNotification;
   *  a notification miss never fails channel creation. */
  private async publishChannelInvite(channel: Channel, createdBy: string): Promise<void> {
    const wsId = channel.workspaceId;
    if (!wsId) return;
    try {
      const ws = await this.pool.get(wsId);
      const envelope = {
        type: 'channel.member_added',
        class: 'mention' as const,
        workspaceId: wsId,
        actor: { type: 'agent' as const, id: createdBy },
        needs_judgment: true,
        priority: 'normal' as const,
        emittedAt: new Date().toISOString(),
        payload: {
          // eventId → the subscriber's dedupe key: one invite per channel per user, retry-safe.
          eventId: `channel-add:${channel.id}`,
          channelId: channel.id,
          channelTitle: channel.title,
          addedByDisplayName: this.deps.aliasOf(createdBy),
          // TARGETED fan-out — the title says "added YOU", so notify only the human
          // members actually in the channel (their `id` is the workspace user id), not
          // every workspace member. Today createGroup seeds all humans so this matches
          // full fan-out; it stays correct the moment any caller adds a subset.
          notifyUserIds: channel.members.filter((m) => m.kind === 'human').map((m) => m.id),
        },
      };
      ws.connection().publish(`channel.member_added.${wsId}`, ws.sc.encode(JSON.stringify(envelope)));
    } catch (e) {
      logger.warn(`channel-invite notification publish failed (channel=${channel.id})`, e);
    }
  }

  /**
   * WS5 (D-VOICE-26/32/34) — materialize the `grp.` channel that backs a PHONE call. Unlike
   * createGroup there is no operator: the members are the SIP caller (`voice:<e164>`, a synthetic
   * human — classified by the isHuman `voice:` rule) and the responding agent. Idempotent: a
   * re-entrant webhook (participant_joined can fire twice) finds the existing channel and returns it,
   * so a call is one sidebar entry, not many. Workspace comes from the operatorContext the S2S route
   * established. See {@link CreateMediaRoomChannelInput}.
   */
  async createOrGetMediaRoomChannel(input: {
    channelId: string;
    title: string;
    humanMemberId: string;
    agentId: string;
    media: { mode: ChannelMediaMode; origin: 'phone_inbound' | 'phone_outbound' };
  }): Promise<Channel> {
    const wsId = this.deps.wsId();
    if (!wsId) throw new Error('createOrGetMediaRoomChannel requires an active workspace context');
    const existing = await this.store.getGroup(wsId, input.channelId);
    if (existing) return this.reconcileMembers(existing);
    const channel: Channel = {
      id: input.channelId,
      kind: 'group',
      title: input.title,
      members: this.composeMembers([input.humanMemberId], [input.agentId]),
      // trigger:'all'/responder:'all' — the single agent answers every spoken turn (the relay also
      // @mentions it for deterministic 1-on-1 delivery, so the policy is the typed-chat fallback).
      policy: { ...DEFAULT_POLICY, trigger: 'all', responder: 'all' },
      createdAt: new Date().toISOString(),
      createdBy: input.humanMemberId,
      workspaceId: wsId,
      media: {
        enabled: true,
        mode: input.media.mode,
        status: 'active',
        livekitRoomName: `ch-${input.channelId}`,
        origin: input.media.origin,
        defaultAgentId: input.agentId,
        openedAt: new Date().toISOString(),
      },
    };
    await this.store.upsertGroup(wsId, channel);
    for (const ev of diffChannel(null, channel, input.humanMemberId)) {
      await this.publishSystemSafe(channel.id, ev);
    }
    return channel;
  }

  /** Single source of truth for member-list construction. Classifies every id by `isHuman`
   *  rather than trusting any caller-supplied or persisted `kind`, so a channel persisted with
   *  an agent mis-stamped as human (older write-path bug) self-heals on the next read or write.
   *  De-duplicates by id; first occurrence wins. Anything not a known human is treated as an agent. */
  private composeMembers(humanCandidates: string[], agentCandidates: string[]): Member[] {
    const seen = new Set<string>();
    const out: Member[] = [];
    for (const id of [...humanCandidates, ...agentCandidates]) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, kind: this.deps.isHuman(id) ? 'human' : 'agent' });
    }
    return out;
  }

  /** Resolve picker-supplied member candidates to canonical agent ids. The member/agent picker can
   *  emit a reserved token / alias (e.g. 'oracle') instead of the agent's runtime id; persisting that
   *  alias as a member id 404s the per-agent activity socket (no PG row) and storms the client with
   *  reconnects. Map a known alias → its agent id; pass real ids + humans through unchanged; leave an
   *  unknown id as-is (composeMembers + isHuman still classify it). */
  /** The workspace's HUMAN member ids — read from the persisted #general record (workspaces-api
   *  writes + maintains it). Used to seed agent-created project channels with the humans who'd
   *  otherwise see the work in the town square, so the operator is a member of every channel an
   *  agent opens on their behalf. Falls back to the current operator iff it is itself a human
   *  (the channelctl path makes it the agent, so that fallback yields [] — acceptable for the
   *  rare pre-#general cold-start). */
  private async workspaceHumanIds(): Promise<string[]> {
    const wsId = this.deps.wsId();
    const persisted = await this.store.getGroup(wsId, GLOBAL_CHANNEL_ID);
    if (persisted) {
      return this.reconcileMembers(persisted).members.filter((m) => m.kind === 'human').map((m) => m.id);
    }
    const op = currentOperator();
    return op?.principalId && this.deps.isHuman(op.principalId) ? [op.principalId] : [];
  }

  private resolveMemberCandidates(candidates: string[], agents: AgentSummary[]): string[] {
    const byId = new Set(agents.map((a) => a.id));
    const byAlias = new Map<string, string>();
    for (const a of agents) if (a.alias) byAlias.set(a.alias.toLowerCase(), a.id);
    return candidates.map((c) =>
      !c || byId.has(c) || this.deps.isHuman(c) ? c : byAlias.get(c.toLowerCase()) ?? c,
    );
  }

  /** Re-stamp each member's `kind` from the `isHuman` classifier when there's POSITIVE evidence
   *  the persisted kind drifted. Trusts the persisted kind on cache miss (isHuman → false) because
   *  the writer (`composeMembers`) classified via the same `isHuman` at write time, so a negative
   *  classifier today means "we don't know yet" (cold cache, no recordHuman call has landed),
   *  NOT "this id is definitely an agent". Without this trust direction, the cold-cache window
   *  silently re-classifies persisted humans as agents (`reconcileMembers(persisted) → agent`
   *  flips owner stamps in #general when read before any human has authenticated this process).
   *
   *  Applied at every read chokepoint (`getGroupForCaller`, `listChannels`, `globalChannel`) so
   *  downstream readers that filter by `m.kind === 'agent'` (inbox fan-out, prompt roster,
   *  channel-lead pick) see corrected state when the classifier has positive evidence (the
   *  agent→human self-heal direction still fires unchanged).
   *
   *  Returns the same channel reference when nothing drifts (cheap, GC-friendly). */
  private reconcileMembers(channel: Channel): Channel {
    let drift = false;
    const reconciled: Member[] = new Array(channel.members.length);
    for (let i = 0; i < channel.members.length; i++) {
      const m = channel.members[i];
      const trueKind: Member['kind'] = this.deps.isHuman(m.id) ? 'human' : m.kind;
      if (trueKind !== m.kind) drift = true;
      reconciled[i] = trueKind === m.kind ? m : { id: m.id, kind: trueKind };
    }
    return drift ? { ...channel, members: reconciled } : channel;
  }

  async updateChannel(channelId: string, patch: UpdateChannelInput): Promise<Channel> {
    const wsId = this.deps.wsId();
    // getGroupForCaller applies the P5 private fence: only a current MEMBER resolves a private
    // channel, so private-channel membership management is member-gated (a non-member gets the same
    // "not found" as any other caller) — no separate role check needed.
    const group = await this.getGroupForCaller(channelId);
    if (!group) throw new Error('Only group channels can be edited');
    const members =
      patch.memberIds === undefined
        ? group.members
        : group.private
          // Private channel: `memberIds` is the FULL explicit ACL (humans + agents) — this is how an
          // owner REMOVES a member (the hard-revoke path). The creator is always retained so the
          // channel can't be orphaned. (Open channels keep humans sticky and only swap agents.)
          ? this.composeMembers(
              [group.createdBy].filter((id) => this.deps.isHuman(id)),
              this.resolveMemberCandidates(patch.memberIds, await this.deps.listAgents()),
            )
          : this.composeMembers(
              group.members.filter((m) => this.deps.isHuman(m.id)).map((m) => m.id),
              this.resolveMemberCandidates(patch.memberIds, await this.deps.listAgents()),
            );
    const updated: Channel = {
      ...group,
      title: patch.title?.trim() || group.title,
      members,
      policy: { ...group.policy, ...(patch.policy ?? {}) },
      quiet: patch.quiet ?? group.quiet,
    };
    await this.store.upsertGroup(wsId, updated);

    // Diff before/after and emit a system row per change. Operator-context principalId is the
    // actor (set by the HTTP auth middleware OR by the channelctl handler's operatorContext.run).
    // Background paths without an operator fall back to 'system'.
    const actorId = currentOperator()?.principalId || 'system';
    for (const ev of diffChannel(group, updated, actorId)) {
      await this.publishSystemSafe(channelId, ev);
    }
    return updated;
  }

  /**
   * MENTIONS-PROTOCOL D-MEN-4 (`auto-add` policy) — append agent ids to a group's member list.
   * Idempotent: ids already present are no-ops. Skips non-group channels (DMs/global). Calls
   * through `updateChannel` so the same diff/system-row pipeline announces the membership change.
   */
  async addAgentsToChannel(channelId: string, agentIds: ReadonlyArray<string>): Promise<void> {
    if (!agentIds.length) return;
    const group = await this.getGroupForCaller(channelId);
    if (!group) return; // not a group channel — nothing to add to
    if (group.private) return; // P5 — a private channel never auto-adds agents (walled room; explicit add only)
    const current = new Set(group.members.filter((m) => m.kind === 'agent').map((m) => m.id));
    const next = new Set(current);
    for (const id of agentIds) next.add(id);
    if (next.size === current.size) return; // every id already a member
    await this.updateChannel(channelId, { memberIds: [...next] });
  }

  async deleteChannel(channelId: string): Promise<void> {
    if (channelId === GLOBAL_CHANNEL_ID) throw new Error('The #general channel cannot be deleted');

    // Group: remove the definition. CHAT-LEAK fix — only the owning workspace
    // may delete; a cross-tenant call sees null from getGroupForCaller and
    // falls through (the dm branch below or a final no-op return for unknown).
    const wsId = this.deps.wsId();
    const group = await this.getGroupForCaller(channelId);
    if (group) {
      // diffChannel(channel, null, …) → single archived row. Emitted BEFORE deleteGroup so the row
      // stays in the stream for forensic readability even after the channel is gone from the index.
      const actorId = currentOperator()?.principalId || 'system';
      for (const ev of diffChannel(group, null, actorId)) {
        await this.publishSystemSafe(channelId, ev);
      }
      await this.store.deleteGroup(wsId, channelId);
      return;
    }

    if (channelId.startsWith('dm.')) {
      const parts = channelId.slice('dm.'.length).split('.');
      // human↔agent DM → forget the agent entirely.
      if (parts.length === 2 && (this.deps.isHuman(parts[0]) || this.deps.isHuman(parts[1]))) {
        const agentId = this.deps.isHuman(parts[0]) ? parts[1] : parts[0];
        await this.deps.forgetAgent(agentId);
        return;
      }
      // agent↔agent thread → purge its history within the caller's workspace (agents stay).
      const wsConn = await this.pool.get(wsId);
      const dmFilter = buildDmSubject(wsId, parts[0], parts[1]);
      await wsConn.manager().streams.purge(MESSAGES_STREAM, { filter: dmFilter }).catch(silentTeardown('streams.purge MESSAGES dm'));
      return;
    }

    throw new Error('This channel cannot be deleted');
  }

  // Best-effort publish wrapper for system rows. A NATS hiccup must NOT roll back the mutation
  // itself (the channel KV write already committed) — the row is a UX/audit nicety, not the
  // system of record. Warn and continue.
  private async publishSystemSafe(channelId: string, msg: SystemMessage): Promise<void> {
    try {
      await this.deps.publishSystem(channelId, msg);
    } catch (e) {
      logger.warn(`channel system-row publish failed (channel=${channelId}, event=${msg.event})`, e);
    }
  }
}
