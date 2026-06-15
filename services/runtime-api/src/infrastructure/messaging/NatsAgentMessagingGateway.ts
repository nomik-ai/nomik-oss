// 🟡 INFRASTRUCTURE LAYER - NATS JetStream implementation of AgentMessagingGateway.
//
// The bridge is the "chat server": agents only understand a 1:1 inbox and reply to
// msg.from, so channels (global/dm/group), @mention targeting and reply-relay are all
// emulated here on top of the verified primitives. No agent-container changes.
//
// Subjects — workspace-scoped (PR4 P2): every subject lives under `t.<wsId>.agents.<type>`.
//   t.<ws>.agents.dm.<sortedA.B>   (AGENT_MESSAGES)  1:1 conversation log
//   t.<ws>.agents.inbox.<to>       (AGENT_INBOX)     per-agent inbox the worker consumes
//   t.<ws>.agents.channel.<id>     (AGENT_CHANNELS)  channel transcript (this bridge owns it)
//   t.<ws>.agents.activity.<id>    (AGENT_ACTIVITY)  durable "watch it think" feed
// Presence is no longer a NATS subject — agents write to the AGENT_REGISTRY
// KV bucket (WS-CONTAINER R10, nats-migrations/003). The bootstrap below
// opens a watcher on `<wsId>.>` keys to populate heartbeatAt/personaOf/etc.
// Channel replies route via a synthetic sender `channel.<id>`; agents reply to it and the
// bridge's relay consumer (filter `t.*.agents.inbox.channel.>`) appends them to the transcript.

import { EventEmitter } from 'events';
import { sliceGraphemes } from '@nomik/text';
import { appEnv, liveEnv } from '../config/environment';
import { v4 as uuidv4 } from 'uuid';
import * as Sentry from '@sentry/node';
import { StringCodec, headers as natsHeaders, StorageType, DiscardPolicy, type StreamConfig } from 'nats';
import {
  Database,
  dmSubject as buildDmSubject,
  channelSubject as buildChannelSubject,
  threadSubject as buildThreadSubject,
  activitySubject as buildActivitySubject,
  subj,
  parseSubject,
  kvKey,
  createLogger,
  jsPublishWithTrace,
  currentTraceHeaders,
  getKillswitch,
  withSuperuserClient,
  type Approval,
  clampAudience,
  trySignInboxAuthority,
} from '@nomik/platform';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'NatsAgentMessagingGateway' });

import type { AgentTokenMinterPort } from './AgentTokenMinterPort';
export type { AgentTokenMinterPort } from './AgentTokenMinterPort';
import { NatsConnectionProvider, WorkspaceNats } from './NatsConnectionProvider';
import { makeActivityChannelFilter } from './activityChannelFilter';
import { KvBucketFactory } from './KvBucketFactory';
import { RosterRepository } from './RosterRepository';
import { WakerAssertionMinter } from '../auth/WakerAssertionMinter';
import { ConversationService } from './ConversationService';
import { ChannelService } from './ChannelService';
import { MessagingControl } from './MessagingControl';
import { CascadeBudget } from './CascadeBudget';
import { AgentDashboardService } from './AgentDashboardService';
import type { HireFlowPort } from '../../application/hire/HireFlowCoordinator';
import { OperatorDraftsService } from './OperatorDraftsService';
import { ActivityTraceService } from './ActivityTraceService';
import { MentionsService } from './MentionsService';
import { AnnounceSubscriber } from './AnnounceSubscriber';
import { JwtCtlSubscriber } from './JwtCtlSubscriber';
import { ChannelCtlSubscriber } from './ChannelCtlSubscriber';
import { ActivityTapSubscriber } from './ActivityTapSubscriber';
import { AgentLifecycleService } from './AgentLifecycleService';
import { DeliveryService } from './DeliveryService';
import { BoardService } from './BoardService';
import { createGatewayOrchestration } from './gatewayOrchestrationFactory';
import type { GatewayOrchestrationPort } from './GatewayOrchestrationPort';
import { ChannelRelayConsumer } from './ChannelRelayConsumer';
import { InboxIngestConsumer, type InboxIngestEnvelope } from './InboxIngestConsumer';
import { DlqDrainConsumer } from './DlqDrainConsumer';
import { ChannelStore, CHAT_GROUPS_BUCKET, CHAT_ALIASES_BUCKET } from './ChannelStore';
import { currentOperator, requireOperator, operatorContext } from './operatorContext';
import { LiveTurnTracker } from './ActivityTrace';
import { SandboxSessionRepository } from '../../domain/repositories/SandboxSessionRepository';
import { SandboxRepository } from '../../domain/repositories/SandboxRepository';
import { ContainerService } from '../../domain/services/ContainerService';
import type { LatestImageProvider } from './AgentDashboardService';
import { PtyService } from '../pty/PtyService';
import { AGENT_WORKSPACE_RESOLVER } from '../../config/AgentWorkspaceResolver';
import {
  AgentMessagingGateway,
  ActivityListener,
  ChannelMessageListener,
  CreateGroupInput,
  CreateMediaRoomChannelInput,
  PostToChannelOptions,
  UpdateChannelInput,
} from '../../domain/messaging/AgentMessagingGateway';
import { AgentMessage, AgentRef, AgentSummary, AgentLiveStatus, BroadcastResult, ConversationRef } from '../../domain/messaging/AgentMessage';
import { AgentEvent, ActivityQuery, RUNTIME_IMAGE_EVENT } from '../../domain/messaging/AgentEvent';
import {
  Channel,
  ChannelMessage,
  ChannelMentionPolicy,
  ChatMessage,
  ChannelSummary,
  ThreadDigest,
  Member,
  GLOBAL_CHANNEL_ID,
  SystemMessage,
  SystemDetail,
  coerceMentions,
  isChannelMember,
  privateChannelAudience,
} from '../../domain/messaging/Channel';
import {
  Task,
  TASKS_BUCKET,
  FLOOR_BUCKET,
  FLOOR_TTL_MS,
  SYSTEM_BOARD_SENDER,
} from '../../domain/messaging/Board';
import { Workflow, WORKFLOWS_BUCKET } from '../../domain/messaging/Workflow';
import { Draft, DRAFTS_BUCKET, DRAFT_TTL_MS } from '../../domain/messaging/Draft';
import { AgentProfile, AgentMetrics, SessionSummary, ContextModel, LedgerEntry } from '../../domain/messaging/AgentProfile';

import { MESSAGES_STREAM, CHANNELS_STREAM } from './agentStreams';
// ACTIVITY_STREAM + ACTIVITY_SCAN_CAP moved to ActivityTraceService alongside the
// fetchActivityRaw / getAgentTurns / attachReconstructedTraces readers (PR8h).

// An offline agent not seen within this window is a stale registration (dead container) and is dropped.
const ROSTER_OFFLINE_TTL_MS = appEnv.gateway.rosterOfflineTtlMs;
// MENTIONS-PROTOCOL — parser/resolver/reserved-token expansion lives in ./mentions.ts; the legacy
// MENTION_RE constant + private resolveMentions() were removed (D-MEN-11: reserved tokens expand
// server-side; D-MEN-1: typed AgentRef[] is the canonical form).

/**
 * MENTIONS-PROTOCOL D-MEN-4 (`reject` policy) — thrown when an agent or human @mentions a
 * non-member in a channel whose policy forbids it. The HTTP controller maps this to the
 * `[mention_non_member]` error code so the worker / UI see a stable, machine-readable cause.
 */
export class MentionRejectedError extends Error {
  readonly code = 'mention_non_member' as const;
  constructor(public readonly ids: ReadonlyArray<string>) {
    super(`Channel rejects @mention of non-members: ${ids.join(', ')}`);
    this.name = 'MentionRejectedError';
  }
}

// Role taxonomy — ONE config, env-overridable (P7). Defaults preserve today's behavior.
// ORCHESTRATOR_ROLE_RE / ROLE_TIERS / roleRank moved to ChannelService alongside the
// channel-resolution methods that consumed them (WS-CONTAINER R12 PR8d).

/**
 * Resolve the inbox-delivery recipients for a channel post — the no-pile-on COST-GUARANTEE
 * chokepoint. Pure + dependency-injected so the routing decision is unit-testable without standing
 * up NATS / Docker (see test/channel-recipients-test.ts). The four cases:
 *   1. directed @mention(s)                          → exactly the addressed live agents (a resting
 *                                                       addressee is woken — a direct address is intent).
 *      `@all`/`@here`/`@everyone` expand to concrete mentions upstream, so a deliberate broadcast
 *      lands HERE as N named recipients — it does not depend on responder:'all'.
 *   2. un-addressed · trigger:'all' · responder:'all' → every live, non-resting member (an EXPLICIT
 *                                                       "war room" the operator opted into).
 *   3. un-addressed · trigger:'all' · responder:'lead'|unset → ONE accountable responder via
 *                                                       ambientResponder (fitting specialist → oracle/lead
 *                                                       → deterministic fallback), over candidates that
 *                                                       INCLUDE resting members (the lead stays reachable
 *                                                       when idle) but EXCLUDE the sender (no self-reply).
 *                                                       A resting pick is woken + the wake is authorized.
 *                                                       The operator pays ONE turn per ambient ask, not N
 *                                                       — the fix for the 2026-06-13 prod pile-on (both
 *                                                       Nomik AND Lin answered "catch up on my inbox"),
 *                                                       now also reaching a standby lead (the
 *                                                       agents-v2-build review stall).
 *   4. otherwise (trigger:'mention'/'cascade', no mentions) → nobody.
 * Returns { recipients, wakeAuthorized }; the caller applies maxFanout + fireDeliver.
 * See CR-undirected-ambient-narrows-to-lead + CR-ambient-lead-wakes-resting.
 */
export async function resolveChannelRecipients(opts: {
  channel: Channel;
  mentionedAgentIds: string[];
  memberAgentIds: Set<string>;
  live: Set<string>;
  content: string;
  from: string;
  wsId: string;
  isResting: (wsId: string, agentId: string) => boolean;
  wake: (agentId: string, from: string) => void;
  ambientResponder: (channel: Channel, content: string, from: string, candidates: string[]) => Promise<string | undefined>;
}): Promise<{ recipients: string[]; wakeAuthorized: boolean }> {
  const { channel, mentionedAgentIds, memberAgentIds, live, content, from, wsId, isResting, wake, ambientResponder } = opts;
  if (mentionedAgentIds.length > 0) {
    // D-NLD-1 (AGENT-NATS-PROTOCOL §14): a directed @mention wakes a resting agent regardless of
    // sender role. A direct address is intent to engage — wake → read → respond.
    const recipients = mentionedAgentIds.filter((id) => live.has(id)).map((id) => {
      if (isResting(wsId, id)) wake(id, from);
      return id;
    });
    return { recipients, wakeAuthorized: true };
  }
  if (channel.policy.trigger === 'all') {
    if (channel.policy.responder === 'all') {
      // EXPLICIT war-room broadcast — every live, NON-resting member. Standby agents opt out of the
      // un-addressed FAN-OUT (S3): waking the whole resting roster for ambient chatter is the cost
      // blow-up we won't do. They're awake-only ⇒ no durable wake needed. (See globalChannel doctrine.)
      return { recipients: [...memberAgentIds].filter((id) => live.has(id) && !isResting(wsId, id)), wakeAuthorized: false };
    }
    // responder:'lead'|unset — exactly ONE accountable responder for the un-addressed post. Candidates
    // INCLUDE resting members (the accountable lead must stay reachable when idle — a teammate's review
    // or blocker in a work channel has to land on SOMEONE, not die because the lead slipped to standby
    // after its last turn; that was the agents-v2-build stall) but NEVER the sender (no self-response).
    // Wake the pick if it's resting AND authorize the durable wake — exactly like a directed @mention.
    // Still exactly ONE turn ⇒ the no-pile-on cost guarantee holds; this is single-responder, not fan-out.
    const candidates = [...memberAgentIds].filter((id) => id !== from && live.has(id));
    const one = await ambientResponder(channel, content, from, candidates); // cost guarantee — exactly one
    if (!one) return { recipients: [], wakeAuthorized: false };
    if (isResting(wsId, one)) wake(one, from);
    return { recipients: [one], wakeAuthorized: true };
  }
  return { recipients: [], wakeAuthorized: false }; // trigger:'mention'/'cascade' with zero mentions → nobody
}

export class NatsAgentMessagingGateway implements AgentMessagingGateway {
  // WS-CONTAINER R12 second extractor (PR8b): the six in-RAM roster Maps
  // (heartbeatAt / activityAt / standbyAt / roleOf / personaOf / forgotten)
  // plus the AGENT_REGISTRY KV watcher that populates them moved to
  // RosterRepository. Call sites access via `this.roster.<map>`.
  private readonly roster: RosterRepository;
  private readonly emitter = new EventEmitter();
  // R18 — selective per-channel dispatch. The prior broadcast-then-filter pattern
  // (every emit visited every subscriber's handler, which then compared channelId)
  // was O(N) handler invocations per message with N subscribers across M channels.
  // Map<channelId, Set<listener>> dispatches only to matching subscribers; empty
  // sets are pruned on unsubscribe to bound memory. The `emitter` is still used
  // for the global `event` stream (single trace consumer).
  // §6a.3 cross-workspace leak fix: key is `${wsId}:${channelId}`. With a bare
  // channelId key, the GLOBAL_CHANNEL_ID literal 'global' is the same string for
  // every workspace's #general — workspace A and workspace B's WebSocket
  // subscribers piled into the same Set, and any channel message published in A
  // fanned out to B's open WebSockets too (live cross-tenant PII channel).
  // The wsId prefix scopes the dispatcher at the type-key level. UUID group
  // channel ids never collided; they're trivially safe now.
  private readonly channelListeners = new Map<string, Set<ChannelMessageListener>>();
  private channelListenerKey(wsId: string, channelId: string): string {
    return `${wsId}:${channelId}`;
  }
  // R19 — shared NATS subscribers for activity feeds. Without this, every browser
  // session opened a separate core-NATS subscription to the same subject; live
  // audit showed 47 ephemeral subs (down from 1597, but still N per active session).
  // Refcounted Set per key: first listener creates the NATS sub; subsequent
  // listeners attach to the same sub; last listener closes it.
  // Key shape:
  //   activity:<workspaceId>:<agentId>            → per-agent activity tap
  //   channelActivity:<workspaceId>               → workspace-wide channel-scoped tap (each consumer applies its own channelId filter)
  private readonly sharedActivitySubs = new Map<string, {
    sub?: { unsubscribe(): void };
    listeners: Set<ActivityListener>;
    teardown?: () => void;
  }>();
  private readonly tracker = new LiveTurnTracker(); // per-agent in-progress turn, for embed-on-relay
  private started = false;
  // Per-workspace cascade budget (MESSAGING-DELIVERY-AUDIT §F2) — bounds agent→agent fan-out per
  // workspace (no cross-tenant counter, no background timer). The factory re-reads the env so a live
  // AGENT_CASCADE_BUDGET retune still applies. Algebra unit-tested in CascadeBudget-test.ts.
  private readonly cascade = new CascadeBudget(liveEnv.cascadeBudget);
  // Single-source StringCodec — every per-workspace pool entry hands out the same instance, but we
  // also keep a process-level one so call-sites don't need an `await this.pool.get(wsId)` just to
  // encode/decode bytes (codec is workspace-agnostic).
  private readonly sc = StringCodec();
  // Shared work-board KV (the blackboard). Post-PR4 P3 phase 2b every workspace has its OWN account,
  // so the bucket handle is workspace-scoped — fetched on demand via this.kv.tasks(wsId) / etc.
  // The in-container MCP server is the WRITER; this gateway READS for the per-turn situation header
  // and WATCHES (registered per workspace via the pool's onFirstOpen bootstrap) to drive the live
  // #board + approval UI. Typed loosely on purpose — nats KV typings vary by version; the value
  // contract is Board.ts.
  // Multi-tenant identity model: there is NO singleton operator. The current request's principal is
  // read from `operatorContext` (AsyncLocalStorage) by request-path methods. Background loops can't
  // use ALS — they classify a principal as human via `this.isHuman(id)`, backed by `humanPrincipals`,
  // a cache populated by `recordHuman()` (called from the auth middleware on every authenticated
  // request) and by `seedHumansFromDb()` (boot-time scan of identity.principals). Both store the
  // CANONICAL principal_id — the same id that flows through `operatorContext.principalId`, message
  // `from` fields, and persisted channel members. Display names live in `humanNames` so background
  // paths can render labels without a request context.
  private readonly humanPrincipals = new Set<string>();
  private readonly humanNames = new Map<string, string>();

  // D-SOP-3 / D-SOP-4 — the single self-orchestration sweep timer (stall escalation + approval
  // timeout) and its fire-once dedup ledgers. Process-lifetime; `.unref()`'d so it never holds the
  // event loop open, and cleared in stop() (wired into the server's graceful-shutdown onDrain) so a
  // process restart / test churn leaks no timer. Keyed by board task id / approval id.

  // WS-CONTAINER R12 first extractor (PR8a): the five per-workspace KV view
  // helpers (tasks/approvals/floor/workflows/drafts) moved to KvBucketFactory.
  // Behavior unchanged — call sites now do `this.kv.tasks(wsId)` instead of
  // `this.kv.tasks(wsId)`. Adding a new bucket is a one-line edit in one file.
  private readonly kv: KvBucketFactory;

  // WS-CONTAINER R12 third extractor (PR8c): DM listConversations /
  // getConversation, threads getThread / listThreads / attachThreadSummaries,
  // sendMessage / broadcast, plus the two `fetchSubject*` JetStream readers
  // moved to ConversationService. Call sites access via `this.conversations.X`;
  // remaining channel methods still in this gateway reach the subject-tail
  // readers through the same handle. Zero behavior change.
  private readonly conversations: ConversationService;

  // WS-CONTAINER R12 fourth extractor (PR8d): channel resolution + listing
  // + create/update/delete + lead/expertise/help routing + summarize moved
  // to ChannelService. Call sites access via `this.channels.X`. Gateway
  // still owns the channel-WRITE path (postToChannel + fan-out helpers) +
  // its relay consumers — those touch too many cross-cutting concerns to
  // move in the same commit.
  private readonly channels: ChannelService;

  // WS-CONTAINER R12 fifth extractor (PR8e): the core-NATS control plane
  // (publishControl + cancel/cancelAll/control/wakeViaControl) moved to
  // MessagingControl. Call sites access via `this.control.X` — public
  // cancel/cancelAll/control stay on the gateway interface as 1-line
  // delegators; internal wake/standby-clear paths call `this.control.X`
  // directly.
  private readonly controlPlane: MessagingControl;

  // WS-CONTAINER PR8f (post-R12 follow-up): agent-dashboard read paths
  // (profile / sessions / context / metrics / ledger / clearSession +
  // private helpers) moved to AgentDashboardService. Pure file-system +
  // container-stats reads — never belonged in a messaging gateway.
  private readonly dashboard: AgentDashboardService;

  // WS-CONTAINER PR8g (post-R12 follow-up): operator compose-box drafts
  // (listDrafts / putDraft / deleteDraft + base64url id encoding) moved
  // to OperatorDraftsService. Pure per-workspace KV CRUD — no NATS
  // messaging involved.
  private readonly drafts: OperatorDraftsService;

  // WS-CONTAINER PR8h (post-R12 follow-up): AGENT_ACTIVITY read paths
  // (getAgentActivity / getEvents / fetchActivityRaw / getAgentTurns /
  // attachReconstructedTraces) moved to ActivityTraceService. The
  // ChannelDeps callback for attachReconstructedTraces now routes
  // through `this.activity.attachReconstructedTraces`.
  private readonly activity: ActivityTraceService;
  private readonly mentions: MentionsService;
  private readonly announceSubscriber: AnnounceSubscriber;
  private readonly jwtCtlSubscriber: JwtCtlSubscriber;
  private readonly channelCtlSubscriber: ChannelCtlSubscriber;
  private readonly activityTapSubscriber: ActivityTapSubscriber;
  private readonly lifecycle: AgentLifecycleService;
  private readonly delivery: DeliveryService;
  private readonly board: BoardService;
  // Seam E — orchestration is edition-selected (Cloud: SopSweeperService; OSS: null).
  private readonly orchestration: GatewayOrchestrationPort | null;
  private readonly channelRelayConsumer: ChannelRelayConsumer;
  private readonly inboxIngestConsumer: InboxIngestConsumer;
  private readonly dlqDrainConsumer: DlqDrainConsumer;
  // CONNECTOR-PRINCIPAL-BINDING §7.3 — per-DM X-Waker-Assertion minter (runtime-api S2S signer).
  private readonly wakerMinter: WakerAssertionMinter;

  constructor(
    private readonly pool: NatsConnectionProvider,
    private readonly sessionRepository: SandboxSessionRepository,
    private readonly store: ChannelStore,
    private readonly containerService: ContainerService,
    private readonly ptyService: PtyService,
    private readonly db: Database,
    // G-MSG-T3 — ctor-injected (no DI cycle to break, just construction-order
    // ergonomics; the DIContainer constructs the hire chain + JWT
    // minter BEFORE the gateway). The previous version used setHireFlow +
    // setAgentTokenMinter setters; those are gone.
    private readonly hireFlow: HireFlowPort,
    private readonly agentTokenMinter: AgentTokenMinterPort,
    // AGENT-RUNTIME-IMAGE-VERSIONING.md §6.3 — passed through to the dashboard
    // so getAgentProfile can populate runtime.image from the persisted sandbox row.
    private readonly sandboxRepository?: SandboxRepository,
    // AGENT-RUNTIME-IMAGE-VERSIONING.md §8 — drift surface. Wired in P4; passing
    // it here lets getAgentProfile populate runtime.latestImage + runtime.isLatest.
    private readonly latestImageProvider?: LatestImageProvider,
  ) {
    this.emitter.setMaxListeners(0);
    this.kv = new KvBucketFactory(pool);
    this.roster = new RosterRepository(pool, this.db);
    // CONNECTOR-PRINCIPAL-BINDING §7.3 — holds the runtime-api S2S key; mints the per-DM
    // X-Waker-Assertion threaded into the inbox envelope by ConversationService.sendMessage. The
    // logger surfaces the fail-closed reasons (no agent principal / no S2S key) an operator needs
    // when "fetch my email" silently falls back to workspace scope.
    this.wakerMinter = new WakerAssertionMinter(this.db, logger);
    this.conversations = new ConversationService(pool, {
      wsId: () => this.wsId(),
      aliasOf: (id) => this.aliasOf(id),
      dmSubject: (a, b) => this.dmSubject(a, b),
      channelSubject: (cid) => this.channelSubject(cid),
      threadSubject: (cid, rootId) => this.threadSubject(cid, rootId),
      isHuman: (id) => this.isHuman(id),
      dmChannel: (cid) => this.channels.dmChannel(cid),
      buildSituationHeader: (channel, to, content, opts) => this.delivery.buildSituationHeader(channel, to, content, opts),
      getRootMessage: (channelId, rootId) => this.getRootMessage(channelId, rootId),
      getGroupForCaller: (cid) => this.channels.getGroupForCaller(cid),
      listAgents: () => this.listAgents(),
      // D-SOP-6 / SO-REV-3 — let the DM send path wake a resting recipient (human-sender only).
      isResting: (agentId) => this.roster.isResting(this.wsId(), agentId),
      // D-SOP-6 / SO-REV-3 — let the DM send path wake a resting recipient (human-sender only).
      // wakeViaControl resolves the workspace internally (resolver → request-ALS fallback) and never
      // throws, so a wake can't 500 the send even when the recipient isn't in the resolver cache.
      wakeAgent: (agentId, by) => this.controlPlane.wakeViaControl(agentId, by),
      // CONNECTOR-PRINCIPAL-BINDING §7.3 — bind the assertion to the CURRENT workspace + target agent.
      // `actingPrincipalId` is the human DM sender's principal id (the message `from`).
      mintWakerAssertion: (actingPrincipalId, agentId) => this.wakerMinter.mint(actingPrincipalId, agentId, this.wsId()),
    });
    this.channels = new ChannelService(pool, store, this.roster, this.conversations, {
      wsId: () => this.wsId(),
      aliasOf: (id) => this.aliasOf(id),
      isHuman: (id) => this.isHuman(id),
      listAgents: () => this.listAgents(),
      channelSubject: (cid) => this.channelSubject(cid),
      notifyBoard: (to, content) => this.delivery.notifyBoard(to, content),
      attachReconstructedTraces: (msgs) => this.activity.attachReconstructedTraces(msgs),
      forgetAgent: (agentId) => this.lifecycle.forgetAgent(agentId),
      publishSystem: (cid, msg) => this.publishSystem(cid, msg),
    });
    this.controlPlane = new MessagingControl(pool, this.roster, {
      wsIdFor: (agentId) => this.wsIdFor(agentId),
      wsId: () => this.wsId(),
    });
    this.dashboard = new AgentDashboardService(pool, this.roster, containerService, {
      wsIdFor: (agentId) => this.wsIdFor(agentId),
      aliasOf: (id) => this.aliasOf(id),
      isHuman: (id) => this.isHuman(id),
      listAgents: () => this.listAgents(),
    }, this.sandboxRepository, this.latestImageProvider);
    this.drafts = new OperatorDraftsService(this.kv, {
      wsId: () => this.wsId(),
    });
    this.activity = new ActivityTraceService(pool, {
      wsId: () => this.wsId(),
      wsIdFor: (agentId) => this.wsIdFor(agentId),
      isHuman: (id) => this.isHuman(id),
    });
    this.mentions = new MentionsService({
      listAgents: () => this.listAgents(),
      aliasOf: (id) => this.aliasOfId(id),
    });
    this.announceSubscriber = new AnnounceSubscriber(this.emitter);
    this.jwtCtlSubscriber = new JwtCtlSubscriber(() => this.agentTokenMinter);
    this.activityTapSubscriber = new ActivityTapSubscriber(
      this.emitter,
      this.roster,
      this.tracker,
      (id, we) => { void this.assertImageIdentityMatch(id, we); },
    );
    this.lifecycle = new AgentLifecycleService(
      pool,
      sessionRepository,
      ptyService,
      containerService,
      store,
      this.roster,
      (agentId) => this.wsIdFor(agentId),
    );
    this.delivery = new DeliveryService(
      pool,
      {
        wsId: () => this.wsId(),
        aliasOf: (id) => this.aliasOf(id),
        isHuman: (id) => this.isHuman(id),
        listAgents: () => this.listAgents(),
      },
      // BoardService is constructed below — capture `this` so .readTasks resolves at call time.
      {
        readTasks: (wsId) => this.board.readTasks(wsId),
        // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-5 — the SAME minter the DM path
        // uses (this.wakerMinter, built above), bound to the CURRENT workspace + target agent.
        // actingPrincipalId is the human channel sender's principal id (opts.senderId, gated
        // by isHuman inside DeliveryService). Closes the dominant channel @mention path so a
        // human's "@agent summarize my email" in a channel can use the human's PERSONAL Gmail.
        mintWakerAssertion: (actingPrincipalId, agentId) => this.wakerMinter.mint(actingPrincipalId, agentId, this.wsId()),
      },
    );
    this.board = new BoardService(
      this.kv,
      this.emitter,
      { wsId: () => this.wsId(), aliasOf: (id) => this.aliasOf(id) },
      {
        // Phase γ — `envelopeOverlay` arg threaded so BoardService.resolveApproval
        // can publish the typed approval_resolved inbox envelope (D-AP-12).
        notifyBoard: (to, content, channelId, envelopeOverlay) => this.delivery.notifyBoard(to, content, channelId, envelopeOverlay),
        postToChannel: (channelId, from, content) => this.postToChannel(channelId, from, content),
        // hireFlow is ctor-required (G-MSG-T3) — lazy provider here just defers
        // the `this.hireFlow` read until BoardService.resolveApproval runs, since
        // BoardService is constructed earlier in this method body.
        hireFlow: () => this.hireFlow,
        // Phase γ — per-workspace JetStream publish for the approval
        // transition event + legacy alias. Best-effort; a publish failure is
        // logged + swallowed (the KV row is the durable truth).
        publishApprovalEvent: async (subject, payload) => {
          try {
            const wsConn = await pool.get(this.wsId());
            const js = wsConn.jetstream();
            await jsPublishWithTrace(js, subject, wsConn.sc.encode(JSON.stringify(payload)));
          } catch (e) {
            // Silent — caller already has the row committed.
            void e;
          }
        },
        // next-UX P3 — same per-workspace publish for the board.task.updated bus (AGENT_BOARD), so a
        // host-side task write (operator drag-to-move / seed) reaches the BoardTaskProjector → the
        // workspace.board_task read-model. Best-effort; the KV write is the durable truth.
        publishBoardEvent: async (subject, payload) => {
          try {
            const wsConn = await pool.get(this.wsId());
            const js = wsConn.jetstream();
            await jsPublishWithTrace(js, subject, wsConn.sc.encode(JSON.stringify(payload)));
          } catch (e) {
            // Silent — caller already has the KV row committed.
            void e;
          }
        },
      },
    );
    this.orchestration = createGatewayOrchestration({
      pool,
      kv: this.kv,
      board: this.board,
      delivery: this.delivery,
      channels: this.channels,
      aliasOf: (id) => this.aliasOf(id),
      postToChannel: (channelId, from, content) => this.postToChannel(channelId, from, content),
    });
    this.channelCtlSubscriber = new ChannelCtlSubscriber(
      this.channels,
      this.board,
      this.controlPlane,
      this.store,
      this.roster,
      this.emitter,
      (id) => this.isHuman(id),
    );
    this.channelRelayConsumer = new ChannelRelayConsumer(
      (channelId, from, content, opts) => this.handleAgentChannelReply(channelId, from, content, opts),
    );
    this.inboxIngestConsumer = new InboxIngestConsumer(
      (id) => this.isHuman(id),
      (env) => this.handleInboxIngestDm(env),
    );
    this.dlqDrainConsumer = new DlqDrainConsumer(
      (channelId, detail) => this.surfaceChannelDeliveryFailure(channelId, detail),
    );
  }

  /** Prime the humans cache so background NATS consumers / KV watchers can classify
   *  senders/recipients from the moment the runtime starts — closes the cold-start hole where a
   *  message arriving before a human authenticated would be skipped (→ peer shown as a raw id).
   *
   *  Keys by `auth.users.id`, NOT `identity.principals.id`. For humans the runtime's canonical id IS
   *  the user id: `@nomik/platform` sets `req.user.id = claims.userId` (auth/index.ts), `server.ts`
   *  runs `operatorContext.principalId = req.user.id`, and that is what `recordHuman` records and
   *  what lands in message `from` fields + persisted channel members. A prior version keyed by
   *  `principals.id` here — a mismatch with `recordHuman`/`from` that left the seed entries unused
   *  and let `reconcileMembers` re-classify a not-yet-authenticated human peer as an agent.
   *
   *  Name defaults to the email local-part (alex@example.com → "gabriel") when no display name is set,
   *  so a peer is never rendered as a UUID.
   *
   *  Reads via the SUPERUSER pool: `identity.principals` is RLS'd to "self + co-members" keyed on an
   *  `app.current_principal` GUC, so a no-context boot query as the app role returns 0 rows. This is
   *  a legitimate cross-tenant prime of display names (same pattern as OrphanSessionSweeper). Without
   *  it, a peer's name relapses to a raw id on history reads after every restart until they
   *  re-authenticate. Degrades quietly to recordHuman-only when SUPERUSER_DATABASE_URL is unset. */
  private async seedHumansFromDb(): Promise<void> {
    try {
      const rows = await withSuperuserClient(async (c) => {
        const r = await c.query<{ user_id: string; name: string | null }>(
          `SELECT p.user_id AS user_id,
                  COALESCE(NULLIF(btrim(p.display_name), ''), NULLIF(btrim(u.display_name), ''), split_part(u.email, '@', 1)) AS name
           FROM identity.principals p
           JOIN auth.users u ON u.id = p.user_id
           WHERE p.type = 'human' AND p.user_id IS NOT NULL`,
        );
        return r.rows;
      });
      if (rows === null) {
        logger.warn('humans cache seed skipped — SUPERUSER_DATABASE_URL unset; names fill incrementally from auth middleware');
        return;
      }
      for (const r of rows) {
        const name = r.name?.trim() || r.user_id.slice(0, 8);
        this.humanPrincipals.add(r.user_id);
        this.humanNames.set(r.user_id, name);
      }
      logger.info(`👤 humans cache seeded from identity.principals (${rows.length})`);
    } catch (err) {
      logger.warn('humans cache seed failed (will fill incrementally from auth middleware):', err);
    }
  }

  /** Register a known human principal — called by the auth middleware on every authenticated
   *  request so background loops can classify senders/recipients without a request context.
   *
   *  The `principalId` argument is the canonical identity.principals.id (NOT auth.users.id).
   *  Same id as `operatorContext.principalId`, message `from` fields, and persisted channel
   *  members — keeping the cache homogeneous with `seedHumansFromDb()`. */
  recordHuman(principalId: string, displayName: string): void {
    const id = (principalId || '').trim();
    const name = (displayName || '').trim();
    if (!id || !name) return;
    this.humanPrincipals.add(id);
    this.humanNames.set(id, name);
  }

  /** Cheap synchronous classifier used by background paths (NATS consumers, KV watchers). */
  isHuman(id: string | undefined): boolean {
    if (!id) return false;
    // WS5 — a phone caller is a synthetic `voice:<e164>` principal, never seeded into the
    // humanPrincipals cache (it's not an identity.principals row), so classify it structurally.
    // Without this it would flip to 'agent' on the next read after a runtime-api restart.
    if (id.startsWith('voice:')) return true;
    return this.humanPrincipals.has(id);
  }

  /** Display label for a principal id — operator name when known, an operator-set alias, the
   *  agent's persona display name, else a short id-prefix. Safe to call from any context (no ALS
   *  dependency). The persona name comes from the durable AGENT_REGISTRY roster (hydrated on
   *  workspace bootstrap), so an agent shows its real name (e.g. "Nomik") without requiring an
   *  explicit operator rename — and survives a runtime-api restart. See AGENT-TURN-AND-ORDERING.md §1 D4. */
  private aliasOfId(id: string): string {
    // WS5 — phone caller `voice:<e164>`: render the bare number. Durable across a restart (the
    // humanNames cache, set by recordHuman during the call, is lost on reboot — this isn't).
    if (id.startsWith('voice:')) return id.slice('voice:'.length);
    const human = this.humanNames.get(id);
    if (human) return human;
    const alias = this.store.getAlias(id);            // operator-set rename wins when present
    if (alias && alias.trim()) return alias;
    const persona = this.roster.displayNameOf(this.wsId(), id);    // else the durable persona name
    if (persona) return persona;
    return id.slice(0, 8);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    await this.seedHumansFromDb();

    // Streams + KV buckets + per-workspace subscribers/watchers live INSIDE the bootstrap. The pool
    // calls this once per workspace, on that workspace's account-scoped NATS connection — so each
    // tenant's traffic stays inside its own account boundary. No global subscribes, no "$G" fan-in.
    this.pool.onFirstOpen(async (ws) => {
      await this.bootstrapWorkspace(ws);
    });

    this.orchestration?.start();

    logger.info('📡 Agent messaging gateway: per-workspace bootstrap installed (pool-driven)');
  }

  /** Stop background timers + drain JetStream consumer iterators. Idempotent;
   *  wired into the server's graceful-shutdown onDrain. Phase 3 (2026-05-30):
   *  also awaits the channel-relay and inbox-ingest consumers' in-flight
   *  handlers so a SIGTERM mid-message can't ack-then-die or die-before-ack
   *  (F7). The NATS connection drain that follows is then safe to call. */
  async stop(): Promise<void> {
    this.orchestration?.stop();
    await Promise.allSettled([
      this.channelRelayConsumer.stop(),
      this.inboxIngestConsumer.stop(),
      this.dlqDrainConsumer.stop(),
    ]);
  }


  /** Idempotently add ONE JetStream stream. Swallows ONLY err_code 10058 (stream-name-in-use),
   *  the JetStream "already exists" signal — that's the idempotency guarantee callers want.
   *  Every other error class is re-thrown so the caller can decide retry vs fail.
   *
   *  INCIDENT-2026-05-29 — this replaces the five `.catch(() => {})` calls that used to live in
   *  bootstrapWorkspace. They silently ate every error including transient JetStream-not-ready
   *  races, leaving workspaces with partial AGENT_* streams and sandboxes restart-looping with
   *  "stream not found". */
  private async idempotentStreamAdd(
    jsm: ReturnType<WorkspaceNats['manager']>,
    wsId: string,
    def: Partial<StreamConfig>,
  ): Promise<{ name: string; status: 'added' | 'already-exists' | 'failed'; err?: string }> {
    const name = def.name ?? '<unnamed>';
    try {
      await jsm.streams.add(def);
      return { name, status: 'added' };
    } catch (e) {
      const err = e as { api_error?: { err_code?: number }; message?: string };
      if (err?.api_error?.err_code === 10058 /* stream-name-in-use: exists with DIFFERENT config */) {
        // `streams.add` only throws 10058 when the live config drifts from `def` (an identical
        // config is a no-op success above). Reconcile the drift onto the existing stream — this is
        // how a redeploy that LOWERS max_bytes actually shrinks already-provisioned streams and
        // reclaims the JetStream reservation pool, instead of leaving them at their old (oversized)
        // quota forever. Lowering max_bytes is accepted by JetStream whenever current bytes fit the
        // new cap (all our streams are far under). Best-effort: an incompatible-field update is
        // logged and the stream left as-is rather than failing provisioning.
        try {
          await jsm.streams.update(name, def as Partial<StreamConfig>);
          logger.info(`bootstrap[ws=${wsId}]: reconciled stream ${name} config (e.g. max_bytes) to current spec`);
        } catch (ue) {
          logger.warn(`bootstrap[ws=${wsId}]: stream ${name} reconcile (update) failed; keeping existing config`, ue);
        }
        return { name, status: 'already-exists' };
      }
      return { name, status: 'failed', err: err?.message ?? String(e) };
    }
  }

  /** Provision the per-workspace agent JetStream streams with retry-with-backoff (3 × 5s).
   *  Each pass calls idempotentStreamAdd on every requested stream; retries only the failed
   *  set (already-added streams are skipped via err_code 10058). Permanent failures (e.g. NATS
   *  account quota saturated — err_code 10052 insufficient-resources) re-fail every attempt and
   *  end up in the final exhaustion log.
   *
   *  INCIDENT-2026-05-29 — partial provisioning here was the root cause of fleet-wide sandbox
   *  restart loops. The single Sentry-level error message on retry exhaustion is the load-bearing
   *  detection surface; without it, future regressions in this path can again go silent. */
  private async provisionAgentStreamsWithRetry(
    jsm: ReturnType<WorkspaceNats['manager']>,
    wsId: string,
    streams: Partial<StreamConfig>[],
  ): Promise<void> {
    const MAX_ATTEMPTS = 3;
    const BACKOFF_MS = 5_000;
    let pending = streams.slice();
    let lastFailures: Array<{ name: string; status: 'failed'; err?: string }> = [];

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const results = await Promise.all(pending.map((s) => this.idempotentStreamAdd(jsm, wsId, s)));
      lastFailures = results.filter((r) => r.status === 'failed') as typeof lastFailures;
      const added = results.filter((r) => r.status === 'added').map((r) => r.name);
      const existing = results.filter((r) => r.status === 'already-exists').map((r) => r.name);

      if (added.length || existing.length) {
        logger.info(
          `bootstrap[ws=${wsId}]: agent-stream provision attempt ${attempt}/${MAX_ATTEMPTS} — ` +
          `added=[${added.join(',')}] existing=[${existing.join(',')}] failed=[${lastFailures.map((f) => f.name).join(',')}]`,
        );
      }

      if (lastFailures.length === 0) return; // all provisioned (or already existed)

      // Retry only the failed names on the next attempt.
      pending = pending.filter((s) => lastFailures.some((f) => f.name === s.name));
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((res) => setTimeout(res, BACKOFF_MS * attempt));
      }
    }

    // Exhausted retries — this is the loud signal. Sentry should pick this up via the logger
    // sink configured in observability/sentry.ts. The workspace is now in a partially-provisioned
    // state; running the heal script (services/runtime-api/scripts/heal-missing-agent-streams.mjs)
    // can repair it once the underlying cause (quota, broker-unreachable, account-perms) is fixed.
    logger.error(
      `bootstrap[ws=${wsId}]: agent-stream provision EXHAUSTED after ${MAX_ATTEMPTS} attempts — ` +
      `permanent failures: ${JSON.stringify(lastFailures)}. ` +
      `Run scripts/heal-missing-agent-streams.mjs after fixing the underlying cause.`,
    );
    throw new Error(
      `provisionAgentStreams[ws=${wsId}] failed after ${MAX_ATTEMPTS} attempts: ` +
      lastFailures.map((f) => `${f.name}=${f.err}`).join('; '),
    );
  }

  /** Per-workspace bootstrap: declare streams/buckets idempotently on this workspace's account,
   *  wire the heartbeat/activity/announce/channelctl listeners, start the channel-relay + inbox-ingest
   *  JS consumers, and register the KV watchers. Runs ONCE per workspace per process lifetime. */
  private async bootstrapWorkspace(ws: WorkspaceNats): Promise<void> {
    const wsId = ws.workspaceId;
    const nc = ws.connection();
    const jsm = ws.manager();
    const js = ws.jetstream();
    const sc = ws.sc;

    // Each workspace's account has its own JS namespace; declare streams idempotently. Subjects
    // keep the `t.<wsId>.agents.*` prefix for now — redundant inside the account, but the existing
    // helpers all emit that shape and parseSubject still parses out the wsId on the consumer side.
    // Drop the prefix in a follow-up cleanup commit.
    //
    // INCIDENT-2026-05-29 — five sequential .catch(() => {}) calls used to live here. Each silently
    // swallowed any error including transient JetStream-not-ready races during fresh-account init.
    // Workspaces whose stream-adds threw mid-sequence ended up with partial AGENT_* sets and their
    // sandboxes restart-looped forever with "stream not found". Replaced with idempotentStreamAdd
    // (swallow only err_code 10058 stream-name-in-use) + retry-with-backoff at this method's level.
    // The heal script (services/runtime-api/scripts/heal-missing-agent-streams.mjs) repairs any
    // pre-fix damage. See docs/incidents/INCIDENT-2026-05-29-SANDBOX-RESTART-LOOP-MISSING-NATS-STREAMS.md.
    //
    // AGENT_MESSAGES / AGENT_INBOX / AGENT_CHANNELS are the durable SYSTEM OF RECORD for agent
    // conversations — there is no PG `messages` table. They MUST NOT carry a `discard:'old'` cap
    // (audit Finding F3 was wrong on these — applying a cap would silently drop chat history once
    // the stream filled). Defense against runaway-agent disk fill belongs at the PUBLISH side
    // (rate limits per agent/workspace) or via monitoring + alert at quota %, NOT via eviction
    // of the operator's durable chat.
    //
    // AGENT_COST (WS3 §215) — the in-sandbox worker JetStream-publishes `cost.recorded.<wsId>` and
    // the workspaces-api cost consumer reads it via a durable JS consumer. WITHOUT this stream the
    // worker's `js.publish` never receives a PubAck → every cost publish TIMES OUT and the event
    // is silently dropped. Note the subject has NO `t.<ws>.` prefix — it's still inside the
    // account namespace (the account user has full pub/sub). 30-day retention = billing window.
    const agentStreams: Partial<StreamConfig>[] = [
      { name: 'AGENT_MESSAGES', subjects: ['t.*.agents.dm.>'],      storage: StorageType.File, duplicate_window: 2 * 60 * 1_000_000_000 /* 2min ns — MESSAGING-DELIVERY-AUDIT §F4 msgID dedup */ },
      { name: 'AGENT_INBOX',    subjects: ['t.*.agents.inbox.>'],   storage: StorageType.File, duplicate_window: 2 * 60 * 1_000_000_000 /* 2min ns — MESSAGING-DELIVERY-AUDIT §F4 msgID dedup */ },
      { name: 'AGENT_CHANNELS', subjects: ['t.*.agents.channel.>'], storage: StorageType.File, duplicate_window: 2 * 60 * 1_000_000_000 /* 2min ns — msgID dedup so a ChannelRelay redelivery (consumeJetStream now fails SAFE on transient errors) can't duplicate a transcript row (2026-06-14) */ },
      {
        name: 'AGENT_ACTIVITY', subjects: ['t.*.agents.activity.>'],
        storage: StorageType.File, max_age: 7 * 24 * 60 * 60 * 1_000_000_000, max_bytes: 128 * 1024 * 1024, discard: DiscardPolicy.Old,
      },
      {
        name: 'AGENT_COST', subjects: ['cost.recorded.>'],
        storage: StorageType.File, max_age: 30 * 24 * 60 * 60 * 1_000_000_000, max_bytes: 64 * 1024 * 1024, discard: DiscardPolicy.Old,
      },
      // NDB-0 (approval KV→PG drain) — the canonical approval lifecycle bus
      // (`t.<ws>.agents.approval.transition`, D-AP-10). Until this stream existed, EVERY
      // js.publish of a transition (ApprovalNotifier, WorkflowRunner, the old in-sandbox
      // resolve) timed out waiting for a PubAck and was best-effort-swallowed — the same
      // failure mode the AGENT_COST comment above documents. Consumers: BoardService's live
      // fan-out (ephemeral) + HireMaterializer (durable). 7-day retention is ample — PG
      // action_approval is the durable truth; this is a live-signal bus.
      {
        name: 'AGENT_APPROVAL_EVENTS', subjects: ['t.*.agents.approval.>'],
        storage: StorageType.File, max_age: 7 * 24 * 60 * 60 * 1_000_000_000, max_bytes: 64 * 1024 * 1024, discard: DiscardPolicy.Old,
      },
      // next-UX P3 (board PG read-model, wiring 04-work.md N5) — the board.task.updated bus
      // (`t.<ws>.agents.board.task.updated`, Board.ts:57, emitted on every create/update). Until this
      // stream existed the in-sandbox js.publish had NO durable target — it landed live-only (the
      // WorkflowRunner's core sub caught it) and every publish's PubAck timed out, silently dropping it
      // for durable consumers (same failure the AGENT_COST/AGENT_APPROVAL_EVENTS comments document).
      // Consumer: workspaces-api BoardTaskProjector (durable) → workspace.board_task read-model. KV
      // stays system-of-record; this is the queryable mirror. 7-day retention — PG is the durable truth.
      {
        name: 'AGENT_BOARD', subjects: ['t.*.agents.board.>'],
        storage: StorageType.File, max_age: 7 * 24 * 60 * 60 * 1_000_000_000, max_bytes: 64 * 1024 * 1024, discard: DiscardPolicy.Old,
      },
      // SOTA Phase 3 — DLQ stream for poison-message capture across every
      // durable consumer in this workspace. 30-day retention so an operator
      // has time to inspect/replay. 128 MiB cap with discard:Old prevents a
      // poisoning attack from filling the volume. (Was 1 GiB — JetStream
      // RESERVES max_bytes up-front per stream per workspace, so an oversized
      // cap on an always-empty DLQ burned reservation pool and blocked new
      // workspaces from bootstrapping any stream at all; 128 MiB is ample for
      // poison capture given the 7-day inbox upstream.)
      {
        name: 'AGENT_DLQ', subjects: [`t.${wsId}.dlq.>`],
        storage: StorageType.File, max_age: 30 * 24 * 60 * 60 * 1_000_000_000, max_bytes: 128 * 1024 * 1024, discard: DiscardPolicy.Old,
      },
    ];
    await this.provisionAgentStreamsWithRetry(jsm, wsId, agentStreams);

    // Lazy-create / idempotent KV views — the underlying library caches the handle so the
    // per-operation `views.kv()` calls (via tasksKvFor / approvalsKvFor / …) are cheap.
    // CHAT_GROUPS + CHAT_ALIASES are the CHAT-LEAK fix's home for chat metadata
    // (replaces the pre-fix process-global JSON file). Split into two buckets so
    // a `kv.keys()` walk returns only that type without a wildcard filter
    // (which NATS KV rejects with AUTHORIZATION_VIOLATION on account-scoped
    // consumers when the filter contains `>`).
    try {
      await js.views.kv(TASKS_BUCKET, { history: 1 });
      await js.views.kv(FLOOR_BUCKET, { history: 1, ttl: FLOOR_TTL_MS });
      await js.views.kv(WORKFLOWS_BUCKET, { history: 1 });
      await js.views.kv(DRAFTS_BUCKET, { history: 1, ttl: DRAFT_TTL_MS });
      await js.views.kv(CHAT_GROUPS_BUCKET, { history: 1 });
      await js.views.kv(CHAT_ALIASES_BUCKET, { history: 1 });
      // MESSAGING-DELIVERY-AUDIT §F1 — killswitch mirror, RECONCILED from the Postgres system-of-record
      // on every workspace bootstrap (not only on the change-NOTIFY). pg_notify LISTEN is not durable, so
      // a pause set while runtime-api was down (e.g. a deploy mid-incident) would otherwise leave the KV
      // stale → a worker booting after would run un-paused. Workers boot AFTER this eager onFirstOpen, so
      // the seed is in place before any read; the invalidate subscriber keeps it live thereafter.
      const ksKv = await js.views.kv('AGENT_KILLSWITCH', { history: 1 });
      // RLS scope required — bootstrap runs with no request context; a context-less read under FORCE RLS
      // sees 0 rows (getKillswitch→null) and would seed 'false' even for a paused ws. runInWorkspace binds
      // app.current_workspace so the FORCEd workspaces_select policy permits the read. (MESSAGING-DELIVERY §F1.)
      const ksState = await this.db.runInWorkspace({ workspaceId: wsId }, () => getKillswitch(this.db, wsId)).catch(() => null);
      await ksKv.put('paused', sc.encode(ksState?.paused ? 'true' : 'false'));
    } catch (e) {
      logger.warn(`bootstrap[ws=${wsId}]: KV provisioning warning`, e);
    }

    // CHAT-LEAK fix — hydrate this workspace's alias cache so the gateway's
    // synchronous `aliasOf(id)` reads (called from dozens of render sites)
    // resolve without a per-call KV round-trip. Pass the `ws` handle in
    // directly — re-entering pool.get(wsId) from inside this bootstrap would
    // deadlock on the in-flight open promise the pool already cached. Best-
    // effort: a hydration failure logs + falls back to id-slice display
    // labels until next bootstrap.
    //
    // BUG-FIX (2026-05-24): fire-and-forget instead of await. After the
    // missing-await fix on hydrate's views.kv() call (commit 61a2ec1),
    // hydrate's `for await (const k of await kv.keys())` started actually
    // ITERATING — and the QueuedIterator returned by nats@2.29.3's kv.keys()
    // on an empty bucket does not signal completion (it stays open waiting
    // for new keys). The for-await never returns, and `await hydrate` blocks
    // bootstrap forever. Since hydrate is best-effort by design (the comment
    // above says so), fire it off detached so bootstrap completes regardless.
    this.store.hydrateAliasesForWorkspace(wsId, ws)
      .catch((e) => logger.warn(`bootstrap[ws=${wsId}]: alias hydrate warning`, e));

    // WS-CONTAINER R10 + R12 PR8b: presence Maps + AGENT_REGISTRY KV watcher
    // live in RosterRepository now. One-line start; the repo handles KV
    // open, watch, projection into the Maps, and onFirstBeat fan-out.
    //
    // BUG-FIX (2026-05-24): pass `ws` directly. Pre-fix, startWatcher did
    // `await this.pool.get(wsId)` — but we're INSIDE pool.open's bootstrap
    // callback; the pool cached the in-flight promise BEFORE calling
    // bootstrap, so the re-entrant pool.get returned that SAME promise and
    // deadlocked the entire bootstrap (and therefore every consumer of the
    // workspace's NATS pool, including /api/sandbox/channels). Mirrors the
    // ChannelStore.hydrateAliasesForWorkspace pattern.
    await this.roster.startWatcher(wsId, {
      onFirstBeat: (firstBeatWsId, agentId, displayName) => {
        void this.lifecycle.publishAgentOnlineNotification(firstBeatWsId, agentId, displayName);
      },
    }, ws);

    this.activityTapSubscriber.attach(ws);
    this.announceSubscriber.attach(ws);

    this.channelCtlSubscriber.attach(ws);
    this.jwtCtlSubscriber.attach(ws);

    await this.channelRelayConsumer.attach(ws);
    await this.inboxIngestConsumer.attach(ws);
    await this.dlqDrainConsumer.attach(ws);
    await this.board.watchBoard(ws);

    logger.info(`📡 Agent messaging gateway: per-workspace bootstrap complete (ws=${wsId})`);
  }

  isReady(): boolean {
    // The pool is always "ready" — connections are lazy-opened per workspace on first use.
    return true;
  }

  // ── helpers ────────────────────────────────────────────────────────────────
  /** The current request's workspace — sourced from the operator context (ALS) populated by
   *  the auth middleware. Methods called from a background loop must pass wsId explicitly. */
  private wsId(): string {
    const ws = currentOperator()?.workspaceId;
    if (!ws) throw new Error('workspaceId required for subject — not in operator context');
    return ws;
  }
  /** Look up an agent's workspace via the WS1 resolver — used by per-agent control plane methods
   *  (cancel/control/wake) so the call works outside a request context too. */
  private wsIdFor(agentId: string): string {
    const ws = AGENT_WORKSPACE_RESOLVER.get(agentId);
    if (!ws) throw new Error(`workspaceId required for agent ${agentId} — not registered with AGENT_WORKSPACE_RESOLVER`);
    return ws;
  }
  private dmSubject(a: string, b: string): string {
    return buildDmSubject(this.wsId(), a, b);
  }
  private channelSubject(channelId: string): string {
    return buildChannelSubject(this.wsId(), channelId);
  }
  // Slack-thread sub-subject: replies for one root live here (still under the channel-stream
  // filter, so no stream change). The clean channel transcript stays on channelSubject().
  private threadSubject(channelId: string, rootId: string): string {
    return buildThreadSubject(this.wsId(), channelId, rootId);
  }
  // Channel-mutation system row publish. Same subject + stream as chat so subscribers and
  // history readers deliver it for free. Emits live too so open ChannelView updates without
  // a reload. See domain/messaging/diffChannel.ts +
  // docs/specs/AGENT-RUNTIME/CHANNEL-SYSTEM-MESSAGES.md.
  private async publishSystem(channelId: string, msg: SystemMessage): Promise<void> {
    const wsConn = await this.pool.get(this.wsId());
    const sc = wsConn.sc;
    const js = wsConn.jetstream();
    await jsPublishWithTrace(js,this.channelSubject(channelId), sc.encode(JSON.stringify(msg)));
    this.emitChannelMessage(this.wsId(), channelId, msg);
  }

  /** Permanently remove an agent's runtime footprint (container/sessions/host-dir/
   *  NATS/alias/roster). The durable agents-api row is dropped separately. */
  async forgetAgent(agentId: string): Promise<void> {
    await this.lifecycle.forgetAgent(agentId);
  }

  /** Fire the persona hot-reload signal so the agent's worker re-fetches + re-renders
   *  live (D-PERS-4) — used after a rename/retitle writes the new name/role. Core NATS
   *  on `t.<ws>.agents.persona.updated.<id>` (the worker's subscription). Best-effort:
   *  the next session boot picks up the change regardless. */
  async publishPersonaUpdated(agentId: string): Promise<void> {
    const ws = this.wsIdFor(agentId);
    const wsConn = await this.pool.get(ws);
    const subject = `t.${ws}.agents.persona.updated.${agentId}`;
    wsConn.connection().publish(subject, wsConn.sc.encode(JSON.stringify({ agentId, ts: new Date().toISOString() })));
  }

  /**
   * MENTIONS-PROTOCOL D-MEN-4 (`deliver-only` policy) — emit a `mention_pulled_in` system row so
   * the channel transcript records who got pulled in. Renderer turns it into "@actor pulled in
   * @target". Best-effort: a NATS hiccup doesn't roll back the chat message that already published.
   */
  private async emitSystemMessage(
    channelId: string,
    event: SystemMessage['event'],
    actorId: string,
    targetIds: ReadonlyArray<string>,
    detail?: SystemDetail,
  ): Promise<void> {
    const msg: SystemMessage = {
      kind: 'system',
      id: uuidv4(),
      channelId,
      timestamp: new Date().toISOString(),
      event,
      actorId,
      targetIds: [...targetIds],
      ...(detail ? { detail } : {}),
    };
    try { await this.publishSystem(channelId, msg); }
    catch (err) { logger.warn('emitSystemMessage failed (best-effort)', { channelId, event, err: String(err) }); }
  }

  /** SOTA delivery reliability — LAST RESORT after DlqDrainConsumer's self-heal re-injection is
   *  exhausted (genuine poison, not a transient blip). Surfaces a visible `delivery_failed` system
   *  row so a permanently-undeliverable message is NEVER silently lost: the human sees it and the
   *  agent sees it on its next turn (the compensating event for the agent's optimistic "Sent" ack,
   *  and the cue for the agent to resend). Runs inside the workspace's operator context (set by the
   *  drain), so publishSystem lands on the right account; the durable write is NATS-only (no PG
   *  dependency), so it succeeds even when a PG blip was the original failure cause. */
  private async surfaceChannelDeliveryFailure(
    channelId: string,
    detail: { from: string; reason: string; attempts: number },
  ): Promise<void> {
    await this.emitSystemMessage(
      channelId,
      'delivery_failed',
      detail.from || SYSTEM_BOARD_SENDER,
      [],
      { reason: `${detail.reason} (after ${detail.attempts} self-heal attempt${detail.attempts === 1 ? '' : 's'})` },
    );
  }
  // User-facing label: the human principal's display name (when known), the agent's set alias, or
  // the short id-prefix. Background-safe — does NOT depend on the request context.
  private aliasOf(id: string): string {
    return this.aliasOfId(id);
  }

  // ── agents & identity ───────────────────────────────────────────────────────

  // In-process micro-cache for listAgents(). Pre-cache, every channel send fired this twice
  // (resolveMentionsFor + rosterFor) and each call ran 2× Postgres queries — so a 5-agent
  // fan-out cost 4× round-trips on the roster alone. A 250ms TTL collapses bursts (chat sends,
  // UI polls) without serving meaningfully stale data: the UI's own `useAgents` refetch is 4s
  // and the situation header inside an agent's inbox tolerates several-second roster lag.
  // No invalidation hook — the window is small enough that adding plumbing for every status
  // event would cost more than it saves. See docs/specs/AGENT-RUNTIME/LATENCY-AUDIT-AND-FIXES.md F4.
  // CROSS-WORKSPACE LEAK FIX (§6a.1 of INCIDENT-2026-05-29-CROSS-WORKSPACE-AGENT-LEAK.md):
  // Cache is workspace-keyed. A single-field cache let workspace B's concurrent request hit
  // the slot populated by workspace A's earlier request within the 250ms TTL, so the §7.1
  // filter would be bypassed for ~250ms after every miss. Map<wsId, ...> closes that window.
  private readonly listAgentsCache = new Map<string, { data: AgentSummary[]; expiresAt: number }>();
  private static readonly LIST_AGENTS_CACHE_TTL_MS = 250;

  async listAgents(): Promise<AgentSummary[]> {
    const now = Date.now();
    const wsForList = this.wsId();
    const cached = this.listAgentsCache.get(wsForList);
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }
    const data = await this.listAgentsUncached();
    this.listAgentsCache.set(wsForList, { data, expiresAt: now + NatsAgentMessagingGateway.LIST_AGENTS_CACHE_TTL_MS });
    return data;
  }

  private async listAgentsUncached(): Promise<AgentSummary[]> {
    const now0 = Date.now();
    const wsForList = this.wsId();
    this.roster.sweepForgotten(wsForList, now0);

    // PG hiccup must NOT take down the reply path. If sessions.findAll throws (closed pool,
    // permission drift, transient connect failure), degrade to the in-memory roster — heartbeats
    // and activity events from live agents are enough to resolve @mentions and deliver replies.
    // Liveness fidelity drops (we can't see containers that have no recent heartbeat) but the
    // user-visible chat round-trip stays intact. Reference: 2026-05-26 incident where migration-
    // 010 ownership failure left the pool dead and silently swallowed every channel reply.
    let sessions: Awaited<ReturnType<typeof this.sessionRepository.findByWorkspace>>;
    try {
      // CROSS-WORKSPACE LEAK FIX (INCIDENT-2026-05-29, root cause). Previously this called
      // findAll(500, 0) — an UNSCOPED `SELECT * FROM sandbox_sessions`. The original §7.5 fix
      // assumed that query was "RLS-scoped", but it has no workspace predicate AND runtime-api
      // connects as a BYPASSRLS superuser, so FORCE RLS never fires → every workspace's sessions
      // leaked into this list (the agents UI showed other tenants' Oracles). findByWorkspace puts
      // the tenant boundary IN THE QUERY, so the merge below can never see foreign agent ids.
      sessions = await this.sessionRepository.findByWorkspace(wsForList, 500, 0);
    } catch (err) {
      Sentry.captureException(err, { tags: { path: 'listAgents.sessions', degraded: 'true' } });
      logger.warn('listAgents: sessions PG failure — degrading to in-memory roster', {
        err: err instanceof Error ? err.message : String(err),
      });
      sessions = [];
    }
    const latest = new Map<string, { containerId?: string; status: string; active: boolean; lastActivity: number }>();
    for (const s of sessions) {
      const prev = latest.get(s.agentId);
      const ts = s.lastActivity.getTime();
      if (!prev || ts > prev.lastActivity) {
        latest.set(s.agentId, { containerId: s.containerId, status: s.status, active: s.isActive, lastActivity: ts });
      }
    }
    // §7.5 — knownAgentIds(wsForList) only returns this workspace's heartbeating/active
    // agents. latest.keys() is now workspace-scoped at the QUERY layer via
    // sessionRepository.findByWorkspace(wsForList) (NOT RLS — see the fix note above).
    // Both sources are workspace-bound; the leak class (cross-tenant session/Map enumeration)
    // is no longer expressible here.
    const ids = new Set<string>([...latest.keys(), ...this.roster.knownAgentIds(wsForList)]);

    const summaries: AgentSummary[] = [];
    for (const id of ids) {
      if (this.roster.isForgotten(wsForList, id)) continue; // recently deleted — suppress resurrection
      const meta = latest.get(id);
      const status = this.roster.computeStatus(wsForList, id, !!meta?.active, Date.now());
      const lastActivity = this.roster.lastActivity(wsForList, id);
      const lastBeat = this.roster.lastHeartbeat(wsForList, id);
      const seen = Math.max(meta?.lastActivity ?? 0, lastActivity ?? 0, lastBeat ?? 0);
      // Prune long-dead ghosts (e.g. terminated test containers): offline + not seen within the TTL.
      if (status === 'offline' && (!seen || now0 - seen > ROSTER_OFFLINE_TTL_MS)) continue;
      summaries.push({
        id,
        alias: this.aliasOf(id),
        status,
        autonomous: lastActivity !== undefined,
        containerId: meta?.containerId,
        sessionStatus: meta?.status,
        lastActivityAt: lastActivity ? new Date(lastActivity).toISOString() : undefined,
        lastHeartbeatAt: lastBeat ? new Date(lastBeat).toISOString() : undefined,
        lastSeenAt: seen ? new Date(seen).toISOString() : undefined,
      });
    }

    // PR4 fix-forward — merge PG-tracked active agents that have NO runtime
    // session. These are stuck agents (the hire flow created the row but
    // runtime-api 412'd on fleet-dormant) that the session-based roster above
    // would otherwise omit entirely → the operator sees an empty fleet and
    // can't tell that 3 agents are waiting on a connector. Workspace-web's
    // AgentsFleet renders the amber "Needs LLM connector" badge for them.
    // Best-effort: a PG hiccup here logs + falls back to the live roster.
    const wsForStuck = this.wsId();
    try {
      // Oracle agents use the Nomik-hosted Sonnet credential (the kind='oracle' branch in
      // CreateSessionUseCase reads NOMIK_ORACLE_ANTHROPIC_KEY from platform env), so an oracle
      // with no runtime_session_id is just "Start hasn't fired yet" — the LLM connector isn't
      // the blocker. Exclude kind='oracle' from the stuck-set so the FE doesn't render the amber
      // badge incorrectly on freshly-seeded workspaces. Identity-collapse Phase 1: mig 020
      // backfills kind='oracle' for every role='oracle' agent and the column is NOT NULL DEFAULT
      // 'specialist', so `kind <> 'oracle'` is safe (no NULL kind to lose to three-valued logic).
      const stuck = await this.db.query<{ id: string; name: string }>(
        `SELECT id::text AS id, name
           FROM agent.agents
          WHERE workspace_id = $1
            AND status = 'active'
            AND runtime_session_id IS NULL
            AND kind <> 'oracle'`,
        [wsForStuck],
      );
      for (const row of stuck.rows) {
        if (ids.has(row.id)) continue; // already represented by the session roster
        summaries.push({
          id: row.id,
          alias: row.name,
          status: 'offline',
          autonomous: false,
          stuckOnProvider: true,
        });
      }
    } catch (err) {
      logger.warn('listAgents: stuck-agent merge skipped', {
        wsId: wsForStuck,
        err: err instanceof Error ? err.message : String(err),
      });
    }

    const rank: Record<AgentLiveStatus, number> = { working: 0, online: 1, standby: 2, connecting: 3, offline: 4 };
    summaries.sort((a, b) => {
      if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
      return (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? '');
    });
    return summaries;
  }

  async setAlias(agentId: string, alias: string): Promise<void> {
    await this.store.setAlias(this.wsId(), agentId, alias);
  }

  // 1:1 conversations + DM/thread subject readers (listConversations,
  // getConversation, fetchSubject, fetchSubjectPage) moved to
  // ConversationService (WS-CONTAINER R12 PR8c). Gateway delegates via
  // `this.conversations.<method>`; the channel methods that still live here
  // reach the subject-tail readers through the same handle.

  // A page of a channel/DM transcript (newest page, or older via `beforeSeq`) for infinite scroll-up.
  async getChannelHistory(channelId: string, limit = 50, beforeSeq?: number): Promise<{ messages: ChannelMessage[]; nextCursor: number | null }> {
    return this.channels.getChannelHistory(channelId, limit, beforeSeq);
  }

  // Public surface — DMs, threads, broadcast — delegates to ConversationService.
  // The interface stays on the gateway (controllers wire to AgentMessagingGateway);
  // bodies live in ConversationService (WS-CONTAINER R12 PR8c).
  async listConversations(agentId: string): Promise<ConversationRef[]> {
    return this.conversations.listConversations(agentId);
  }
  async getConversation(agentA: string, agentB: string, limit = 200): Promise<AgentMessage[]> {
    return this.conversations.getConversation(agentA, agentB, limit);
  }
  async getThread(channelId: string, rootId: string, limit = 100, beforeSeq?: number): Promise<{ root: ChannelMessage | null; messages: ChannelMessage[]; nextCursor: number | null }> {
    return this.conversations.getThread(channelId, rootId, limit, beforeSeq);
  }
  async listThreads(): Promise<ThreadDigest[]> {
    return this.conversations.listThreads();
  }
  async sendMessage(from: string, to: string, content: string, opts?: { correctsId?: string }): Promise<AgentMessage> {
    return this.conversations.sendMessage(from, to, content, opts);
  }
  async broadcast(from: string, content: string): Promise<BroadcastResult> {
    return this.conversations.broadcast(from, content);
  }


  // ── control plane: interrupt the current turn ───────────────────────────────
  // Delegates to MessagingControl (WS-CONTAINER R12 PR8e); see that file
  // for the core-NATS publish semantics. Public methods stay on the
  // AgentMessagingGateway interface; internal callers go through
  // `this.controlPlane.X`. (Field is `controlPlane` not `control` to avoid
  // a name clash with the public `control(agentId, action, value)` method.)
  async cancel(agentId: string): Promise<void> { return this.controlPlane.cancel(agentId); }
  async cancelAll(): Promise<void> { return this.controlPlane.cancelAll(); }
  async control(agentId: string, action: string, value?: number): Promise<void> { return this.controlPlane.control(agentId, action, value); }

  // ── channels ──────────────────────────────────────────────────────────────
  // Public surface delegates to ChannelService (WS-CONTAINER R12 PR8d).
  // Private helpers (globalChannel, liveAgentIds, leadAgentId, channelLead,
  // matchExperts, routeHelp, dmChannel, getGroupForCaller, resolveChannel,
  // summarize) live there too; gateway call sites use `this.channels.X`.
  async getChannel(channelId: string): Promise<Channel | null> {
    return this.channels.getChannel(channelId);
  }
  async resolveMembers(channelId: string): Promise<Member[]> {
    return this.channels.resolveMembers(channelId);
  }
  async listChannels(): Promise<ChannelSummary[]> {
    return this.channels.listChannels();
  }
  async getChannelMessages(channelId: string, limit = 200): Promise<ChannelMessage[]> {
    return this.channels.getChannelMessages(channelId, limit);
  }
  async createGroup(input: CreateGroupInput, createdBy: string): Promise<Channel> {
    return this.channels.createGroup(input, createdBy);
  }
  async createOrGetMediaRoomChannel(input: CreateMediaRoomChannelInput): Promise<Channel> {
    return this.channels.createOrGetMediaRoomChannel(input);
  }
  async updateChannel(channelId: string, patch: UpdateChannelInput): Promise<Channel> {
    return this.channels.updateChannel(channelId, patch);
  }
  async deleteChannel(channelId: string): Promise<void> {
    return this.channels.deleteChannel(channelId);
  }

  async purgeAgentChat(agentId: string): Promise<void> {
    return this.lifecycle.purgeAgentChat(agentId);
  }

  async postToChannel(
    channelId: string,
    from: string,
    content: string,
    opts: PostToChannelOptions = {},
  ): Promise<{ message: ChannelMessage; delivered: string[] }> {
    // MENTIONS-PROTOCOL D-MEN-3 — structuredMentions resolve through the same canonical resolver
    // as the body-parse (structured wins on conflict). `via` marks a spoken voice-room turn (WS5).
    const { clientId, threadRootId, broadcast, structuredMentions, via, image, correctsId } = opts;
    // Per-phase latency telemetry — emitted on the main (non-DM, non-thread) channel path below.
    // Lets us verify F1+F2 (parallel fan-out + prefetch hoist) landed and catch regressions before
    // the operator notices "slow chat". See docs/specs/AGENT-RUNTIME/LATENCY-AUDIT-AND-FIXES.md F7.
    const t0 = Date.now();
    const channel = await this.channels.resolveChannel(channelId);
    if (!channel) throw new Error('Channel not found');

    // DMs ride the existing 1:1 path; a thread reply is stored on the DM's .t.<root> sub-subject (kept
    // off the main DM transcript) and delivered to the agent with thread context.
    if (channel.kind === 'dm') {
      const me = requireOperator().principalId;
      const hasMe = channel.members.some((m) => m.id === me);
      const peer = channel.members.find((m) => m.id !== me);
      // The operator must be a party, and there must be a counterpart. Rejects agent↔agent DMs
      // (operator not a member) and any malformed single-member id.
      if (!hasMe || !peer) throw new Error('Cannot post into this DM');

      // Operator↔operator DM: persist on the shared DM transcript + live-emit. There is no agent
      // responder, so no inbox fan-out — the peer is notified via the UI (their channel stream /
      // unread poll), matching how humans are handled on the group path below. A thread reply
      // collapses onto the same transcript (humans don't get the agent thread-context payload).
      if (peer.kind === 'human') {
        const message: ChannelMessage = {
          id: uuidv4(), channelId, from: me, fromAlias: this.aliasOf(me), mentions: [], content,
          timestamp: new Date().toISOString(), clientId, ...(threadRootId ? { threadRootId } : {}),
          ...(correctsId ? { correctsId } : {}), // MESSAGE-CORRECTION-SPEC
        };
        const wsConn = await this.pool.get(this.wsId());
        const sc = wsConn.sc;
        const js = wsConn.jetstream();
        const subject = threadRootId ? this.threadSubject(channelId, threadRootId) : this.dmSubject(me, peer.id);
        await jsPublishWithTrace(js, subject, sc.encode(JSON.stringify(message)));
        this.emitChannelMessage(this.wsId(), channelId, message);
        return { message, delivered: [] };
      }

      const agent = peer; // peer.kind === 'agent' — the existing operator↔agent path
      const dmMention: AgentRef = { kind: 'agent', id: agent.id, alias: this.aliasOf(agent.id), source: 'structured' };
      if (threadRootId) {
        const message: ChannelMessage = {
          id: uuidv4(), channelId, from: me, fromAlias: this.aliasOf(me), mentions: [dmMention], content,
          timestamp: new Date().toISOString(), clientId, threadRootId, ...(broadcast ? { broadcast: true } : {}),
          ...(correctsId ? { correctsId } : {}), // MESSAGE-CORRECTION-SPEC
        };
        const wsConn = await this.pool.get(this.wsId());
        const sc = wsConn.sc;
        const js = wsConn.jetstream();
        await jsPublishWithTrace(js,this.threadSubject(channelId, threadRootId), sc.encode(JSON.stringify(message)));
        if (broadcast) await this.sendMessage(me, agent.id, content); // also surface in the main DM
        this.emitChannelMessage(this.wsId(), channelId, message);
        if (!channel.quiet) this.delivery.fireDeliver(channel, [agent.id], content, { messageId: message.id, threadRootId, mentions: message.mentions, senderId: me, ...(message.audience ? { audience: message.audience } : {}) });
        return { message, delivered: [agent.id] };
      }
      const sent = await this.sendMessage(me, agent.id, content, { correctsId }); // MESSAGE-CORRECTION-SPEC — persist on the DM transcript
      const message: ChannelMessage = {
        id: sent.id, channelId, from: me, fromAlias: this.aliasOf(me), mentions: [dmMention], content, timestamp: sent.timestamp, clientId,
        ...(correctsId ? { correctsId } : {}), // MESSAGE-CORRECTION-SPEC — stamp the live-emit copy too
      };
      this.emitChannelMessage(this.wsId(), channelId, message);
      return { message, delivered: [agent.id] };
    }

    // global / group — MENTIONS-PROTOCOL D-MEN-2: resolve against the FULL workspace roster (not
    // channel members). A directed @X overrides channel-membership-bounded fan-out — the asker's
    // intent is honoured even when the addressee is not a member of this channel.
    // WIN-6: hoist listAgents() once — share between resolveMentionsFor and liveAgentIds below so
    // we make one explicit query per send rather than relying on the F4 cache to dedupe. F4 still
    // defends concurrent sends from other paths.
    const agents = await this.listAgents();
    const mentions = await this.mentions.resolveFor(content, structuredMentions, channel, agents);
    // next-UX P1 (S1) — stamp the scoped audience on the SINGLE stored copy. This path's sender
    // is a human (requireOperator / the voice relay) ⇒ self-authorizing; clampAudience still
    // normalizes + always includes the sender. DM paths above skip — a 2-party transcript IS
    // its audience. Filter-on-read does the rest (canViewMessage at S2–S10).
    // P5 — a PRIVATE channel overrides the request entirely: every message is stamped with the
    // channel's current member set, so canViewMessage enforces the ACL across the seams the host
    // read-fence can't reach (the agent's in-sandbox raw-NATS read + the inbox/wake fan-out).
    const audience = channel.private
      ? privateChannelAudience(channel, from)
      : clampAudience(opts.audience, { senderId: from, senderIsHuman: true });
    const message: ChannelMessage = {
      id: uuidv4(),
      channelId,
      from,
      fromAlias: this.aliasOf(from),
      mentions,
      content,
      timestamp: new Date().toISOString(),
      clientId,
      ...(audience ? { audience } : {}),
      ...(threadRootId ? { threadRootId } : {}),
      ...(threadRootId && broadcast ? { broadcast: true } : {}),
      // WS5 D-VOICE-32 — voice-room turns flow through the group transcript; mark them so the UI
      // renders a 🎙️ glyph (only the voice relay sets `via`).
      ...(via ? { via } : {}),
      // MESSAGE-CORRECTION-SPEC — stamp the back-pointer so the UI links this post to the message it
      // corrects. A correction is otherwise a NORMAL message: it routes/dispatches by the channel's
      // usual rules, so the operator can fix-and-re-engage an agent on the corrected text.
      ...(correctsId ? { correctsId } : {}),
    };
    const wsConn = await this.pool.get(this.wsId());
    const sc = wsConn.sc;
    const js = wsConn.jetstream();
    const tResolved = Date.now();

    // A thread reply routes through the shared helper (sub-subject store + live emit + follower delivery).
    if (threadRootId) {
      const delivered = await this.routeThreadReply(channel, message, { budgeted: false });
      return { message, delivered };
    }

    // MENTIONS-PROTOCOL D-MEN-4: classify agent mentions vs. channel-member status; apply policy.
    const memberAgentIds = new Set(channel.members.filter((m) => m.kind === 'agent').map((m) => m.id));
    const mentionedAgentIds = mentions.filter((r) => r.kind === 'agent').map((r) => r.id);
    const nonMemberMentions = mentionedAgentIds.filter((id) => !memberAgentIds.has(id));
    const policy: ChannelMentionPolicy = channel.policy.mentionPolicy ?? 'deliver-only';
    if (nonMemberMentions.length && policy === 'reject') {
      throw new MentionRejectedError(nonMemberMentions);
    }

    await jsPublishWithTrace(js,this.channelSubject(channelId), sc.encode(JSON.stringify(message)));
    const tPublished = Date.now();
    this.emitChannelMessage(this.wsId(), channelId, message);

    // mentionPolicy side-effects: auto-add upgrades the non-members to channel members; deliver-only
    // emits a system row so the channel transcript records who got pulled in (visible in history).
    if (nonMemberMentions.length) {
      if (policy === 'auto-add') {
        await this.channels.addAgentsToChannel(channel.id, nonMemberMentions).catch((err) => {
          logger.warn('mentionPolicy auto-add failed', { channelId: channel.id, ids: nonMemberMentions, err: String(err) });
        });
      } else {
        await this.emitSystemMessage(channel.id, 'mention_pulled_in', from, nonMemberMentions);
      }
    }

    let recipients: string[] = [];
    if (!channel.quiet) {
      const live = await this.channels.liveAgentIds(agents);
      // Inbox-deliver targets: agent mentions only (humans are notified via the UI, never inbox).
      // The routing decision (directed mention vs. ambient cost-guarantee vs. explicit broadcast) is
      // the pure resolveChannelRecipients() above — extracted so it's unit-tested in isolation
      // (test/channel-recipients-test.ts) without standing up NATS. Non-member mentions are valid
      // targets (D-MEN-2: the asker's intent wins over channel-membership-bounded fan-out).
      // wakeAuthorized is now a single source of truth from the resolver: true for a directed @mention
      // AND for the single accountable ambient responder (which may be resting + just woken), false for
      // the awake-only war-room. Replaces the call-site `mentionedAgentIds.length > 0` (which left a
      // resting ambient lead un-woken at the durable-envelope layer — the agents-v2-build stall).
      const resolved = await resolveChannelRecipients({
        channel, mentionedAgentIds, memberAgentIds, live, content, from,
        wsId: this.wsId(),
        isResting: (ws, id) => this.roster.isResting(ws, id),
        wake: (id, f) => this.controlPlane.wakeViaControl(id, f),
        ambientResponder: (ch, c, f, cand) => this.channels.ambientResponder(ch, c, f, cand),
      });
      recipients = resolved.recipients.slice(0, channel.policy.maxFanout);
      // V-15: the camera frame (if any) rides the INBOX delivery only — `message`
      // (the transcript row, published above) deliberately never carries it.
      this.delivery.fireDeliver(channel, recipients, content, { messageId: message.id, mentions: message.mentions, senderId: from, wakeAuthorized: resolved.wakeAuthorized, ...(via ? { via } : {}), ...(image ? { image } : {}), ...(message.audience ? { audience: message.audience } : {}) });
    }
    const tFanned = Date.now();
    logger.info('message_send_timing', {
      channelId: channel.id,
      kind: channel.kind,
      recipientCount: recipients.length,
      resolveMs: tResolved - t0,
      publishMs: tPublished - tResolved,
      // Kickoff cost only — inbox fan-out is async post-F3. Should be sub-millisecond.
      fanoutKickoffMs: tFanned - tPublished,
      totalMs: tFanned - t0,
    });
    return { message, delivered: recipients };
  }

  // The root message of a thread (a raw tail-read by id — no alias/trace reconstruction, so it's cheap
  // to call on the reply path). DM roots live on the agents.dm pair stream; channel roots on agents.channel.
  private async getRootMessage(channelId: string, rootId: string): Promise<ChannelMessage | undefined> {
    if (channelId.startsWith('dm.')) {
      const parts = channelId.slice('dm.'.length).split('.');
      if (parts.length !== 2) return undefined;
      const msgs = await this.conversations.fetchSubject<AgentMessage>(MESSAGES_STREAM, this.dmSubject(parts[0], parts[1]), 500);
      const m = msgs.find((x) => x.id === rootId);
      return m ? {
        id: m.id, channelId, from: m.from, fromAlias: this.aliasOf(m.from),
        mentions: [], content: m.content, timestamp: m.timestamp,
        ...((m as { widget?: unknown }).widget !== undefined ? { widget: (m as { widget?: unknown }).widget } : {}),
      } : undefined;
    }
    const msgs = await this.conversations.fetchSubject<ChannelMessage>(CHANNELS_STREAM, this.channelSubject(channelId), 500);
    const m = msgs.find((x) => x.id === rootId);
    if (!m || m.kind === 'system') return m;
    // MENTIONS-PROTOCOL D-MEN-10 — historical rows on the wire as `string[]` get coerced to AgentRef[].
    return { ...m, mentions: coerceMentions(m.mentions, (id) => this.aliasOfId(id), (id) => this.isHuman(id)) };
  }

  // The audience for a thread reply (Slack "followers"): root author + prior repliers + resolved
  // @mentions, minus the sender/operator, ∩ live, capped. Narrower than channel fan-out by design.
  private async threadRecipients(channel: Channel, rootId: string, mentions: ReadonlyArray<AgentRef>, from: string): Promise<string[]> {
    const live = await this.channels.liveAgentIds();
    const mentionedAgentIds = mentions.filter((r) => r.kind === 'agent').map((r) => r.id);
    const explicit = new Set(mentionedAgentIds); // @mentions in THIS reply — an authority may wake these (the rest are passive followers)
    // CLEANUP (next-UX P1) — this is the WAKE set (who gets nudged), NOT message visibility. Renamed
    // from `audience` so it never gets conflated with the new scoped-message `audience` field; the
    // actual visibility gating happens once, at the deliverToInboxes chokepoint (S6).
    const wakeSet = new Set<string>(mentionedAgentIds);
    const replies = await this.conversations.fetchSubject<ChannelMessage>(CHANNELS_STREAM, this.threadSubject(channel.id, rootId), 100);
    for (const r of replies) {
      if (r.kind === 'system') continue; // system rows never have authors and never reply
      wakeSet.add(r.from);
    }
    const root = await this.getRootMessage(channel.id, rootId);
    if (root && root.kind !== 'system') wakeSet.add(root.from);
    // D-NLD-1 (AGENT-NATS-PROTOCOL §14): a resting thread follower stays asleep on un-addressed
    // chatter, but any EXPLICIT @mention (regardless of sender role) wakes them — direct address
    // = intent to engage. Ambient (un-mentioned) followers keep the standby opt-out.
    const out: string[] = [];
    for (const id of wakeSet) {
      if (id === from || this.isHuman(id) || !live.has(id)) continue;
      if (this.roster.isResting(this.wsId(), id)) {
        if (!explicit.has(id)) continue; // resting + not directly @mentioned → leave asleep
        this.controlPlane.wakeViaControl(id, from);
      }
      out.push(id);
    }
    return out.slice(0, channel.policy.maxFanout);
  }

  // Publish a thread reply + route it: store on the .t.<rootId> sub-subject (broadcast also to the
  // channel), emit live on the base cid, deliver to thread followers, and wake the lead on broadcast.
  // Shared by the operator path (postToChannel) and the agent relay (handleAgentChannelReply); the
  // relay is `budgeted` (per-workspace cascade budget, §F2) to bound agent↔agent loops. Returns who was delivered to.
  /** Durable transcript publish with idempotent msgID dedup. `consumeJetStream` now
   *  FAILS SAFE on a transient handler error (nak→redeliver instead of ack→drop), so a
   *  relay handler that throws AFTER this publish (e.g. a downstream `emitSystemMessage`
   *  during the mention cascade) would, on redelivery, re-run and re-publish this row.
   *  The subject-qualified msgID lets JetStream's `duplicate_window` collapse that
   *  re-publish — while an INTENTIONAL dual-write (a broadcast thread reply mirrored onto
   *  the main channel subject, a *different* subject) keeps both copies. */
  private publishTranscript(
    js: ReturnType<WorkspaceNats['jetstream']>,
    sc: WorkspaceNats['sc'],
    subject: string,
    message: { id: string },
  ): Promise<unknown> {
    return jsPublishWithTrace(js, subject, sc.encode(JSON.stringify(message)), { msgID: `${subject}:${message.id}` });
  }

  private async routeThreadReply(channel: Channel, message: ChatMessage, opts: { budgeted: boolean }): Promise<string[]> {
    const rootId = message.threadRootId as string;
    const ws = await this.pool.get(this.wsId());
    const js = ws.jetstream();
    const sc = ws.sc;
    await this.publishTranscript(js, sc, this.threadSubject(channel.id, rootId), message);
    // INCIDENT-2026-05-28 sibling fix: a thread reply with broadcast=true also writes a copy on the
    // MAIN channel transcript so the operator sees the surfaced decision without opening the thread.
    // For DMs the main transcript lives on dmSubject → AGENT_MESSAGES (not channelSubject →
    // AGENT_CHANNELS), so we must mirror the postToChannel:1255 operator branch which routes the
    // DM broadcast through sendMessage → dmSubject. Group/global threads stay on channelSubject.
    if (message.broadcast) {
      if (channel.kind === 'dm') {
        const otherParty = channel.members.find((m) => m.id !== message.from)?.id;
        if (otherParty) {
          await this.publishTranscript(js, sc, this.dmSubject(message.from, otherParty), message);
        } else {
          // Defensive parity with handleAgentChannelReply: malformed DM (single member) → fall back
          // to channelSubject + warn so the failure is visible rather than silent.
          logger.warn('routeThreadReply: DM broadcast missing other-party member; falling back to channelSubject', { channelId: channel.id, from: message.from, members: channel.members.map((m) => m.id) });
          await this.publishTranscript(js, sc, this.channelSubject(channel.id), message);
        }
      } else {
        await this.publishTranscript(js, sc, this.channelSubject(channel.id), message);
      }
    }
    this.emitChannelMessage(this.wsId(), channel.id, message);
    if (channel.quiet) return []; // quiet suppresses notifications, not the transcript/emit
    let recipients = await this.threadRecipients(channel, rootId, message.mentions, message.from);
    if (opts.budgeted) {
      const granted = this.cascade.spend(this.wsId(), recipients.length);
      if (granted < recipients.length) {
        logger.warn('cascade_budget_truncated', { wsId: this.wsId(), channelId: channel.id, path: 'thread', requested: recipients.length, granted });
        recipients = recipients.slice(0, granted);
      }
    }
    if (recipients.length) this.delivery.fireDeliver(channel, recipients, message.content, { messageId: message.id, threadRootId: rootId, mentions: message.mentions, senderId: message.from, ...(message.audience ? { audience: message.audience } : {}) });
    if (message.broadcast) await this.wakeLeadForBroadcast(channel, message);
    return recipients;
  }

  // Broadcast (reply_broadcast): wake the channel's lead so a thread decision reaches the owner.
  private async wakeLeadForBroadcast(channel: Channel, message: ChatMessage): Promise<void> {
    if (channel.quiet) return;
    const lead = await this.channels.leadAgentId();
    if (!lead || lead === message.from) return;
    const live = await this.channels.liveAgentIds();
    if (live.has(lead)) this.delivery.fireDeliver(channel, [lead], message.content, { messageId: message.id, threadRootId: message.threadRootId, senderId: message.from, ...(message.audience ? { audience: message.audience } : {}) });
  }

  // ── work board (tasks / approvals / pipeline workflows) ────────────────────
  // All board logic carved into BoardService; public surface stays here as 1-line
  // delegators for the AgentMessagingGateway interface contract. resolveApproval +
  // updateTask are below alongside their preserved jsdoc.
  async listTasks(): Promise<Task[]> {
    return this.board.listTasks();
  }

  async listApprovals(): Promise<Approval[]> {
    return this.board.listApprovals();
  }

  /** W-5 — read the canonical doc for a living widget so the FE can hydrate the inline / `?widget=`
   *  surface on load. The durable channel message only carries the seed version (widget_post); live
   *  updates ride the `kind:'widget'` events-WS overlay (BoardService.watchBoard). Returns null when
   *  the id is unknown or the entry was deleted/purged. */
  async getWidget(widgetId: string): Promise<{ doc: unknown; version: number } | null> {
    const wsId = this.wsId();
    const kv = await this.kv.widgets(wsId);
    const entry = await kv.get(kvKey(wsId, widgetId));
    if (!entry || entry.operation === 'DEL' || entry.operation === 'PURGE' || !entry.value || entry.value.length === 0) {
      return null;
    }
    try {
      const parsed = JSON.parse(this.sc.decode(entry.value)) as { doc?: unknown; version?: number };
      if (!parsed?.doc) return null;
      return { doc: parsed.doc, version: parsed.version ?? 1 };
    } catch {
      return null;
    }
  }

  // ── Operator drafts ─────────────────────────────────────────────────────────
  // Public surface delegates to OperatorDraftsService (WS-CONTAINER PR8g).
  async listDrafts(operatorId: string): Promise<Draft[]> {
    return this.drafts.listDrafts(operatorId);
  }
  async putDraft(operatorId: string, scope: string, text: string, updatedAt: number): Promise<Draft> {
    return this.drafts.putDraft(operatorId, scope, text, updatedAt);
  }
  async deleteDraft(operatorId: string, scope: string): Promise<void> {
    return this.drafts.deleteDraft(operatorId, scope);
  }

  // ── Agent dashboard (profile / metrics / sessions / context) ─────────────────
  // Pure file-system + container-stats reads — never belonged in a messaging
  // gateway. Moved to AgentDashboardService (WS-CONTAINER PR8f); public
  // methods stay here as 1-line delegators for the AgentMessagingGateway
  // interface contract.
  async getAgentProfile(agentId: string): Promise<AgentProfile> {
    return this.dashboard.getAgentProfile(agentId);
  }
  async getAgentSessions(agentId: string): Promise<SessionSummary[]> {
    return this.dashboard.getAgentSessions(agentId);
  }
  async getSessionContext(agentId: string, tid: string): Promise<ContextModel | null> {
    return this.dashboard.getSessionContext(agentId, tid);
  }
  async getAgentMetrics(agentId: string): Promise<AgentMetrics> {
    return this.dashboard.getAgentMetrics(agentId);
  }
  async getAgentLedger(agentId: string, limit = 300): Promise<LedgerEntry[]> {
    return this.dashboard.getAgentLedger(agentId, limit);
  }
  async clearSession(agentId: string, tid: string): Promise<void> {
    return this.dashboard.clearSession(agentId, tid);
  }

  /** Operator (human-in-the-loop) resolution of an approval.
   *
   *  Two paths:
   *  - HIRE-flagged approval → delegates to HireFlowCoordinator (PR1.6).
   *    The coordinator materializes the HireRequest aggregate (idempotent),
   *    runs the lifecycle (APPROVED → PROVISIONING → ACTIVE/BLOCKED/FAILED
   *    or DENIED), publishes NATS state events at every transition, and
   *    returns a short structured notice for the requester's inbox. The
   *    pre-PR1 prompt-engineered "PLEASE call oracle.suggest_connector"
   *    instruction is GONE — connector cards now appear deterministically
   *    via PR4's HireBlockedHandler subscribing to BLOCKED_FLEET_DORMANT.
   *  - Non-hire approval → original inline KV flip + notify (untouched).
   */
  // APPROVAL-SOTA ④ — resolveApproval delegator removed (one resolve endpoint, on workspaces-api PG).

  /** AGENT-TOOL-PLANE.md §13 Phase 15 — answer a pending `ask_user` widget. D-ASK-3 first-click
   *  -wins enforced via JetStream KV CAS on the AGENT_ASKS bucket. On a fresh answer, publishes a
   *  `user_answer` inbox envelope to the asker's thread; on a replay (second click after the
   *  first won), returns `{changed:false}` with the current state — never throws. */
  async answerAsk(askId: string, value: unknown, declined: boolean, by: string): Promise<{ changed: boolean; askerAgentId: string; thread: string | undefined; status: 'answered' | 'declined' | 'already_resolved' }> {
    const wsId = this.wsId();
    const kv = await this.kv.asks(wsId);
    const entry = await kv.get(kvKey(wsId, askId));
    if (!entry || entry.operation === 'DEL' || entry.operation === 'PURGE' || !entry.value || entry.value.length === 0) {
      throw new Error(`No ask ${askId}`);
    }
    const ask = JSON.parse(this.sc.decode(entry.value));
    if (ask.status !== 'pending') {
      // Already-answered → idempotent return; the operator's second click resolves to no-op.
      return {
        changed: false,
        askerAgentId: String(ask.askerAgentId),
        thread: ask.askerThread ? String(ask.askerThread) : undefined,
        status: 'already_resolved',
      };
    }

    const nextStatus = declined ? 'declined' : 'answered';
    const updated = {
      ...ask,
      status: nextStatus,
      answer: { value: declined ? null : value, by, at: Date.now() },
    };
    try {
      await kv.update(kvKey(wsId, askId), this.sc.encode(JSON.stringify(updated)), entry.revision);
    } catch {
      // CAS conflict — another operator clicked first. Re-read + return as already_resolved.
      const refreshed = await kv.get(kvKey(wsId, askId));
      const cur = refreshed && refreshed.value && refreshed.value.length > 0
        ? JSON.parse(this.sc.decode(refreshed.value))
        : ask;
      return {
        changed: false,
        askerAgentId: String(cur.askerAgentId),
        thread: cur.askerThread ? String(cur.askerThread) : undefined,
        status: 'already_resolved',
      };
    }

    // ASK-STATEFUL (2026-06-14) — flip the LIVING elicit widget to its answered state durably. The
    // AGENT_ASKS KV (above) has a 5-min TTL, so it can't be the FE's source of truth for "already
    // answered" after the operator navigates away and back. AGENT_WIDGETS is persistent, so we write
    // a v2 doc with the card.elicit block's `answered_status` + `answer_value` set; BoardService's KV
    // watch fans it out as a `kind:'widget'` push (in-session) and the FE's useChannelWidgetLiveness
    // hydrate restores it on reload — the same overlay mechanism the living connect card uses. The
    // v1 doc was registered by `ask_user` (mcp-agent-server). Best-effort: the answer is already
    // committed + published below, so a widget-flip hiccup must not fail the answer.
    try {
      const widgetsKv = await this.kv.widgets(wsId);
      const wEntry = await widgetsKv.get(kvKey(wsId, askId));
      if (wEntry && wEntry.operation !== 'DEL' && wEntry.operation !== 'PURGE' && wEntry.value && wEntry.value.length > 0) {
        const stored = JSON.parse(this.sc.decode(wEntry.value)) as { doc?: { blocks?: unknown[] }; version?: number };
        const doc = stored?.doc;
        if (doc && Array.isArray(doc.blocks)) {
          const blocks = doc.blocks.map((b) => {
            const blk = b as { type?: string };
            return blk && blk.type === 'card.elicit'
              ? { ...blk, answered_status: declined ? 'declined' : 'answered', answer_value: declined ? null : value }
              : b;
          });
          const nextVersion = (stored.version || 1) + 1;
          await widgetsKv.put(
            kvKey(wsId, askId),
            this.sc.encode(JSON.stringify({ ...stored, doc: { ...doc, blocks }, version: nextVersion, updatedAt: Date.now() })),
          );
        }
      }
    } catch (err) {
      logger.warn(`answerAsk widget flip failed for ${askId}`, err);
    }

    // Publish the user_answer inbox envelope. `from: 'system.ask'` follows the system.* sender
    // convention; `wakeAuthorized:true` ensures a resting agent wakes to read its answer.
    // `type:'user_answer'` lets the worker format the inbox message as a typed answer block
    // rather than ambient prose (Phase 15 envelope variant in shared/inboxEnvelope).
    try {
      const ws = await this.pool.get(wsId);
      const summary = declined
        ? `Operator skipped the question.`
        : `Operator answered: ${typeof value === 'string' ? value : JSON.stringify(value)}`;
      // The askerChannelId is what `ask_user` stamped on the KV record at create time. Without it
      // the agent receives a typed envelope it can't route a reply to (admin-turn path emits
      // channelId=null → reply_post_gate skips). Carrying it lets the worker tell the model
      // "respond in <channel>" and the reply-as-text path knows the publish target.
      const channelId = updated.askerChannelId
        ? String(updated.askerChannelId)
        : undefined;
      // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-6 — the operator who ANSWERED is the
      // acting principal for the turn this wakes. Mint the server-trusted X-Waker-Assertion
      // (bound to {workspace, asker agent, this human}) so the agent may use the answering
      // human's PERSONAL connectors while acting on the answer — and no other member's.
      // `by` is requireOperator().principalId (a canonical principals.id). Best-effort +
      // fail-closed: unmintable ⇒ no assertion ⇒ workspace-scope connectors only.
      const actingPrincipalId = by && this.isHuman(by) ? by : undefined;
      const wakerAssertion = actingPrincipalId
        ? await this.wakerMinter.mint(actingPrincipalId, updated.askerAgentId, wsId).catch(() => undefined)
        : undefined;
      const message = {
        id: uuidv4(),
        from: 'system.ask',
        to: updated.askerAgentId,
        threadId: updated.askerThread
          ? `${updated.askerAgentId}.t.${updated.askerThread}`
          : ['system.ask', updated.askerAgentId].sort().join('.'),
        content: summary,
        timestamp: new Date().toISOString(),
        wakeAuthorized: true as const,
        ...(updated.askerThread ? { thread: updated.askerThread } : {}),
        type: 'user_answer' as const,
        askId,
        value: declined ? null : value,
        ...(channelId ? { channelId } : {}),
        ...(updated.question ? { askQuestion: String(updated.question) } : {}),
        // D-CPBH-6 — advisory acting principal + server-signed assertion (the only trusted value).
        ...(actingPrincipalId ? { actingPrincipalId } : {}),
        ...(wakerAssertion ? { wakerAssertion } : {}),
        // SECURITY (inbox-authority) — this is a PRIVILEGED envelope on three counts: `from:
        // system.ask`, `wakeAuthorized`, and `type: user_answer`. Bind all of them (+ the askId so
        // an answer signature can't be replayed onto a different ask) so the worker honors the typed
        // user_answer handling + wake; a peer can't forge an operator answer (no signing key).
        // Best-effort: no key ⇒ unsigned ⇒ worker fail-closes to no-privilege (delivery unaffected).
        ...((sig) => sig ? { authoritySig: sig } : {})(trySignInboxAuthority('runtime-api', {
          workspaceId: wsId, from: 'system.ask', to: updated.askerAgentId,
          type: 'user_answer', wakeAuthorized: true, askId,
        })),
      };
      const payload = this.sc.encode(JSON.stringify(message));
      await jsPublishWithTrace(ws.jetstream(), `t.${wsId}.agents.inbox.${updated.askerAgentId}`, payload);
    } catch (err) {
      // Best-effort: KV write is the source of truth. If publish fails, the operator's answer
      // is recorded but the agent doesn't wake — they'll see it on the next inbox poll. Log
      // through the gateway's logger so the failure shows up in observability.
      logger.warn(`answerAsk publish failed for ${askId}`, err);
    }

    return {
      changed: true,
      askerAgentId: String(updated.askerAgentId),
      thread: updated.askerThread ? String(updated.askerThread) : undefined,
      status: nextStatus,
    };
  }

  /**
   * Operator (human-in-the-loop) edit of a task: move it between states (drag-drop) or change fields.
   * Revision-checked so it never silently clobbers a concurrent agent write. Appends a `by:operator`
   * log entry, posts a notice into the task's linked channel, and pings the owning agent's inbox.
   */
  async updateTask(
    id: string,
    patch: Partial<Pick<Task, 'state' | 'title' | 'details' | 'priority' | 'owners' | 'reviewers' | 'dependsOn'>>,
    by: string
  ): Promise<Task> {
    return this.board.updateTask(id, patch, by);
  }

  // Operator seeds a board task/epic (HITL, D-SOP board): reuses the BoardService writer with the
  // operator as createdBy; channelId defaults to the GLOBAL board. The board KV watcher relays it
  // to the UI live. The fleet then decomposes + claims (seed-anywhere → whoever-claims-decomposes,
  // backstopped by stall escalation D-SOP-3 if it sits unclaimed).
  async createTask(input: { title: string; details?: string; acceptance?: string[]; channelId?: string; priority?: 'low' | 'medium' | 'high'; parentTaskId?: string; dependsOn?: string[]; goalId?: string }, by: string): Promise<Task> {
    return this.board.createTask(input, by);
  }

  async startWorkflow(input: { title: string; details?: string; channelId?: string }): Promise<Workflow> {
    return this.board.startWorkflow(input);
  }

  async listWorkflows(): Promise<Workflow[]> {
    return this.board.listWorkflows();
  }

  private async handleAgentChannelReply(
    channelId: string,
    from: string,
    content: string,
    opts: {
      rootId?: string;
      broadcast?: boolean;
      runId?: string;
      traceId?: string;
      messageId?: string;
      inboundThreadId?: string;
      widget?: unknown;
      structuredMentions?: ReadonlyArray<string>;
      correctsId?: string; // MESSAGE-CORRECTION-SPEC — agent self-correction back-pointer
      model?: string;  // 🧭 AUTO MODEL ROUTING — which model wrote this reply (auto mode)
      effort?: string;
    } = {},
  ): Promise<void> {
    // P5 — resolve via the RELAY path (workspace-scoped, NOT privacy-fenced): the relay runs under
    // the SYSTEM_BOARD_SENDER operator, not the member agent, so the per-viewer fence would wrongly
    // drop a member agent's reply. Membership is re-checked below against the explicit `from` sender.
    const channel = await this.channels.resolveChannelForRelay(channelId);
    if (!channel) {
      // Silent drop here was the prime suspect for "ask_user widget never appears" — the relay
      // already consumed the JetStream message and (per the wrapping consumeJetStream) will ack
      // on return. Surface the drop so an unresolved channelId is debuggable.
      if (opts.widget !== undefined) {
        logger.warn('handleAgentChannelReply.widget.dropped', {
          reason: 'resolveChannel returned null',
          wsId: this.wsId(),
          channelId,
          from,
          messageId: opts.messageId,
        });
      }
      return;
    }
    // P5 private-channel WRITE fence — a non-member agent must not inject a message into a locked
    // channel (its own message would be visible to members via canViewMessage's author-sees-own rule).
    // Drop it the same way a paused-workspace write is dropped.
    if (channel.private && !isChannelMember(channel, from)) return;
    // Agent NATS writes bypass HTTP; gate at the consumer.
    // RLS scope (MESSAGING-DELIVERY §F1): the channel-relay consumer wraps this in operatorContext only,
    // which sets NO DB RLS context — a context-less getKillswitch under FORCE RLS sees 0 rows → null →
    // fail-OPEN (a paused workspace's agent output would NOT be dropped). runInWorkspace binds
    // app.current_workspace so the FORCEd workspaces_select policy permits the read.
    const ks = await this.db.runInWorkspace({ workspaceId: this.wsId() }, () => getKillswitch(this.db, this.wsId())).catch(() => null);
    if (ks?.paused) {
      this.emitChannelMessage(this.wsId(), channelId, {
        kind: 'system', id: uuidv4(), channelId, timestamp: new Date().toISOString(),
        event: 'paused_drop', actorId: from, targetIds: [],
        detail: { reason: ks.reason ?? '' },
      } as SystemMessage);
      return;
    }
    const { rootId, broadcast, runId, traceId, messageId, inboundThreadId, widget, structuredMentions, correctsId, model: replyModel, effort: replyEffort } = opts;
    // next-UX P1 (S1) — clamp the agent's scoping request: an agent may scope ONLY to itself +
    // its acting principal (anything wider = a covert channel hiding content from the operator);
    // an autonomous turn (no acting principal) cannot scope at all. Narrow-only, never widen.
    // P5 — in a PRIVATE channel the member-set stamp overrides the clamp (same as the operator path),
    // so a member agent's reply is visible to the channel's members and nobody else.
    const audience = channel.private
      ? privateChannelAudience(channel, from)
      : clampAudience(
          (opts as { audienceHint?: unknown }).audienceHint,
          { senderId: from, senderIsHuman: false, actingPrincipalId: (opts as { actingPrincipalId?: string }).actingPrincipalId },
        );
    // MENTIONS-PROTOCOL D-MEN-2 + D-MEN-3: resolve against the FULL workspace roster (not channel
    // members), merging the agent's structured `mentions` (D-MEN-3) with body-parse so cross-channel
    // `@nomik` lands even if Nomik isn't a member, and alias-drift can't silently misroute.
    const mentions = await this.mentions.resolveFor(content, structuredMentions, channel);
    // Embed the turn that produced this reply, so the inline trace is durable in the
    // transcript (no reconstruction needed for channel replies on reload). Per-thread snapshot
    // (D-ACT-TRACE-PERTHREAD): pass the inbound's worker-tid so we don't pick up the wrong
    // turn's trace when this agent has concurrent turns on other threads.
    const trace = this.tracker.snapshot(from, inboundThreadId);
    const message: ChannelMessage = {
      // Preserve the worker-emitted message id so live emit + durable copy + runId binding all
      // reference the SAME id end-to-end. Generating a fresh uuid here (the prior behavior) made
      // the agent's view of its own message id diverge from the persisted one.
      id: messageId ?? uuidv4(),
      channelId, from, fromAlias: this.aliasOf(from), mentions, content,
      timestamp: new Date().toISOString(),
      trace,
      ...(runId ? { runId } : {}),
      ...(traceId ? { traceId } : {}),
      ...(rootId ? { threadRootId: rootId } : {}),
      ...(rootId && broadcast ? { broadcast: true } : {}),
      ...(widget !== undefined ? { widget } : {}),
      ...(correctsId ? { correctsId } : {}), // MESSAGE-CORRECTION-SPEC
      ...(audience ? { audience } : {}), // next-UX P1 (S1) — clamped above, never raw
      ...(replyModel ? { model: replyModel } : {}),   // 🧭 AUTO MODEL ROUTING — which model wrote this
      ...(replyEffort ? { effort: replyEffort } : {}),
    };
    const wsConn = await this.pool.get(this.wsId());
    const js = wsConn.jetstream();
    const sc = wsConn.sc;

    // A thread reply routes through the shared helper (budgeted to bound agent↔agent loops).
    if (rootId) {
      await this.routeThreadReply(channel, message, { budgeted: true });
      return;
    }

    // INCIDENT-2026-05-28-AGENT-DM-REPLY-LOST-ON-REFRESH: DM main-transcript writes MUST land on
    // the same subject the read path pulls from. ChannelService.getChannelMessages for `dm.<a>.<b>`
    // routes through ConversationService.getConversation → MESSAGES_STREAM at dmSubject(a,b). If we
    // publish on channelSubject(`dm.<a>.<b>`) → AGENT_CHANNELS instead, the reply lives forever in
    // a stream nobody reads from for DMs; the live emit makes it look successful until refresh.
    // Mirrors the operator-side branch in postToChannel:1240. The mention-cascade tail below is for
    // group/global @mentions — DMs are 2-party, so no fan-out is needed.
    if (channel.kind === 'dm') {
      const otherParty = channel.members.find((m) => m.id !== from)?.id;
      if (otherParty) {
        await this.publishTranscript(js, sc, this.dmSubject(from, otherParty), message);
        this.emitChannelMessage(this.wsId(), channelId, message);
        return;
      }
      // Defensive: malformed DM channel (self-DM or member resolution failed). Fall through to the
      // channelSubject path below so the live emit still fires and the failure is at least visible
      // in the activity feed rather than silently dropped.
      logger.warn('handleAgentChannelReply: DM channel missing other-party member; falling back to channelSubject publish', { channelId, from, members: channel.members.map((m) => m.id) });
    }

    await this.publishTranscript(js, sc, this.channelSubject(channelId), message);
    this.emitChannelMessage(this.wsId(), channelId, message);

    // A directed @mention in an agent's reply is an explicit, intentional TRIGGER — deliver it to
    // the mentioned peer's inbox so it becomes their next turn (cross-channel and all). Bounded by
    // cascadeBudget to stop runaway loops. MENTIONS-PROTOCOL D-MEN-4: a non-member mentioned under
    // `auto-add` is added to the channel; under `reject` the agent's reply errors at send time (the
    // worker sees a tool error and can adjust). Default (`deliver-only`) records a `mention_pulled_in`
    // system row in the channel for visibility.
    if (!channel.quiet && mentions.length) {
      const mentionedAgentIds = mentions.filter((r) => r.kind === 'agent').map((r) => r.id);
      const memberAgentIds = new Set(channel.members.filter((m) => m.kind === 'agent').map((m) => m.id));
      const nonMemberMentions = mentionedAgentIds.filter((id) => !memberAgentIds.has(id) && id !== from);
      const policy: ChannelMentionPolicy = channel.policy.mentionPolicy ?? 'deliver-only';
      if (nonMemberMentions.length && policy === 'reject') {
        // Agent reply path can't throw to the worker mid-relay; record the rejection + drop the
        // non-member targets. The agent will see the lost mention in its own activity trace.
        logger.warn('agent @mention rejected by mentionPolicy', { channelId, ids: nonMemberMentions });
      } else if (nonMemberMentions.length && policy === 'auto-add') {
        await this.channels.addAgentsToChannel(channel.id, nonMemberMentions).catch((err) => {
          logger.warn('mentionPolicy auto-add failed (agent reply)', { channelId: channel.id, ids: nonMemberMentions, err: String(err) });
        });
      } else if (nonMemberMentions.length) {
        await this.emitSystemMessage(channel.id, 'mention_pulled_in', from, nonMemberMentions);
      }
      const validTargets = policy === 'reject'
        ? mentionedAgentIds.filter((id) => memberAgentIds.has(id))
        : mentionedAgentIds;
      const targets = validTargets.filter((id) => id !== from).slice(0, channel.policy.maxFanout);
      const granted = this.cascade.spend(this.wsId(), targets.length);
      if (granted < targets.length) logger.warn('cascade_budget_truncated', { wsId: this.wsId(), channelId, path: 'mention', requested: targets.length, granted });
      const budgeted = targets.slice(0, granted);
      if (budgeted.length) {
        // D-NLD-1 (AGENT-NATS-PROTOCOL §14): every @mention wakes a resting target regardless of
        // sender role. A direct address is intent to engage — wake → read → respond. The wake intent
        // now RIDES the envelope (wakeAuthorized) so it can't be lost in the wakeViaControl race
        // (MESSAGING-DELIVERY-AUDIT §F3); wakeViaControl stays for the hibernated-container case.
        for (const id of budgeted) if (this.roster.isResting(this.wsId(), id)) this.controlPlane.wakeViaControl(id, from);
        this.delivery.fireDeliver(channel, budgeted, content, { messageId: message.id, mentions: message.mentions, senderId: from, wakeAuthorized: true, ...(message.audience ? { audience: message.audience } : {}) });
      }
    }
  }

  /** Per-message handler for InboxIngestConsumer — killswitch gate + durable thread-publish +
   *  live emit. Builds the re-emit ChannelMessage from the inbox envelope; the consumer side already
   *  filtered to agent-authored DMs and reconstructed channelId / thread / from / to. */
  private async handleInboxIngestDm(env: InboxIngestEnvelope): Promise<void> {
    const { wsId, channelId, from, to, thread, inbound } = env;
    // RLS scope (MESSAGING-DELIVERY §F1) — same as handleAgentChannelReply: inbox-ingest runs without a
    // DB RLS context, so wrap so getKillswitch can see the row (else fail-open on a paused workspace).
    const ks = await this.db.runInWorkspace({ workspaceId: wsId }, () => getKillswitch(this.db, wsId)).catch(() => null);
    if (ks?.paused) {
      this.emitChannelMessage(wsId, channelId, {
        kind: 'system', id: uuidv4(), channelId, timestamp: new Date().toISOString(),
        event: 'paused_drop', actorId: from, targetIds: [to],
        detail: { reason: ks.reason ?? '' },
      } as SystemMessage);
      return;
    }
    // The DM is written by the sending agent (not relayed here), so attach the producing turn from
    // the live tracker (reconstructed from AGENT_ACTIVITY on reload).
    const message: ChannelMessage = {
      id: (inbound.id as string | undefined) ?? uuidv4(),
      channelId,
      from,
      fromAlias: this.aliasOf(from),
      // A direct agent→human DM addresses that human → notify like an @mention. The structured ref
      // carries source:'structured' because the routing intent is the DM envelope itself (no body
      // parse needed).
      mentions: [{ kind: 'human', id: to, alias: this.aliasOfId(to), source: 'structured' }],
      content: String(inbound.content ?? ''),
      timestamp: (inbound.timestamp as string | undefined) ?? new Date().toISOString(),
      // Carry the producing turn's runId (AGENT-TURN-AND-ORDERING.md §4) so the live emit and the
      // persisted transcript copy share it → exact trace binding on reload.
      ...(inbound.runId ? { runId: String(inbound.runId) } : {}),
      // Q4 (AGENT-NATS-PROTOCOL §12): forward the cross-hop traceId from the inbox envelope onto the
      // ChannelMessage so the UI timeline can group a delegate/automation → reply chain across
      // multiple agents/turns into one trace. Same id later doubles as OTel.
      ...(inbound.traceId ? { traceId: String(inbound.traceId) } : {}),
      // Per-thread tracker snapshot (D-ACT-TRACE-PERTHREAD) — pass the worker tid so we get THIS
      // turn's trace, not a sibling turn's that happened to finish more recently.
      trace: this.tracker.snapshot(from, inbound.threadId ? String(inbound.threadId) : undefined),
      ...(thread ? { threadRootId: thread } : {}),
      // 🧭 AUTO MODEL ROUTING — carry the producing model + effort onto the DM transcript copy so the
      // model badge shows on agent→human DMs too (the agent's publishInbox stamps it on the envelope).
      ...((inbound.model as string | undefined) ? { model: String(inbound.model) } : {}),
      ...((inbound.effort as string | undefined) ? { effort: String(inbound.effort) } : {}),
    };
    // A threaded DM reply is stored on the DM's .t.<root> sub-subject (kept off the main DM); the
    // single emit carries threadRootId so the UI routes it into the thread panel.
    if (thread) {
      const wsConn = await this.pool.get(wsId);
      await this.publishTranscript(wsConn.jetstream(), wsConn.sc, buildThreadSubject(wsId, channelId, thread), message);
    }
    this.emitChannelMessage(wsId, channelId, message);
  }

  // ── live feeds ──────────────────────────────────────────────────────────────
  // The teardown returns SYNCHRONOUSLY (it's the disposer the caller stores); the underlying
  // subscribe is async because the pool may lazy-open the workspace's connection on first call.
  subscribeActivity(agentId: string, listener: ActivityListener): () => void {
    // R19 — N browser sessions watching the same agent share ONE NATS subscription.
    const wsId = this.wsIdFor(agentId);
    const key = `activity:${wsId}:${agentId}`;
    let entry = this.sharedActivitySubs.get(key);
    if (!entry) {
      entry = { listeners: new Set() };
      this.sharedActivitySubs.set(key, entry);
      // Open the underlying NATS sub asynchronously. Frames arriving before the
      // sub is open are not possible — the iterator is created with the sub.
      let cancelled = false;
      (async () => {
        const ws = await this.pool.get(wsId);
        if (cancelled || !this.sharedActivitySubs.has(key)) return;
        const sc = ws.sc;
        const sub = ws.connection().subscribe(buildActivitySubject(ws.workspaceId, agentId));
        entry!.sub = sub;
        entry!.teardown = () => { try { sub.unsubscribe(); } catch { /* gone */ } };
        try {
          for await (const m of sub) {
            const line = sc.decode(m.data);
            // Snapshot listeners before iterating — a listener removing itself
            // mid-iterate would mutate the Set otherwise.
            const listeners = [...entry!.listeners];
            for (const l of listeners) {
              try { l(line); } catch { /* keep loop alive */ }
            }
          }
        } catch { /* sub ended */ }
      })().catch((err) => {
        cancelled = true;
        this.sharedActivitySubs.delete(key);
        logger.warn(`subscribeActivity[${agentId}] failed`, err);
      });
    }
    entry.listeners.add(listener);
    return () => {
      const e = this.sharedActivitySubs.get(key);
      if (!e) return;
      e.listeners.delete(listener);
      if (e.listeners.size === 0) {
        this.sharedActivitySubs.delete(key);
        e.teardown?.();
      }
    };
  }

  // Wave D — workspace-wide activity tap with channel-scope filter. Replaces
  // N per-agent sockets with ONE per-channel socket on the frontend
  // (`useChannelTimeline`). The worker stamps `channel` on every event payload
  // (agent-worker.ts:1283 D-ACT-CHANNEL-SCOPE), so server-side filtering is a
  // single `JSON.parse` + string compare per event. Channel-less lifecycle
  // events (worker_start / persona_* / runtime_identity) pass through too,
  // matching the per-agent endpoint's behavior.
  subscribeChannelActivity(workspaceId: string, channelId: string, listener: ActivityListener): () => void {
    // R19 — N browser sessions watching ANY channel in the same workspace share ONE
    // wildcard NATS subscription. The per-channel filter runs inside each listener
    // (captured below). Prior code opened one wildcard sub per browser session →
    // O(sessions) duplicated server-side state for the same fan-out.
    const key = `channelActivity:${workspaceId}`;
    const passes = makeActivityChannelFilter(channelId);
    const filtered: ActivityListener = (line) => {
      if (passes(line)) listener(line);
    };
    let entry = this.sharedActivitySubs.get(key);
    if (!entry) {
      entry = { listeners: new Set() };
      this.sharedActivitySubs.set(key, entry);
      let cancelled = false;
      (async () => {
        const ws = await this.pool.get(workspaceId);
        if (cancelled || !this.sharedActivitySubs.has(key)) return;
        const sc = ws.sc;
        // Wildcard: `t.<wsId>.agents.activity.>`. WS-ISO account boundary scopes
        // this to the workspace — no cross-tenant leak.
        const sub = ws.connection().subscribe(`t.${workspaceId}.agents.activity.>`);
        entry!.sub = sub;
        entry!.teardown = () => { try { sub.unsubscribe(); } catch { /* gone */ } };
        try {
          for await (const m of sub) {
            const line = sc.decode(m.data);
            const listeners = [...entry!.listeners];
            for (const l of listeners) {
              try { l(line); } catch { /* keep loop alive */ }
            }
          }
        } catch { /* sub ended */ }
      })().catch((err) => {
        cancelled = true;
        this.sharedActivitySubs.delete(key);
        logger.warn(`subscribeChannelActivity[${workspaceId}:${channelId}] failed`, err);
        Sentry.captureException(err, { tags: { path: 'channelActivity.subscribe', wsId: workspaceId, channelId } });
      });
    }
    entry.listeners.add(filtered);
    return () => {
      const e = this.sharedActivitySubs.get(key);
      if (!e) return;
      e.listeners.delete(filtered);
      if (e.listeners.size === 0) {
        this.sharedActivitySubs.delete(key);
        e.teardown?.();
      }
    };
  }

  subscribeChannel(workspaceId: string, channelId: string, listener: ChannelMessageListener): () => void {
    const key = this.channelListenerKey(workspaceId, channelId);
    let set = this.channelListeners.get(key);
    if (!set) {
      set = new Set();
      this.channelListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const s = this.channelListeners.get(key);
      if (!s) return;
      s.delete(listener);
      if (s.size === 0) this.channelListeners.delete(key);
    };
  }

  subscribeEvents(listener: (event: AgentEvent) => void): () => void {
    const handler = (event: AgentEvent) => listener(event);
    this.emitter.on('event', handler);
    return () => this.emitter.off('event', handler);
  }

  /**
   * AGENT-RUNTIME-IMAGE-VERSIONING.md §8 — fan-out a `latest_image_updated`
   * AgentEvent so every connected workspace-web client invalidates its
   * agent-profile cache and re-renders the drift surface. Called by
   * RuntimeBuildService's onChange after `POST /runtime/build/refresh`.
   *
   * Detail payload mirrors the spec §10 `LatestImageUpdatedDetail`:
   * `{ latestImage: ImageIdentity }`.
   */
  broadcastLatestImageUpdated(latestImage: import('../../domain/messaging/AgentProfile').ImageIdentity): void {
    this.emitter.emit('event', {
      ts: new Date().toISOString(),
      kind: 'activity',
      event: RUNTIME_IMAGE_EVENT.LATEST_UPDATED,
      detail: { latestImage },
    } as AgentEvent);
  }

  /**
   * AGENT-RUNTIME-IMAGE-VERSIONING.md §6.2 — compare the worker's in-container
   * self-report against the host-side OCI labels we captured at session create
   * time (persisted on the Sandbox row). Any divergence in semver / gitSha /
   * builtAt signals a broken build pipeline (ENV vs LABEL drift) or a tampered
   * image — emit `runtime_identity_mismatch` so the operator notices. Silent
   * when the sandbox row has no captured identity yet (first session of a
   * pre-migration sandbox; the row gets back-filled on the next session-create).
   */
  private async assertImageIdentityMatch(agentId: string, we: { sandboxId?: string; semver?: string; gitSha?: string; builtAt?: string }): Promise<void> {
    if (!this.sandboxRepository) return;
    // Prefer the EXACT sandbox row when the worker self-reports its sandboxId
    // (worker reads `process.env.SANDBOX_ID` on boot). Falls back to most-recent-
    // by-agent for older worker images that don't carry the field, so a fleet
    // mid-rolling-upgrade still validates correctly.
    let captured: import('../../domain/messaging/AgentProfile').ImageIdentity | undefined;
    if (we.sandboxId) {
      try {
        const { createSandboxId } = await import('../../domain/entities/Sandbox');
        const exact = await this.sandboxRepository.findById(createSandboxId(we.sandboxId)).catch(() => null);
        captured = exact?.imageIdentity;
      } catch {
        // invalid sandboxId format (e.g. legacy non-UUID) → fall through to agentId lookup
      }
    }
    if (!captured) {
      const sandboxes = await this.sandboxRepository.findByAgentId(agentId).catch(() => []);
      captured = sandboxes[0]?.imageIdentity;
    }
    if (!captured) return; // host-side identity not yet captured — equality check is moot
    const reported = { semver: we.semver ?? '', gitSha: we.gitSha ?? '', builtAt: we.builtAt ?? '' };
    if (
      reported.semver === captured.semver &&
      reported.gitSha === captured.gitSha &&
      reported.builtAt === captured.builtAt
    ) return;
    logger.warn(`runtime_identity_mismatch agent=${agentId} captured=${captured.semver}+${captured.gitSha} reported=${reported.semver}+${reported.gitSha}`);
    this.emitter.emit('event', {
      ts: new Date().toISOString(),
      kind: 'activity',
      agentId,
      event: RUNTIME_IMAGE_EVENT.IDENTITY_MISMATCH,
      detail: { captured, reported },
    } as AgentEvent);
  }

  // Emit a channel message to live subscribers AND (for chat) mirror it to the global event trace.
  // System rows (member/title/policy/archive mutations) emit live so the UI updates without a
  // reload, but skip the AgentEvent mirror — the channel transcript itself is the audit surface
  // for those events; the global trace is for chat/board/approval/orchestration.
  private emitChannelMessage(workspaceId: string, channelId: string, message: ChannelMessage): void {
    // R18 — selective dispatch: only this channel's subscribers (vs prior broadcast).
    // §6a.3 — key is `${workspaceId}:${channelId}` so #general (channelId='global')
    // in workspace A's subscribers don't receive workspace B's #general traffic.
    const set = this.channelListeners.get(this.channelListenerKey(workspaceId, channelId));
    if (set && set.size > 0) {
      // PERF (PERF-HOT-PATH §5.1): serialize the wire frame ONCE per emit, not
      // once per subscriber. The envelope shape matches what AgentChannelWebSocketService
      // previously built per-client. Centralizing the stringify means a malformed
      // payload (e.g. BigInt in a widget) fails atomically instead of N× silent per
      // listener — durable JetStream copy is already published, REST reload self-heals.
      let rawFrame: string;
      try {
        rawFrame = JSON.stringify({ type: 'message', message });
      } catch (err) {
        logger.error('emitChannelMessage: payload serialize failed; durable copy already published, live drop', {
          workspaceId, channelId, messageId: (message as { id?: string }).id, err: String(err),
        });
        // Skip the listener loop but preserve the sidebar invalidation + event-trace mirror below.
        this.channels.invalidatePreview(workspaceId, channelId);
        return;
      }
      for (const listener of set) {
        try { listener(channelId, message, rawFrame); } catch { /* one bad subscriber must not silence others */ }
      }
    }
    // Drop the sidebar preview cache for this channel so the next listChannels
    // hit recomputes from NATS — chat messages immediately reflect in the
    // current process's sidebar preview without the 30s TTL lag. System rows
    // also invalidate so a member-add doesn't sit on a stale preview.
    this.channels.invalidatePreview(workspaceId, channelId);
    if (message.kind === 'system') {
      // Sidebar liveness: this row means a channel was created/renamed/archived or its membership
      // changed. Emit a membership-BLIND firehose signal — workspaceId + channelId + the system event
      // name ONLY, never the title/members/body. The events WS is workspace-GLOBAL (delivered to every
      // member's always-on socket regardless of channel membership), so a private channel's contents
      // must not ride it. The FE responds by invalidating ['channels']; that refetch (listChannels) is
      // server-side membership-scoped, so a non-member re-fetches and sees nothing new — the channelId
      // stays opaque. This is what makes an agent-created channel appear in the sidebar instantly
      // instead of waiting on the 60s safety-net poll. (The channel transcript still carries the full
      // system row to its own subscribers above — that path is the audit surface and is untouched.)
      this.emitter.emit('event', {
        ts: message.timestamp,
        kind: 'channel',
        workspaceId,
        channelId,
        event: message.event,
      } as AgentEvent);
      return;
    }
    this.emitter.emit('event', {
      ts: message.timestamp,
      kind: 'message',
      // BUG.2 fix-forward: human posts set agentId=undefined, so without workspaceId the
      // events WS fallback (resolver-by-agentId) can't recover the workspace → silent drop.
      workspaceId,
      agentId: this.isHuman(message.from) ? undefined : message.from,
      channelId,
      event: 'post',
      // Raw fields only — the frontend renders the one-liner against its own roster, per viewer.
      // Mentions ride here so the UI can notify the human when an @<displayName>/@you is used
      // (the events WS is always-on, so this works regardless of which channel they're viewing).
      // `threadRootId` (set on thread replies; absent on top-level posts) lets the sidebar live-bump
      // the aggregate Threads-inbox unread badge off this firehose instead of polling.
      // next-UX P1 (S10b) — the firehose is WORKSPACE-GLOBAL (every member's always-on event WS), so
      // it can't be per-viewer. A scoped message must emit TITLE-ONLY: no body, no mentions (both
      // would reach non-recipients). Recipients still get the full message via the channel WS/history
      // (S2/S3). Verified leaking before: a 160-char body slice + mentions hit the global WS.
      detail: message.audience?.mode === 'scoped'
        ? { from: message.from, threadRootId: message.threadRootId }
        : { mentions: message.mentions, from: message.from, content: sliceGraphemes(message.content, 160), threadRootId: message.threadRootId },
    } as AgentEvent);

    // NOTIFICATION-ENGINE — a HUMAN @mentioned in a channel gets a real notification
    // (push + email + inbox) TARGETED to them (payload.notifyUserIds → WS8 targeted
    // fan-out), so a mention reaches them even with the tab closed. Human mention ids
    // are user ids (see seedHumansFromDb). Skip self-mentions. Best-effort + fire-and-
    // forget off the hot path — the durable message + channel WS already carried the
    // content; this is only the off-app ping.
    const humanMentions = (message.mentions ?? [])
      .filter((m) => m.kind === 'human' && m.id !== message.from)
      .map((m) => m.id);
    if (humanMentions.length > 0) {
      void this.publishMentionReceived(workspaceId, channelId, message, humanMentions).catch(() => { /* best-effort */ });
    }
  }

  /** Publish a WS8 `mention.received.<ws>` envelope targeted to the mentioned
   *  human(s). The workspaces-api subscriber (sub `mention.>` on the same account)
   *  ingests it → render "<sender> mentioned you in #<channel>" → deep-link to the
   *  channel. Targeted via `notifyUserIds` so ONLY the mentioned people are notified,
   *  not every member. Title-only payload (no body) — the GDPR-minimal posture. */
  private async publishMentionReceived(
    workspaceId: string,
    channelId: string,
    message: { id?: string; from: string },
    humanMentionIds: string[],
  ): Promise<void> {
    const wsConn = await this.pool.get(workspaceId);
    if (!wsConn) return;
    // Resolve the channel title so the notification reads "X mentioned you in #Y"
    // (render reads payload.channel). Cheap KV read on this already-async best-effort
    // path; degrades to "X mentioned you" if it fails.
    const channel = await this.getChannel(channelId).catch(() => null);
    const ev = {
      type: 'mention.received',
      class: 'mention',
      workspaceId,
      actor: { type: this.isHuman(message.from) ? 'human' : 'agent', id: message.from },
      needs_judgment: true,
      priority: 'normal',
      emittedAt: new Date().toISOString(),
      payload: {
        eventId: `mention:${message.id ?? `${channelId}:${Date.now()}`}`,
        fromDisplayName: this.aliasOf(message.from),
        channel: channel?.title,
        channelId,
        notifyUserIds: humanMentionIds,
      },
    };
    wsConn.connection().publish(`mention.received.${workspaceId}`, wsConn.sc.encode(JSON.stringify(ev)));
  }

  // ── activity history (AGENT_ACTIVITY) ────────────────────────────────────────
  // Public surface delegates to ActivityTraceService (WS-CONTAINER PR8h).
  // Private helpers (fetchActivityRaw / getAgentTurns / attachReconstructedTraces)
  // live there; ChannelDeps callback routes through `this.activity.X`.
  async getAgentActivity(agentId: string, opts: { limit?: number; sinceISO?: string } = {}): Promise<AgentEvent[]> {
    return this.activity.getAgentActivity(agentId, opts);
  }
  // Raw NDJSON lines for the activity WS backfill (replay-then-tail, App D.1).
  async getAgentActivityReplay(agentId: string, opts: { limit?: number; sinceISO?: string } = {}): Promise<string[]> {
    return this.activity.getAgentActivityReplay(agentId, opts);
  }
  // Wave D — workspace-wide activity replay filtered by channel, for the
  // backfill-on-connect of the new channel-scoped activity WS. Same App D.1
  // replay-then-tail contract as the per-agent endpoint.
  async getChannelActivityReplay(workspaceId: string, channelId: string, opts: { limit?: number; sinceISO?: string } = {}): Promise<string[]> {
    return this.activity.getChannelActivityReplay(workspaceId, channelId, opts);
  }
  async getEvents(query: ActivityQuery): Promise<AgentEvent[]> {
    return this.activity.getEvents(query);
  }

  // WS3 — pause every agent in a workspace by writing the cost-cap HALT stamp to the
  // workspace's AGENT_KILLSWITCH KV (`cost_paused` = epoch-ms until the cap window ends).
  // Every worker watches this key (the same proven, boot-durable path as the killswitch
  // `paused` flag) and refuses turns until the stamp passes, then self-resumes when the
  // window rolls.
  //
  // This REPLACES the old `set_thread_budget: 0` control broadcast, which never worked: the
  // worker's handler rejects `value <= 0` (an operator-typo guard), so the pause was silently
  // dropped and the hard cap never actually capped — agents kept spending past it. The KV path
  // is also durable (a worker booting after the pause seeds the right state), unlike the
  // ephemeral control broadcast.
  //
  // Called by CostCapHardSubscriber on cost.cap.hard. `untilMs` = the cap window's end;
  // 'lifetime' caps pass a far-future stamp = paused until cleared.
  async pauseWorkspaceAgents(wsId: string, untilMs: number): Promise<void> {
    const ksKv = await this.kv.killswitch(wsId);
    await ksKv.put('cost_paused', this.sc.encode(String(Math.floor(untilMs))));
  }

  /** Clear a cost-cap pause early — e.g. the operator raised the cap before the window rolled.
   *  (The window-bounded pause otherwise self-clears at the window boundary in the worker.) */
  async clearCostPause(wsId: string): Promise<void> {
    const ksKv = await this.kv.killswitch(wsId);
    await ksKv.put('cost_paused', this.sc.encode('0'));
  }
}
