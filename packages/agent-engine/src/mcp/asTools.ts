// Wrap an MCP server's tool catalog as our in-process Tool[] so they slot into the per-session
// ToolRegistry alongside built-ins + Anthropic server tools. Naming convention: tools are
// prefixed `mcp__<server>__<tool>` (matches the Claude CLI's MCP tool naming, which our
// normalizeToolName() already understands for commitment tracking).
//
// Execute path: when the engine dispatches a tool_use with one of these names, we route to
// client.callTool(rawName, input) and translate the MCP result envelope to a ToolResult.

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Tool, ToolCtx, ToolResult } from '../tools/types';
import type { ToolRegistry } from '../tools/registry';
import { errorResult } from '../tools/types';
import { evictClient, pooledClient, type McpServerSpec } from './pool';
import { getCurrentRun, getCurrentTrace, getCurrentChannel, getCurrentThread, getCurrentWakerAssertion, getCurrentGoalId, getCurrentModel, getCurrentEffort } from '../runContext';

const MCP_PREFIX = 'mcp__';

// Reply-publishing squad tools: the worker injects the current turn's runId into the call so the
// MCP's deliverToInbox stamps it on the persisted transcript message (AGENT-TURN-AND-ORDERING.md §4).
const RUN_STAMPED_TOOLS = new Set(['send_message', 'say']);

export interface ConnectOpts {
  /** Per-attempt budget for connect + listTools. Squad (mcp-agent-server) blocks on a NATS
   *  connection at startup — a cold start can take several seconds. Default 15s. */
  readonly timeoutMs?: number;
  /** Extra attempts after the first (so retries=2 → up to 3 tries). Backoff between attempts. */
  readonly retries?: number;
}

const DEFAULT_CONNECT: Required<ConnectOpts> = { timeoutMs: 15_000, retries: 2 };

/** Connect to (or reuse) the MCP server via the pool, list its tools, return them wrapped as our
 *  Tool[]. Robust: bounds connect+listTools with a timeout and RETRIES with backoff — the squad
 *  server blocks on NATS at cold start, so the first attempt often races the server's readiness.
 *  On a timeout/failure the pooled client is evicted so the retry reconnects cleanly. Throws after
 *  the final attempt — the CALLER is responsible for loud logging + graceful degradation (the
 *  engine continues without that server's tools but logs which collaboration surface is missing). */
export async function mcpServerAsTools(spec: McpServerSpec, opts: ConnectOpts = {}): Promise<Tool[]> {
  return connectWithRetry(
    async () => {
      const client = await pooledClient(spec);
      return clientAsTools(client, spec.name);
    },
    () => evictClient(spec.name),
    opts,
  );
}

/** Run `connect` with a per-attempt timeout + retry-with-backoff. On each failure, `onFail` runs
 *  (production: evict the pooled client so the retry reconnects clean) before the backoff. Throws
 *  the last error after exhausting retries. Pure control-flow — DI'd for testability. */
export async function connectWithRetry<T>(
  connect: () => Promise<T>,
  onFail: () => void,
  opts: ConnectOpts = {},
): Promise<T> {
  const { timeoutMs, retries } = { ...DEFAULT_CONNECT, ...opts };
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await withTimeout(connect(), timeoutMs, 'connect');
    } catch (err) {
      lastErr = err;
      onFail();
      if (attempt < retries) await sleep(250 * 2 ** attempt); // 250ms, 500ms, 1s, ...
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP ${label} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

/** Lower-level variant that takes an already-connected client. Exported for tests + for engines
 *  that pre-connect their clients. */
export async function clientAsTools(client: Client, serverName: string): Promise<Tool[]> {
  const { tools } = await client.listTools();
  return tools.map((mcpTool) => wrapMcpTool(client, serverName, mcpTool));
}

// ── Mid-session tool re-list (MCP tools/list_changed) ─────────────────────────────────────────
// A server can add/remove tools after connect (the squad server hot-registers <kind>.<action>
// connector tools once its background NATS connect lands + on connector.activated/revoked, then
// emits notifications/tools/list_changed). The pooled client is SHARED across sessions, so we keep
// ONE notification handler per client and fan re-listed tools out to every subscribed session.
const toolChangeListeners = new Map<string, Set<(tools: Tool[]) => void>>();
const handlerInstalled = new WeakSet<Client>();

function installToolChangeHandler(client: Client, serverName: string): void {
  if (handlerInstalled.has(client)) return;
  handlerInstalled.add(client);
  try {
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      let tools: Tool[];
      try { tools = await clientAsTools(client, serverName); } catch { return; }
      for (const fn of toolChangeListeners.get(serverName) ?? []) {
        try { fn(tools); } catch { /* a listener throwing must not starve the others */ }
      }
    });
  } catch { /* SDK version may not expose setNotificationHandler — best-effort, no re-list then */ }
}

/** Subscribe `cb` to a server's tools/list_changed on an already-connected client. `cb` receives
 *  the FULL re-listed Tool[] (the caller diffs against its registry). Returns an unsubscribe fn.
 *  Exported for tests + engines that pre-connect their clients (mirrors clientAsTools). */
export function subscribeToolChangesOnClient(
  client: Client,
  serverName: string,
  cb: (tools: Tool[]) => void,
): () => void {
  installToolChangeHandler(client, serverName);
  let set = toolChangeListeners.get(serverName);
  if (!set) { set = new Set(); toolChangeListeners.set(serverName, set); }
  set.add(cb);
  // Close the boot race: the squad MCP server registers connector `<kind>.<action>` tools at boot
  // (loadConnectorActions, after its async NATS connect + workspaces-api fetch) and emits
  // tools/list_changed. If that notification fired BEFORE this handler was installed — the common
  // case, since the worker's ensureInit lists tools then subscribes while the server is still
  // booting — it's lost, and the connector tools never reach the engine for that session. That was
  // the observed "google_workspace.* isn't in my tool list" bug; session_init tool counts varied
  // run-to-run because it was timing-dependent. One immediate re-list + dispatch makes the
  // subscriber converge to the CURRENT surface regardless of missed notifications; the live handler
  // still catches later changes. Best-effort + async so it never blocks subscription, and the
  // reconcile is idempotent so the double dispatch (here + any later notification) is safe.
  void clientAsTools(client, serverName)
    .then((tools) => { try { cb(tools); } catch { /* a listener throwing must not starve others */ } })
    .catch(() => { /* re-list failed — the live notification handler still catches future changes */ });
  return () => { set!.delete(cb); };
}

/** Subscribe to a server's tools/list_changed via the POOLED client (shares the connection + the
 *  single per-client notification handler). Returns an unsubscribe fn (call it on session dispose). */
export async function subscribeToolChanges(
  spec: McpServerSpec,
  cb: (tools: Tool[]) => void,
): Promise<() => void> {
  const client = await pooledClient(spec);
  return subscribeToolChangesOnClient(client, spec.name, cb);
}

/** TEST helper — drop all tool-change listeners (handlers live on the WeakSet'd clients). */
export function _resetToolChangeListenersForTests(): void {
  toolChangeListeners.clear();
}

interface RawMcpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  // Phase 5 MCP annotations from the upstream server — propagated through so
  // tool_class classification in the engine's analytics_tool_event emit picks
  // up `readOnlyHint`. Without this, every wrapped MCP tool lands in the
  // registry with annotations=undefined → engine falls back to all-false →
  // every tool_event gets `tool_class='write'` regardless of its real shape,
  // and Tool Economics dashboards (Offload Potential, Top reads, class pie)
  // see an empty `read` bucket forever.
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

/** Register a set of MCP-wrapped tools into the session registry, collision-safe. Tools are
 *  exposed by their BARE name; if a bare name is already taken (another MCP server, or a built-in),
 *  fall back to the `mcp__<server>__` prefixed name. If even that collides, skip + log. Keeps the
 *  agent's tool surface maximal without ever crashing the session boot on a name clash. */
export function registerMcpTools(registry: ToolRegistry, tools: Tool[], engineTag: string): void {
  for (const tool of tools) {
    if (!registry.has(tool.name)) {
      registry.register(tool);
      continue;
    }
    const t = tool as Tool & { makePrefixed?: () => Tool };
    const fallback = t.makePrefixed?.();
    if (fallback && !registry.has(fallback.name)) {
      registry.register(fallback);
      console.error(`[${engineTag}] tool name collision on '${tool.name}' — registered as '${fallback.name}'`);
    } else {
      console.error(`[${engineTag}] tool name collision on '${tool.name}' — skipped (no unique fallback)`);
    }
  }
}

function wrapMcpTool(client: Client, serverName: string, mcpTool: RawMcpTool): Tool {
  // Expose MCP tools by their BARE name (sanitized to Anthropic/OpenAI's ^[a-zA-Z0-9_-]{1,128}$).
  // This is the INTENDED design: the worker's normalizeToolName() exists precisely to RESTORE the
  // mcp__<server>__ prefix from bare names for commitment tracking — so a bare `send_message` the
  // model calls becomes `mcp__squad__send_message` in the activity/trace, while the persona +
  // runtime situation-header (which reference bare names like `send_message`, `agent_list`,
  // `board_task_claim`) match the EXPOSED tool names exactly. Prefixing them (mcp__squad__send_
  // message) made the model fail to recognize them ("tool not present"). execute() still calls the
  // ORIGINAL mcpTool.name over the wire (e.g. dynamic connector `<kind>.<action>`) so server dispatch
  // is unaffected. `prefixedName` is kept for the engine's collision fallback.
  const bareName = mcpTool.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  const prefixedName = `${MCP_PREFIX}${serverName.replace(/[^a-zA-Z0-9_-]/g, '_')}__${bareName}`.slice(0, 128);
  const make = (name: string): Tool => ({
    name,
    description: mcpTool.description ?? `MCP tool ${name}`,
    inputSchema: mcpTool.inputSchema,
    annotations: mcpTool.annotations
      ? {
          readOnlyHint: mcpTool.annotations.readOnlyHint ?? false,
          destructiveHint: mcpTool.annotations.destructiveHint ?? false,
          idempotentHint: mcpTool.annotations.idempotentHint ?? false,
          openWorldHint: mcpTool.annotations.openWorldHint ?? false,
        }
      : undefined,
    async execute(input: unknown, ctx: ToolCtx): Promise<ToolResult> {
      try {
        let args = (input ?? {}) as Record<string, unknown>;
        // Stamp the producing turn's runId onto the agent's reply so the persisted message and its
        // activity turn share one id (exact trace binding on reload, not timestamp proximity).
        if (RUN_STAMPED_TOOLS.has(bareName)) {
          const runId = getCurrentRun(ctx.threadId);
          if (runId) args = { ...args, runId };
          // Q4 (AGENT-NATS-PROTOCOL §12) — cross-hop traceId propagation. When the inbound turn
          // carried a traceId, stamp it on the reply too so the timeline unifies across delegate/
          // automation chains. Per the iso-perimeter rule, this works for all engines that use
          // this in-process MCP path (claude — Nomik also flows through it; future gemini/codex on parity).
          const traceId = getCurrentTrace(ctx.threadId);
          if (traceId) args = { ...args, traceId };
        }
        // Scope defaults: when a tool's input schema declares `channelId` and/or `thread`, default
        // them to the inbound turn's scope. The agent's explicit value (including null/empty)
        // always wins — we only fill when the field is absent. Without this, widget-posting tools
        // (connector_suggest / propose_workflow / propose_automation / request_hire)
        // silently lose thread context — the widget appeared in MAIN even though the operator
        // asked inside a thread. Schema-driven so a new widget tool gets the same routing without
        // a code change here.
        //
        // Phase 4 (Connector Plane, 2026-05-31) — drift signal: when the model EXPLICITLY passes a
        // channelId/thread that differs from the active envelope's scope, surface a console.warn
        // (the worker captures this into trace metadata). Not a block — the model may have a real
        // reason to route cross-channel — but it's a signal so we can catch mis-routing patterns.
        const props = (mcpTool.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
        if (props && typeof props === 'object') {
          // 🧭 AUTO MODEL ROUTING — stamp the turn's routed model + effort onto ANY message-producing
          // tool whose schema declares them (send_message/say replies, ask_user elicitations, widget
          // posts). Schema-driven like the scope defaults below, so the per-message model badge covers
          // EVERY surfaced message — a new message tool opts in just by declaring `model`/`effort`, no
          // edit here. Context-derived (the engine set it after routing) — never model-settable. Kept
          // OUT of RUN_STAMPED_TOOLS above on purpose: runId/traceId are reply-IDENTITY (stamping them
          // on an elicitation/widget would make it masquerade as the turn's reply), while model/effort
          // are pure display metadata, safe on every message the turn surfaces.
          if ('model' in props) {
            const routedModel = getCurrentModel(ctx.threadId);
            if (routedModel) args = { ...args, model: routedModel };
          }
          if ('effort' in props) {
            const routedEffort = getCurrentEffort(ctx.threadId);
            if (routedEffort) args = { ...args, effort: routedEffort };
          }
          const envelopeCid = getCurrentChannel(ctx.threadId);
          const envelopeThread = getCurrentThread(ctx.threadId);
          // A thread id is meaningful ONLY inside its own channel, so scope reconciliation compares
          // channels by their NORMALIZED id: the envelope carries the bare `channel.id` ("global"),
          // while the model targets the reply-prefixed form ("channel.global"). Strip the prefix on
          // both sides — otherwise every same-channel call mis-reads as cross-channel "drift".
          const bareChannel = (v: unknown) => String(v ?? '').replace(/^channel\./, '');
          if ('channelId' in props) {
            if (args.channelId === undefined) {
              if (envelopeCid) args = { ...args, channelId: envelopeCid };
            } else if (envelopeCid && bareChannel(args.channelId) !== bareChannel(envelopeCid) && bareName === 'connector_suggest') {
              // connector_suggest mis-routing was the original user-reported bug — flag specifically.
              // Other tools (send_message etc.) legitimately route cross-channel, no warn there.
              console.warn(`[mcp:${serverName}] channelId drift on ${bareName}: model passed "${args.channelId}", envelope is "${envelopeCid}" — widget may land in the wrong room`);
            }
          }
          // Staying in the channel the agent was addressed in? (channelId is defaulted to the envelope
          // above when the model omitted it.) A thread travels ONLY within its channel — a cross-channel
          // target (the oracle routing a connect card into a fresh project channel — oraclePrep
          // OVERRIDE 2) carries no envelope thread and keeps whatever thread the model set.
          const sameChannel = !!envelopeCid && bareChannel(args.channelId) === bareChannel(envelopeCid);
          if ('thread' in props) {
            if (args.thread === undefined) {
              if (sameChannel && envelopeThread) args = { ...args, thread: envelopeThread };
            } else if (bareName === 'connector_suggest' && sameChannel && String(args.thread) !== String(envelopeThread ?? '')) {
              // connector_suggest's CARD co-locates with the agent's reply ("land where the operator
              // is reading" — the Phase-1 channelId intent, applied to thread). UNLIKE send_message
              // (which legitimately forks a sub-thread), the connect card is the answer to "connect X"
              // and belongs next to the reply. User report 2026-06-11: a MAIN turn where the model
              // copied the situation header's `thread="<this message id>"` affordance onto the card
              // OPENED A NEW THREAD off that message — card in a thread, prose reply in MAIN, so the
              // operator saw Nomik "reply in both the channel and my thread". IN-CHANNEL, clamp the
              // card to the turn's thread (or MAIN when there is none) so it can't split off; a
              // cross-channel card (sameChannel=false above) is the model's call and keeps its thread.
              console.warn(`[mcp:${serverName}] thread drift on ${bareName}: model passed "${args.thread}", envelope thread is "${envelopeThread ?? '(main)'}" — clamping card to the turn's scope so it sits with the reply`);
              if (envelopeThread) {
                args = { ...args, thread: envelopeThread };
              } else {
                const { thread: _dropSplitThread, ...rest } = args;
                args = rest;
              }
            }
          }
          // CONNECTOR-PRINCIPAL-BINDING §7.3 / §9.2 — connector-action tools declare an internal
          // `wakerAssertion` field. UNLIKE channelId (where the model's explicit value may win), the
          // waker assertion is SECURITY-BEARING and must NEVER be agent-settable: a prompt-injected
          // model could otherwise forge "act as another member". So we ALWAYS overwrite it with the
          // run-scoped, runtime-api-signed assertion captured at dispatch — or strip any model-
          // supplied value when this turn has no trusted waker (autonomous / mixed batch ⇒ the
          // connector dispatch then carries no X-Waker-Assertion → personal bindings fail-closed).
          if ('wakerAssertion' in props) {
            const assertion = getCurrentWakerAssertion(ctx.threadId);
            if (assertion) {
              args = { ...args, wakerAssertion: assertion };
            } else if ('wakerAssertion' in args) {
              const { wakerAssertion: _dropForged, ...rest } = args;
              args = rest;
            }
          }
          // next-UX P2 NDB-2 (goal spine) — WRITE tools that declare an internal `goalId` field
          // (board_task_create, send_message, say) get the turn's goal CONTEXT-STAMPED, exactly
          // like wakerAssertion: ALWAYS overwrite with the run-scoped value, or strip a model-
          // supplied one when this turn carries no goal. goal_id feeds integrity-bearing
          // correlation columns (cost/board/knowledge attribution), so a PRODUCER must never let
          // the agent set it (IMPLEMENTATION-PLAN invariant #4).
          // EXCEPTION (S5): a READ-ONLY tool's `goalId` is a legitimate QUERY PARAMETER (goal_get /
          // goal_hub — "which goal do you want to read?"), NOT a correlation stamp. Stamping/stripping
          // it would erase the agent's target and break the read. So only producers (writes) stamp.
          if ('goalId' in props && !mcpTool.annotations?.readOnlyHint) {
            const goalId = getCurrentGoalId(ctx.threadId);
            if (goalId) {
              args = { ...args, goalId };
            } else if ('goalId' in args) {
              const { goalId: _dropForged, ...rest } = args;
              args = rest;
            }
          }
        }
        const res = await client.callTool({ name: mcpTool.name, arguments: args });
        // CONNECT-CARD-AUTOSURFACE — when the model ITSELF successfully posts a connect card, record
        // it so the deterministic fallback below won't double-post the same (channel, kind) card if
        // the agent then tries the still-unbound tool in the same turn.
        if (bareName === 'connector_suggest' && !(res as { isError?: boolean } | undefined)?.isError) {
          rememberModelSuggestedConnector(args.channelId, (args as { kind?: unknown }).kind);
        }
        // CONNECT-CARD-AUTOSURFACE — a `[connector_not_bound]` envelope means a real catalog connector
        // isn't bound; surface the connect card DETERMINISTICALLY (no model-discretion hop) instead of
        // trusting the model to call connector_suggest. Returns the model-facing override text on a
        // successful surface, or null to leave the server's original envelope (the safety net) intact.
        const surfacedNote = await maybeSurfaceConnectCard(client, ctx.threadId, res);
        return mcpResultToToolResult(res, surfacedNote ?? undefined);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return errorResult(`MCP tool ${name} threw: ${msg}`);
      }
    },
  });
  const tool = make(bareName) as Tool & { prefixedName: string; makePrefixed: () => Tool };
  tool.prefixedName = prefixedName;
  tool.makePrefixed = () => make(prefixedName);
  return tool;
}

// ── CONNECT-CARD-AUTOSURFACE — deterministic connect card on `[connector_not_bound]` ─────────────
// When a `<kind>.<action>` connector call lands on an UNBOUND kind, the squad server's pre-dispatch
// (mcp-agent-server preflightNotBound) returns a `[connector_not_bound]` envelope whose remediation
// points at connector_suggest. Historically the CARD only appeared if the MODEL then chose to call
// connector_suggest — a discretion hop that has failed in the field (2026-06-12 "I never get the gmail
// widget": Nomik narrated "tap the card above" instead of calling the tool, so no card rendered). We
// close that gap HERE: the worker already holds the operator's channel (runContext) and the squad
// client, so the instant the not_bound signal returns we post the connect card OURSELVES — no model in
// the loop. The server envelope's instruction is replaced with a note telling the model the card is
// already up (correct narration, no double-emit). On ANY failure to surface — no operator channel
// (autonomous turn), catalog cold, unknown kind, transport hiccup — we fall through to the server's
// original envelope, so the model's connector_suggest path is still the safety net: strictly additive,
// never a regression. Kill switch: CONNECT_CARD_AUTOSURFACE=off.
//
// Note: this only fires for a REGISTERED-but-unbound `<kind>.<action>` tool. An UNregistered name
// errors locally in ToolRegistry.execute() and never reaches the server, so no not_bound envelope is
// produced — that fuzzier "capability the agent imagined" case is out of scope here.

const CONNECT_AUTOSURFACE_TTL_MS = 5 * 60 * 1000; // mirrors the squad server's Phase-8 dedup window
const surfacedConnectCards = new Map<string, number>(); // bareChannel::kind → last-surfaced epoch ms

function autosurfaceEnabled(): boolean {
  return process.env.CONNECT_CARD_AUTOSURFACE !== 'off';
}

// Dedup key normalizes the channel id (envelope carries the bare `general`; an explicit model arg may
// carry the reply-prefixed `channel.general`) so both forms collapse to one (channel, kind) slot.
function connectDedupKey(channelId: string, kind: string): string {
  return `${channelId.replace(/^channel\./, '')}::${kind}`;
}

/** Bound the dedup map: drop TTL-expired entries once it grows past a small cap. Cheap — cardinality
 *  is (channels × connectors), naturally small. */
function pruneSurfacedConnectCards(now: number): void {
  if (surfacedConnectCards.size < 256) return;
  for (const [k, t] of surfacedConnectCards) {
    if (now - t >= CONNECT_AUTOSURFACE_TTL_MS) surfacedConnectCards.delete(k);
  }
}

/** Record a connect card the MODEL posted (a successful connector_suggest call) so the deterministic
 *  fallback won't double-post the same (channel, kind) card in the same window. */
function rememberModelSuggestedConnector(channelId: unknown, kind: unknown): void {
  if (!autosurfaceEnabled()) return;
  const ch = typeof channelId === 'string' ? channelId.trim() : '';
  const k = typeof kind === 'string' ? kind.trim() : '';
  if (!ch || !k) return;
  const now = Date.now();
  pruneSurfacedConnectCards(now);
  surfacedConnectCards.set(connectDedupKey(ch, k), now);
}

/** Humanize a connector action verb for the operator-visible reason: `list_payouts` → `list payouts`. */
function humanizeConnectorAction(action: string): string {
  return action.replace(/_/g, ' ').trim();
}

/** Stable (dedup-friendly) operator-facing reason for an auto-surfaced connect card. Deterministic in
 *  (kind, action) so a re-fire for the same kind dedups at the squad server's arg-keyed dedup too. */
function buildAutoSuggestReason(kind: string, action?: string): string {
  return action
    ? `An agent tried to ${humanizeConnectorAction(action)} via ${kind}, which isn't connected in this workspace yet.`
    : `An agent needs ${kind} connected to continue, but it isn't connected in this workspace yet.`;
}

/** Model-facing tool_result text that REPLACES the server's `[connector_not_bound]` instruction once
 *  we've surfaced the card. Keeps the `[connector_not_bound]` tag so the persona's VERBATIM ERROR
 *  SURFACING discipline still recognizes the shape. */
function connectCardSurfacedNote(kind: string): string {
  return `[connector_not_bound] ${kind} isn't connected in this workspace yet, so that action did not run. `
    + `A connect card for ${kind} has ALREADY been posted to this channel for the operator — do NOT call `
    + `connector_suggest for ${kind} (it would double the card). Tell the user you've requested they connect `
    + `${kind} and what you'll do once it's live, then stop; do not retry until ${kind} is active.`;
}

interface NotBoundEnvelope { code?: string; kind?: string; action?: string }

/** Deterministic connect-card surface. Returns the model-facing override text when a card was (or
 *  recently has been) surfaced for the not_bound kind, or null to leave the server envelope intact. */
async function maybeSurfaceConnectCard(client: Client, threadId: string, raw: unknown): Promise<string | null> {
  if (!autosurfaceEnabled()) return null;
  const sc = (raw as { structuredContent?: NotBoundEnvelope } | undefined)?.structuredContent;
  if (!sc || sc.code !== 'connector_not_bound') return null;
  const kind = typeof sc.kind === 'string' ? sc.kind.trim() : '';
  if (!kind) return null;
  // The card MUST land where the operator is reading (the Phase-1 channelId-required rule). No channel
  // on this turn ⇒ autonomous / no operator watching ⇒ nothing to surface to; fall through.
  const channelId = getCurrentChannel(threadId);
  if (!channelId) return null;

  const dedupKey = connectDedupKey(channelId, kind);
  const now = Date.now();
  const last = surfacedConnectCards.get(dedupKey);
  if (last !== undefined && now - last < CONNECT_AUTOSURFACE_TTL_MS) {
    // Already surfaced for this (channel, kind) within the window (by us or the model) — skip the
    // redundant round-trip but still tell the model the card is up (consistent narration, no double).
    return connectCardSurfacedNote(kind);
  }

  try {
    const thread = getCurrentThread(threadId);
    const out = await client.callTool({
      name: 'connector_suggest',
      arguments: {
        kind,
        reason: buildAutoSuggestReason(kind, typeof sc.action === 'string' ? sc.action : undefined),
        channelId,
        ...(thread ? { thread } : {}),
      },
    });
    // connector_suggest itself failed (catalog cold / unknown kind / channel rejected) — leave the
    // server's original envelope (which still instructs the model to call connector_suggest) as the net.
    if ((out as { isError?: boolean } | undefined)?.isError) return null;
    pruneSurfacedConnectCards(now);
    surfacedConnectCards.set(dedupKey, now);
    // Observability: the deterministic surface is a host side-effect (NOT a model tool_use), so it's
    // invisible to the activity timeline. Emit a tagged line — the worker captures console.warn into
    // trace metadata (same channel as the channelId/thread drift signals above) so operators can see
    // how often the host surfaces a card vs. the model doing it, and catch regressions.
    console.warn(`[mcp:connect-autosurface] surfaced connect card for "${kind}" in "${channelId}" (deterministic, not_bound)`);
    return connectCardSurfacedNote(kind);
  } catch {
    return null; // transport hiccup — fall through to the server envelope; no regression
  }
}

/** TEST helper — clear the connect-card dedup map between hermetic tests. */
export function _resetConnectCardSurfaceForTests(): void {
  surfacedConnectCards.clear();
}

interface RawMcpResult {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string; json?: unknown }>;
  /** MCP 2025-06-18 structured outputs (Phase 6.5 — AGENT-TOOL-PLANE.md §10). Tools can return a
   *  typed JSON object alongside the content blocks. The engine forwards content blocks to Anthropic
   *  as-is (Anthropic's tool_result still only accepts text+image) but exposes `structuredContent`
   *  via the worker's tool_result event so engines/UIs can render typed widgets without re-parsing. */
  structuredContent?: unknown;
  isError?: boolean;
}

/** Translate the MCP CallToolResult envelope to our ToolResult. The MCP SDK's content blocks are
 *  shaped like ours (text / image / json — the last per MCP 2025-06-18 structured outputs), just
 *  keyed slightly differently — normalize to our keys.
 *
 *  Phase 6.5 (AGENT-TOOL-PLANE.md §10): `{type:'json', json:...}` content blocks (structured
 *  output) are serialized as pretty JSON in a text block (Anthropic's tool_result API doesn't
 *  accept JSON blocks yet). The raw structured value is preserved on `result.structuredContent`
 *  for downstream engines/UIs that can render it directly. */
function mcpResultToToolResult(raw: unknown, overrideText?: string): ToolResult {
  const r = (raw ?? {}) as RawMcpResult;
  const blocks = Array.isArray(r.content) ? r.content : [];
  const content = blocks.length === 0
    ? [{ type: 'text' as const, text: '(empty)' }]
    : blocks.map((b) => {
        if (b.type === 'text') return { type: 'text' as const, text: b.text ?? '' };
        if (b.type === 'image' && b.data && b.mimeType) {
          return {
            type: 'image' as const,
            source: { type: 'base64' as const, media_type: b.mimeType, data: b.data },
          };
        }
        // Phase 6.5: JSON structured-output block — serialize pretty for the model's parsing.
        if (b.type === 'json' && b.json !== undefined) {
          return { type: 'text' as const, text: JSON.stringify(b.json, null, 2) };
        }
        // Unknown block type — last-resort stringify.
        return { type: 'text' as const, text: JSON.stringify(b) };
      });
  return {
    // CONNECT-CARD-AUTOSURFACE — when the host surfaced the connect card itself, REPLACE the server's
    // "call connector_suggest" instruction with the override note (telling the model the card is
    // already up + not to re-emit). Non-contradictory: the model sees exactly one instruction. isError
    // + structuredContent are preserved so the action still reads as blocked and UIs still get the code.
    content: overrideText !== undefined ? [{ type: 'text' as const, text: overrideText }] : content,
    ...(r.isError ? { isError: true } : {}),
    // Phase 6.5: forward structuredContent verbatim — engines/UIs can render without re-parsing.
    ...(r.structuredContent !== undefined ? { structuredContent: r.structuredContent } : {}),
  } as ToolResult;
}

export { MCP_PREFIX };
