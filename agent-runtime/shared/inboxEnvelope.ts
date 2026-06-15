// Shared inbox-envelope builder + publisher (D-RFS-2, 2026-05-28). The agent inbox envelope is the
// wire contract for EVERY agent→agent / agent→channel / agent→user message — it stamps trace ids,
// thread routing, mentions, wake-from-standby authorization, widget payloads, and broadcast flags.
//
// Originally lived only in mcp-agent-server.deliverToInbox (the `send_message` MCP tool's
// implementation). When D-RFS-2 made the worker post the model's text reply DIRECTLY (no
// send_message round-trip — see REPLY-FEEL-AND-STREAMING.md §2.1), the envelope had to be reachable
// from both packages. Inlining it would have created two drifting copies of a load-bearing routing
// contract (DM/thread/wake/mention all break silently on shape drift). This module is the one
// source of truth; both `mcp-agent-server/src/index.ts` and `agent-worker/src/agent-worker.ts`
// import it. Pure functions + a tiny capability ctx — no SDK-specific deps so it ships in either
// bundle (tsup picks it up via the relative import).
//
// Subject scheme (unchanged from the original deliverToInbox):
//   conversation copy → t.<workspaceId>.agents.dm.<a>.<b>   (sorted pair; NOT for threaded replies)
//   inbox             → t.<workspaceId>.agents.inbox.<to>   (always)
//
// 🚨 CALLER RESPONSIBILITY — `to` MUST CARRY ITS ROUTING PREFIX:
//   - channels  → 'channel.<id>'   (e.g. 'channel.grp-1234')
//   - DMs/peers → 'agent.<name>' or '<userId>' (per AGENT-NATS-PROTOCOL.md §3.1)
// The bridge channel-relay filters on `t.*.agents.inbox.channel.>` — a bare `<id>` (e.g. 'grp-1234')
// publishes to `t.<ws>.agents.inbox.grp-1234`, which does NOT match the filter → the message flows
// through the live activity stream but never reaches the relay → no durable ChannelMessage → reply
// vanishes on hard refresh. This module does NOT normalize for you (routing is a caller decision —
// DMs use a different prefix); see `agent-worker.ts` (text-reply path) and `mcp-agent-server.sendMessage`
// (tool path) for the prefix logic. Regression-pinned by `agent-worker/test/inbox-envelope-test.ts`
// ('BYPASSES the relay filter' case).

import { randomUUID } from 'node:crypto';
import { jsPublishWithTrace } from './sentryTrace';

/** Minimal capability surface — enough to build the envelope and publish, nothing more. The caller
 *  provides the live JetStream publisher + encoder, plus the immutable workspace/sender identity.
 *  `ensureStream` is intentionally a function (not a precondition) so each caller can plug in its
 *  own readiness pattern (mcp-agent-server uses a boolean flag; the worker uses the worker boot's
 *  stream-create step). The utility just awaits it before publishing. */
export interface InboxPublishCtx {
  /** JetStream publisher (`nc.jetstream()`'s `.publish` shape: subject + Uint8Array payload). */
  js: { publish: (subject: string, payload: Uint8Array, opts?: Record<string, unknown>) => Promise<unknown> };
  /** UTF-8 encoder (typically `nats.StringCodec().encode`). */
  enc: (s: string) => Uint8Array;
  /** Workspace ULID — namespaces every subject (multi-tenant isolation, WS-ISO §3). */
  workspaceId: string;
  /** This sender's agent ID (the `from` field on the envelope). */
  senderId: string;
  /** Idempotent stream-readiness hook (no-op once warm). */
  ensureStream: () => Promise<void>;
}

/** Optional fields a caller can set on a delivery. All optional; the envelope omits unset keys to
 *  preserve the historical wire shape (subscribers fall back to defaults on missing fields). */
export interface InboxDeliveryOpts {
  /** Thread root — when set, the envelope routes to the thread (`threadId = <to>.t.<thread>`) and
   *  the conversation-subject copy is SKIPPED (threaded replies aren't part of the main transcript;
   *  the channel-relay stores them on the `.t.<root>` sub-subject). */
  thread?: string;
  /** Mark as a broadcast (gateway fans out per routing). */
  broadcast?: boolean;
  /** Authorized DM wake-from-standby (D-NLD-1) — only a trusted sender should set true. */
  wakeAuthorized?: boolean;
  /** MENTIONS-PROTOCOL D-MEN-3 — structured mentions ride alongside the body. */
  mentions?: string[];
  /** Producing turn's runId (worker-injected via `asTools`) — links the message to its activity turn. */
  runId?: string;
  /** Cross-hop traceId (Q4 / AGENT-NATS-PROTOCOL §12) — propagates an upstream turn's trace id so a
   *  delegate/automation chain renders as ONE timeline. Doubles as the OTel trace id (R3). */
  traceId?: string;
  /** WS-CONNECTORS-MARKETPLACE — Block Kit widget payload (`@nomik/widgets/types` BlockKitDoc).
   *  Producer-validated; this module does not validate. */
  widget?: unknown;
  /** MESSAGE-CORRECTION-SPEC — id of a prior message this reply corrects. Stamped onto the persisted
   *  ChatMessage by the relay so the UI links the two; a correction never re-triggers delivery. */
  correctsId?: string;
  /** Typed inbox-message variant. When set, the consumer (the worker's inbox-receive loop) formats
   *  the message in the agent's context based on `type` instead of treating it as ambient prose.
   *  Members:
   *    - `'user_answer'`        — Phase 15 — the operator's answer to a prior `ask_user`.
   *    - `'approval_resolved'`  — APPROVAL-FLOW-REDESIGN v0.2 D-AP-12 / Phase γ — the operator's
   *                                resolve of a prior `approval_request`. Carries decision, the
   *                                resolver's principal id, optional reason, execution result (for
   *                                replayable typed actions the platform carried out — D-AG-5 /
   *                                D-AP-1), and failureDetail (when carry-out threw).
   *    - `'approval_expired'`   — APPROVAL-FLOW-REDESIGN v0.2 D-AP-12 — emitted by Phase θ's
   *                                expiry sweeper. Carries approvalId + expiredAt. Persona teaches
   *                                the agent: re-strategize within autonomy or surface to user.
   *  Back-compat preserved — old consumers ignore unknown keys. */
  type?: 'user_answer' | 'approval_resolved' | 'approval_expired';
  /** Phase 15 — when `type === 'user_answer'`, the askId of the resolved ask_user record. The
   *  agent correlates this with its pending [needs_user_input askId=...] state. */
  askId?: string;
  /** Phase 15 — when `type === 'user_answer'`, the answer's structured value (string | string[]
   *  | bool | composite-object) — validated server-side against the ask's inputType + schema. */
  value?: unknown;
  // ── Phase γ — approval_resolved / approval_expired typed-envelope fields ───
  /** When `type === 'approval_resolved' | 'approval_expired'`, the approval id the agent's prior
   *  `approval_request` was correlated by. The model switches on this to know WHICH of its pending
   *  approvals just resolved (closes the multi-pending-approvals A3 confusion). */
  approvalId?: string;
  /** When `type === 'approval_resolved'`, the operator's decision (`'approve' | 'deny'`). Typed —
   *  no prose parsing. */
  decision?: 'approve' | 'deny';
  /** When `type === 'approval_resolved'`, the resolver's principal id (`'human:<userId>'` or
   *  `'agent:<id>'` for the rare agent-side resolve). Display-friendly form is the consumer's job. */
  resolvedBy?: string;
  /** When `type === 'approval_resolved' && decision === 'deny'`, the free-text rationale the
   *  operator gave. Persona teaches: read it, drop the path, do not debate. */
  approvalReason?: string;
  /** When `type === 'approval_resolved' && decision === 'approve' && replayable action`, the
   *  platform's server-execute result (D-AG-5). The agent reads this and CONTINUES — the action
   *  already ran; no need to re-perform. JSON shape per connector adapter. */
  result?: unknown;
  /** When `type === 'approval_resolved' && decision === 'approve'` AND the platform carry-out
   *  threw, the free-text failure detail. The agent decides: retry with adjustment, escalate, or
   *  surface to user. */
  failureDetail?: string;
  /** When `type === 'approval_expired'`, the ISO timestamp the sweeper expired the approval. */
  expiredAt?: string;
  /** next-UX P2 NDB-2 (goal spine) — the goal this message serves. The worker snapshots it into the
   *  turn's run context (`ctx.currentGoalId`), from which asTools context-stamps the internal
   *  `goalId` field on goal-stamped tools — so board tasks / cost events / knowledge created by the
   *  recipient's turn attribute to the goal WITHOUT the model ever setting it (invariant #4).
   *  Producers: board-assignment notifies (a goal-linked task wakes its owner with the goal),
   *  agent→agent sends mid-goal-turn (cross-hop propagation, like traceId), workflow-step dispatch.
   *  Advisory correlation only — never an authorization input. */
  currentGoalId?: string;
  /** SECURITY-BEARING — inbox-authority signature (see InboxMessage.authoritySig). A trusted-service
   *  s2s JWT whose claims BIND the privileged envelope fields ({workspaceId, from, to, type,
   *  wakeAuthorized, approvalId, askId}). Producers of a PRIVILEGED envelope (`from: system.*` /
   *  operator / `wakeAuthorized` / typed approval/user_answer) mint it via `signInboxAuthority`
   *  (@nomik/platform) and attach it here; the in-sandbox worker verifies it via `verifyInboxAuthority`
   *  (agent-runtime/shared/inboxAuthority.ts) before honoring any privilege. A normal peer prose
   *  message leaves it unset (it asserts no authority and needs no signature). */
  authoritySig?: string;
  /** 🧭 AUTO MODEL ROUTING — the model + reasoning effort the producing turn ran on. Stamped onto
   *  the persisted ChatMessage by the relay so the chat history shows which model wrote each reply
   *  (the auto-mode visibility surface). Advisory display only. */
  model?: string;
  effort?: string;
}

/** The on-wire inbox envelope — historical shape from `mcp-agent-server.deliverToInbox` (the gateway
 *  / channel-relay / worker subscribers all depend on these keys; do not rename without coordinating
 *  every consumer). `content` is the user-visible text. Optional keys are omitted when unset. */
export interface InboxMessage {
  id: string;
  from: string;
  to: string;
  threadId: string;
  content: string;
  timestamp: string;
  runId?: string;
  traceId?: string;
  thread?: string;
  broadcast?: true;
  mentions?: string[];
  wakeAuthorized?: true;
  widget?: unknown;
  // MESSAGE-CORRECTION-SPEC — id of a prior message this one corrects (see InboxDeliveryOpts).
  correctsId?: string;
  // Typed-message variants — see InboxDeliveryOpts above for each member's semantics.
  type?: 'user_answer' | 'approval_resolved' | 'approval_expired';
  askId?: string;
  value?: unknown;
  // Phase γ — approval_resolved / approval_expired fields
  approvalId?: string;
  decision?: 'approve' | 'deny';
  resolvedBy?: string;
  approvalReason?: string;
  result?: unknown;
  failureDetail?: string;
  expiredAt?: string;
  // next-UX P2 NDB-2 — goal context for the recipient's turn (see InboxDeliveryOpts.currentGoalId).
  currentGoalId?: string;
  // 🧭 AUTO MODEL ROUTING — model + effort the producing turn ran on (see InboxDeliveryOpts).
  model?: string;
  effort?: string;
  // ── CONNECTOR-PRINCIPAL-BINDING §9.1 — the acting-principal (waker) the agent serves ──
  // Set directly on the wire by the producer (runtime-api's human→agent DM routing, site #7), NOT
  // via buildInboxEnvelope — so these live on the wire type, not InboxDeliveryOpts. (Agent-hop
  // propagation through the helper is a deferred follow-up; it will add the opts plumbing then.)
  /** ADVISORY display / mixed-batch-detection field — the human principal whose intent this message
   *  fulfills. NOT security-bearing: the resolver never trusts it; a compromised agent forging it
   *  gains nothing (scope is decided ONLY by `wakerAssertion`). Omitted for autonomous triggers
   *  (cron/alwaysOn — no human). The worker uses it to detect a coalesced mixed-principal batch
   *  (≥2 distinct acting principals in one turn ⇒ no assertion, fail-closed). */
  actingPrincipalId?: string;
  /** SECURITY-BEARING — a runtime-api-signed S2S token (the `X-Waker-Assertion`) bound to
   *  {workspaceId, agentPrincipalId, actingPrincipalId}. Minted by runtime-api (it holds the S2S
   *  key; the sandbox does NOT). The agent attaches it on the connector-action hop; workspaces-api
   *  verifies signature + workspace/agent binding (resolveActingPrincipal). A forged/self-published
   *  envelope can't produce a valid signature ⇒ connector calls resolve NULL (fail-closed). Bound to
   *  ONE agent — not reusable by a chained peer (cross-agent replay rejected). */
  wakerAssertion?: string;
  /** SECURITY-BEARING — inbox-authority signature. A trusted-service-signed s2s JWT whose claims
   *  BIND this envelope's PRIVILEGED fields ({workspaceId, from, to, type, wakeAuthorized, approvalId,
   *  askId}). Distinct from `wakerAssertion` (which proves the connector acting-principal): this
   *  proves a TRUSTED SERVICE — not the prompt-injected agent — asserted `from: system.*` /
   *  `wakeAuthorized` / a typed `approval_resolved` / `user_answer` etc. The in-sandbox worker
   *  verifies it (`verifyInboxAuthority`) on inbox intake and STRIPS the privilege when the signature
   *  is absent/invalid/replayed (fail-closed to untrusted prose). A normal peer prose message leaves
   *  it unset. See agent-runtime/shared/inboxAuthority.ts + packages/platform/.../inboxAuthority.ts. */
  authoritySig?: string;
}

/** Build the envelope without publishing — pure + deterministic-aside-from-id-and-clock. Exposed
 *  separately so tests can assert shape, and so callers that want to publish via a non-JetStream
 *  path (e.g. snapshot writers) can reuse the shape. */
export function buildInboxEnvelope(
  senderId: string,
  to: string,
  content: string,
  opts: InboxDeliveryOpts = {},
): InboxMessage {
  // D-ACT-TRACE-PERTHREAD: thread reply's tid is `${to}.t.${thread}`; non-thread is the sorted pair
  // of (sender, to) — the producing turn's tid that the bridge channel-relay matches on for trace
  // binding. Must match what the inbox subscriber expects; do not change without updating the
  // bridge consumer (services/runtime-api/.../channelRelay).
  const threadId = opts.thread
    ? `${to}.t.${opts.thread}`
    : [senderId, to].sort().join('.');
  return {
    id: randomUUID(),
    from: senderId,
    to,
    threadId,
    content,
    timestamp: new Date().toISOString(),
    ...(opts.runId ? { runId: opts.runId } : {}),
    ...(opts.traceId ? { traceId: opts.traceId } : {}),
    ...(opts.thread ? { thread: opts.thread } : {}),
    ...(opts.broadcast ? { broadcast: true as const } : {}),
    ...(Array.isArray(opts.mentions) && opts.mentions.length ? { mentions: opts.mentions.map(String) } : {}),
    ...(opts.wakeAuthorized ? { wakeAuthorized: true as const } : {}),
    ...(opts.widget ? { widget: opts.widget } : {}),
    ...(opts.correctsId ? { correctsId: opts.correctsId } : {}), // MESSAGE-CORRECTION-SPEC
    ...(opts.type ? { type: opts.type } : {}),
    ...(opts.askId ? { askId: opts.askId } : {}),
    ...(opts.value !== undefined ? { value: opts.value } : {}),
    ...(opts.approvalId ? { approvalId: opts.approvalId } : {}),
    ...(opts.decision ? { decision: opts.decision } : {}),
    ...(opts.resolvedBy ? { resolvedBy: opts.resolvedBy } : {}),
    ...(opts.approvalReason ? { approvalReason: opts.approvalReason } : {}),
    ...(opts.result !== undefined ? { result: opts.result } : {}),
    ...(opts.failureDetail ? { failureDetail: opts.failureDetail } : {}),
    ...(opts.expiredAt ? { expiredAt: opts.expiredAt } : {}),
    ...(opts.currentGoalId ? { currentGoalId: opts.currentGoalId } : {}),
    ...(opts.authoritySig ? { authoritySig: opts.authoritySig } : {}),
    ...(opts.model ? { model: opts.model } : {}),         // 🧭 AUTO MODEL ROUTING
    ...(opts.effort ? { effort: opts.effort } : {}),
  };
}

/** MESSAGING-DELIVERY-AUDIT §F4 — bounded retry for the commit publish. Idempotent via the JetStream
 *  msgID dedup window (AGENT_INBOX / AGENT_MESSAGES duplicate_window), so a retry after a lost ack
 *  can't double-write. Throws after exhausting (preserves the surface-don't-swallow contract; the
 *  worker's catch logs reply_post_failed as before). SDK-free so it ships in both bundles. */
async function withPublishRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); }
    catch (e) { last = e; if (i < attempts - 1) await new Promise((r) => setTimeout(r, 100 * (i + 1))); }
  }
  throw last;
}

/** Build + publish the envelope to its conversation (non-thread only) AND inbox subjects. Returns
 *  the envelope so the caller can log the id / re-use the timestamp. Soft-fail is the CALLER'S
 *  responsibility — we throw on publish error so the caller decides whether a failed reply post
 *  should bubble (worker: log + continue) or surface (mcp tool: return error text to the model). */
export async function publishInbox(
  ctx: InboxPublishCtx,
  to: string,
  content: string,
  opts: InboxDeliveryOpts = {},
): Promise<InboxMessage> {
  const message = buildInboxEnvelope(ctx.senderId, to, content, opts);
  await ctx.ensureStream();
  const payload = ctx.enc(JSON.stringify(message));
  // Conversation-subject copy (the agent↔agent / agent↔human DM transcript on AGENT_DMS) — ONLY
  // for true DMs. Skip when:
  //   - opts.thread set → threaded reply belongs on the channel/DM's .t.<root> sub-subject, not the
  //     main transcript (the bridge stores it there).
  //   - to.startsWith('channel.') → channel sends route through bridge_channel_relay's
  //     handleAgentChannelReply → js.publish(channelSubject) on AGENT_CHANNELS. Writing a
  //     `t.<ws>.agents.dm.<from>.channel.<id>` here lands a nonsensical DM-shaped record in
  //     AGENT_DMS that no consumer reads (and dirties the DM stream's subject set, which the
  //     channels-list resolver scans for agent↔agent DM discovery — see ChannelService.listChannels
  //     ~:280). Found 2026-05-28 during D-RFS-2 incident post-mortem; legacy from when deliverToInbox
  //     was DM-only and there were no channel publishes through this path.
  // PERF (PERF-HOT-PATH §5.2): conv-subject (AGENT_MESSAGES) and inbox-subject
  // (AGENT_INBOX) land in distinct JetStream streams with no cross-subject
  // consumer ordering dependency — parallelize to halve wall-clock per DM
  // (~50-100ms saved on every agent reply). Array order preserved (conv first,
  // inbox second) so the existing test's synchronous-mock push order remains
  // [conv, inbox]. Promise.all fast-fails on the first rejection — publish
  // failure is user-visible UX and must surface (D-PERF-5; not best-effort
  // analytics). Both publishes carry the same Sentry trace context: getTraceData
  // is read synchronously per call from the same active scope, so the DM lands
  // as ONE waterfall (D-OBS-21).
  // §F4 — idempotent (msgID = message.id, deduped by the stream's duplicate_window) + bounded retry, so
  // a lost-ack retry can't double-write and a transient blip at commit doesn't silently drop the reply.
  const pub = (subject: string) => withPublishRetry(() => jsPublishWithTrace(ctx.js, subject, payload, { msgID: message.id }));
  const publishes: Promise<unknown>[] = [];
  if (!opts.thread && !to.startsWith('channel.')) {
    const convSubject = `t.${ctx.workspaceId}.agents.dm.${[ctx.senderId, to].sort().join('.')}`;
    publishes.push(pub(convSubject));
  }
  publishes.push(pub(`t.${ctx.workspaceId}.agents.inbox.${to}`));
  await Promise.all(publishes);
  return message;
}
