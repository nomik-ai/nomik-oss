#!/usr/bin/env node

/**
 * MCP Agent Server (namespace: squad) — self-organization + knowledge tool surface.
 *
 * Exposes the tools agents call to SEE, SPEAK, RAISE A HAND, do board WORK, ASK PERMISSION,
 * form GROUPS, and manage KNOWLEDGE (see MULTI-AGENT-ORCHESTRATION-DESIGN.md §6A–§6E):
 *   SEE        agent_list · read_channel · board_task_list · board_task_get
 *   SPEAK      send_message
 *   RAISE HAND raise_hand
 *   WORK       board_task_create · board_task_claim · board_task_update · board_artifact_share
 *   PERMISSION request_approval · resolve_approval
 *   GROUP      channel_create · channel_member_add · channel_archive   (lead/manager only)
 *   MEMORY     memory_search · memory_record · memory_promote · memory_list · memory_retire   (this agent's private notes)
 *   KNOWLEDGE  knowledge_search · knowledge_skill_create · knowledge_get · knowledge_list · knowledge_gotcha_add   (team canon)
 *   PDCA       retro   (per-iteration retrospective; writes to memory, may promote)
 *   TEAM       channel_create · channel_member_add · channel_member_remove · join_channel · leave_channel · channel_archive · channel_policy_set · request_help · request_agent · wake_agent
 *
 * Coordination is collision-free because board_task_claim / board_task_update / raise_hand use
 * JetStream KV compare-and-set (kv.create = atomic create; kv.update(…,revision) = CAS).
 * State changes that need someone to act are delivered as inbox messages from a synthetic
 * `system.board` sender (the worker consumes them as a turn; budget-exempt). Tools NEVER
 * throw to the SDK — a lost CAS race is a normal result (the FAILED/HELD text), not an error.
 */

const { connect, StringCodec, DeliverPolicy, credsAuthenticator } = require('nats');
const { parse: parseYaml } = require('yaml');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
// G-SM-11 — current (renewed) agent token. require (not import) keeps this file a
// CJS script like the rest of its requires; an ESM import would flip its module-ness.
const { getAgentToken } = require('../../shared/agentToken');
// D-RFS-2 — shared inbox-envelope contract (was inlined as deliverToInbox's body; extracted so the
// worker's reply-as-text path uses the SAME wire shape). tsup follows the relative require and
// inlines the source into dist/. See ../../shared/inboxEnvelope.ts for the contract.
const { publishInbox } = require('../../shared/inboxEnvelope');
// Deterministic em-dash strip on every agent-authored outbound message (the persona forbids it but
// models drift; see ../../shared/messageStyle.ts). tsup inlines the source the same way.
const { stripEmDashes } = require('../../shared/messageStyle');
// Shared connector→risk map (mirror of @nomik/platform, drift-guarded) so a money
// connector action requested via approval_request is labelled 'money', not a
// hardcoded 'outbound'. See ../../shared/connectorRisk.ts.
const { connectorRiskCategory } = require('../../shared/connectorRisk');
// next-UX P1 (S5) — scoped-message visibility for the agent read seams (mirror of @nomik/platform).
const { canViewMessage } = require('../../shared/messageAudience');

const TASKS_BUCKET = 'AGENT_TASKS';
// NDB-0 (approval KV→PG drain) — workspace.action_approval (workspaces-api) is the approval
// system-of-record; every approval tool here goes over HTTP (approvalsHttp). This bucket is
// READ-SHADOW ONLY for one release (rollback path + pre-cutover rows until the backfill ran):
// approval_get/list still fall back to it; NOTHING writes it. The DEDUP/BY_AGENT secondary
// index buckets are retired outright (PG's 157 partial-unique replaces dedup; a PG list
// replaces the per-agent index).
const FLOOR_BUCKET = 'AGENT_FLOOR';
const FLOOR_TTL_MS = Number(process.env.AGENT_FLOOR_TTL_MS || 120_000);
const DEDUP_BUCKET = 'AGENT_TOOL_DEDUP';   // Phase 8 — migration 004; 5-min TTL
const ASKS_BUCKET = 'AGENT_ASKS';          // Phase 15 — migration 005; 5-min TTL (ask_user)
const CONTINUATIONS_BUCKET = 'AGENT_CONTINUATIONS'; // Phase 6 — migration 006; 10-min TTL (connector_suggest resume)
const WIDGETS_BUCKET = 'AGENT_WIDGETS';    // W-4 — living agent-authored widgets (persistent, no TTL)
const WIDGET_DRAFTS_BUCKET = 'AGENT_WIDGET_DRAFTS';  // two-way Phase 1 — operator's in-progress widget input (TTL'd)
const WIDGET_DRAFT_TTL_MS = 10 * 60_000;             // must match runtime-api Board.ts so create-on-access is idempotent
const SYSTEM_SENDER = 'system.board';
const SHARED_ROOT = '/workspace/projects';
const TASK_STATES = ['open', 'claimed', 'in_progress', 'in_review', 'done', 'blocked'];

// Dependency integrity — MUST mirror runtime-api domain/messaging/Board.ts (openDependencyBlockers /
// wouldFormDependencyCycle). The board contract is duplicated across the two codebases by design; the
// canonical copy is unit-tested gateway-side, and this writer is contract-guarded by
// agent-worker/test/mcp-squad-integration-test.ts (board_task_create must declare `dependsOn`).
function openDependencyBlockers(deps, byId) {
  if (!deps || !deps.length) return [];
  const open = [];
  for (const id of deps) { const t = byId.get(id); if (t && t.state !== 'done') open.push(id); }
  return open;
}
function wouldFormDependencyCycle(taskId, newDeps, byId) {
  const seen = new Set();
  const stack = [...newDeps];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === taskId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const t = byId.get(cur);
    if (t && t.dependsOn) for (const d of t.dependsOn) stack.push(d);
  }
  return false;
}
// Knowledge & continuous-learning surface (kb_* tools). WS6 Phase 2E: every
// kb_* call is a workspaces-api HTTP call under the agent JWT — no filesystem,
// no NATS KV. Workspace isolation is FORCEd RLS server-side; the agent JWT
// (AGENT_API_TOKEN, minted by runtime-api at session-create) pins the workspace.
//
// P7d (2026-05-30): env reads moved to top-level `const`s but the throws now
// fire from `_assertRequiredEnv()` called at constructor time, not at module
// load. This lets the worker (which now imports this class directly) load the
// module without booting a sandbox — tests in particular import for symbol
// access without ever instantiating the server.
const WORKSPACES_API_URL = process.env.WORKSPACES_API_URL;
// Runtime-api URL for the persona_update `provider` switch (POST .../recreate).
// Injected by CreateSessionUseCase alongside WORKSPACES_API_URL. Absent on older
// sessions → provider switching surfaces a clear "unavailable" message.
const RUNTIME_API_URL = process.env.RUNTIME_API_URL;
// Provider (LLM connector kind) → the agent's runtime (engine, model) lane.
// Mirrors the console SwitchProviderDialog map + the plan table. Switching an
// agent's provider = setting this (engine, model) then recreating its session.
const PROVIDER_RUNTIME = Object.freeze({
  anthropic: { engine: 'claude', model: 'claude-sonnet-4-6' },
  deepseek:  { engine: 'claude', model: 'deepseek-v4-flash' },
  openai:    { engine: 'codex',  model: 'gpt-5-codex' },
  google:    { engine: 'gemini', model: 'gemini-2.5-flash' },
});
const AGENT_API_TOKEN = process.env.AGENT_API_TOKEN;

// WS-ISO: every session carries a real {principal, workspaceId}. No fallback, no alias.
// OPERATOR_USER_ID + OPERATOR_NAME + WORKSPACE_ID are set at session-create and forwarded
// by the worker's mcp config; the MCP server refuses to boot without them.
const PRINCIPAL = {
  userId: process.env.OPERATOR_USER_ID,
  name: process.env.OPERATOR_NAME,
  workspaceId: process.env.WORKSPACE_ID,
  // The AGENT's own principal id (identity.principals.id), injected by
  // CreateSessionUseCase as AGENT_PRINCIPAL_ID. workspaces-api stamps every
  // server-derived `requesterId` with the principal id (req.principal.id), which is
  // a DIFFERENT namespace from the agent METADATA id (AGENT_ID / this.agentId). Tools
  // that self-scope on requesterId (approval_get / approval_list) MUST compare against
  // this principal id. Empty pre-rollout (older runtime-api) → guards fall back to
  // this.agentId. Known foot-gun: see ConnectorsController.ts:2697,2823.
  agentPrincipalId: process.env.AGENT_PRINCIPAL_ID || '',
};

// WS-ISO PR4 P2b — every KV key carries the tenant prefix (`<wsId>.<id>`). PR4 P3
// (per-tenant NATS accounts) makes this redundant; until then, this prefix IS the
// in-account tenant isolation.
const wsKey = (id) => `${PRINCIPAL.workspaceId}.${id}`;
const wsPrefix = () => `${PRINCIPAL.workspaceId}.`;

// Widget builders — pure module (unit-testable without booting NATS). Per
// D-WARD-3 the connector catalog is fetched from workspaces-api at boot;
// `buildSuggestConnectorWidget` takes (displayName, defaultMode) as params,
// so this module no longer carries a 17-kind static mirror.
const {
  buildSuggestConnectorWidget,
  buildWorkflowDiffWidget,
  buildWorkflowRunWidget,
  buildApprovalWidget,
  buildModeOneWidget,
  buildElicitWidget,
  buildAgentWidget,
  applyWidgetUpdate,
} = require('../widgets.js');

// ORACLE_AGENT-AS-ORACLE D-WARD-1..3 — pure projection helpers (tier→eager mirror,
// catalog projection, query_oracle envelope, agent_describe join). Same pattern
// as widgets.js + connectors-registry.js: plain JS at package root so the
// node --test gate can exercise them without booting NATS. Canonical source
// for the tier→eager set is `agent-runtime/agent-worker/src/tools/toolPlane.ts`;
// CI gate `test:toolplane-mirror-sync` (agent-worker side) fails if they drift.
const {
  computeKindEagerNames,
  projectCatalog,
  filterCatalog,
  resolveAliasInCatalog,
  connectorNotBoundEnvelope,
  buildQueryOracleMessage,
  projectAgentDescription,
  resolveOracleTarget,
} = require('../oracle-tools.js');

// Phase 4 (AGENT-TOOL-PLANE.md §11): Zod schemas are the single source of truth for every static
// squad MCP tool's input contract. `TOOL_SCHEMAS_SERIALIZED[name]` reads the pre-computed wire JSON Schema
// (PERF-DEEP §5.2: zod-to-json-schema runs ONCE at module load, not per tools/list request).
// (Anthropic's `input_schema` field). `parseOrError(name, args)` validates at the dispatcher
// boundary — wrong-shape tool_use blocks return a typed `[validation_failed]` envelope the
// persona's VERBATIM ERROR SURFACING discipline can quote.
//
// Phase 8 (AGENT-TOOL-PLANE.md §3.16): `isMutatingTool(name)` flags tools that auto-accept an
// `idempotencyKey` (Zod-injected in SCHEMAS for the MUTATING_TOOLS set). The dispatcher's
// dedupCheck() helper hashes args (or uses caller's key) into the AGENT_TOOL_DEDUP JetStream KV
// bucket (5-min TTL, migration 004). Repeat calls inside the window return `[idempotent_duplicate]`.
import { SCHEMAS, TOOL_SCHEMAS_SERIALIZED, parseOrError, isMutatingTool } from './schemas';
import { createHash } from 'node:crypto';

// Connector action hot-load (WS-CONNECTORS §11.3). Pure module (deps injected) so it's
// unit-testable without NATS/HTTP. We wire it at boot: prefetch the workspace's active connector
// bindings, fetch each kind's action catalog from workspaces-api, register a `<kind>.<action>` MCP
// tool per action, then emit tools/list_changed so the engine re-lists. subscribeHotReload re-runs
// the load on connector.activated/revoked.
const {
  loadActiveConnectorTools,
  subscribeHotReload,
} = require('../connectors-registry.js');
import { registerBrowserTools } from './browser-tools';
import { mergeGotcha } from './gotcha-merge';

// Connect scheduler — pulled into its own module so the retry/backoff math is unit-tested without
// booting NATS (see test-transport-resilience.mjs + ci.yml `transport-resilience` gate). Plain
// JS at package root mirrors oracle-tools.js / connectors-registry.js — no TS build step required
// for the test gate.
const {
  ConnectScheduler,
  transportUnavailableMessage,
} = require('../connect-scheduler.js');

// PR4 P3 phase 2b: per-agent user creds signed by this workspace's NATS account
// (minted by runtime-api at session-create, injected via NATS_CREDS env). Broker
// is in operator/resolver mode — no fallback token auth.
//
// P7d — env reads stay at module level; the throw moves to _assertRequiredEnv()
// called from the constructor so the worker can import this module without env.
const NATS_CREDS = process.env.NATS_CREDS;
const NATS_CREDS_BYTES = NATS_CREDS ? new TextEncoder().encode(NATS_CREDS) : new Uint8Array(0);

// SEQUENTIAL-MESSAGES-SAY-TOOL.md — per-turn flood guard for `say`. The MCP server is one long-lived
// process serving many turns and can't observe turn_result, so we bound the map by simple eviction.
// Backstops above this: engine maxTurns (100) + the worker's per-thread turn rate limit.
const SAY_PER_TURN_CAP = 10;
const sayTurnCounts = new Map<string, number>();
function bumpSayCount(runId: string): number {
  const n = (sayTurnCounts.get(runId) ?? 0) + 1;
  sayTurnCounts.set(runId, n);
  if (sayTurnCounts.size > 512) {
    const oldest = sayTurnCounts.keys().next().value;
    if (oldest !== undefined) sayTurnCounts.delete(oldest);
  }
  return n;
}

class AgentMCPServer {
  // Field declarations — required under strict TS now that @ts-nocheck is gone.
  // Types stay `any` for the broader public-method surface; tightening them is
  // tracked under WS-RUNTIME Phase 0.5 (the engine-side strict pass).
  agentId: string;
  logger: { info: (...a: any[]) => void; warn: (...a: any[]) => void; error: (...a: any[]) => void; debug: (...a: any[]) => void };
  nc: any;
  js: any;
  sc: any;
  STREAM: string;
  INBOX_STREAM: string;
  CHANNELS_STREAM: string;
  streamReady: boolean;
  kvCache: Record<string, any>;
  peerRegistry: Map<string, any>;
  registryWatcher: any;
  dynamicTools: Map<string, { def?: any; handler?: any }>;
  // ORACLE_AGENT-AS-ORACLE D-WARD-3 — connector catalog cache (kind → projection).
  // Phase 1 (2026-05-31) — `configured` (deployment-OAuth-readiness flag) dropped from
  // the projection because the agent surface confused it for "workspace bound to this
  // connector". `binding` (joined from /connectors workspace bindings at load time) is
  // the only source of truth for "is this connected?"; null when unbound.
  // Phase 3 (2026-05-31) — `capabilities` (intent tags) + `aliases` (vendor-synonym
  // shortcuts) land per row so the model can intent-match ("email") and so calls like
  // `kind:"gmail"` resolve to `google_workspace` without an unknown-kind round-trip.
  connectorCatalog: Map<string, { kind: string; displayName: string; defaultMode: string; authModes: string[]; inbound: boolean; capabilities: string[]; aliases: string[]; synonyms: string[]; binding: { id: string | null; status: string; authMode: string | null; connectedAt: string | null; lastUsedAt: string | null } | null }>;
  // Per-object_type set of currency field keys, so record_query/get can render minor-units as money
  // (TL-record-query-currency-no-unit). Lazily filled from record_describe_type, cached for the session.
  _currencyFieldCache: Map<string, Set<string>> = new Map();
  // Phase 14c — per-session ring of tool results that carried `widgetHint` in their
  // structuredContent. Newest-first; max 8; 10-min age cap. Read by send_message's mode-1 path
  // when the agent passes `widgetHint: { kind: 'auto' }`.
  recentToolResults: Array<{ toolName: string; structuredContent: any; at: number }>;
  // Initial-connect retry scheduler — owns the "is the squad transport up?" state machine.
  // Hot path: `callTool` reads scheduler.getState() to format the structured isError envelope
  // when `this.nc` is still null. State transitions fan out as MCP notifications/message so the
  // engine's MCP client can render real signal instead of guessing from a content string.
  connectScheduler: any;
  // Exactly-once claim tokens for connector continuations (kind+createdAt) — the NATS-event
  // subscriber and the boot/60s reconciler sweep both fire for the same entry; this makes the
  // in-place flip + agent-wake happen once. See fireContinuationActivated/Revoked.
  firedContinuations: Set<string>;
  // P7d transport-agnostic JSON-RPC sender. Replaced by connectTransport() when
  // the server runs in-process via InMemoryTransport.
  _send: (msg: any) => void;

  constructor() {
    this._assertRequiredEnv();
    this.agentId = process.env.AGENT_ID || uuidv4();
    // Silent logger — stdout is the MCP protocol channel, any stray write corrupts it.
    this.logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

    this.nc = null;
    this.js = null;
    this.sc = StringCodec();
    this.STREAM = 'AGENT_MESSAGES';     // 1:1 conversation log (agents.dm.<sorted>)
    this.INBOX_STREAM = 'AGENT_INBOX';   // per-recipient delivery (agents.inbox.<to>)
    this.CHANNELS_STREAM = 'AGENT_CHANNELS'; // channel transcript (owned by the host bridge)
    this.streamReady = false;
    this.kvCache = {};
    // WS-CONTAINER R10 — peer registry, hot-cache projection of the
    // AGENT_REGISTRY KV bucket maintained by `startRegistryWatcher`. Replaces
    // the prior `/tmp/agent-registry.json` sync read. Key = agentId.
    this.peerRegistry = new Map();
    this.registryWatcher = null;
    // WS-CONNECTORS-MARKETPLACE §5.2 — dynamic-tool registry used by the
    // connectors-registry hot-load (P6 scaffold). Static tools live in
    // `getToolsList()`; dynamic tools are appended at request time. Maps
    // tool name → { def, handler } where `def` is the JSON-Schema-shaped
    // entry the MCP `tools/list` returns and `handler` is async (args).
    // Empty until a per-connector action declaration is registered.
    this.dynamicTools = new Map();
    // ORACLE_AGENT-AS-ORACLE D-WARD-3 — canonical connector catalog, fetched once
    // from workspaces-api at boot (loadConnectorCatalog) and invalidated on
    // `t.<ws>.connector.activated` / `.revoked` NATS events. Maps kind →
    // { displayName, defaultMode, authModes, inbound, binding }. Drives:
    //   - the `kind` enum in `connector_suggest`'s tool schema (dynamic
    //     at each `tools/list`, so the model always sees current catalog),
    //   - the `displayName`/`defaultMode` lookup in `oracleSuggestConnector`,
    //   - the `connector_list` tool's response (catalog × workspace bindings
    //     joined inline; `binding.status` is the model-readable truth for
    //     "is this connected?" — Phase 1, 2026-05-31).
    // Empty until the boot fetch completes; tool calls before then return a
    // typed error so the model can retry next turn.
    this.connectorCatalog = new Map();
    // Exactly-once claim for connector continuations: the NATS-event subscriber AND the
    // boot/60s reconciler sweep both fire activation/revocation for the same entry. A claimed
    // token here (kind+createdAt) makes the flip + agent-wake happen once — the post-fire
    // kv.delete alone can't (its read↔delete window is the duplicate-[connector_activated] bug).
    this.firedContinuations = new Set();
    // Scheduler reports transport state through notifyTransport (MCP logging-notification fan-out).
    this.connectScheduler = new ConnectScheduler({ onState: (s) => this.notifyTransport(s) });

    // P7d (MCP-IN-PROCESS-COLLAPSE) — redirectable JSON-RPC write path. Defaults to
    // stdout for the stdio bin entrypoint; connectTransport() overrides it for an
    // InMemoryTransport-paired Server in the worker process.
    this._send = (msg: any) => {
      try { process.stdout.write(JSON.stringify(msg) + '\n'); }
      catch { /* never break the loop on a serialization error */ }
    };
    // Phase 14c (AGENT-TOOL-PLANE.md §12 D-WIDG-4) — per-session ring buffer of recent tool
    // results that carried a `widgetHint` in their structuredContent. The send_message mediator
    // reads the newest entry when the agent passes `widgetHint: { kind: 'auto' }` and wraps the
    // payload via buildModeOneWidget. Bounded: max 8 entries, 10min age cap (older results are
    // stale — the operator has moved on by then). LIFO eviction; not persisted (per-session is
    // the right scope: a worker restart starts a fresh conversation context anyway).
    this.recentToolResults = [];
  }

  // P7d — env-required asserts that used to be top-level throws. Moved here so
  // the worker can `import { AgentMCPServer }` without env present (worker tests
  // import the class to type-check engine wiring without ever calling new).
  _assertRequiredEnv() {
    if (!WORKSPACES_API_URL) throw new Error('mcp-agent-server: WORKSPACES_API_URL env required (WS6 Phase 2 — runtime-api injects this at session-create)');
    if (!AGENT_API_TOKEN) throw new Error('mcp-agent-server: AGENT_API_TOKEN env required (WS6 Phase 2 — runtime-api mints this at session-create)');
    if (!PRINCIPAL.userId || !PRINCIPAL.name || !PRINCIPAL.workspaceId) {
      throw new Error('mcp-agent-server: OPERATOR_USER_ID, OPERATOR_NAME and WORKSPACE_ID are required');
    }
    if (!NATS_CREDS) throw new Error('mcp-agent-server: NATS_CREDS env required (broker is in operator mode since PR4 P3 phase 2c)');
  }

  // Phase 11 — server-initiated requests (elicitation/create, sampling/create) ride the same
  // channel as server-bound requests. Each outbound request gets a unique id; the matching
  // client response wakes the pending Promise via the stdin demuxer in main(). 30s default
  // timeout — elicitation should be sub-second (inner Haiku call client-side per asTools.ts pool
  // handler) so anything longer is a sign the client isn't responding.
  pendingClientRequests: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }> = new Map();
  private nextClientReqId = 1;

  /** Send a server-initiated JSON-RPC request to the client + await its result. Used by
   *  elicitation/create when a tool needs structured input mid-execution. Rejects on timeout or
   *  if the client returns an error. Soft-fail at call sites: catch + use the soft-elicit envelope.
   *  P7d — routed through this._send so it rides stdout (stdio bin) OR the InMemoryTransport
   *  (in-process collapse) identically; a raw console.log would miss the in-process client. */
  async sendClientRequest(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    const id = this.nextClientReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingClientRequests.delete(id);
        reject(new Error(`client request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingClientRequests.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        this._send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pendingClientRequests.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  // Forward connect-scheduler state to the MCP client as a logging notification (RFC: MCP
  // `notifications/message`). The engine's MCP client surfaces these to the worker, which can
  // render a chat banner ("transport reconnecting...") instead of leaving the operator staring at
  // a 'thought · 2 tools' bubble when send_message silently failed. Includes the structured state
  // payload so a UI can show attempt count + next retry ETA without parsing the human string.
  notifyTransport(state) {
    const level = state.status === 'connected' ? 'info' : (state.status === 'closed' ? 'error' : 'warning');
    this.notifyRpc('notifications/message', {
      level,
      logger: 'squad.transport',
      data: {
        message: `squad-mcp transport ${state.status} (attempt=${state.attempt})${state.lastError ? `: ${state.lastError}` : ''}`,
        status: state.status,
        attempt: state.attempt,
        lastError: state.lastError,
        nextRetryAt: state.nextRetryAt,
      },
    });
  }

  // ── Dynamic tools (WS-CONNECTORS-MARKETPLACE §5.2) ────────────────────────
  // The action-registry hot-load (connectors-registry.js) calls these to
  // surface per-connection MCP tools at session start. The static tool list
  // (getToolsList) stays the authoritative catalog; dynamic tools augment it.
  // Register-or-replace semantics: re-calling addToolDef with the same name
  // overwrites — supports hot-reload on connection.activated/revoked NATS
  // events without needing an explicit unregister step.
  addToolDef(def) {
    if (!def || typeof def.name !== 'string') return;
    const existing = this.dynamicTools.get(def.name) || {};
    this.dynamicTools.set(def.name, { ...existing, def });
  }
  addToolHandler(name, handler) {
    if (typeof name !== 'string' || typeof handler !== 'function') return;
    const existing = this.dynamicTools.get(name) || {};
    this.dynamicTools.set(name, { ...existing, handler });
  }
  // Write a server-initiated JSON-RPC notification to stdout (the MCP channel). Notifications carry
  // NO id (the client must not reply). Used to tell the engine its tool catalog changed. (Distinct
  // from notify(to, content) below, which delivers a system.board inbox message.)
  notifyRpc(method, params?) {
    this._send(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params });
  }

  // ── Connector action hot-load (WS-CONNECTORS §11.3) ───────────────────────
  // Prefetch the workspace's ACTIVE connector bindings, fetch each distinct kind's action catalog
  // (JSON-Schema-shaped) from workspaces-api, register a `<kind>.<action>` dynamic MCP tool per
  // action whose handler proxies to POST /connections/:bindingId/actions/:actionName, then emit
  // tools/list_changed so the engine re-lists. Idempotent (register-or-replace). Soft-fail: a
  // workspaces-api hiccup leaves the agent with its static surface, and the next activated/revoked
  // event (subscribeHotReload) re-runs this. Returns the registered tool names (for tests/logs).
  async loadConnectorActions() {
    const deps = {
      workspacesApiUrl: WORKSPACES_API_URL,
      // G-SM-11 — getter so the connector dispatcher (reads deps.agentApiToken at
      // action-fire time) always uses the CURRENT token, even hours into a session.
      get agentApiToken() { return getAgentToken(); },
      workspaceId: PRINCIPAL.workspaceId,
    };
    const before = this.dynamicTools.size;
    const r = await loadActiveConnectorTools({ server: this, deps });
    if (!r.ok) {
      this.logger.warn(`connector action prefetch failed: ${r.error || 'unknown'}`);
      return [];
    }
    // Emit list_changed only when the surface actually changed — avoids a needless re-list storm
    // when a hot-reload event fires but the active set is unchanged.
    if (r.registered.length > 0 || this.dynamicTools.size !== before) {
      this.notifyRpc('notifications/tools/list_changed');
    }
    return r.registered;
  }

  // ── ORACLE_AGENT-AS-ORACLE D-WARD-3: canonical connector catalog ─────────────────
  // Fetch GET /v1/workspaces/:id/connectors/catalog (already shipped by
  // ConnectorsController.listCatalog) and project into `this.connectorCatalog`.
  // Called once at boot (after NATS connect) and on every `t.<ws>.connector.activated`
  // event so the cache stays current without polling. The projection keeps only
  // the fields needed by `connector_list`, `connector_suggest`'s
  // dynamic enum, and the connect-card builder — vault internals and OAuth client
  // env names stay server-side.
  async loadConnectorCatalog() {
    // Phase 1 (2026-05-31) — fetch BOTH the deployment catalog AND the workspace's
    // bindings, then join in-memory via projectCatalog. The agent surface needs ONE
    // truth for "is connector X connected?" — historically this required two tools
    // (connector_list + connector_binding_list) and Nomik read the wrong field
    // (`configured`, a deployment flag) and hallucinated active integrations. Now
    // `binding` lands inline on every catalog row; null = unbound.
    let connectors;
    try {
      const data = await this.wfApi('GET', '/connectors/catalog');
      connectors = Array.isArray(data?.connectors) ? data.connectors : [];
    } catch (err) {
      this.logger.warn(`connector catalog fetch failed: ${err?.message || err}`);
      return 0;
    }
    // Bindings fetch is best-effort — if it fails (network, auth race at boot)
    // we still ship the catalog with `binding: null` everywhere so the model
    // sees options but treats nothing as connected (correct conservative default).
    let bindings = [];
    try {
      const data = await this.wfApi('GET', '/connectors');
      bindings = Array.isArray(data?.bindings) ? data.bindings : [];
    } catch (err) {
      this.logger.warn(`connector bindings fetch failed (continuing with binding:null): ${err?.message || err}`);
    }
    this.connectorCatalog = projectCatalog(connectors, bindings);
    // Catalog shape affects the `kind` enum on connector_suggest — re-list
    // so the model sees fresh options at the next turn.
    this.notifyRpc('notifications/tools/list_changed');
    return this.connectorCatalog.size;
  }

  // ── encoding helpers ─────────────────────────────────────────────────────────
  enc(obj) { return this.sc.encode(JSON.stringify(obj)); }
  dec(entry) { return JSON.parse(this.sc.decode(entry.value)); }
  // A KV entry that still holds a live value (not a delete/purge tombstone, not TTL-expired).
  entryAlive(e) { return !!(e && e.value && e.value.length > 0 && e.operation !== 'DEL' && e.operation !== 'PURGE'); }
  text(s) { return { content: [{ type: 'text', text: s }] }; }

  // OPERATOR-NOTIFY — deliberately notify the human operator out-of-band. POSTs to
  // workspaces-api's producer endpoint (authed as this agent; the workspace is pinned
  // by the agent token + X-Workspace-Id, and the server rejects a mismatch). The engine
  // fans out to the operator's inbox + push/email per their prefs.
  async notifyOperator(args) {
    if (!WORKSPACES_API_URL) return this.text('notify_operator unavailable: control plane not reachable.');
    const message = String(args?.message ?? '').trim();
    if (!message) return this.text('notify_operator requires a non-empty `message`.');
    const body: Record<string, unknown> = { message };
    if (args?.priority) body.priority = args.priority;
    if (args?.deepLink) body.deepLink = args.deepLink;
    try {
      const res = await fetch(`${WORKSPACES_API_URL}/v1/notifications/emit`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${getAgentToken()}`,
          'content-type': 'application/json',
          'x-workspace-id': PRINCIPAL.workspaceId,
        },
        body: JSON.stringify(body),
      });
      if (res.status === 429) return this.text('notify_operator rate-limited — too many notifications recently; space them out.');
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        return this.text(`notify_operator failed (HTTP ${res.status})${detail ? ': ' + detail.slice(0, 200) : ''}`);
      }
      const data: any = await res.json().catch(() => null);
      const fanned = Number(data?.data?.fannedOutTo ?? data?.data?.delivered ?? 0);
      return this.text(`Operator notified${fanned ? ` (${fanned} recipient${fanned === 1 ? '' : 's'})` : ''}. Inbox + push/email per their settings.`);
    } catch (e) {
      return this.text(`notify_operator failed to reach the control plane: ${(e as Error).message}`);
    }
  }
  // Error envelope per IDENTITY-UNIFICATION.md §1.6 — a machine `[code]` prefix + isError:true so
  // the worker's TOOL FAILURE FOLLOW-THROUGH discipline fires. A bare prose miss (e.g. "No task X.")
  // is read as a successful call returning text, so the discipline stays inert (training incident
  // 2026-06-01 — board_task_get returned ok=true prose on a miss).
  err(code, s) { return { content: [{ type: 'text', text: `[${code}] ${s}` }], isError: true }; }
  // §1.6 — wrap a CAUGHT failure as the error envelope (isError:true + a machine [code]) instead of a
  // bare text() result. text() on a failure is read as a SUCCESSFUL call returning prose, so the
  // worker's TOOL FAILURE FOLLOW-THROUGH stays inert AND the dedup layer records the failure as a
  // success (a transient miss then returns cached failure-text for 5 min). The API helpers
  // (kbApi/wfApi/recordsApi/agendaApi) stamp e.code; absent → 'tool_error'. The detail strips a leading
  // [code] the helper already embedded so the prefix isn't doubled.
  errFrom(e, context) {
    const code = (e && typeof (e as { code?: unknown }).code === 'string') ? (e as { code: string }).code : 'tool_error';
    const raw = e instanceof Error ? e.message : String(e);
    const detail = raw.replace(/^\[[a-z0-9_]+\]\s*/i, '');
    return this.err(code, context ? `${context}: ${detail}` : detail);
  }

  // Display name for an agent id: its persona name (from the registry hot-cache)
  // else a short id. WS-CONTAINER R10 — was a sync read of
  // /tmp/agent-registry.json; now reads the KV-backed peerRegistry Map.
  nameOf(id) {
    if (!id) return 'someone';
    if (id === PRINCIPAL.userId) return PRINCIPAL.name;
    const name = this.peerRegistry.get(id)?.persona?.name;
    return name || id.slice(0, 8);
  }

  // Inverse of nameOf — display-name/alias → agent id; an id passes through;
  // unknown returns input. INTEGRITY (not policy): keeps owner/assignee/reviewer
  // fields as canonical agent ids so a display-name string can't create a "dead
  // owner" slot (the ownership-drift stall). Soft: unknown names are kept as-is.
  // R10 — reads peerRegistry instead of /tmp/agent-registry.json.
  resolveAgent(s) {
    if (s === undefined || s === null || s === '') return undefined;
    const v = String(s).trim().replace(/^@/, ''); // strip the @ prefix agents naturally pass
    if (!v) return undefined;
    const lc = v.toLowerCase();
    if (v === PRINCIPAL.userId || lc === 'you' || lc === PRINCIPAL.name.toLowerCase()) return PRINCIPAL.userId;
    if (this.peerRegistry.has(v)) return v; // already an id
    for (const [id, rec] of this.peerRegistry) {
      const name = String(rec?.persona?.name || '').toLowerCase();
      const alias = String(rec?.alias || '').toLowerCase();
      if (name === lc || alias === lc || (lc.length >= 4 && id.toLowerCase().startsWith(lc))) return id;
    }
    return v; // unknown — leave as given (don't block)
  }
  resolveList(arr) { return Array.from(new Set((Array.isArray(arr) ? arr : []).map((a) => this.resolveAgent(a)).filter(Boolean))); }
  // Read a task's owners/reviewers as arrays, migrating legacy scalar {owner,reviewer} on the fly.
  taskOwners(t) { return Array.isArray(t?.owners) ? t.owners : (t?.owner ? [this.resolveAgent(t.owner)].filter(Boolean) : []); }
  taskReviewers(t) { return Array.isArray(t?.reviewers) ? t.reviewers : (t?.reviewer ? [this.resolveAgent(t.reviewer)].filter(Boolean) : []); }

  myRole() {
    return String(this.peerRegistry.get(this.agentId)?.persona?.role || '').toLowerCase();
  }
  // D-PERS-7 admin gate — Oracle is the operator-parity orchestrator that may curate ANY agent
  // (persona edits, etc.). Identity-collapse Phase 1: agents.kind='oracle' is the schema-canonical
  // discriminator (mig 020), surfaced into AGENT_REGISTRY by agent-worker (which derives kind from
  // AGENT_TIER env — registry heartbeat moved out of the retired persistent-daemon in
  // SANDBOX-MEMORY-DIET Phase 1). The old persona.oracleVersion truthy check + persona.name
  // name-match are retired — kind on the registry entry is the single source of truth.
  isOracle() {
    return this.peerRegistry.get(this.agentId)?.kind === 'oracle';
  }

  /** The id this agent's approvals are stamped with server-side (D-AP-25 self-scope).
   *  workspaces-api derives `requesterId` from `req.principal.id` (identity.principals.id),
   *  NOT the agent METADATA id (AGENT_ID / this.agentId) — a distinct namespace. So the
   *  self-scope guards in approval_get / approval_list MUST compare against the principal
   *  id. Falls back to this.agentId only when AGENT_PRINCIPAL_ID is unset (pre-rollout
   *  runtime-api), keeping the guard safe rather than fail-open. Known foot-gun: the
   *  metadata-id-vs-principal-id split (ConnectorsController.ts:2697,2823). */
  selfScopeId() {
    return PRINCIPAL.agentPrincipalId || this.agentId;
  }

  // The workspace's oracle (Nomik) agent id — delegates to the pure, unit-tested resolveOracleTarget
  // (oracle-tools.js). query_oracle delivers HERE (INC-2026-06-11): post-identity-collapse the oracle
  // is a real agent id, not the literal 'oracle' subject (which is a dead inbox). Undefined if none.
  oracleAgentId() {
    return resolveOracleTarget(this.peerRegistry);
  }

  // ── streams + KV (lazy, idempotent) ───────────────────────────────────────────
  // Streams are declared by services/runtime-api/nats-migrations/* — this server only opens KVs.
  async ensureStream() {
    if (this.streamReady || !this.nc) return;
    this.streamReady = true;
  }

  async getKv(name, opts) {
    if (this.kvCache[name]) return this.kvCache[name];
    const kv = await this.js.views.kv(name, opts || {});
    this.kvCache[name] = kv;
    return kv;
  }
  tasksKv() { return this.getKv(TASKS_BUCKET, { history: 1 }); }
  floorKv() { return this.getKv(FLOOR_BUCKET, { history: 1, ttl: FLOOR_TTL_MS }); }
  dedupKv() { return this.getKv(DEDUP_BUCKET, { history: 1, ttl: 5 * 60_000 }); }  // Phase 8
  asksKv() { return this.getKv(ASKS_BUCKET, { history: 1, ttl: 5 * 60_000 }); }    // Phase 15
  continuationsKv() { return this.getKv(CONTINUATIONS_BUCKET, { history: 1, ttl: 10 * 60_000 }); }  // Phase 6 (Connector Plane)
  widgetsKv() { return this.getKv(WIDGETS_BUCKET, { history: 1 }); }  // W-4 — persistent, no TTL
  widgetDraftsKv() { return this.getKv(WIDGET_DRAFTS_BUCKET, { history: 1, ttl: WIDGET_DRAFT_TTL_MS }); }  // two-way Phase 1

  /** Phase 8 — stable hash of tool args for auto-dedup when caller omits idempotencyKey. Sorts
   *  object keys recursively so {a:1,b:2} hashes identically to {b:2,a:1}. */
  stableHashArgs(args) {
    const stable = (v) => {
      if (v === null || typeof v !== 'object') return v;
      if (Array.isArray(v)) return v.map(stable);
      return Object.keys(v).sort().reduce((acc, k) => { acc[k] = stable(v[k]); return acc; }, {});
    };
    return createHash('sha256').update(JSON.stringify(stable(args ?? {}))).digest('hex').slice(0, 16);
  }

  /** Phase 8 dedup check. Returns the cached envelope if the (workspaceId, agentId, toolName,
   *  callKey) tuple is present in the AGENT_TOOL_DEDUP bucket; otherwise null (caller proceeds
   *  with normal execute, then calls dedupRecord() on success). Soft-fail: any KV error returns
   *  null + logs — we'd rather double-execute than block a legitimate call. */
  async dedupCheck(toolName, args) {
    if (!isMutatingTool(toolName)) return null;
    const callKey = args?.idempotencyKey || this.stableHashArgs(args);
    const fullKey = `${PRINCIPAL.workspaceId}.${this.agentId}.${toolName}.${callKey}`;
    try {
      const kv = await this.dedupKv();
      const entry = await kv.get(fullKey);
      if (this.entryAlive(entry)) {
        const cached = this.dec(entry);
        return {
          content: [{
            type: 'text',
            text: `[idempotent_duplicate] ${toolName} already called ${Date.now() - cached.firstCalledAt}ms ago${cached.firstResultRef ? ` (original: ${cached.firstResultRef})` : ''}. Skipping re-execute. Pass a different idempotencyKey if you intend a distinct call.`,
          }],
          isError: true,
          _dedup: { key: callKey, firstCalledAt: cached.firstCalledAt },
        };
      }
    } catch (e) {
      this.logger.warn?.(`dedupCheck soft-fail for ${toolName}: ${e?.message || e}`);
    }
    return null;
  }

  async dedupRecord(toolName, args, resultRef = null) {
    if (!isMutatingTool(toolName)) return;
    const callKey = args?.idempotencyKey || this.stableHashArgs(args);
    const fullKey = `${PRINCIPAL.workspaceId}.${this.agentId}.${toolName}.${callKey}`;
    try {
      const kv = await this.dedupKv();
      await kv.put(fullKey, this.enc({
        tool: toolName,
        workspaceId: PRINCIPAL.workspaceId,
        agentId: this.agentId,
        callKey,
        firstCalledAt: Date.now(),
        firstResultRef: resultRef,
        version: 1,
      }));
    } catch (e) {
      this.logger.warn?.(`dedupRecord soft-fail for ${toolName}: ${e?.message || e}`);
    }
  }

  async collectKeys(kv) {
    const out = [];
    try { const iter = await kv.keys(); for await (const k of iter) out.push(k); } catch { /* empty bucket */ }
    return out;
  }

  // All this workspace's live tasks as a Map<id, task> — one scan, for the dependency integrity checks
  // (done-hard-block + cycle guard) so they don't do N per-dep KV gets.
  // PERF-DEEP §5.7 — batched KV reads (was sequential await in a for-loop). On a 100-task workspace
  // the cycle/done check now runs in ~7 round-trips instead of 100. Same semantics, same error
  // handling (a get() failure drops only that row, matches prior entryAlive skip).
  async tasksById() {
    const tasks = await this.tasksKv();
    const keys = (await this.collectKeys(tasks)).filter((k) => k.startsWith(wsPrefix()));
    const m = new Map();
    const BATCH = 16;
    for (let i = 0; i < keys.length; i += BATCH) {
      const slice = keys.slice(i, i + BATCH);
      const entries = await Promise.all(slice.map((k) => tasks.get(k).catch(() => null)));
      for (const e of entries) { if (e && this.entryAlive(e)) { const t = this.dec(e); m.set(t.id, t); } }
    }
    return m;
  }

  // ── JSON-RPC dispatch ──────────────────────────────────────────────────────────
  async handleRequest(request) {
    const { method, params, id } = request as { method: string; params?: { protocolVersion?: string; [k: string]: unknown }; id?: number | string | null };
    // JSON-RPC notifications (no id — e.g. notifications/initialized) MUST NOT be answered. Replying with an
    // id-less error produced a message that strict MCP clients reject (codex/rmcp: "did not match any variant
    // of JsonRpcMessage"), making them drop the whole squad connection. Lenient JS clients ignored it; codex
    // didn't. Silently ignore any notification.
    if (id === undefined || id === null) return undefined;
    try {
      let result;
      switch (method) {
        case 'initialize':
          // Phase 6 (AGENT-TOOL-PLANE.md §10): bump from hardcoded '2024-11-05' to mirror-back the
          // client's proposed version (negotiation pattern; mcp-shell/skills servers already do
          // this). Falls back to '2025-06-18' (the spec rev that adds structured outputs +
          // elicitation + sampling) for clients that don't propose a version. Adopting the actual
          // newer-spec FEATURES (structured outputs for read-heavy tools, elicitation for
          // connector_suggest) requires engine changes in agent-worker/src/engines/claude.engine.ts
          // (currently iterates `r.content` for text+image blocks only — see asTools.ts:257).
          // Tracked as Phase 6.5 / Phase 11 in AGENT-TOOL-PLANE.md §6.
          result = {
            protocolVersion: params?.protocolVersion || '2025-06-18',
            // listChanged:true — we hot-register connector action tools after boot (+ on
            // connector.activated/revoked) and emit notifications/tools/list_changed so the
            // engine re-lists mid-session (WS-CONNECTORS §11.3).
            capabilities: { tools: { listChanged: true }, resources: {} },
            serverInfo: { name: 'squad', version: '2.1.0' },
          };
          break;
        case 'tools/list': result = await this.getToolsList(); break;
        case 'tools/call': result = await this.callTool(params); break;
        case 'resources/list': result = await this.getResourcesList(); break;
        case 'resources/read': result = await this.readResource(params); break;
        default: throw new Error(`Unknown method: ${method}`);
      }
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: error.message } };
    }
  }

  // Descriptions ARE the protocol the model reads at decision time — each encodes when to reach
  // for the tool, not just its mechanics (MULTI-AGENT-ORCHESTRATION-DESIGN.md §6A.3).
  //
  // ── Naming + sanitization contract (CONTRIBUTING-A-TOOL.md) ──────────────────
  // 1. Define static tool names in UNDERSCORE form ('connector_suggest', NOT
  //    'connector.suggest'). asTools.ts:195 sanitizes dot→underscore for the
  //    Anthropic regex (^[a-zA-Z0-9_-]{1,128}$); declaring underscore directly
  //    means wire-name = bare-name (no silent rewrite surprises).
  // 2. Dynamic <kind>.<action> connector tools (loadConnectorActions) DO arrive
  //    dotted and ARE sanitized to <kind>_<action> by asTools — that's the only
  //    legitimate dot-form path.
  // 3. Noun-first inside a domain: board_task_create not add_board_task. See
  //    CONTRIBUTING-A-TOOL.md §2.2.
  // 4. No actor prefix in names (no oracle_*) — the tier gate enforces actor
  //    scope at dispatch (callTool checks isOracle() etc.); the NAME should
  //    describe what the tool does, not who's allowed to call it.
  // 5. No catch-alls (no manage_*, no <noun>_admin{op}) — split per operation.
  // 6. Scope is the wire name — memory_search (private) + knowledge_search (team)
  //    instead of a single search({scope}) tool. See AGENT-TOOL-PLANE.md §3.10.
  async getToolsList() {
    return {
      tools: [
        {
          name: 'send_message', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            'Talk to the team. `to` is a peer agent id (1:1 from agent_list) OR `channel.<id>` (post in a ' +
            'channel; `channel.global` = #general). Reply in the SAME conversation you were addressed in; ' +
            'pass `thread="<rootId>"` from your situation header. Send ONLY when @-mentioned, owning the ' +
            "task, or adding new information — never just to ack/agree/defer/restate. Concise. One message " +
            'per incoming. Got a fact wrong in a message you already sent? `correctsId="<its id>"` posts a ' +
            'linked correction the UI ties to the original (a clarification, NOT an undo — it reverses no ' +
            'action you took; your OWN messages only — read_channel shows ids on your lines). ' +
            '`broadcast:true` surfaces a thread decision to MAIN. `mentions:[id|token]` is ' +
            'the routed array (body keeps @<name> for display); reserved tokens: all/here/channel (this ' +
            'channel), everyone (workspace), operator/humans (every human), you (current human), oracle ' +
            "(oracle, cross-channel delivers + wakes). `widgetHint:{kind:'auto'}` attaches a typed panel " +
            'built from your latest read-heavy tool result (board_task_list / board_task_get / ' +
            'agent_describe / connector_list / workflow_list / workflow_run_inspect / knowledge_search / ' +
            'memory_search) — use it when the user benefits from a rich rendering.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['send_message'],
        },
        {
          name: 'notify_operator', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            'Notify the human operator OUT-OF-BAND — reaches their notification inbox AND, per their settings, ' +
            'a browser push + email, even when the app is closed. Use to deliberately get a human\'s attention ' +
            'when something is worth surfacing but needs NO reply: a long job finished, a result is ready, a ' +
            'heads-up. NOT for a decision (use approval_request), NOT for a question (use ask_user), NOT for ' +
            'ordinary team chat (a channel message is in-app only — no push/email). Delivery honors each ' +
            'operator\'s quiet hours + per-class prefs; `priority:"high"` breaks through quiet hours for the ' +
            'genuinely urgent. `message` is the one line they see; optional `deepLink` opens an in-app path ' +
            '(e.g. "/manage/connectors"). Rate-limited — don\'t use it as a progress ticker.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['notify_operator'],
        },
        {
          name: 'say', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            'Post a message to the channel you are CURRENTLY replying in, mid-turn, and keep going — use ' +
            'when you must send several messages in sequence in one turn (the host auto-targets here; you do ' +
            'NOT pass a destination). Default to a SINGLE reply; reach for `say` only when delivery is ' +
            'genuinely multi-part. For a DIFFERENT channel/DM/broadcast use send_message. Supports `mentions` ' +
            'and `correctsId` like send_message; no widget/broadcast.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['say'],
        },
        {
          name: 'read_channel', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'Read a channel\'s recent messages so you act on what was actually said, not your memory. ' +
            '`channelId` is `global` for #general, `dm.<a>.<b>` for a direct thread, or a group id. ' +
            'Returns the newest 30 with full content by default. Be precise, not greedy: narrow with `q` (keyword) ' +
            'or `from` (an @agent) instead of reading everything; page OLDER history with `before:<nextCursor>` ' +
            'from a prior result; pass `format:"compact"` to truncate long bodies when you only need to scan. ' +
            'Call it before replying when your situation header doesn\'t already show the latest.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['read_channel'],
        },
        {
          name: 'read_thread', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'Read one thread (a focused sub-conversation): its replies. Use it before replying in a thread ' +
            'you were addressed in. `rootId` is the thread root id from your situation header; `channelId` is ' +
            'the channel it lives in. Newest 50 with full content by default; narrow with `q`, page OLDER with ' +
            '`before:<nextCursor>`, or `format:"compact"` to truncate long bodies for scanning.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['read_thread'],
        },
        {
          name: 'agent_list', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'List your live teammates so you can route work to the right person. Returns each peer\'s id, name, ' +
            'role, kind (oracle|specialist|orchestrator), tags (curated keywords for routing), a clipped ' +
            'identity_text preview (their operator-set "who you are"), and online status. The `id` is exactly ' +
            'what you pass as `to` in send_message and as `owner` in board_task_create. Never assign work to an ' +
            'offline agent.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['agent_list'],
        },
        {
          name: 'connector_binding_list', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'DEPRECATED — prefer `connector_list`, which now returns the catalog with each row\'s binding joined inline ' +
            '(`binding.status` is the same field this tool exposed). Retained for back-compat: lists ONLY the third-party ' +
            'integrations connected to THIS workspace (skips catalog-only kinds) with `status` + `auth_mode`. Optional ' +
            '`status` filter narrows to one binding state. Will be removed in a future release; do not add new call sites.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['connector_binding_list'],
        },
        {
          name: 'mandate_list', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'MONEY — list YOUR active spend mandates: the capped, standing authorizations an operator SIGNED that let you ' +
            'pay through a connector (qonto/stripe/wise/…) WITHOUT a per-payment approval card. Each row gives the ' +
            'per-payment cap (`amountCap`), the window cap + period (`windowCap` per `windowKind` day|week|month), how much ' +
            'is already `consumed` this window + the `windowRemaining` headroom, the `currency`, and any `payeeMatch` ' +
            'restriction — so you can tell BEFORE acting whether a payment fits. Read-only; optional `connectorKind` filter. ' +
            'If no mandate appears for a (connector, action), you have NO standing spend authority and each payment raises an approval.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['mandate_list'],
        },
        {
          name: 'autonomy_get', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'GOVERNANCE — read the workspace AUTONOMY DIAL: the per-action-class posture (money | releases | ' +
            'outbound | code | data | routine, each one of suggest | one-click | auto) that decides whether YOUR ' +
            'consequential actions run freely, need one-click approval, or are held for a human. Read this BEFORE a ' +
            'consequential action so you know whether it will raise an approval. Read-only; no args. (money + ' +
            'destructive always require a human regardless of the dial.)',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['autonomy_get'],
        },
        {
          name: 'killswitch_get', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'GOVERNANCE — read the workspace KILL-SWITCH: whether the operator has PAUSED the fleet ' +
            '(paused=true ⇒ no new work is accepted), and when / who / why. Read-only; no args. Only a human can ' +
            'trip or lift it — if paused, do not start new work and say so.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['killswitch_get'],
        },
        {
          name: 'cost_query', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'SPEND — read the workspace COST ledger rollup: total USD + token usage, optionally grouped by ' +
            '`agent` | `model` | `day` | `goal`, over an optional `from`/`to` ISO window. Use to answer "how much ' +
            'have we spent" or "what is driving cost". Read-only; scoped to this workspace.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['cost_query'],
        },
        {
          name: 'connector_revoke', annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
          description:
            'CONNECTOR LIFECYCLE — request to REVOKE (disconnect) a connected integration binding; the ' +
            'user must re-auth to use it again. ACCESS-class: this RAISES AN APPROVAL for a human (it does ' +
            'NOT revoke instantly). Pass `bindingId` (the `binding.id` of an active row from connector_list) ' +
            'plus an optional `reason` shown on the card. Use when an integration is wrong, compromised, or ' +
            'no longer needed. Returns `{status:"held", approvalId}` until a human approves.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['connector_revoke'],
        },
        {
          name: 'record_view', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            'RECORDS — manage SAVED VIEWS for an object type (presentation only; NO data changes). `op`: ' +
            'create | update | delete. create needs `objectType` + `kind` (table|kanban|calendar|form|gallery) ' +
            '+ optional `config` (filters/sort/group/columns/groupBy); update/delete need `viewId`. Use to set ' +
            'up how a record type is displayed — e.g. a Kanban of deals grouped by stage.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['record_view'],
        },
        {
          name: 'record_schema', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            'RECORDS SCHEMA — request a structural change to a record type. `op`: define_type (new object ' +
            'type: `key`+`label`+`fields`) | rename_field (`objectType`+`from`+`to`) | promote_field ' +
            '(`objectType`+`field`+`pgType`, to make a field sortable/filterable). RELEASE-class: this RAISES ' +
            'AN APPROVAL for a workspace owner — it does NOT apply instantly. Returns `{status:"held", ' +
            'approvalId}`; the platform applies it once an owner approves.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['record_schema'],
        },
        {
          name: 'module_manage', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'SUITE MODULES — request to install or uninstall a workspace suite MODULE (CRM, Finance, Support, ' +
            'Analytics — each provisions its typed record surfaces). `op`: install | uninstall + `moduleId` ' +
            '(from the suite catalog, e.g. "crm"). RELEASE-class: this RAISES AN APPROVAL for a workspace owner; ' +
            'install also requires the workspace be ENTITLED to the module. Returns `{status:"held", approvalId}` ' +
            'until an owner approves.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['module_manage'],
        },
        {
          name: 'external_agent_manage', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            'EXTERNAL AGENTS — request to register a new external/BYO agent (an HTTPS endpoint the platform ' +
            'dispatches to) or revoke one. `op`: register (`label` + `endpointUrl` + optional `grantedTools` ' +
            'allow-list) | revoke (`externalAgentId`). Powerful + outward-facing → this RAISES AN APPROVAL for a ' +
            'workspace admin (register = org-class, revoke = access). The endpoint URL is SSRF-checked (public ' +
            'hosts only). Returns `{status:"held", approvalId}` until an admin approves.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['external_agent_manage'],
        },
        {
          name: 'autonomy_propose', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'GOVERNANCE — PROPOSE a change to the workspace AUTONOMY DIAL (you cannot set it directly — the ' +
            'owner decides). Pass the COMPLETE `posture`: money | releases | outbound | code | data | routine, ' +
            'each suggest | one-click | auto. This RAISES AN APPROVAL only a human can commit (the dial is an ' +
            'owner control). Read the current dial first with autonomy_get. Returns `{status:"held", approvalId}`.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['autonomy_propose'],
        },
        {
          name: 'member_manage', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            'TEAM/MEMBERS — PROPOSE a membership change (you cannot do it directly — an admin commits). ' +
            '`op`: invite (`email` + optional `role`) | change_role (`principalId` + `role` owner|admin|member) ' +
            '| remove (`principalId`). ORG-class: this RAISES AN APPROVAL only an admin can commit; the ' +
            'last-owner floor is enforced. (For an AI teammate use request_agent instead.) Returns ' +
            '`{status:"held", approvalId}`.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['member_manage'],
        },
        {
          name: 'workspace_update', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'WORKSPACE SETTINGS — PROPOSE a change to the workspace `name` and/or `description` (you cannot ' +
            'do it directly — an admin/owner commits). Provide at least one field. ACCESS-class: this RAISES ' +
            'AN APPROVAL a human commits. Returns `{status:"held", approvalId}`.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['workspace_update'],
        },
        {
          name: 'board_task_list', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'TEAM/board — read shared work (not your private TodoWrite). ' +
            'Read the shared work board — the single source of truth for who is doing what and what is done. ' +
            'Optional filters: `channelId`, `state` (open|claimed|in_progress|in_review|done|blocked), `owner`, ' +
            'plus `limit` (default 50). Prefer a `state`/`owner` filter over scanning the whole board; ' +
            'board_task_get(taskId) gives one task\'s full detail. ' +
            'Call this before you claim or create work so you never duplicate or re-open something already ' +
            'owned or finished.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['board_task_list'],
        },
        {
          name: 'board_task_get', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'TEAM/board — read one shared task\'s full record. ' +
            'Read one task\'s full record by `taskId`: title, details, acceptance criteria, owner, reviewer, ' +
            'state, linked artifacts, and the activity log.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['board_task_get'],
        },
        {
          name: 'raise_hand', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            'Signal that you intend to handle a fresh request, BEFORE you write a long reply or claim work — ' +
            'this is how the team avoids everyone answering at once. Pass the `channelId` and a short `intent` ' +
            '("I\'ll spec this", "answering"). If you are granted the floor, proceed (reply and/or claim). If ' +
            'you are NOT granted it, another teammate is handling it: do not pile on — wait, then read_channel ' +
            'and only add genuinely new information or help if asked. The floor auto-releases when your turn ends.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['raise_hand'],
        },
        {
          name: 'board_task_create', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            'TEAM/board — shared work peers can SEE + CLAIM. Like TaskCreate, but the task lives on the ' +
            'workspace board (not your private list — for that use TaskCreate; not Agent which spawns a ' +
            "sub-agent). Provide `title`, `details`, `acceptanceCriteria`, `channelId` (the BOARD: " +
            "\"global\" = org-wide, or a channel/group id = that squad's board). Optional `owners` (ids " +
            'or display names; norm: ONE owner). `parentTaskId` = sub-task of an epic on the SAME board. ' +
            "`dependsOn` (task ids) = BLOCKERS on ANOTHER board — can't mark done until they are. Create " +
            'a task instead of narrating a plan in chat.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['board_task_create'],
        },
        {
          name: 'board_task_claim', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            'TEAM/board — claim shared work before you do it. Become the accountable owner of an unclaimed task. ' +
            'If a peer already owns it you are added as an assignee (never blocked) — coordinate, do NOT duplicate ' +
            'their work; help only if asked, or take it over with board_task_update. Always claim (or join) before ' +
            'producing a deliverable; default to ONE owner per task and use sub-tasks for parallel work.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['board_task_claim'],
        },
        {
          name: 'board_task_update', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'TEAM/board — keep shared status truthful (status lives on the board, not chat). ' +
            'Set `state` (in_progress / in_review / done / blocked) with a one-line `note`; attach `artifactPath` ' +
            'once you\'ve produced a deliverable. Set `reviewers` + `state:"in_review"` to request review; set ' +
            '`owners` (the full owner list — replaces the current set) to hand off or pair — ids or names, ' +
            'resolved automatically. The board does not block edits; by convention update your OWN task and don\'t ' +
            'silently restructure a peer\'s. Status lives on the board, not in chat. ' +
            'Set `dependsOn` (task ids, replaces the set) to record cross-board blockers — and note the ONE hard ' +
            'rule: you CANNOT set state:"done" while any depends-on task is still open (finish or unlink them first).',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['board_task_update'],
        },
        {
          name: 'board_artifact_share', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            'TEAM/board — publish a deliverable peers can read. ' +
            'Publish a file so teammates can actually read it. Pass a `path` you wrote (e.g. under ' +
            '/workspace/projects/<task-id>/); it is placed in the shared space and the canonical shared path is ' +
            'returned. Reference THAT path when you hand off. Never point a peer at /workspace/agent/... — that ' +
            'is private to you and they cannot open it. Optionally pass `taskId` to link it to a task.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['board_artifact_share'],
        },
        // APPROVAL-FLOW-REDESIGN v0.2 Phase ε — 5-verb canonical tool family (D-AP-11).
        // Namespace-first naming matches board_task_* / channel_*. Old names
        // (request_approval / resolve_approval) deleted; agents read the new
        // descriptions on startup and adapt their tool calls.
        {
          name: 'approval_request', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            'Ask for permission BEFORE a consequential or hard-to-reverse act, and WAIT for the answer. ' +
            'Prefer `typedAction` WHENEVER the act is replayable (connector dispatch, agent.hire, workflow.activate) — ' +
            'on approve the PLATFORM carries it out server-side; you do NOT re-perform it (D-AG-5 / D-AP-1). ' +
            'Without typedAction (adhoc judgment), the agent re-performs after approve. Required: `summary` (one-line ' +
            'label the operator sees) + `approver` (the right authority — task owner / orchestrator / @you for ' +
            'unclear-authority cases). Optional: `typedAction`, `expiresInHours` (1-168, default 24), ' +
            '`idempotencyKey` (dedup retries), `channelId` + `messageId` (operator jump-to-context). On resolve ' +
            'you receive a TYPED envelope: [approval_resolved decision=approve|deny approvalId=… result=…|failureDetail=…].',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['approval_request'],
        },
        {
          name: 'approval_resolve', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'Grant or deny an approval you own (`approvalId`, `decision`:"approve"|"deny", optional `reason`). ' +
            'First-click-wins atomic; a replay returns the current decision without re-firing. The requester ' +
            'is notified of your decision via a typed envelope (no prose parsing needed).',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['approval_resolve'],
        },
        {
          name: 'approval_get', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'Fetch one of YOUR approvals by id. Returns the canonical Approval record (status, action, ' +
            'audit trail, result on executed, failureDetail on failed). Use after [approval_resolved] when ' +
            'you need execution detail beyond what the envelope carried.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['approval_get'],
        },
        {
          name: 'approval_list', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'List YOUR pending/recent approvals (always self-scoped per D-AP-25 — you cannot see other agents\' approvals). ' +
            'Optional `status` filter (e.g. ["pending","carrying-out"]) + `limit` (default 50). Use on warm restart ' +
            'to discover orphaned approvals from a prior session, or before issuing a new request to avoid duplicates.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['approval_list'],
        },
        {
          name: 'approval_cancel', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'Retract YOUR pending approval (`approvalId`, optional `reason`). Allowed only while status=\'pending\'. ' +
            'Use when the user changes direction or you realize you do not need the approval anymore. The card ' +
            'collapses to a "Cancelled by @you" receipt; the approver sees no further action needed.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['approval_cancel'],
        },
        // ── GOALS (read-only) — observe the project goals the work threads through, and align to them. ──
        {
          name: 'goal_list', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'List the workspace\'s GOALS with their progress (board tasks done/total, cost, crew). Use to ' +
            'see what the team is driving toward and ALIGN your work to it. Optional `status` ' +
            '(proposed|active|blocked|done|abandoned) and `parent` ("root" = top-level goals only, or a ' +
            'goal id = its sub-goals). Read-only; scoped to this workspace.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['goal_list'],
        },
        {
          name: 'goal_get', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'Read ONE goal\'s full record by `goalId`: title, status, detail, charter (objective + success ' +
            'criteria), and — once closed — its 2-D verdict (completion × achievement).',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['goal_get'],
        },
        {
          name: 'goal_hub', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'The DEEP view of one goal by `goalId`: its header (title/status/verdict), the crew on it, the ' +
            'recent tasks/approvals/runs/learnings, and the interleaved progress FEED (newest first). Use to ' +
            'catch up on a goal, report progress against it, or see who did what and whether it landed.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['goal_hub'],
        },
        {
          name: 'project_propose', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            'PROPOSE a new goal/project when you spot an outcome worth driving toward (a recurring theme, an ' +
            'unowned problem). REQUIRED `title`; optional `detail`, `charter` (objective + success criteria), ' +
            'and a suggested `metric` (its measurable destination). It lands as status "proposed" in the ALIGN ' +
            'gate for a HUMAN to confirm — you do not activate, edit, or close goals. Use sparingly, for real ' +
            'outcomes, not routine tasks (use the board for those).',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['project_propose'],
        },
        // ── TEAM: self-service workspace control (blast-radius-scoped host-side: open · member · lead) ──
        { name: 'channel_create', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description: 'TEAM — open a focused group channel for an initiative. EXAMPLE: `{title:"email-digest", memberIds:["<your-id>"], policy:{trigger:"mention"}}`. REQUIRED: `title` (kebab-case label) + `memberIds` (agent ids from agent_list; pass [] for solo and channel_member_add later). Optional: `policy`, `reason`. The keys `name` and `topic` are NOT this tool — `topic` belongs to `query_oracle`. Any agent may form a group.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['channel_create'] },
        { name: 'channel_member_add', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description: 'TEAM — add members to a group you belong to (merges with existing, never wipes).',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['channel_member_add'] },
        { name: 'channel_member_remove', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description: 'TEAM — remove members from a group you created or lead.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['channel_member_remove'] },
        { name: 'join_channel', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description: 'TEAM — join a group channel to take part in its work.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['join_channel'] },
        { name: 'leave_channel', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description: 'TEAM — leave a group channel when it is no longer your concern (manage your own attention).',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['leave_channel'] },
        { name: 'channel_archive', annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, description: 'TEAM — dissolve a group you created (or lead) when its initiative is done.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['channel_archive'] },
        { name: 'channel_policy_set', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description: 'TEAM — tune how a channel routes: trigger ("all" = the squad self-organizes on every post, "mention" = only @mentioned), responder ("lead" = the channel lead triages first, "all" = everyone), maxFanout, wakeOnMention ("lead" = only a lead/operator mention rouses a self-rested member, "any" = any mention). Lead/manager only.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['channel_policy_set'] },

        // ── WS-WORKFLOWS — MCP tools for the workflow primitive (D-WF-1
        //   symmetric authoring; spec: docs/specs/WS-WORKFLOWS-platform.md §10) ─
        { name: 'workflow_list', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description: 'WORKFLOWS — list workflows + recent runs in this workspace. Use BEFORE proposing a new workflow so you don\'t duplicate one that already exists.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['workflow_list'] },
        { name: 'workflow_get', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description: 'WORKFLOWS — read one workflow\'s spec + metadata. Use to understand what an existing workflow does before invoking workflow_run.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['workflow_get'] },
        { name: 'workflow_propose', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description: 'WORKFLOWS — propose a NEW workflow (or new version: pass an existing `id` to revise). If you hold workflows.write (the lead/oracle) it is created live immediately — no approval card, just run it with workflow_run; a propose-only agent\'s spec is posted for human Approve/Reject. Pass `specJson` (or JSON-shaped `specYaml`). OMIT `id` — the server assigns one. Required: `name`, `trigger`, `steps` (≥1). `trigger` is ONE of: {kind:"manual"} · {kind:"schedule",cron:"0 9 * * 1",timezone?} · {kind:"webhook",source} · {kind:"internal",subject} · {kind:"agent_invoked"}. 10 step kinds: connector_action, agent_task, board_task, approval, wait, branch, parallel, sub_workflow, transform, emit_event. WORKED branching example — fill the slots, do NOT describe it in prose: {"name":"weekly-revenue-check","trigger":{"kind":"schedule","cron":"0 9 * * 1"},"steps":[{"id":"fetch","kind":"connector_action","connector":"stripe","action":"get_revenue","inputs":{"period":"last_week"}},{"id":"route","kind":"branch","cases":[{"when":"steps.fetch.output.dropPct > 10","goto":"alert"}],"default":{"goto":"summary"}},{"id":"alert","kind":"agent_task","agent":{"role":"lead"},"prompt":"Revenue fell >10% WoW — investigate."},{"id":"summary","kind":"board_task","title":"Revenue holding steady"}]} — `when` is JSONata, `id`/`goto` match ^[a-z][a-z0-9_]{0,63}$, every branch needs a `default`. APPROVAL step (human checkpoint) shape — {"id":"gate","kind":"approval","action":"<why a human must sign off>","approver":{"role":"operator"},"on_timeout":"fail"}: `action` is a REQUIRED string, `approver` is a REQUIRED OBJECT with EXACTLY ONE of user_id|agent_id|squad|role (never a string), `on_timeout` is optional (fail|continue|gate); the step is STRICT — no message/summary/title/other keys. Workflow `inputs` (optional parameter declarations) is an OBJECT keyed by param name → EITHER a type string ("string"|"int"|"number"|"bool"|"object"|"array") OR {"type":"number","required":true,"default":...,"description":"..."}; it is NOT JSON-Schema ({properties,required} is WRONG) and NOT an array. When approval applies (a propose-only agent), posts a card.workflow_diff widget to `channelId` (default `channel.global`) for Approve/Reject; when it does not (you hold workflows.write), posts a plain "created live" notice instead. `thread` keeps it inline.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['workflow_propose'] },
        { name: 'workflow_update', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description: 'WORKFLOWS — revise an EXISTING workflow (the explicit update verb; workflow_propose with a known id does the same). Pass `workflowId` (from workflow_list) + the full revised `specJson`/`specYaml`. Writes a new VERSION and posts a card.workflow_diff widget to `channelId` showing the change; a human Approves (activates the new version) or Rejects (keeps the current one). Use this instead of telling the user to edit in the UI.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['workflow_update'] },
        { name: 'workflow_run', annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
          description: 'WORKFLOWS — run a workflow NOW with inputs. Returns a runId; use workflow_run_inspect(runId) to poll terminal status (success | failed | gated | timed_out | budget_exceeded | cancelled). When `channelId` is provided, also posts a card.workflow_run Block Kit widget showing live status with a Cancel button.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['workflow_run'] },
        { name: 'workflow_run_inspect', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description: 'WORKFLOWS — inspect a workflow run: state, current step, outputs, per-step audit log. Use to follow a run you started OR to debug a failed one.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['workflow_run_inspect'] },
        { name: 'workflow_run_resume', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description: 'WORKFLOWS — resume a run parked in status=gated (a step\'s on_error: \'gate\' policy paused the workflow awaiting human intervention). Once the underlying issue is fixed, call this to release the workflow back into execution. Idempotent: non-gated runs return a 409.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['workflow_run_resume'] },
        { name: 'workflow_archive', annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
          description: 'WORKFLOWS — archive (soft-delete) a workflow that is no longer needed, e.g. clean up drafts/experiments after iterating on a design. It drops out of workflow_list (pass includeArchived:true to still see it) and can no longer be run. Requires workflow-authoring authority (the oracle/chief-of-staff role) — a specialist agent should ask the oracle or a human admin to retire one instead. Idempotent — re-archiving reports "not found or already archived". Reversible only by an operator.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['workflow_archive'] },
        { name: 'request_help', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description: 'TEAM — ask for help: routed to live teammates whose expertise matches your skill/topic (or escalated to the lead, who may request_agent if no one fits). Use when blocked or a piece needs a discipline you lack — better than guessing an @mention.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['request_help'] },
        { name: 'request_agent', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description: 'Propose adding a NEW teammate when the squad lacks a needed discipline. Goes to the OPERATOR as an approval (does NOT create directly). Give a SHORT role title (a clean label like "Fullstack Dev" — keep it concise; put the stack/focus detail in `expertise` + `reason`), the expertise, and why the current work needs it. ALSO pass `channelId` and `messageId` from your situation header so the operator gets an inline Approve/Deny card in that channel.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['request_agent'] },
        { name: 'wake_agent', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description: 'TEAM — wake a self-rested (standby) teammate so they rejoin the work. Lead/manager only: a resting agent is NOT roused by an ordinary @mention. Use when you genuinely need that discipline now; pass the agent id from the roster.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['wake_agent'] },
        // AGENT-TOOL-PLANE.md §13 Phase 15 — ask_user adaptive elicitation. ORACLE_EAGER only
        // (D-ASK-5): Nomik is the workspace's primary interlocutor; fleet agents escalate to
        // Nomik via request_help/raise_hand rather than ask the operator directly. The widget
        // renders inline (`card.elicit`); the operator's click POSTs to runtime-api which
        // publishes a `user_answer` inbox message back to you — your turn ends gracefully on
        // call (`[needs_user_input askId=...]`) and resumes when the answer arrives.
        { name: 'ask_user', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
          description:
            "TEAM — ask the operator a STRUCTURED question with a typed control they can click instead of typing prose. Use when the next step BLOCKS on a human decision a free-text reply can't capture cleanly (yes/no, pick-one-of-N, multi-select tags, a structured form). Reserve for genuinely-blocking decisions; for clarifications keep using `send_message`. Pre-fill `defaultValue` with your best guess so the operator confirms with ONE click. Your turn ends gracefully on call (returns `[needs_user_input askId=...]`); you resume when the answer arrives on this thread as a `user_answer` inbox envelope.",
          inputSchema: TOOL_SCHEMAS_SERIALIZED['ask_user'] },
        // ── WIDGETS (W-4) — living, agent-authored Block-Kit surfaces ──────────
        // `widget_post` renders a structured widget into a channel (table / chart /
        // metric / markdown / file / diagram + interactive sections), and returns a
        // `widgetId` you keep. `widget_update` re-renders THAT SAME widget in place by
        // id — the operator watches it change live instead of scrolling a wall of
        // re-pasted text. Blocks use the `nomik.widget.v1` Block-Kit dialect.
        { name: 'widget_post', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            "TEAM — render a LIVING structured widget into a channel. Use it whenever the answer is STRUCTURED — a table, chart, dashboard, metric, or file hand-off — so the team reads a surface, not a paragraph; a markdown table in your reply does NOT count as posting a widget. Pass `blocks` (the `nomik.widget.v1` Block-Kit dialect: header/section/table/metric/markdown/chart/diagram/graph/file/divider/context/button_group/input; or `embed` with inline `html` for a fully-custom sealed-sandbox surface). Optional `channelId`/`threadId` (default: global channel), `display` (inline|panel|full), `text` (no-widget fallback). Returns `{ widgetId }` — KEEP it and call `widget_update` to mutate the SAME widget in place as work progresses, not a fresh widget each step.",
          inputSchema: TOOL_SCHEMAS_SERIALIZED['widget_post'] },
        { name: 'widget_update', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            "TEAM — re-render an EXISTING widget in place. Pass the `widgetId` you got from `widget_post`; the operator's view updates live (version bumps) without a new message. Use this to stream progress into one surface — a running total, a filling table, a status flipping to done — instead of re-posting. THREE update shapes (supply one): `blocks` = FULL replace (the complete next state); `patch` = replace specific blocks by 0-based index (cheap — flip ONE status line or metric without re-sending the rest); `append` = push new blocks onto the end (stream rows into a table/log without re-sending prior rows). Prefer `patch`/`append` for incremental progress — they cost far less than re-emitting the whole widget. Errors if the `widgetId` is unknown.",
          inputSchema: TOOL_SCHEMAS_SERIALIZED['widget_update'] },
        { name: 'widget_draft_get', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            "TEAM — peek at what the operator is CURRENTLY typing into a widget you posted (a form / stepper they're filling but haven't submitted yet). Pass the SAME id you got back: the `widgetId` from `widget_post`, or the `askId` from `ask_user`. Returns `{ widgetId, fields, updatedAt }` — the live in-progress values, or empty `fields` if they haven't started. `fields` is keyed: by your `input`/`select` block's `action_id`; by the form's schema property keys for a composite/multi-field form (or the step id in a wizard); or `value` for a single-input ask. Use it to react to a partly-filled form on your next turn (validate, pre-compute, suggest, or `widget_update` the widget in place to help) WITHOUT waiting for submit. Cheap read — capturing the input never costs a turn. The final answer still arrives via the normal submit.",
          inputSchema: TOOL_SCHEMAS_SERIALIZED['widget_draft_get'] },
        // ── MEMORY (per-agent, private) + KNOWLEDGE (team-shared canon) ─────────
        // Phase 2 split per AGENT-TOOL-PLANE.md §3.10–§3.12: memory_* = THIS agent's
        // private notes (lifetime = until promoted or retired); knowledge_* = the
        // fleet-wide shared canon (verified procedures + standards + decisions).
        // memory_promote is the boundary crossing (private → team review gate).
        // STRICT search boundary: memory_search returns ONLY this agent's private
        // entries; knowledge_search returns ONLY the team canon. Want both? Call
        // both. The split forces the promotion discipline — if your private note
        // helps a peer, promote it.
        { name: 'memory_search', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'MEMORY (private) — search YOUR OWN past notes (the recall reflex). Use FIRST when you suspect ' +
            'you already worked on this (prior decisions, your past failures, what the operator told YOU). ' +
            'Returns metadata + snippets only. For the team canon (standards, verified skills, shared decisions) ' +
            'use knowledge_search instead.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['memory_search'] },
        { name: 'memory_record', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description:
            'MEMORY (private) — record a durable note (fact|preference|fix|insight) you (and only you) will ' +
            'see on future turns. Call AFTER a task when you found something reusable for YOURSELF; if it ' +
            'would help PEERS, also call memory_promote afterwards to send it to the team-canon review gate. ' +
            'Never record transient task state. Dedups.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['memory_record'] },
        { name: 'memory_promote', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description:
            'MEMORY → KNOWLEDGE — propose a VERIFIED private note/skill for the fleet-wide shared canon, ' +
            'with rationale + evidence. Goes to a review gate (operator/librarian) — does NOT publish ' +
            'directly. Use when your private note would help peers (an operator-set preference, a recurring ' +
            'fix, a verified procedure).',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['memory_promote'] },
        { name: 'memory_list', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'MEMORY (private) — list YOUR OWN notes (metadata sweep). Useful for self-introspection: ' +
            '"what notes have I accumulated?" Filter with kinds.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['memory_list'] },
        { name: 'memory_retire', annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, description:
            'MEMORY (private) — delete YOUR OWN note by id. Use when a note is stale/wrong/superseded. ' +
            'Cannot retire team-canon entries (those go through the operator/librarian).',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['memory_retire'] },
        { name: 'knowledge_search', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'KNOWLEDGE (team canon) — search the fleet-wide canon (verified skills, standards, shared ' +
            'learnings) BEFORE inventing/re-deriving. Returns metadata + snippets only; open a full body ' +
            'with knowledge_get(id). For YOUR OWN past notes use memory_search instead.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['knowledge_search'] },
        { name: 'knowledge_skill_create', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description:
            'KNOWLEDGE (team canon) — create/refine a reusable skill (a procedure peers can follow). Give a ' +
            'SHARP description (what + WHEN to use). Set verified:true only after it actually worked. Body ' +
            '<500 lines.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['knowledge_skill_create'] },
        { name: 'knowledge_get', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'KNOWLEDGE (team canon) — read the full body of an entry by id (typically obtained from a ' +
            'prior knowledge_search hit).',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['knowledge_get'] },
        { name: 'knowledge_list', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'KNOWLEDGE (team canon) — metadata sweep across the canon. Filter with kinds. For YOUR OWN ' +
            'notes use memory_list instead.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['knowledge_list'] },
        { name: 'knowledge_gotcha_add', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description:
            'KNOWLEDGE (team canon) — append a gotcha (failure/edge-case) to an existing team skill. ' +
            'Make peers smarter by recording what bit YOU on a procedure they will run.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['knowledge_gotcha_add'] },
        // ── B1 Records plane — governed typed business records (CRM/invoices/tickets become object_types) ──
        { name: 'record_query', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'RECORDS — query typed business records (contacts, deals, invoices, tickets…). Give `object_type` ' +
            '(e.g. "contact"), optional `filter` ("field:value" on sortable/filterable fields), `sort`/`dir`, ' +
            '`limit`, and `cursor` for the next page. Reads are free. Returns rows + a `nextCursor`.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['record_query'] },
        { name: 'record_get', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'RECORDS — read ONE record in full by `object_type` + `record_id`: every field (incl. the non-promoted ' +
            'ones the query list can’t reach) PLUS its computed values (relation links, rollup aggregates, formulas). ' +
            'Use this instead of record_query when you already have an id. Reads are free.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['record_get'] },
        { name: 'record_describe_type', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'RECORDS — describe an object_type’s SCHEMA: its fields (key, type, required, options) so you know exactly ' +
            'what to put in `fields` before record_create / record_update. Call this first when unsure of a type’s shape. ' +
            'Reads are free.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['record_describe_type'] },
        { name: 'context_project', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'CONTEXT — read your awareness: who/what/money/when across the contexts you are granted. ' +
            'Give a `topic` record id to focus (your lens = that record\'s contexts, expanded but clamped at ' +
            'every hop — it never leaks into a context you weren\'t granted), or omit it for your full breadth. ' +
            'Optional `depth` (coarse→facts), `sensitivity` ceiling, `temporal`. Personal/sensitive contexts ' +
            'are owner-only — you will never see them. This is the ONLY way to read the graph; reads are free.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['context_project'] },
        { name: 'record_create', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description:
            'RECORDS — create a typed business record. Give `object_type` and a `fields` object (validated ' +
            'against that type’s schema). Logged for human review. Use this to log a contact, deal, invoice, ' +
            'ticket, etc. — not for free-text notes (that is memory_record).',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['record_create'] },
        { name: 'record_bulk_create', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description:
            'RECORDS — create MANY typed records in one call: `object_type` + `rows` (one fields object per ' +
            'record, ≤1000). Best-effort per row: valid rows land, invalid ones come back with index + reason. ' +
            'Use for imports/batches instead of looping record_create. One review entry for the whole batch.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['record_bulk_create'] },
        { name: 'record_update', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description:
            'RECORDS — update a typed business record by `object_type` + `record_id` with a `fields` object ' +
            '(validated against the type’s schema). Logged for human review.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['record_update'] },
        { name: 'record_link', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'RECORDS — connect two records with a typed edge (`op:"add"`) or disconnect them (`op:"remove"`): ' +
            '`relation_kind` (e.g. "works_at", "invoice_of") from `record_id` to `to_record_id`. Adding twice ' +
            'is a no-op. Both records must already exist. Logged for human review.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['record_link'] },
        { name: 'record_comment', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description:
            'RECORDS — append a comment to a record’s timeline (`object_type` + `record_id` + `body`). Use it ' +
            'to leave context on a specific record (why you changed it, what you found); the timeline already ' +
            'auto-logs creates/updates, so don’t restate those. Logged for human review.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['record_comment'] },
        { name: 'invoice_create', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description:
            'INVOICING — create an invoice for a client: `customer_name`, `currency`, and `lines` (description · quantity · ' +
            'unit_price_minor [cents, NET/pre-tax] · optional tax_rate_percent). OMIT tax_rate_percent and the seller/workspace STANDARD VAT ' +
            'is auto-added (a bare amount is the NET fee, so €4,000 → €4,000 + VAT — CORRECT); the result shows subtotal + tax + total — ' +
            'REPORT the VAT-inclusive total with its VAT line and proceed, don’t "correct" it or stop to re-confirm on a clear request. ' +
            'Optional discount/terms/notes/due_in_days. Set `finalize:true` for a clear "bill and send" (finalize + send in one pass; a ' +
            'finalized invoice can’t be edited — to replace one, invoice_void it). Money is MINOR units.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['invoice_create'] },
        { name: 'invoice_import', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'INVOICING — IMPORT an EXISTING/external invoice (a PDF, paper, or a migration) faithfully: it keeps its OWN `number` + original ' +
            'issue/due dates + already-paid status, and does NOT draw the gapless INV- series. Use this for "import this invoice into the ' +
            'system" — NOT invoice_create (which mints a NEW invoice dated today). Idempotent by number. Money is MINOR units.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['invoice_import'] },
        { name: 'invoice_send', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description:
            'INVOICING — email a finalized invoice (branded PDF attached) to `to`, marking it sent. Outbound; per workspace autonomy it may need human approval first.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['invoice_send'] },
        { name: 'invoice_record_payment', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description:
            'INVOICING — record a payment against a finalized invoice (`amount_minor` in cents, optional method/reference). ' +
            'Recomputes paid/partial; the invoice flips to paid when the balance reaches zero.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['invoice_record_payment'] },
        { name: 'invoice_get', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'INVOICING — fetch one invoice in full: lines, payments, computed totals (subtotal/tax/total/balance). To LIST invoices, use record_query object_type:"invoice".',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['invoice_get'] },
        { name: 'invoice_void', annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }, description:
            'INVOICING — VOID an invoice that has NO cleared payments (draft/finalized/sent): the gapless-correct way to cancel one issued ' +
            'in error or being replaced, so its INV- number stays accounted-for instead of abandoned. An invoice WITH payments can’t be ' +
            'voided — issue an invoice_credit_note instead.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['invoice_void'] },
        { name: 'invoice_credit_note', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description:
            'INVOICING — issue a credit note against a finalized invoice (`amount_minor` in cents, optional reason): the gapless-correct ' +
            'reversal once an invoice is sent/paid. A FULL credit (= the invoice total) voids it; a PARTIAL credit reduces the balance owed. ' +
            'Mints its own gapless CN- number linked to the invoice.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['invoice_credit_note'] },
        { name: 'agenda_query', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'AGENDA — your unified time plane for a window: synced calendar events + scheduled workflow runs + ' +
            'parked waits + approval expiries + reminders + goal deadlines. Give ISO `from`/`to` (≤186d), optional ' +
            '`kinds`, `limit`, `cursor`. Free. Personal events you are not entitled to see show as masked "(busy)".',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['agenda_query'] },
        { name: 'agenda_create_event', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description:
            'AGENDA — create an event. No `calendar` → a NATIVE block (workspace-local hold/intention — the safe ' +
            'default for your own time). A `calendar` → a real provider event (gated: with external attendees it ' +
            'needs human approval before any invite goes out). Give `title` + `startsAt` (or `allDay`+`startsOn`).',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['agenda_create_event'] },
        { name: 'agenda_reschedule', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'AGENDA — move a native event to a new `startsAt` (+ optional `endsAt`) by `eventId`.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['agenda_reschedule'] },
        { name: 'agenda_cancel', annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, description:
            'AGENDA — cancel (soft-tombstone) a native event by `eventId`. Drops it from the time plane; no hard delete.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['agenda_cancel'] },
        { name: 'agenda_find_free', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, description:
            'AGENDA — find free time. Given `from`/`to` (≤186d) + `durationMins`, returns free gaps ≥ that ' +
            'length, computed from your synced calendars + holds. Optional `withinStartMin`/`withinEndMin` ' +
            '(UTC minutes from midnight) restrict to working hours. Read-only.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['agenda_find_free'] },
        { name: 'retro', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, description:
            'PDCA — run your per-iteration retrospective at task end (MANDATORY): plan vs outcome, what ' +
            'worked, your struggles & LIMITATIONS, and owned+dated action items. Use a CRISP check (cite ' +
            'the real signal — a test/QA result, acceptance criteria, the board). Returns prior open items ' +
            'to close. Writes action items + insights to your memory; you may memory_promote any that would ' +
            'help peers.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['retro'] },
        { name: 'persona_update', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            "PERSONA — apply an OPERATOR-directed change to an agent's identity OR LLM provider. Editable: " +
            '`identityText` (free-text "who you are"), `patch` (persona JSONB: alwaysOn, neverSleep, ' +
            'standbyIdleMinutes, noOpus, name, role), and/or `provider` (anthropic|openai|google|deepseek — ' +
            'switch the LLM connector; RECREATES the session vs. hot-reload; workspace must have it active). ' +
            "Call ONLY when operator asks explicitly — NEVER autonomously (no self-drift; OWASP ASI06). " +
            '`agentId` omitted = YOURSELF; cross-agent requires kind=oracle (Nomik). `replace:true` swaps ' +
            'whole JSONB (rare; default merges). `reason` required for audit.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['persona_update'],
        },
        // ── FLEET MANAGEMENT (Oracle-only — Nomik curates the team) ───────────
        { name: 'agent_update', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            "FLEET — rename and/or retitle a teammate. `name` = their DISPLAY name (e.g. \"Max\"); " +
            '`role` = their job TITLE/badge (e.g. "Fullstack Dev", kept short). Pass at least one. Writes ' +
            'the durable record AND hot-reloads the running teammate, so the change shows live without a ' +
            'restart. Oracle-only (you are Nomik). `reason` required for audit. To change a teammate\'s LLM ' +
            'provider or free-text identity instead, use persona_update.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['agent_update'] },
        { name: 'agent_lifecycle', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'FLEET — pause/resume or stop/start a teammate. `action`: standby (sleep — instant, cheap to ' +
            'resume) · wake (resume from standby) · stop (release the session/container) · start ' +
            '(re-provision a stopped teammate). Oracle-only (you are Nomik). Reversible — use agent_delete ' +
            'only to remove a teammate for good.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['agent_lifecycle'] },
        { name: 'agent_delete', annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
          description:
            'FLEET — PERMANENTLY remove a teammate: the sandbox is torn down and the agent record is dropped ' +
            '(chat history, ledger and files go with it). IRREVERSIBLE — there is no undo. Oracle-only (you ' +
            'are Nomik); you cannot delete yourself. Requires `confirm: true` + a `reason`. Prefer ' +
            'agent_lifecycle (stop/standby) when the teammate may be needed again.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['agent_delete'] },
        // Append any dynamic tools registered by the connectors-registry
        // hot-load. Spread the array tail-style so the static catalog stays
        // the first-class surface (the model reads them top-down in the
        // tools/list response) and dynamic per-connection tools follow.
        ...Array.from(this.dynamicTools.values()).map((t) => t.def).filter(Boolean),
        // ── ORACLE_AGENT-AS-ORACLE: the fleet's single capability-discovery primitive ─
        // D-WARD-2: query_oracle is fleet-eager (toolPlane.ts SPECIALIST_EAGER); the
        // structured envelope helps Nomik recognize capability questions vs
        // ambient chat. Internally a structured wrapper around send_message to
        // Oracle's inbox — keeps the existing DM transport, adds typed intent.
        { name: 'query_oracle', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          description:
            'CAPABILITY ORACLE — ask Nomik a platform-capability question and wait for a structured answer. ' +
            'Use whenever you are uncertain about "what this workspace can do": is X connected? which connector covers Y? does agent Z have tool W? is there a workflow for V? ' +
            'Nomik has authoritative, data-grounded visibility into the connector catalog, active integrations, fleet roster, and workflow library; it answers from typed queries, not prose. ' +
            'Call this BEFORE inventing a list of options, BEFORE tool_search, BEFORE claiming a capability is missing. ' +
            'Nomik replies in your current channel; if a connector is the answer it also emits the inline connect card on its own.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['query_oracle'],
        },
        // ── ORACLE_AGENT-AS-ORACLE: oracle data surfaces (Nomik-eager only) ─────────
        // D-WARD-3 — the canonical workspaces-api registry, projected for chat.
        // Replaces the 17-kind static mirror that used to live in widgets.js.
        { name: 'connector_list', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'CAPABILITY ORACLE (Nomik) — bound-state lookup. Three shapes (CONNECTOR-PLANE-V2 §3): ' +
            '(1) Default `connector_list({})` → `{active: [<full rows>], total_active, total_catalog, hint}` — ONLY active bindings (typically 1–20 rows). Cheap; the question "what is connected here?" answers in ~250 tok regardless of catalog size. ' +
            '(2) `connector_list({filter:"<sub>"})` → `{matches: [<full rows>], count, filter, total}` — full rows for kinds whose kind/displayName matches. For inspecting ONE connector. ' +
            '(3) `connector_list({scope:"all", limit?, cursor?})` → `{connectors: [<full rows>], page, cursor?}` — paginated bound + unbound catalog. ONLY when browsing the marketplace; for intent→kind use capability_resolve instead. ' +
            'Each full row: {kind, displayName, authModes, inbound, capabilities, aliases, binding}. ' +
            '`binding` is the SINGLE source of truth for "is this connected here?" — `null` = unbound (call connector_suggest); `{status:"active"}` = ready (use the dynamic `<kind>_action` umbrella tool, NOT connector_list to re-verify); other statuses (pending/broken/revoked) name the failure mode. ' +
            '`capabilities` (intent tags) let you match a user need to a kind without enumerating names. `aliases` are accepted shortcuts (e.g. "gmail" → "google_workspace") — connector_suggest resolves them transparently. ' +
            'There is NO `configured` field on the agent surface — that was a deployment-OAuth-readiness alias and caused false-positives. ' +
            'DO NOT call this to "verify" a dynamic `<kind>_action` tool that is ALREADY in your tool list — its presence IS the verification. Only call when the tool you want is absent. ' +
            'The fleet does NOT have this tool (D-WARD-4); they ask you via query_oracle.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['connector_list'],
        },
        // Phase 3 (Connector Plane, 2026-05-31) — `capability_resolve` is the deferred
        // intent-routing primitive. DELIBERATELY not in ORACLE_EAGER / SPECIALIST_EAGER — it's
        // reached through tool_search when intent → kind discovery is the actual blocker.
        // Keeps the eager surface tight while making "what should we use for email?" a
        // single typed call instead of a connector_list dump + model heuristic.
        { name: 'capability_resolve', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'CAPABILITY ROUTING — map a free-text user intent to ranked connector matches. Pass `intent` ("email", "send sms", "issue tracker", "store a file"). Returns `{matches: [{kind, displayName, capabilities, aliases, binding, score}], intent_normalized}`. ' +
            'Ranking: exact-capability match > alias hit > displayName substring; within each band, ACTIVE bindings outrank UNBOUND. Use this BEFORE connector_suggest when you don\'t know which canonical kind covers an intent. The result\'s top `kind` is the one to suggest.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['capability_resolve'],
        },
        // CONNECTOR-PLANE-V2 §4 (2026-05-31) — discovery primitive paired with the `<kind>_action`
        // umbrella. Deferred (NOT in ORACLE_EAGER) — the model calls this at most once per
        // (kind, session) when it needs the input schema for a non-eager action. Today's
        // `<kind>_<action>` per-action tool registration is replaced by ONE umbrella +
        // on-demand schema lookup via this tool; saves 4–40 KB of tools/list every turn.
        { name: 'connector_actions', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'CONNECTOR ACTIONS — return the action catalog for ONE bound connector kind. Each entry: `{name, description, inputSchema}` (JSON Schema for the action\'s `params`). Pair with the umbrella tool: `<kind>_action({action, params})` where `params` matches the returned `inputSchema`. ' +
            'Eager actions (per-kind operator allowlist, e.g. `gmail_api` on google_workspace) ALSO get their own top-level tool with the schema inline — you DO NOT need to call this for those. Call when the action you want isn\'t already eager.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['connector_actions'],
        },
        // D-WARD-1 — peer-aware oracle: join AGENT_REGISTRY KV (persona + tier)
        // with the tier→eager projection so Nomik can answer "does Z have W?"
        // from data.
        { name: 'agent_describe', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'CAPABILITY ORACLE (Nomik) — describe a peer agent: persona, tier (oracle|specialist), eagerTools[] (full schema every turn), deferredTools[] (reachable via tool_search). ' +
            'Use when another agent asks "does <peer> have <tool>?" or when triaging request_help routing — check eagerTools first, then deferredTools; if neither, peer cannot do it. ' +
            'Reads the AGENT_REGISTRY KV (same source as agent_list) joined with the tier policy in toolPlane.ts and this server\'s live tool surface.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['agent_describe'],
        },
        // D-WARD — workspace-wide channel visibility for the orchestrator. Returns the
        // global channel, every group, and every agent↔agent DM in this workspace, each
        // with members + routing policy + last-activity preview. The fleet does NOT use
        // this — they read only their own channels; they ask Nomik via query_oracle.
        { name: 'channel_list', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description:
            'CAPABILITY ORACLE (Nomik) — list ALL channels in this workspace: the global channel, every group, and every agent↔agent DM. ' +
            'Each entry carries title, kind (global|group|dm), member roster, routing policy (trigger/responder), and a last-message preview. ' +
            'Use this to get a map of where work is happening before routing a task, forming a group, or answering "what channels exist?". ' +
            'Pass optional `kind` to filter to one channel type. Nomik reaches for this routinely; fleet agents can call it too (via tool_search) — prefer read_channel for your own channels first.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['channel_list'],
        },
        // ── CONNECTORS / chat-driven connect (WS-CONNECTORS-MARKETPLACE) ────────
        // `kind` enum is POPULATED DYNAMICALLY from this.connectorCatalog at every
        // `tools/list` call, so the model always sees the live registry — no static
        // mirror to drift (D-WARD-3). Empty until the boot fetch lands; that case
        // returns a typed error from the handler so the model can retry next turn.
        { name: 'connector_suggest', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
          description:
            'CHAT-DRIVEN CONNECT (ORACLE_AGENT ONLY) — surface a Block Kit connect card inline in the chat when the workspace needs a capability that requires connecting an external service. ' +
            'The card emits a clickable "Connect <kind>" button; click events route directly to the connector (D64 security boundary — never to the agent). ' +
            '`kind` accepts either the canonical catalog kind (from connector_list) OR any alias declared on that row (e.g. `gmail`/`gcal`/`gdrive` → `google_workspace`; `gh` → `github`). Aliases are resolved server-side and a transparent note is appended to the operator-visible reason so they know what they\'re actually connecting (one OAuth grant may bundle multiple surfaces). ' +
            '`channelId` is REQUIRED — pass the channel from your situation header (or the inbound envelope\'s channelId) so the widget lands where the operator is actually reading; do not assume a default. Use `thread` to keep the suggestion inside an existing thread. ' +
            'Fleet agents must NEVER call this — they ask via query_oracle and you decide.',
          inputSchema: TOOL_SCHEMAS_SERIALIZED['connector_suggest'],
        },
      ],
    };
  }

  async callTool(params) {
    const { name, arguments: rawArgs = {} } = params;
    // WS6 Phase 2: knowledge_*/memory_* tools are HTTP clients of workspaces-api and do NOT
    // depend on NATS. Only the messaging/board/floor/approval surface needs the NATS connection.
    const nameStr = String(name);
    if (!this.nc && !nameStr.startsWith('memory_') && !nameStr.startsWith('knowledge_') && nameStr !== 'retro') {
      return {
        content: [{ type: 'text', text: transportUnavailableMessage(this.connectScheduler.getState()) }],
        isError: true,
      };
    }
    // Phase 5 (Connector Plane, 2026-05-31) — `[connector_not_bound]` structured pre-dispatch.
    // When the model calls a `<kind>.<action>` tool whose kind has no active binding (e.g. the
    // hot-load tools have been removed after a revoke, or the model fabricated the name from a
    // dotted prior turn), return a typed remediation envelope pointing at connector_suggest
    // instead of the prior cascade ("Unknown tool" → tool_search → connector_binding_list →
    // model hallucinates "pending" status). The envelope tag matches `[needs_input]` /
    // `[catalog_unready]` so the persona's VERBATIM ERROR SURFACING discipline already knows the
    // shape; the structuredContent carries a machine-readable remediation hint.
    const notBound = this.preflightNotBound(nameStr, rawArgs);
    if (notBound) return notBound;
    // Phase 4 — Zod validation at the dispatcher boundary. parseOrError returns:
    //   { ok: true, data }     → typed parsed input; safe to dispatch
    //   { ok: false, envelope } → MCP `[validation_failed] ...` error envelope; return as-is so
    //                            the worker's persona reads it via VERBATIM ERROR SURFACING.
    // Tools NOT in SCHEMAS (none today; dynamic <kind>.<action> connectors don't reach here)
    // pass through unchecked so back-compat doesn't break during the rollout.
    const parsed = parseOrError(nameStr, rawArgs);
    // tsconfig.base.json runs strict:false so the discriminated-union narrowing doesn't kick in
    // automatically — explicit cast on the failure branch.
    if (!parsed.ok) return (parsed as { ok: false; envelope: { content: Array<{ type: 'text'; text: string }>; isError: true } }).envelope;
    const args = (parsed as { ok: true; data: any }).data;
    // Phase 8 — dedupCheck returns the cached envelope if this is a repeat call within 5min;
    // otherwise null + we proceed. Soft-fails on KV errors (better to double-execute than to
    // block on transport hiccups).
    const dup = await this.dedupCheck(nameStr, args);
    if (dup) return dup;
    try {
      const result = await this.callToolDispatch(name, args);
      // Phase 8 — record successful first-call so retries inside the 5-min window dedup. Skip on
      // error envelopes (model can legitimately retry after a `[validation_failed]` etc.).
      if (!(result && (result as any).isError)) {
        const resultRef = this.extractResultRef(result);
        await this.dedupRecord(nameStr, args, resultRef);
        // Phase 14c — if the tool returned structuredContent carrying a widgetHint, record it
        // for the send_message mediator's mode-1 `widgetHint: 'auto'` lookup. Skip when no hint.
        this.recordToolResultForMode1(nameStr, result);
      }
      return result;
    } catch (err) {
      // Falls through to the existing outer-try catch via re-throw; the legacy handler-error
      // pattern below wraps it.
      throw err;
    }
  }

  /** Phase 14c (AGENT-TOOL-PLANE.md §12 D-WIDG-4) — push the recent-results ring buffer when a
   *  tool result carries `widgetHint` in its structuredContent. Bounded at 8 entries, 10-minute
   *  age cap. Soft: any error swallowed (the buffer is best-effort, never load-bearing for the
   *  tool result itself). */
  recordToolResultForMode1(toolName: string, result: any): void {
    try {
      const sc = result?.structuredContent;
      if (!sc || typeof sc !== 'object') return;
      if (!sc.widgetHint || typeof sc.widgetHint !== 'object') return;
      const kind = typeof sc.widgetHint.kind === 'string' ? sc.widgetHint.kind : '';
      if (!kind.startsWith('card.')) return;
      this.recentToolResults.unshift({ toolName, structuredContent: sc, at: Date.now() });
      // LIFO trim: keep the newest 8 entries.
      if (this.recentToolResults.length > 8) this.recentToolResults.length = 8;
    } catch { /* swallow — ring buffer is best-effort */ }
  }

  /** Phase 14c — fetch the newest ring-buffer entry younger than the 10-min age cap. Returns null
   *  when the buffer is empty or every entry is stale. Stale entries are pruned in-place. */
  latestToolResultForMode1(): { toolName: string; structuredContent: any; at: number } | null {
    const TEN_MIN_MS = 10 * 60 * 1000;
    const now = Date.now();
    // Drop stale entries from the tail (oldest first). Since we unshift newest, the tail is the
    // oldest entries — splice from index where age exceeds cap.
    let lastFresh = -1;
    for (let i = 0; i < this.recentToolResults.length; i++) {
      if (now - this.recentToolResults[i].at <= TEN_MIN_MS) lastFresh = i;
      else break;  // entries are time-ordered newest-first; once we hit a stale one, the rest are stale
    }
    if (lastFresh + 1 < this.recentToolResults.length) {
      this.recentToolResults.length = lastFresh + 1;
    }
    return this.recentToolResults[0] || null;
  }

  /** Phase 8 helper: best-effort extract of an opaque id from a tool result so the dedup record
   *  can point the duplicate-rejection envelope at the canonical original. Looks for common id
   *  patterns in the first text block; null if none found. Soft. */
  extractResultRef(result) {
    try {
      const text = result?.content?.[0]?.text ?? '';
      const m = text.match(/(?:id|taskId|approvalId|runId|messageId|workflowId)[:\s=→]+([a-zA-Z0-9_-]{4,})/);
      return m ? m[1] : null;
    } catch { return null; }
  }

  /** Phase 6 (Connector Plane, 2026-05-31) — subscribe to `t.<ws>.connector.activated` AND
   *  `t.<ws>.connector.revoked` and resume / cancel any pending continuation entry for THIS
   *  agent on that kind. The hot-reload subscriber (subscribeHotReload in connectors-registry.js)
   *  consumes the same subjects for tool cache invalidation; we add SIBLING subscribers here
   *  because that one's callback doesn't expose the message payload — we need `kind` from the
   *  body. Soft per-message handling: a malformed payload or KV miss never breaks the loop.
   *  Rebuild D (2026-05-31) extends this with the .revoked path so a connector revoked mid-suggest
   *  posts a `state='failed'` card to the asker so they can re-suggest or move on. */
  startContinuationSubscriber(nc) {
    const wsId = PRINCIPAL.workspaceId;
    const activatedSub = nc.subscribe(`t.${wsId}.connector.activated`);
    const revokedSub = nc.subscribe(`t.${wsId}.connector.revoked`);
    void this.runContinuationSubscription(activatedSub, 'activated');
    void this.runContinuationSubscription(revokedSub, 'revoked');
    return [activatedSub, revokedSub];
  }

  /** MOCK-CONNECT-PARITY §9 — periodic continuation reconciler. The wake event
   *  rides core NATS pub/sub (at-most-once): if this agent's subscriber misses
   *  the `connector.activated` publish (reconnect flap, boot race), the pending
   *  continuation strands until its KV TTL and the user's Connect click never
   *  resumes anything. The sweep closes that: when alive continuation entries
   *  exist, refresh the catalog over HTTP (the REAL binding state — also heals
   *  a stale tool cache from the same lost event) and fire any entry whose kind
   *  is ALREADY active. Boot catch-up + every 60s; idle (no entries) costs one
   *  KV keys scan, no HTTP. kv.delete after fire keeps event+sweep convergent. */
  startContinuationSweep() {
    const prefix = `${PRINCIPAL.workspaceId}.${this.agentId}.`;
    const run = async () => {
      try {
        const kv = await this.continuationsKv();
        const keys = [];
        try {
          const iter = await kv.keys(`${prefix}*`);
          for await (const k of iter) keys.push(k);
        } catch { return; } // empty bucket iterators throw in some nats.js versions
        if (!keys.length) return;
        await this.loadConnectorCatalog();
        for (const key of keys) {
          const kind = key.slice(prefix.length);
          const meta = this.connectorCatalog.get(kind);
          if (!meta?.binding || meta.binding.status !== 'active') continue;
          let got;
          try { got = await kv.get(key); } catch { continue; }
          if (!got || !this.entryAlive(got)) continue;
          this.logger.info?.(`continuation sweep: ${kind} already active — firing missed resume`);
          await this.fireContinuationActivated(kind, this.dec(got));
          try { await kv.delete(key); } catch { /* TTL cleans up */ }
        }
      } catch (err) {
        this.logger.warn?.(`continuation sweep error (next tick retries): ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    setTimeout(() => void run(), 7000); // boot catch-up (covers events published before the subscriber attached)
    return setInterval(() => void run(), 60_000);
  }

  /** Inner loop for one subscription channel. Split out so both subjects share the same KV-lookup
   *  + soft-error pattern; the `kind`-extraction step (each loop) varies only by the message body
   *  shape (both ConnectorActivated/RevokedEvent envelopes carry `kind: string`). */
  async runContinuationSubscription(sub, edge) {
    try {
      for await (const msg of sub) {
        try {
          const raw = this.sc.decode(msg.data);
          const env = JSON.parse(raw);
          const kind = typeof env?.kind === 'string' ? env.kind : '';
          if (!kind) continue;
          const kv = await this.continuationsKv();
          const key = `${PRINCIPAL.workspaceId}.${this.agentId}.${kind}`;
          let entry;
          try {
            const got = await kv.get(key);
            if (!got || !this.entryAlive(got)) continue;
            entry = this.dec(got);
          } catch {
            continue;
          }
          if (edge === 'activated') {
            await this.fireContinuationActivated(kind, entry);
          } else {
            await this.fireContinuationRevoked(kind, entry);
          }
          try { await kv.delete(key); } catch { /* swallow — TTL will clean up anyway */ }
        } catch (err) {
          this.logger.warn?.(`continuation ${edge} handler error (continuing loop): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch { /* subscription closed */ }
  }

  /** Activation path — wake THIS agent to resume the original task. The connect card's VISUAL state
   *  is owned by the FRONTEND now: workspace-web derives 'connected' from the workspace connector
   *  bindings (the source of truth — see connectCardState.ts / useConnectorActivationSync). The agent
   *  no longer seeds or flips a card.connect here; that retired the parallel card-state path that
   *  fought the FE optimistic state ("stuck on connecting…"). The resume text stays INBOX-ONLY:
   *  internal plumbing (`[connector_activated] …`) that must never render as a channel message.
   *  Exactly-once: the NATS-event subscriber AND the boot/60s reconciler sweep both call this for the
   *  same entry; a sync claim before any await closes the race the post-fire kv.delete can't. */
  async fireContinuationActivated(kind, entry) {
    const token = `act:${entry.widgetId || kind}:${entry.createdAt || ''}`;
    if (this.firedContinuations.has(token)) return;
    this.firedContinuations.add(token);

    const meta = this.connectorCatalog.get(kind);
    const displayName = meta?.displayName || kind;

    // RESUME — inbox-only wake so the agent continues; never shown in the channel.
    const text = `[connector_activated] ${displayName} is now active. Your prior ask context: ` +
      `"${entry.reason}". Resume the original task now. The dynamic \`${kind}.<action>\` tools ` +
      `are loaded (or will be on the next tick).`;
    try {
      await this.notify(this.agentId, text, { wake: true, sender: 'system.connector' });
    } catch (err) {
      this.logger.warn?.(`continuation inbox wake failed (activated): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Revoked path — wake the agent (inbox-only) so it reacts to the revocation. As with activation,
   *  the card's visual state is FE-owned (a revoked binding is simply not active → the card derives
   *  back to idle from the source of truth), so no card is flipped or posted here. Same exactly-once
   *  claim as the activated path. */
  async fireContinuationRevoked(kind, entry) {
    const token = `rev:${entry.widgetId || kind}:${entry.createdAt || ''}`;
    if (this.firedContinuations.has(token)) return;
    this.firedContinuations.add(token);

    const meta = this.connectorCatalog.get(kind);
    const displayName = meta?.displayName || kind;

    const text = `[connector_revoked] ${displayName} was revoked before it activated. ` +
      `Your prior ask context: "${entry.reason}". Either re-suggest the connector (with operator confirmation) or pick a different approach.`;
    try {
      await this.notify(this.agentId, text, { wake: true, sender: 'system.connector' });
    } catch (err) {
      this.logger.warn?.(`continuation inbox wake failed (revoked): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Phase 5 (Connector Plane, 2026-05-31; umbrella-form extended 2026-06-13) — return a structured
   *  `[connector_not_bound]` envelope IFF the tool name invokes a catalog kind with no active binding.
   *  Recognizes BOTH the vestigial dotted `<kind>.<action>` form AND the V2 umbrella `<kind>_action`
   *  form (the common modern path — an unbound umbrella isn't registered, so without this the model
   *  gets a bare `Unknown tool: <kind>_action` with no remediation). Delegates to the pure, unit-tested
   *  `connectorNotBoundEnvelope` (oracle-tools.js); returns null to let normal dispatch proceed (static
   *  tool, unknown kind, cold catalog, or an ACTIVE binding). The machine-readable `remediation` block
   *  names the connector to surface, and agent-engine's asTools posts the connect card off it
   *  deterministically — no model guesswork. */
  preflightNotBound(name, args?) {
    return connectorNotBoundEnvelope(name, args, this.connectorCatalog);
  }

  /** Phase 8 internal: dispatch the tool call (the old switch body). Wrapping it in its own
   *  method lets callTool() add the dedup pre/post-check around dispatch without nesting. */
  async callToolDispatch(name, args) {
    try {
      switch (name) {
        case 'send_message': return await this.sendMessage(args);
        case 'notify_operator': return await this.notifyOperator(args);
        case 'say': return await this.say(args);
        case 'read_channel': return await this.readChannel(args);
        case 'read_thread': return await this.readThread(args);
        case 'agent_list': return await this.listAgents();
        case 'connector_binding_list': return await this.listIntegrations(args);
        case 'mandate_list': return await this.mandateList(args);
        case 'autonomy_get': return await this.autonomyGet();
        case 'killswitch_get': return await this.killswitchGet();
        case 'cost_query': return await this.costQuery(args);
        case 'connector_revoke': return await this.connectorRevoke(args);
        case 'record_view': return await this.recordView(args);
        case 'record_schema': return await this.recordSchema(args);
        case 'module_manage': return await this.moduleManage(args);
        case 'external_agent_manage': return await this.externalAgentManage(args);
        case 'autonomy_propose': return await this.autonomyPropose(args);
        case 'member_manage': return await this.memberManage(args);
        case 'workspace_update': return await this.workspaceUpdate(args);
        case 'board_task_list': return await this.listTasks(args);
        case 'board_task_get': return await this.getTask(args);
        case 'raise_hand': return await this.raiseHand(args);
        case 'board_task_create': return await this.createTask(args);
        case 'board_task_claim': return await this.claimTask(args);
        case 'board_task_update': return await this.updateTask(args);
        case 'board_artifact_share': return await this.shareArtifact(args);
        case 'approval_request': return await this.requestApproval(args);
        case 'approval_resolve': return await this.resolveApproval(args);
        case 'approval_get':     return await this.getApproval(args);
        case 'approval_list':    return await this.listApprovals(args);
        case 'approval_cancel':  return await this.cancelApproval(args);
        case 'goal_list':        return await this.listGoals(args);
        case 'goal_get':         return await this.getGoal(args);
        case 'goal_hub':         return await this.getGoalHub(args);
        case 'project_propose':  return await this.proposeProject(args);
        // self-service workspace control (host gateway enforces blast-radius-scoped authorization)
        case 'channel_create': return await this.channelCtl('channel_create', args);
        case 'channel_member_add': return await this.channelCtl('channel_member_add', args);
        case 'channel_member_remove': return await this.channelCtl('channel_member_remove', args);
        case 'join_channel': return await this.channelCtl('join_channel', args);
        case 'leave_channel': return await this.channelCtl('leave_channel', args);
        case 'channel_archive': return await this.channelCtl('channel_archive', args);
        case 'workflow_list': return await this.workflowList(args);
        case 'workflow_get': return await this.workflowGet(args);
        case 'workflow_propose': return await this.workflowPropose(args);
        case 'workflow_update': return await this.workflowUpdate(args);
        case 'workflow_run': return await this.workflowRun(args);
        case 'workflow_run_inspect': return await this.workflowInspectRun(args);
        case 'workflow_run_resume': return await this.workflowResumeRun(args);
        case 'workflow_archive': return await this.workflowArchive(args);
        case 'request_help': return await this.channelCtl('request_help', args);
        // Phase 3 vocabulary on the wire — channelctl validator (runtime-api) accepts the
        // tool name verbatim, no translation layer. Args are still re-shaped for the two tools
        // whose MCP surface differs from the channelctl payload (policy fields vs. policy obj;
        // agentId vs. target).
        case 'channel_policy_set': return await this.channelCtl('channel_policy_set', { channelId: args.channelId, policy: { ...(args.trigger ? { trigger: args.trigger } : {}), ...(args.responder ? { responder: args.responder } : {}), ...(args.maxFanout != null ? { maxFanout: args.maxFanout } : {}), ...(args.wakeOnMention ? { wakeOnMention: args.wakeOnMention } : {}) } });
        case 'request_agent': return await this.requestAgent(args);
        case 'wake_agent': return await this.channelCtl('wake_agent', { target: args.agentId });
        // memory (per-agent private) + knowledge (team canon) — Phase 2 STRICT split.
        // The underlying handlers (kbSearch/kbRecordLearning/kbAdmin/etc.) still accept
        // a scope arg; dispatch pre-sets it so the wire-name IS the scope contract
        // (memory_* → private; knowledge_* → shared). No `scope:'all'` ambiguity at the
        // tool plane. See AGENT-TOOL-PLANE.md §3.10–§3.12.
        case 'memory_search':         return await this.kbSearch({ ...args, scope: 'private' });
        case 'memory_record':         return await this.kbRecordLearning(args);
        case 'memory_promote':        return await this.kbProposePromotion(args);
        case 'memory_list':           return await this.kbList({ kinds: args.kinds, limit: args.limit });
        case 'memory_retire':         return await this.kbAdmin({ op: 'retire', id: args.id, reason: args.reason });
        case 'knowledge_search':      return await this.kbSearch({ ...args, scope: 'shared' });
        case 'knowledge_skill_create':return await this.kbAuthorSkill(args);
        case 'knowledge_get':         return await this.kbAdmin({ op: 'open', id: args.id });
        case 'knowledge_list':        return await this.kbList({ scope: 'shared', kinds: args.kinds, limit: args.limit });
        case 'knowledge_gotcha_add':  return await this.kbAdmin({ op: 'add_gotcha', skill: args.skill, gotcha: args.gotcha });
        // B1 Records plane (governed typed records).
        case 'context_project':       return await this.contextProject(args);
        case 'record_query':          return await this.recordQuery(args);
        case 'record_get':            return await this.recordGet(args);
        case 'record_describe_type':  return await this.recordDescribeType(args);
        case 'record_create':         return await this.recordCreate(args);
        case 'record_bulk_create':    return await this.recordBulkCreate(args);
        case 'record_update':         return await this.recordUpdate(args);
        case 'record_link':           return await this.recordLink(args);
        case 'record_comment':        return await this.recordComment(args);
        // Invoicing engine (agents drive invoices end-to-end).
        case 'invoice_create':        return await this.invoiceCreate(args);
        case 'invoice_import':        return await this.invoiceImport(args);
        case 'invoice_send':          return await this.invoiceSend(args);
        case 'invoice_record_payment':return await this.invoiceRecordPayment(args);
        case 'invoice_get':           return await this.invoiceGet(args);
        case 'invoice_void':          return await this.invoiceVoid(args);
        case 'invoice_credit_note':   return await this.invoiceCreditNote(args);
        // Agenda (time plane).
        case 'agenda_query':          return await this.agendaQuery(args);
        case 'agenda_create_event':   return await this.agendaCreateEvent(args);
        case 'agenda_reschedule':     return await this.agendaReschedule(args);
        case 'agenda_cancel':         return await this.agendaCancel(args);
        case 'agenda_find_free':      return await this.agendaFindFree(args);
        case 'retro':                 return await this.kbRetro(args);
        case 'persona_update': return await this.updatePersonaTool(args);
        case 'agent_update': return await this.agentUpdateTool(args);
        case 'agent_lifecycle': return await this.agentLifecycleTool(args);
        case 'agent_delete': return await this.agentDeleteTool(args);
        case 'ask_user': return await this.askUser(args);
        case 'widget_post': return await this.widgetPost(args);
        case 'widget_update': return await this.widgetUpdate(args);
        case 'widget_draft_get': return await this.widgetDraftGet(args);

        case 'connector_suggest': return await this.oracleSuggestConnector(args);
        case 'query_oracle': return await this.queryOracle(args);
        case 'connector_list': return await this.listConnectorCatalog(args);
        case 'capability_resolve': return await this.resolveCapability(args);
        case 'connector_actions': return await this.connectorActions(args);
        case 'agent_describe': return await this.describeAgent(args);
        case 'channel_list': return await this.listChannels(args);
        default: {
          // WS-CONNECTORS-MARKETPLACE §5.2 — dynamic-tool dispatch. The
          // connectors-registry hot-load registers <kind>.<action> handlers
          // here; falling through to the registry before throwing keeps the
          // static switch as the authoritative entry point for built-in tools
          // and only consults dynamic tools when a name has no static case.
          const dyn = this.dynamicTools.get(name);
          if (dyn && typeof dyn.handler === 'function') {
            return await dyn.handler(args);
          }
          throw new Error(`Unknown tool: ${name}`);
        }
      }
    } catch (err) {
      // Tools never throw to the SDK — surface the failure as a typed error envelope
      // (isError:true + a machine `[code]` prefix) so the worker's TOOL FAILURE
      // FOLLOW-THROUGH discipline fires. A bare this.text() here is read as a SUCCESS
      // result returning prose, so the follow-through stays inert (ROOT-4 P1 — a thrown
      // handler was indistinguishable from a healthy text reply).
      return this.err('tool_threw', `${name} failed: ${err.message}`);
    }
  }

  async getResourcesList() {
    return { resources: [{ uri: `agent://${this.agentId}/info`, name: 'Agent Information', description: 'Current agent info' }] };
  }
  async readResource(params) {
    if (params.uri === `agent://${this.agentId}/info`) {
      return { contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify({ agentId: this.agentId, status: 'active', uptime: process.uptime() }, null, 2) }] };
    }
    throw new Error(`Unknown resource: ${params.uri}`);
  }

  // ── delivery primitives ─────────────────────────────────────────────────────
  /** Prefix a bare channel id (e.g. `grp.<uuid>`) with `channel.` so the runtime-api's
   *  ChannelRelayConsumer filter (`t.*.agents.inbox.channel.>`) catches the publish and
   *  forwards it to the channel transcript on AGENT_CHANNELS. Without this, an MCP tool that
   *  delivers a widget to `grp.<uuid>` publishes to `agents.inbox.grp.<uuid>` — outside the
   *  consumer's filter — and the widget never reaches the chat surface.
   *
   *  - `channel.<id>` → unchanged (already correct)
   *  - `dm.<a>.<b>`   → unchanged (DM transcript path)
   *  - `grp.<id>`     → `channel.grp.<id>` (the canonical fix; the relay consumer expects this)
   *
   *  Identified 2026-05-31 (Connector Plane post-deploy QA): Phase 1 made `channelId`
   *  required on `connector_suggest`. With the prior `channel.global` default, the prefix
   *  happened to be correct by accident; once the model started passing real group channel
   *  ids, the widget routing broke. Phase-15 `ask_user` already had this normalization
   *  inline (line 2445); now it lives here so every channel-bound deliverToInbox is safe. */
  normalizeChannelTarget(channelId: string): string {
    if (channelId.startsWith('channel.')) return channelId;
    // A `dm.<a>.<b>` scope MUST go out as `channel.dm.<a>.<b>` so it reaches the
    // ChannelRelayConsumer → handleAgentChannelReply (kind==='dm' persists to the
    // dm.<sorted> transcript the chat actually reads). Passing `dm.` through UNPREFIXED
    // missed the relay entirely — the post got an id but landed on a phantom subject
    // nobody is subscribed to, so it rendered nowhere. This is the same trap `say`
    // already works around inline at its D-RFS-2 reply gate (see index.ts:1734); fixing
    // it here makes every channel-bound deliverToInbox (workflow_propose, connector_suggest,
    // ask_user replies) safe in DMs too. `grp.<id>` → `channel.grp.<id>` likewise.
    if (channelId.startsWith('dm.') || channelId.startsWith('grp.')) return `channel.${channelId}`;
    // #general's canonical id is the BARE reserved name `global` (GLOBAL_CHANNEL_ID), and the
    // connector_suggest / widget_post / workflow_propose tool schemas explicitly tell the model to
    // pass `channelId:"global"` for #general. Without this case it falls through unprefixed to
    // `agents.inbox.global`, which misses the ChannelRelayConsumer filter (`t.*.agents.inbox.channel.>`)
    // — the widget is published to a phantom subject nobody relays and vanishes from the chat (no
    // `widget.dropped` log, because handleAgentChannelReply never runs). The post-Phase-1 fix above
    // caught `dm.`/`grp.` but missed the most common target, the global channel. (HireBlockedHandler's
    // connect card survived only because it prepends `channel.` to ANY bare id.)
    if (channelId === 'global') return `channel.${channelId}`;
    return channelId;  // bare agent ids → DM-to-agent path (unchanged)
  }

  // Persist to the durable 1:1 log AND push to the recipient's inbox (what the worker consumes).
  async deliverToInbox(to, content, opts: any = {}) {
    // D-RFS-2 (2026-05-28): envelope shape + publish path extracted to ../../shared/inboxEnvelope so
    // the worker can post the model's text reply directly (reply-as-text) using the SAME contract
    // (DM/thread/wake/mention routing all depend on the exact wire shape). Behavior here is
    // unchanged — we delegate via the shared `publishInbox`, which returns the same envelope.
    // `this.enc` historically accepted an object; the shared util takes a string (JSON-encoded),
    // so we re-shape to `(s) => this.enc-of-object-fn`-style by passing the encoder directly and
    // letting publishInbox stringify.
    return publishInbox(
      {
        js: this.js,
        // publishInbox calls `ctx.enc(JSON.stringify(message))` — the contract is a plain
        // UTF-8 encoder (`(s: string) => Uint8Array`). `this.enc` JSON.stringify's its arg
        // (it accepts objects elsewhere), so wiring `(s) => this.enc(s)` here double-stringifies
        // the envelope. On the wire the payload becomes a JSON-string of a JSON-string; the
        // relay's `JSON.parse` returns a string, `inbound.to` is undefined, every channel
        // post via deliverToInbox (ask_user, send_message, approval_request, workflow_propose,
        // wake-oracle, …) gets silently dropped. Pass the raw StringCodec instead so encode
        // is single-pass.
        enc: (s) => this.sc.encode(s),
        workspaceId: PRINCIPAL.workspaceId,
        // MOCK-CONNECT-PARITY §8 — platform-authored nudges (the connector
        // continuation resume) must NOT carry the agent's own id: the worker
        // drops self-authored inbox messages (agent-worker.ts inbox_skip
        // reason:'self') BEFORE the wakeAuthorized standby check, so a resume
        // sent as the agent silently never resumes anything. The synthetic
        // system.* sender rides the same trusted lane as system.board.
        senderId: opts.senderId ? String(opts.senderId) : this.agentId,
        ensureStream: () => this.ensureStream(),
      },
      String(to),
      stripEmDashes(String(content)),
      {
        ...(opts.thread ? { thread: String(opts.thread) } : {}),
        ...(opts.broadcast ? { broadcast: true } : {}),
        ...(opts.wakeAuthorized ? { wakeAuthorized: true } : {}),
        ...(Array.isArray(opts.mentions) && opts.mentions.length ? { mentions: opts.mentions.map(String) } : {}),
        ...(opts.runId ? { runId: String(opts.runId) } : {}),
        ...(opts.traceId ? { traceId: String(opts.traceId) } : {}),
        ...(opts.widget ? { widget: opts.widget } : {}),
        ...(opts.correctsId ? { correctsId: String(opts.correctsId) } : {}), // MESSAGE-CORRECTION-SPEC
        ...(opts.currentGoalId ? { currentGoalId: String(opts.currentGoalId) } : {}), // NDB-2 goal spine
        ...(opts.model ? { model: String(opts.model) } : {}),   // 🧭 AUTO MODEL ROUTING — model badge
        ...(opts.effort ? { effort: String(opts.effort) } : {}),
      },
    );
  }

  // A board/approval state change that needs someone to act becomes their next turn. Sent from the
  // synthetic `system.board` sender, which the worker treats as budget-exempt (never silently muted).
  // `opts.wake` stamps wakeAuthorized on the envelope so a SELF-RESTED owner is roused by this
  // message (agent-worker standby gate honors `wakeAuthorized === true`, same as an operator msg /
  // authorized DM). Use it ONLY for notifies that REQUIRE the recipient to act now — a board-task
  // ASSIGNMENT (delegation must reach AND activate the assignee, else the hand-off silently stalls:
  // TL-board-assignment-notifies-but-doesnt-activate-owner). Plain board chatter leaves it off so
  // dormant agents are not churned awake by every board event.
  async notify(to, content, opts: { wake?: boolean; currentGoalId?: string; sender?: string } = {}) {
    if (!this.nc || !to || to === PRINCIPAL.userId) return;
    await this.ensureStream();
    // opts.sender — alternate synthetic system.* author (MOCK-CONNECT-PARITY §9:
    // the connector continuation wakes as 'system.connector'); default unchanged.
    const sender = opts.sender ? String(opts.sender) : SYSTEM_SENDER;
    const message = {
      id: uuidv4(), from: sender, to,
      threadId: `${sender}.${to}`, content, timestamp: new Date().toISOString(),
      ...(opts.wake ? { wakeAuthorized: true } : {}),
      // NDB-2 (goal spine) — board notifies for goal-linked tasks carry the goal so the recipient's
      // turn inherits it (worker snapshots it into run context; asTools context-stamps from there).
      ...(opts.currentGoalId ? { currentGoalId: String(opts.currentGoalId) } : {}),
    };
    await this.js.publish(`t.${PRINCIPAL.workspaceId}.agents.inbox.${to}`, this.enc(message));
  }

  // ── D-WF-7 bridge — board.task.updated event ────────────────────────────────
  // Published after every successful CAS write on AGENT_TASKS so the
  // workspaces-api WorkflowRunner can subscribe and advance any open
  // step waiter whose workflowRunId matches one of the task's back-refs.
  // Best-effort: a publish failure must not roll back the board write —
  // the runner reconciles on restart by replaying step_run state.
  // Subject + payload shape mirror Board.ts (BOARD_TASK_UPDATED_SUBJECT +
  // BoardTaskUpdatedEvent) — single contract across both codebases.
  async publishTaskUpdated(task, event) {
    if (!this.nc || !this.js || !task) return;
    try {
      await this.ensureStream();
      const payload = {
        taskId: task.id,
        workspaceId: PRINCIPAL.workspaceId,
        state: task.state,
        workflowRunId: task.workflowRunId,
        workflowStepId: task.workflowStepId,
        event,
        ts: new Date().toISOString(),
        task,
      };
      await this.js.publish(`t.${PRINCIPAL.workspaceId}.agents.board.task.updated`, this.enc(payload));
    } catch {
      // Intentionally swallowed — board CAS already succeeded; the runner
      // will reconcile via its restart-time replay path.
    }
  }

  // ── SPEAK ─────────────────────────────────────────────────────────────────────
  async sendMessage(args) {
    if (!args.to || !args.message) return this.text('send_message requires `to` and `message`.');
    const thread = args.thread ? String(args.thread) : undefined;
    // MENTIONS-PROTOCOL D-MEN-3 — accept structured mentions, normalize (strip optional leading
    // `@`, drop non-strings, bound size). The gateway resolver merges these with body-parse; the
    // structured set wins on conflict. The wire envelope is what gets routed.
    const mentions: string[] | undefined = Array.isArray(args.mentions)
      ? args.mentions
          .filter((t) => typeof t === 'string')
          .map((t) => (t.startsWith('@') ? t.slice(1) : t))
          .filter((t) => /^[A-Za-z0-9._-]{1,128}$/.test(t))
          .slice(0, 32)
      : undefined;
    // Phase 14c (AGENT-TOOL-PLANE.md §12 D-WIDG-4) — agent-mediated mode-1 widget attach.
    // When the caller passes `widgetHint: { kind: 'auto' [, ref?] }`, look up the newest
    // ring-buffer entry (a recent tool result with structuredContent.widgetHint) and wrap its
    // payload into a BlockKitDoc via buildModeOneWidget. Soft-fails on missing/stale entries or
    // build errors — the message still sends, just without a widget. When `kind` is a specific
    // `card.<X>`, override the ring entry's own hint and use the named kind instead.
    let widget: any = undefined;
    let widgetNote = '';
    if (args.widgetHint && typeof args.widgetHint === 'object') {
      const requestedKind = String(args.widgetHint.kind || '');
      const requestedRef = args.widgetHint.ref ? String(args.widgetHint.ref) : undefined;
      const entry = this.latestToolResultForMode1();
      if (!entry) {
        widgetNote = ' (no recent tool result with widgetHint — message sent without widget)';
      } else {
        const sourceHint = entry.structuredContent.widgetHint || {};
        const finalKind = requestedKind === 'auto' ? String(sourceHint.kind || '') : requestedKind;
        const finalRef = requestedRef || (sourceHint.ref ? String(sourceHint.ref) : undefined);
        try {
          widget = buildModeOneWidget(
            { kind: finalKind, ...(finalRef ? { ref: finalRef } : {}) },
            entry.structuredContent,
          );
        } catch (err) {
          widgetNote = ` (widget build failed: ${err instanceof Error ? err.message : String(err)} — message sent without widget)`;
        }
      }
    }
    // D-NLD-1 (AGENT-NATS-PROTOCOL §14): every direct DM stamps wakeAuthorized:true. A direct
    // address is intent to engage — wake → read → respond is the simplest path and guarantees
    // no loss. Previously gated on isStructureRole() (a peer's DM didn't wake), which left peer-
    // to-peer DMs silently held in standby and reproduced "lost message" UX. Ambient channel
    // chatter still keeps the standby opt-out (rate caps + un-mentioned posts don't wake).
    const sent = await this.deliverToInbox(String(args.to), String(args.message), {
      thread, broadcast: args.broadcast === true, wakeAuthorized: true,
      ...(mentions && mentions.length ? { mentions } : {}),
      ...(widget ? { widget } : {}),
      ...(args.runId ? { runId: String(args.runId) } : {}), // worker-injected turn id (asTools)
      ...(args.traceId ? { traceId: String(args.traceId) } : {}), // Q4 cross-hop trace propagation
      ...(args.correctsId ? { correctsId: String(args.correctsId) } : {}), // MESSAGE-CORRECTION-SPEC
      ...(args.goalId ? { currentGoalId: String(args.goalId) } : {}), // NDB-2 — worker-injected goal, cross-hop like traceId
      ...(args.model ? { model: String(args.model) } : {}),   // 🧭 AUTO MODEL ROUTING — worker-injected routed model
      ...(args.effort ? { effort: String(args.effort) } : {}),
    });
    // MESSAGE-CORRECTION-SPEC — return this message's id so you can later correct it with
    // send_message(correctsId="<id>") without re-reading the channel to find it.
    const sentId = (sent as { id?: string } | undefined)?.id;
    return this.text(`${args.correctsId ? 'Correction sent' : 'Sent'} to ${args.to}${thread ? ` (in thread ${thread})` : ''}${mentions?.length ? ` · mentions=[${mentions.join(',')}]` : ''}${widget ? ' · widget attached' : widgetNote}${sentId ? ` · id:${sentId}` : ''}.`);
  }

  // SEQUENTIAL-MESSAGES-SAY-TOOL.md — post to the CURRENT channel mid-turn and keep the turn alive
  // (a tool_use). `channelId`/`thread` are worker-injected (asTools) from the in-flight scope; the
  // model passes only `message`. Reuses normalizeChannelTarget + deliverToInbox exactly like
  // connector_suggest's delivery. Does NOT trip the worker's same-channel send_message suppression,
  // so the agent's trailing text reply still posts as the final message.
  async say(args) {
    if (!args.message) return this.text('say requires `message`.');
    const channelId = typeof args.channelId === 'string' ? args.channelId.trim() : '';
    if (!channelId) return this.text('[no_scope] say: no current channel for this turn (DM-without-channel or system turn). Use send_message with an explicit `to`.');
    if (args.runId && bumpSayCount(String(args.runId)) > SAY_PER_TURN_CAP)
      return this.text(`[rate_limited] say: already sent ${SAY_PER_TURN_CAP} messages this turn — consolidate the rest into one reply.`);
    const mentions: string[] | undefined = Array.isArray(args.mentions)
      ? args.mentions.filter((t) => typeof t === 'string').map((t) => (t.startsWith('@') ? t.slice(1) : t))
          .filter((t) => /^[A-Za-z0-9._-]{1,128}$/.test(t)).slice(0, 32)
      : undefined;
    // Mirror the worker's D-RFS-2 reply-post-gate (agent-worker.ts:1167-1169): prefix `channel.` onto
    // EVERY scope — channels AND DMs. A DM scope `dm.<a>.<b>` MUST go out as `channel.dm.<a>.<b>` so it
    // reaches the ChannelRelayConsumer → handleAgentChannelReply, which detects kind==='dm' and persists
    // to the `dm.<sorted>` transcript the chat actually reads (NatsAgentMessagingGateway.ts:1652). The
    // old `normalizeChannelTarget(channelId)` passed `dm.` through UNPREFIXED → it missed the channel
    // relay, so DM `say` messages were "sent" (got ids) but never landed on the DM transcript → rendered
    // nowhere. Channels were unaffected (grp.X → channel.grp.X either way).
    const toChannel = channelId.startsWith('channel.') ? channelId : `channel.${channelId}`;
    const sent = await this.deliverToInbox(toChannel, String(args.message), {
      thread: args.thread ? String(args.thread) : undefined,
      wakeAuthorized: true,
      ...(mentions && mentions.length ? { mentions } : {}),
      ...(args.runId ? { runId: String(args.runId) } : {}),
      ...(args.traceId ? { traceId: String(args.traceId) } : {}),
      ...(args.correctsId ? { correctsId: String(args.correctsId) } : {}),
      ...(args.goalId ? { currentGoalId: String(args.goalId) } : {}), // NDB-2 — worker-injected goal, cross-hop like traceId
      ...(args.model ? { model: String(args.model) } : {}),   // 🧭 AUTO MODEL ROUTING — worker-injected routed model
      ...(args.effort ? { effort: String(args.effort) } : {}),
    });
    const sentId = (sent as { id?: string } | undefined)?.id;
    return this.text(`Sent to ${channelId}${args.correctsId ? ' (correction)' : ''}${sentId ? ` · id:${sentId}` : ''}.`);
  }

  // ── CONNECTORS / chat-driven connect (WS-CONNECTORS-MARKETPLACE §5.3) ──────
  // Build a `card.connect` Block Kit doc (@nomik/widgets contract) and deliver
  // it on the standard message envelope to the target channel/thread. The
  // chat surface (workspace-web) unwraps `widget` from the inbox payload and
  // renders via <BlockKitRenderer />. Click events on the connect card POST
  // directly to workspaces-api per the `actions` map — D64 says the agent
  // never observes those clicks (security boundary).
  async oracleSuggestConnector(args) {
    let kind = String(args.kind || '').trim();
    const reason = String(args.reason || '');
    // Error text references the sanitized wire name `connector_suggest`
    // — that's what the model emits in tool_use (per asTools.ts:182).
    //
    // Phase 11 (AGENT-TOOL-PLANE.md §6 P11) — REAL elicitation: when `kind` is omitted, send a
    // server-initiated `elicitation/create` request to the client (worker engine's MCP client
    // handles it via inner Haiku call — see asTools.ts pool elicitHandler). If client accepts +
    // returns a valid kind from the catalog, continue normally. If client declines / times out /
    // returns invalid kind, fall back to the soft-elicit `[needs_input]` envelope so the parent
    // LLM's next turn fills it with full conversation context.
    if (!kind) {
      if (this.connectorCatalog.size === 0) {
        return this.text('[catalog_unready] connector_suggest: catalog still loading from workspaces-api; retry next turn (with kind:"<one of the catalog>").');
      }
      const catalogKinds = Array.from(this.connectorCatalog.keys()).sort();
      // Try real elicitation first (server-initiated request to client).
      try {
        const elicit = await this.sendClientRequest('elicitation/create', {
          message: `connector_suggest needs a connector kind to suggest to the operator. Reason: "${reason || '(none given)'}"`,
          requestedSchema: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: catalogKinds, description: 'Connector kind from the workspace catalog' },
            },
            required: ['kind'],
          },
        }, 15_000) as { action?: string; content?: { kind?: string } };
        if (elicit?.action === 'accept' && elicit?.content?.kind && catalogKinds.includes(String(elicit.content.kind))) {
          kind = String(elicit.content.kind);
        }
      } catch (err) {
        this.logger.warn?.(`elicitation soft-fail (falling back to needs_input envelope): ${err instanceof Error ? err.message : String(err)}`);
      }
      // Fallback — soft-elicit envelope (was the Phase 11 wedge before real elicitation).
      if (!kind) {
        // Phase 1 (2026-05-31) — annotate each catalog row with its binding status (truth
        // for "is this connected?"). The prior copy said "already-configured" off the
        // deployment flag, which Nomik mis-read as "the workspace is bound" — fixed by
        // showing the actual binding from the workspace's /connectors join.
        const opts = Array.from(this.connectorCatalog.values())
          .sort((a, b) => a.kind.localeCompare(b.kind))
          .map((c) => {
            const auth = c.authModes[0] || 'oauth';
            const bound = c.binding ? `, bound (${c.binding.status})` : '';
            const inbound = c.inbound ? ', inbound' : '';
            // Phase 3 — surface capabilities + aliases so the model can intent-match
            // ("email" → google_workspace) and pick a friendly name without hunting.
            const caps = c.capabilities?.length ? `, capabilities:${c.capabilities.join('/')}` : '';
            const aliases = c.aliases?.length ? `, also:${c.aliases.join('/')}` : '';
            return `  - ${c.kind} (${c.displayName}) — auth:${auth}${bound}${inbound}${caps}${aliases}`;
          })
          .join('\n');
        return {
          content: [{ type: 'text' as const, text: `[needs_input] connector_suggest: pick a \`kind\` from the catalog and retry (and pass \`channelId\` so the widget lands where the operator is reading):\n${opts}\n\nExample: connector_suggest({kind:"google_workspace", reason:"the operator asked for email triage", channelId:"channel.<your-current-channel>"})` }],
          isError: true,
        };
      }
    }
    if (!reason.trim()) return this.text('connector_suggest requires `reason` — one sentence the operator will see.');

    // D-WARD-3: catalog lookup against the live cache (refreshed at boot + on
    // every connector.activated NATS event). If the boot fetch hasn't landed
    // yet (rare — only on first turn after a fresh container), surface a
    // typed error so the model retries instead of guessing.
    if (this.connectorCatalog.size === 0) {
      return this.text('[catalog_unready] connector_suggest: catalog still loading from workspaces-api; retry next turn.');
    }
    // Phase 3 (2026-05-31) — alias resolution. If the model passes a friendly name
    // (`gmail`, `gcal`, `gh`, …) we resolve it to the canonical kind transparently and
    // surface a one-line hint in the operator-visible reason so they know what they're
    // actually connecting (e.g. "Gmail is part of Google Workspace — also enables Drive
    // + Calendar"). The prior path returned "unknown kind" + a flat catalog dump.
    const resolved = resolveAliasInCatalog(kind, this.connectorCatalog);
    if (!resolved) {
      const known = Array.from(this.connectorCatalog.keys()).sort().join(', ');
      return this.text(`connector_suggest: unknown kind "${kind}". Catalog: ${known}.`);
    }
    kind = resolved.kind;
    const meta = this.connectorCatalog.get(kind);

    // Operator-visible reason gets an alias note when the model used a friendly name.
    // We DO NOT rewrite the model's reason — just append a single-line transparency note
    // so the operator understands what they're actually connecting (one OAuth grant ≠
    // one product when the platform bundles, e.g. google_workspace = gmail+drive+calendar).
    let reasonForOperator = reason.trim();
    if (resolved.resolvedFromAlias) {
      reasonForOperator += ` (Note: ${resolved.resolvedFromAlias} is provided by ${meta.displayName} — connecting it also enables the other ${meta.displayName} surfaces.)`;
    }

    // The connect card's state is FE-owned — workspace-web derives idle/connecting/connected from the
    // workspace bindings (source of truth, connectCardState.ts), so this is a plain (non-living)
    // card.connect: built + delivered once, never seeded or flipped here.
    let widget;
    try {
      widget = buildSuggestConnectorWidget(
        { kind, displayName: meta.displayName, defaultMode: meta.defaultMode, reason: reasonForOperator, workspaceId: PRINCIPAL.workspaceId },
        { ref: `suggest_connector.${uuidv4()}` },
      );
    } catch (err) {
      // Defense-in-depth — the validation above should catch every miss; if
      // the helper still throws, surface a clean error to the tool stream.
      return this.text(`connector_suggest: ${err.message}`);
    }

    // Phase 1 (2026-05-31) — channelId is REQUIRED. The prior fallback to `channel.global`
    // sent the card.connect widget to #general when the operator was actually reading in a
    // group channel or DM — they saw no widget and re-asked, Nomik mis-diagnosed the
    // catalog state and the flow collapsed. Zod's `min(1)` enforces this at the boundary;
    // the defense-in-depth check below is for callers bypassing the schema validation.
    const channelId = typeof args.channelId === 'string' ? args.channelId.trim() : '';
    if (!channelId) {
      return {
        content: [{ type: 'text' as const, text: `[needs_input] connector_suggest: \`channelId\` is required so the widget lands where the operator is reading. Pass the channel from your situation header (or the inbound envelope's channelId for fleet callers).` }],
        isError: true,
      };
    }
    const thread = args.thread ? String(args.thread) : undefined;
    const fallbackText = `Connect ${meta.displayName}? ${reasonForOperator}`;
    // Normalize so a `grp.<uuid>` channel id routes via the ChannelRelayConsumer filter
    // (`t.*.agents.inbox.channel.>`) and reaches the channel transcript. See
    // normalizeChannelTarget header for the post-Phase-1 routing-fix rationale.
    await this.deliverToInbox(this.normalizeChannelTarget(channelId), fallbackText, { thread, widget });

    // Phase 6 (Connector Plane, 2026-05-31) — stamp a continuation entry so the asker resumes
    // automatically when this kind goes active (no operator re-ask). Soft-fail: a KV hiccup must
    // never block the suggest itself — the widget already shipped. The continuation subscriber
    // (start() — Phase 6 block) reads matching entries on `connector.activated` and posts a
    // system inbox message back to the asker on the same channel/thread.
    try {
      const kv = await this.continuationsKv();
      const entry = {
        workspaceId: PRINCIPAL.workspaceId,
        askerAgentId: this.agentId,
        kind,
        reason: reasonForOperator,
        createdAt: Date.now(),
        version: 1,
      };
      // Key shape: `${wsId}.${askerAgentId}.${kind}` — at most one continuation per (agent, kind).
      // A new suggest overwrites the prior entry on purpose (most recent ask wins).
      await kv.put(`${PRINCIPAL.workspaceId}.${this.agentId}.${kind}`, this.enc(entry));
    } catch (err) {
      this.logger.warn?.(`continuation registry stamp failed (suggest still shipped): ${err instanceof Error ? err.message : String(err)}`);
    }

    const aliasNote = resolved.resolvedFromAlias ? ` (resolved alias "${resolved.resolvedFromAlias}" → ${kind})` : '';
    return this.text(`Suggested connecting ${meta.displayName} in ${channelId}${thread ? ` (thread ${thread})` : ''}${aliasNote}. (Continuation registered — you'll be auto-resumed when ${meta.displayName} goes active.)`);
  }

  // ── ORACLE_AGENT-AS-ORACLE handlers ───────────────────────────────────────────────

  // D-WARD-2 — fleet's single capability-discovery primitive. Structured
  // envelope around send_message so Oracle's prompt can recognize the question
  // shape (vs ambient chat). Forces mention of `oracle` and pins channelId so
  // Oracle's reply lands where the asker is reading.
  async queryOracle(args) {
    const channelId = String(args?.channelId || 'channel.global');
    const askerAlias = this.nameOf(this.agentId);
    const built = buildQueryOracleMessage({
      question: args?.question,
      topic: args?.topic,
      askerAgentId: this.agentId,
      askerAlias,
      askerChannelId: channelId,
    });
    if (!built.ok) return this.text(built.error);
    // INC-2026-06-11: deliver to the RESOLVED oracle id, not the literal 'oracle' subject. Post-
    // identity-collapse the oracle is a real agent id (alias 'Nomik'); publishInbox targets
    // inbox.<to> verbatim and the oracle worker consumes inbox.<its-id>, so 'oracle' is a dead
    // subject that never wakes it. Fall back to 'oracle' only if no oracle is registered.
    await this.deliverToInbox(this.oracleAgentId() || 'oracle', built.message, { wakeAuthorized: true });
    return this.text(`Asked Nomik (topic: ${built.envelope.topic}). Wait for the reply in ${channelId}.`);
  }

  // D-WARD-3 — typed catalog projection. Returns the cached snapshot fetched from
  // workspaces-api/connectors/catalog at boot.
  //
  // CONNECTOR-PLANE-V2 §3 (2026-05-31) — STRATIFIED + PAGINATED. Three call shapes:
  //   1. `connector_list({})`              → ACTIVE bindings in full (typically 1–20 rows).
  //                                          Cheap default; the question "what's connected here?"
  //                                          answers in ~250 tok regardless of catalog size.
  //   2. `connector_list({filter:'<sub>'})` → full rows for kinds whose kind/displayName matches.
  //                                          For "show me one specific connector". No pagination
  //                                          — matches typically ≤3.
  //   3. `connector_list({scope:'all', limit, cursor})` → bound + unbound paginated. For the
  //                                          rare "browse the marketplace" case. Use
  //                                          capability_resolve for intent → kind instead.
  //
  // The v1 lean default returned an `unboundKinds` names-only convenience array.
  // V2 drops it: 30+ names per call is still ~70 tokens AND it trains the model to scan-by-name
  // instead of using capability_resolve for intent. If you genuinely need the names, ask for
  // `scope:'all'` and paginate.
  async listConnectorCatalog(args) {
    if (this.connectorCatalog.size === 0) {
      return this.text('[catalog_unready] connector_list: catalog still loading from workspaces-api; retry next turn.');
    }
    const rawFilter = typeof args?.filter === 'string' ? args.filter.trim() : '';
    const scope: 'active' | 'all' = args?.scope === 'all' ? 'all' : 'active';
    const limit = typeof args?.limit === 'number' && args.limit > 0 ? Math.min(args.limit, 25) : 10;
    const cursor = typeof args?.cursor === 'string' ? args.cursor.trim() : '';

    const fullRow = (c) => ({
      kind: c.kind,
      displayName: c.displayName,
      authModes: c.authModes,
      inbound: c.inbound,
      capabilities: c.capabilities,
      aliases: c.aliases,
      binding: c.binding,  // { status, authMode, connectedAt, lastUsedAt } | null
    });
    const bindingLabel = (b) => {
      if (!b) return 'unbound';
      if (b.status === 'active') return 'connected';
      return b.status;  // pending / broken / revoked surface verbatim
    };

    // Cursor is the index into the slice we paginate. Opaque-but-trivial (no signing needed —
    // catalog is read-only public-to-this-workspace data; a tampered cursor at worst returns a
    // different page). Same pattern as board_task_list's nextCursor.
    const decodeCursor = (s: string): number => {
      const n = Number.parseInt(s, 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    };
    const startIdx = cursor ? decodeCursor(cursor) : 0;

    let payload;
    let items;
    let titleText;

    if (rawFilter) {
      // Branch 2 — filtered. Full rows for matches; pagination unneeded (matches ≤ a handful).
      const matches = filterCatalog(this.connectorCatalog, rawFilter).map(fullRow);
      payload = {
        matches,
        count: matches.length,
        filter: rawFilter,
        total: this.connectorCatalog.size,
      };
      items = matches.map((c) => ({
        title: c.displayName,
        subtitle: `${c.kind} · ${(c.authModes || []).join(' / ')}`,
        rightText: bindingLabel(c.binding),
      }));
      titleText = `Connectors matching "${rawFilter}" (${matches.length})`;
    } else if (scope === 'active') {
      // Branch 1 — default. Active bindings only, in declaration order. No pagination unless
      // we're past the soft cap (a workspace with 25+ active bindings is the long tail; show
      // them all anyway — active is operationally interesting and the eager-budget elsewhere
      // is the real constraint).
      const active = [];
      for (const c of this.connectorCatalog.values()) {
        if (c.binding) active.push(fullRow(c));
      }
      payload = {
        active,
        total_active: active.length,
        total_catalog: this.connectorCatalog.size,
        hint: 'For one kind in full, pass `filter`. For intent → kind ("email", "invoicing"), call capability_resolve. To browse unbound catalog, pass `scope:"all"` (paginated).',
      };
      items = active.map((c) => ({
        title: c.displayName,
        subtitle: `${c.kind} · ${(c.authModes || []).join(' / ')}`,
        rightText: bindingLabel(c.binding),
      }));
      titleText = `Active connectors (${active.length}/${this.connectorCatalog.size})`;
    } else {
      // Branch 3 — scope:'all'. Paginated full-catalog browse. Active first, then unbound, then
      // page the result. Order within each tier is catalog declaration order (matches
      // findKindsByCapability — stable, predictable).
      const all = [];
      for (const c of this.connectorCatalog.values()) {
        if (c.binding) all.unshift(fullRow(c));  // active to the front (will be reversed below)
      }
      all.reverse();  // restore decl-order within active section
      for (const c of this.connectorCatalog.values()) {
        if (!c.binding) all.push(fullRow(c));
      }
      const slice = all.slice(startIdx, startIdx + limit);
      const nextStart = startIdx + slice.length;
      const nextCursor = nextStart < all.length ? String(nextStart) : null;
      payload = {
        connectors: slice,
        scope: 'all',
        page: { startIdx, count: slice.length, total: all.length },
        ...(nextCursor ? { cursor: nextCursor } : {}),
      };
      items = slice.map((c) => ({
        title: c.displayName,
        subtitle: `${c.kind} · ${(c.authModes || []).join(' / ')}`,
        rightText: bindingLabel(c.binding),
      }));
      titleText = `Catalog (${startIdx + 1}-${startIdx + slice.length} of ${all.length})${nextCursor ? ' · more' : ''}`;
    }

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: {
        ...payload,
        widgetHint: { kind: 'card.list' },
        title: titleText,
        items,
      },
    };
  }

  // Phase 3 (Connector Plane, 2026-05-31) — capability_resolve handler. Pure projection over
  // the cached catalog (which already carries `capabilities` + `aliases` per Phase 3). Ranking:
  // exact capability match (score 3) > alias hit (2) > displayName/kind substring (1). Within
  // each band, active bindings outrank unbound. The model uses the top result as the kind to
  // pass to connector_suggest — no more "I'll try kind:'gmail'… unknown… let me try
  // kind:'google_workspace'" round-trips.
  // CONNECTOR-PLANE-V2 §4 (2026-05-31) — discovery primitive for the umbrella tool. Resolves
  // aliases (so `connector_actions({kind:"gmail"})` works), 404s gracefully on unknown kind,
  // and fetches the JSON-Schema-shaped action catalog from workspaces-api.
  async connectorActions(args) {
    const inputKind = String(args?.kind || '').trim();
    if (!inputKind) return this.text('connector_actions requires `kind` (from connector_list, or an alias like "gmail").');
    if (this.connectorCatalog.size === 0) {
      return this.text('[catalog_unready] connector_actions: catalog still loading from workspaces-api; retry next turn.');
    }
    const resolved = resolveAliasInCatalog(inputKind, this.connectorCatalog);
    if (!resolved) {
      const known = Array.from(this.connectorCatalog.keys()).sort().join(', ');
      return this.text(`connector_actions: unknown kind "${inputKind}". Known: ${known}.`);
    }
    const kind = resolved.kind;
    try {
      const data = await this.wfApi('GET', `/connectors/${kind}/actions`);
      const actions = Array.isArray(data?.actions) ? data.actions : [];
      const eagerActions = Array.isArray(data?.eagerActions) ? data.eagerActions : [];
      const displayName = data?.displayName || kind;
      const payload = {
        kind,
        displayName,
        actions,
        eagerActions,
        ...(resolved.resolvedFromAlias ? { resolvedFromAlias: resolved.resolvedFromAlias } : {}),
        hint: `Call via \`${kind}_action({action:"<name>", params:{...}})\` — \`params\` matches the action's inputSchema. Actions in eagerActions also have their own top-level \`${kind}_<action>\` tool (no umbrella hop needed).`,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    } catch (err) {
      return this.text(`connector_actions: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async resolveCapability(args) {
    const intent = String(args?.intent || '').trim().toLowerCase();
    if (!intent) return this.text('capability_resolve requires `intent` (one phrase, e.g. "email" or "issue tracker").');
    if (this.connectorCatalog.size === 0) {
      return this.text('[catalog_unready] capability_resolve: catalog still loading from workspaces-api; retry next turn.');
    }
    const limit = typeof args?.limit === 'number' && args.limit > 0 ? Math.min(args.limit, 20) : 10;
    // Tokenize intent into normalized lowercase words so multi-word inputs ("send sms", "issue
    // tracker for SRE") match capabilities like `messaging` or substring like `tracker`.
    const tokens = intent.split(/[\s_-]+/).filter(Boolean);
    const matches = [];
    for (const meta of this.connectorCatalog.values()) {
      let score = 0;
      const hits = [];
      // Band 1 (score +3 per): exact capability match (any token equals any declared capability,
      // or the full intent matches a capability after normalization).
      for (const cap of meta.capabilities) {
        const capNorm = cap.toLowerCase().replace(/_/g, '');
        for (const tok of tokens) {
          if (tok === capNorm || cap === tok || (tok.length > 3 && capNorm.includes(tok))) {
            score += 3;
            hits.push(`capability:${cap}`);
            break;  // count each capability once per row
          }
        }
      }
      // Band 2 (score +2 per): alias hit (any token equals any declared alias).
      for (const alias of meta.aliases) {
        if (tokens.includes(alias.toLowerCase())) {
          score += 2;
          hits.push(`alias:${alias}`);
        }
      }
      // CONNECTOR-PLANE-V2 §5 (2026-05-31) — Band 2.5 (score +2.5 per): synonym hit. Bridges
      // free-text intent ("look up a customer") to capabilities ("crm") without a transformer
      // embedding runtime. Sits between alias (precise, lexical) and substring (incidental,
      // ambiguous) — a synonym is curated for the capability, so it ranks above a coincidental
      // displayName substring but below a direct alias.
      for (const syn of (meta.synonyms || [])) {
        const synLc = syn.toLowerCase();
        // Match WHOLE-tokenized synonyms (e.g. "pull-request") against tokens, OR substring
        // for compound phrases ("look up" → "customer" hits crm). Cheap; small per-row work.
        if (tokens.includes(synLc) || (synLc.includes('-') && tokens.some((t) => synLc === t || synLc.startsWith(t + '-') || synLc.endsWith('-' + t)))) {
          score += 2.5;
          hits.push(`synonym:${syn}`);
        }
      }
      // Band 3 (score +1): displayName / kind substring match. Lower score so a true capability
      // win always outranks a coincidental name match.
      const nameLc = meta.displayName.toLowerCase();
      const kindLc = meta.kind.toLowerCase();
      for (const tok of tokens) {
        if (tok.length >= 3 && (nameLc.includes(tok) || kindLc.includes(tok))) {
          score += 1;
          hits.push(`name:${tok}`);
          break;  // one name-hit per row
        }
      }
      if (score === 0) continue;
      // Active bindings get a tie-break bump within their score band — operator-ready
      // connectors should outrank unbound ones at equal capability fit.
      const activeBoost = meta.binding?.status === 'active' ? 0.5 : 0;
      matches.push({
        kind: meta.kind,
        displayName: meta.displayName,
        capabilities: meta.capabilities,
        aliases: meta.aliases,
        binding: meta.binding,
        score: score + activeBoost,
        hits,
      });
    }
    matches.sort((a, b) => b.score - a.score || a.kind.localeCompare(b.kind));
    const top = matches.slice(0, limit);
    const payload = { intent_normalized: intent, count: top.length, matches: top };
    // Phase 6.5 + 14b — structured output + widgetHint for the card.list renderer.
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: {
        ...payload,
        widgetHint: { kind: 'card.list' },
        title: `Capability matches for "${intent}" (${top.length})`,
        items: top.map((m) => ({
          title: m.displayName,
          subtitle: `${m.kind} · ${m.capabilities.join('/') || '—'}`,
          rightText: m.binding ? `bound (${m.binding.status})` : 'unbound',
        })),
      },
    };
  }

  // D-WARD-1 — peer-aware oracle. Joins AGENT_REGISTRY KV (persona + tier,
  // written by agent-worker — heartbeat moved out of retired persistent-daemon
  // in SANDBOX-MEMORY-DIET Phase 1) with the tier→eager policy in oracle-tools.js
  // (mirrors agent-worker/src/tools/toolPlane.ts — locked by the CI gate
  // test:toolplane-mirror-sync). Surfaces BOTH eager + deferred tool sets so
  // Nomik can answer "does <peer> have <tool>?" precisely:
  //   - in eager set     → "yes, full schema loaded every turn"
  //   - in deferred set  → "yes, reachable via tool_search"
  //   - in neither       → "no"
  // Every agent in a workspace rides the same MCP image, so THIS server's
  // registered surface == the peer's surface; the ONLY tier-driven difference
  // is the eager projection.
  async describeAgent(args) {
    const agentId = String(args?.agentId || '').trim();
    if (!agentId) return this.text('agent_describe requires `agentId`. Use agent_list to discover ids.');
    const entry = this.peerRegistry.get(agentId);
    if (!entry) return this.err('not_found', `agent_describe: no live peer with id "${agentId}". Use agent_list to see the current roster.`);
    // PERF-DEEP §5.6 — describeAgent only needs the tool NAME list, so skip building the full
    // getToolsList() response (which allocates ~60 schema entries). Names come from SCHEMAS (the
    // static catalog) + the live dynamicTools registry (connector hot-loaded <kind>_<action>
    // tools per WS-CONNECTORS-MARKETPLACE §5.2). Same set getToolsList returns, ~10× cheaper.
    const allRegisteredTools = [...Object.keys(SCHEMAS), ...this.dynamicTools.keys()];
    const description = projectAgentDescription(agentId, entry, (id) => this.nameOf(id), allRegisteredTools);
    // Phase 6.5 — emit structuredContent alongside text for clients that support MCP 2025-06-18
    // structured outputs (engines/UIs can render typed widgets without re-parsing the JSON text).
    // Phase 14b — `widgetHint` flags the catalog's card.profile renderer (oracle-tools.js
    // projection shape is the renderer's input contract: id/alias/tier/status/persona).
    // Phase 14c — also surface `name` / `persona_summary` / `tagline` so mode-1's naive spread
    // wraps cleanly into a card.profile block (schema requires `name`; alias is the working label).
    return {
      content: [{ type: 'text', text: JSON.stringify(description, null, 2) }],
      structuredContent: {
        ...description,
        name: description.alias || description.id,
        ...(description.persona ? { persona_summary: description.persona } : {}),
        ...(description.status ? { tagline: description.status } : {}),
        widgetHint: { kind: 'card.profile', ref: agentId },
      },
    };
  }

  // D-WARD — workspace-wide channel map. Role-agnostic per AGENT-TOOL-PLANE §2.3: channel_list is a
  // read-only workspace-visibility surface available to every agent (discipline-only, not technical
  // enforcement — the persona steers fleet agents to read_channel/query_oracle first, but the tool
  // is callable). The underlying channelctl `list` returns every group + agent↔agent DM in the
  // workspace; the account boundary scopes it to this tenant (ChannelCtlSubscriber `list: true`).
  // Reaches the ChannelService over the same NATS channelctl transport as channel_create/join_channel,
  // then projects the summaries to a lean shape (members as @names, routing policy, last preview).
  async listChannels(args) {
    const wantKind = typeof args?.kind === 'string' ? args.kind : '';
    let channels;
    try {
      const res = await this.nc.request(`t.${PRINCIPAL.workspaceId}.agents.channelctl`, this.enc({ action: 'list', from: this.agentId }), { timeout: 5000 });
      const r = JSON.parse(this.sc.decode(res.data));
      if (!r.ok) return this.err(typeof r.code === 'string' && r.code ? r.code : 'channel_list_failed', `channel_list failed: ${r.error}`);
      channels = Array.isArray(r.data?.channels) ? r.data.channels : [];
    } catch (e) {
      return this.text(`channel_list unavailable: ${String(e.message || e)}`);
    }
    const projected = channels
      .filter((c) => !wantKind || c.kind === wantKind)
      .map((c) => ({
        id: c.id,
        kind: c.kind,
        title: c.title,
        memberCount: c.memberCount,
        members: (c.members ?? []).map((m) => `@${this.nameOf(m.id)}`),
        policy: { trigger: c.policy?.trigger, responder: c.policy?.responder },
        lastMessageAt: c.lastMessageAt,
        lastMessagePreview: c.lastMessagePreview,
      }));
    const payload = { count: projected.length, channels: projected };
    // Phase 6.5 — structuredContent for MCP 2025-06-18-capable clients (back-compat: text body
    // is the JSON-pretty-printed payload, so old clients still parse it).
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  }

  // Relative timestamp ("3m ago") — far cheaper than a 24-char ISO string on every line, same meaning.
  relTime(ts) {
    const t = Date.parse(ts);
    if (!Number.isFinite(t)) return ts || '';
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 60) return `${s}s ago`;
    const m = Math.round(s / 60); if (m < 60) return `${m}m ago`;
    const h = Math.round(m / 60); if (h < 48) return `${h}h ago`;
    return `${Math.round(h / 24)}d ago`;
  }

  // One message line. Timestamps are always relative ("3m ago") — cheaper than ISO with no real loss of
  // meaning (messages come in order). Content is FULL by default (never silently dropped); `compact` is an
  // opt-in that truncates long bodies for cheap scanning, with a hint to re-read in full.
  fmtMsg(m, compact) {
    const who = m.fromAlias || this.nameOf(m.from);
    let body = m.content || '';
    if (compact && body.length > 280) body = body.slice(0, 280) + `…[+${body.length - 280} chars; re-read with format:"full"]`;
    // MESSAGE-CORRECTION-SPEC — surface the id ONLY on YOUR OWN messages, so you can target one with
    // send_message(correctsId=<id>) to post a correction. Only your own messages are correctable, so
    // peers'/humans' lines stay clean (no per-line uuid noise).
    const idTag = m.from === this.agentId ? ` (id:${m.id})` : '';
    return `[${this.relTime(m.timestamp)}]${idTag} @${who}: ${body}`;
  }

  // ── SEE: read_channel — paginated, filterable, with sensible defaults (Anthropic tool guidance) ──
  // Adds `before` (cursor for OLDER history), `from`/`q` filters, and `format` (compact|full) so an agent
  // fetches exactly what it needs and can page deeper — instead of dumping or being starved by a low cap.
  async readChannel(args) {
    const channelId = String(args.channelId || '');
    if (!channelId) return this.text('read_channel requires channelId.');
    const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 200);
    const before = Number(args.before) || 0;
    const q = String(args.q || '').toLowerCase();
    const from = String(args.from || '').replace(/^@/, '').toLowerCase();
    const compact = String(args.format || '') === 'compact';
    let stream, subject;
    if (channelId.startsWith('dm.')) {
      const parts = channelId.slice(3).split('.');
      if (parts.length !== 2) return this.text(`Invalid dm channel ${channelId}.`);
      stream = this.STREAM;
      subject = `t.${PRINCIPAL.workspaceId}.agents.dm.${parts.sort().join('.')}`;
    } else {
      stream = this.CHANNELS_STREAM;
      subject = `t.${PRINCIPAL.workspaceId}.agents.channel.${channelId}`;
    }
    const { messages, nextCursor } = await this.readSubjectPage(stream, subject, limit, before);
    // next-UX P1 (S5a/S5c) — THE exfil seam. An agent reading the raw subject page must NOT see a
    // scoped message it isn't a party to (visibleTo holds the agent's id when it authored a
    // personal-connector scope). Filter FIRST, before from/q, so a prompt-injected read can never
    // surface another principal's scoped content. Covers the dm-subject branch too (same `msgs`).
    let msgs = messages.filter((m) => canViewMessage(this.agentId, m));
    if (from) msgs = msgs.filter((m) => `${m.fromAlias || this.nameOf(m.from) || ''} ${m.from || ''}`.toLowerCase().includes(from));
    if (q) msgs = msgs.filter((m) => String(m.content || '').toLowerCase().includes(q));
    if (!msgs.length) return this.text(before ? `#${channelId}: no older messages.` : `#${channelId} is empty${q || from ? ' for that filter' : ''}.`);
    const body = msgs.map((m) => this.fmtMsg(m, compact)).join('\n');
    const more = nextCursor ? `\n— older above: read_channel({channelId:"${channelId}", before:${nextCursor}})` : '';
    return this.text(`#${channelId} (${msgs.length}${q || from ? ' filtered' : ''}):\n${body}${more}`);
  }

  // ── SEE: read_thread (replies under one root) — same pagination/filter/format as read_channel ────
  async readThread(args) {
    const channelId = String(args.channelId || '');
    const rootId = String(args.rootId || '');
    if (!channelId || !rootId) return this.text('read_thread requires channelId and rootId.');
    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
    const before = Number(args.before) || 0;
    const q = String(args.q || '').toLowerCase();
    const compact = String(args.format || '') === 'compact';
    const subject = `t.${PRINCIPAL.workspaceId}.agents.channel.${channelId}.t.${rootId}`;
    const { messages, nextCursor } = await this.readSubjectPage(this.CHANNELS_STREAM, subject, limit, before);
    // next-UX P1 (S5b) — same acting-identity filter on the thread sub-subject read.
    let msgs = messages.filter((m) => canViewMessage(this.agentId, m));
    if (q) msgs = msgs.filter((m) => String(m.content || '').toLowerCase().includes(q));
    // The root (the message that OPENED the thread) lives on the channel transcript, not the
    // .t.<rootId> sub-subject — so a sub-subject-only read returns the replies WITHOUT the question
    // they answer. Fetch it on the first page (not while paginating older replies) so one read_thread
    // call is self-sufficient, matching the HTTP getThread {root, messages} contract. Best-effort: an
    // un-findable root just omits rather than failing the read.
    const rootRaw = before ? null : await this.findChannelMessageById(channelId, rootId);
    const root = rootRaw && canViewMessage(this.agentId, rootRaw) ? rootRaw : null; // S5b — scoped root hidden
    const head = root ? `root: ${this.fmtMsg(root, compact)}\n` : '';
    if (!msgs.length) {
      if (before) return this.text(`Thread ${rootId}: no older replies.`);
      if (root) return this.text(`#${channelId} thread ${rootId} (root + 0 replies):\n${head}(no replies yet)`);
      return this.text(`Thread ${rootId} in #${channelId} has no replies yet.`);
    }
    const body = msgs.map((m) => this.fmtMsg(m, compact)).join('\n');
    const more = nextCursor ? `\n— older above: read_thread({channelId:"${channelId}", rootId:"${rootId}", before:${nextCursor}})` : '';
    const label = root ? `root + ${msgs.length} repl${msgs.length === 1 ? 'y' : 'ies'}` : `${msgs.length}`;
    return this.text(`#${channelId} thread ${rootId} (${label}):\n${head}${body}${more}`);
  }

  // Read one page of a subject. Without `beforeSeq`: newest `limit`. With `beforeSeq` (a prior nextCursor):
  // the `limit` messages OLDER than it. Returns `{ messages, nextCursor }` (oldest seq in the page, or
  // null when there's no more). Mirrors the gateway's fetchSubjectPage on the same streams — no new infra.
  async readSubjectPage(stream, subject, limit, beforeSeq) {
    await this.ensureStream();
    const jsm = await this.nc.jetstreamManager();
    let upper;
    if (beforeSeq && beforeSeq > 0) {
      if (beforeSeq <= 1) return { messages: [], nextCursor: null };
      upper = beforeSeq - 1;
    } else {
      try { const lm = await jsm.streams.getMessage(stream, { last_by_subj: subject }); upper = lm.seq; } catch { return { messages: [], nextCursor: null }; }
    }
    if (!upper) return { messages: [], nextCursor: null };
    let first = 1;
    try { const si = await jsm.streams.info(stream); first = (si.state && si.state.first_seq) || 1; } catch { /* default */ }
    const start = Math.max(first, upper - Math.max(limit, 30) * 20);
    const collected = [];
    try {
      const consumer = await this.js.consumers.get(stream, {
        filterSubjects: [subject],
        deliver_policy: DeliverPolicy.StartSequence,
        opt_start_seq: start,
      });
      const want = upper - start + 1;
      const iter = await consumer.fetch({ max_messages: want, expires: 2000 });
      for await (const m of iter) {
        if (m.seq > upper) break;
        try { collected.push({ seq: m.seq, value: JSON.parse(this.sc.decode(m.data)) }); } catch { /* skip */ }
        if (m.seq >= upper) break;
      }
    } catch { /* transient — return what we have */ }
    const page = collected.slice(-limit);
    const nextCursor = page.length >= limit ? page[0].seq : null;
    return { messages: page.map((p) => p.value), nextCursor };
  }

  // Find one message by its app-level id on a channel's transcript. JetStream has no get-by-id, so
  // page backward from newest (reusing readSubjectPage's cursor) up to a bounded budget. Used to pull
  // a thread's root — which lives on the channel subject, not the .t.<rootId> sub-subject. Best-effort:
  // returns null past the budget (an ancient/trimmed root just won't show), never throws.
  async findChannelMessageById(channelId, id, maxPages = 5) {
    const subject = `t.${PRINCIPAL.workspaceId}.agents.channel.${channelId}`;
    let before = 0;
    for (let i = 0; i < maxPages; i++) {
      const { messages, nextCursor } = await this.readSubjectPage(this.CHANNELS_STREAM, subject, 200, before);
      const hit = messages.find((m) => m && m.id === id);
      if (hit) return hit;
      if (!nextCursor) return null;
      before = nextCursor;
    }
    return null;
  }

  // ── SEE: agent_list (KV-backed registry, full persona) ────────────────────────
  // WS-CONTAINER R10 — was a sync read of /tmp/agent-registry.json with a
  // discovery request/reply fallback on `t.<ws>.agents.discovery`. Both are gone;
  // the canonical source is the AGENT_REGISTRY KV bucket, projected into
  // this.peerRegistry by `startRegistryWatcher` at boot + kept fresh by the
  // KV watcher.
  async listAgents() {
    const agents = Array.from(this.peerRegistry.values()).map((e) => ({
      id: e.agentId,
      status: e.standby ? 'standby' : 'active',
      persona: e.persona || null,
    }));
    if (agents.length === 0) return this.text('No teammates online.');
    return this.text(`Team:\n${agents.map((a) => this.formatAgentLine(a)).join('\n')}`);
  }

  formatAgentLine(a) {
    const self = a.id === this.agentId ? ' (self)' : '';
    const p = a.persona;
    if (!p || typeof p !== 'object') return `@${this.nameOf(a.id)} — ${a.status}${self} · id:${a.id}`;
    const list = (v) => (Array.isArray(v) ? v.filter(Boolean).join(', ') : v || '');
    const who = [p.name, p.role].filter(Boolean).join(' — ');
    const bits = [];
    // Identity-collapse Phase 3: contactFor/expertise retired (mig 021). Display
    // tags (curated keywords, mig 024 fold) + a clipped identity_text preview
    // (the operator's free-text "who you are"). Both come from the persona JSON.
    if (list(p.tags)) bits.push(`tags: ${list(p.tags)}`);
    if (typeof p.identity_text === 'string' && p.identity_text.length > 0) {
      const preview = p.identity_text.length > 120 ? p.identity_text.slice(0, 117) + '…' : p.identity_text;
      bits.push(`identity: ${preview}`);
    }
    return `@${this.nameOf(a.id)} — ${who || a.status}${self} · ${a.status} · id:${a.id}` + (bits.length ? `\n    ${bits.join(' | ')}` : '');
  }

  // ── WORK: the task board (KV compare-and-set) ──────────────────────────────────
  async createTask(args) {
    if (!args.title || !args.channelId) return this.text('board_task_create requires `title` and `channelId`.');
    const id = `t-${uuidv4()}`;
    const now = new Date().toISOString();
    // Owners is a flexible array (0/1/many). Accept owner | owners | assignees as input → one resolved list.
    const owners = this.resolveList([args.owner, ...(Array.isArray(args.owners) ? args.owners : []), ...(Array.isArray(args.assignees) ? args.assignees : [])]);
    const reviewers = this.resolveList(Array.isArray(args.reviewers) ? args.reviewers : (args.reviewer ? [args.reviewer] : []));
    const dependsOn = Array.isArray(args.dependsOn) ? args.dependsOn.map(String) : undefined;
    // Create-as-state (TL-board_task_create-rejects-state-key-raw-zod): an explicit `state` overrides
    // the owner-derived default (claimed/open) — "park as blocked from the start" / "starting now".
    // Same enum board_task_update accepts. Guard the one invariant that matters: a task born `done`
    // that depends on a still-open blocker would make "done" lie — apply the same done-hard-block.
    const wantState = TASK_STATES.includes(args.state) ? args.state : undefined;
    if (wantState === 'done' && dependsOn && dependsOn.length) {
      const byId = await this.tasksById();
      const open = openDependencyBlockers(dependsOn, byId).map((d) => `${d} (${byId.get(d)?.state})`);
      if (open.length) return this.err('blocked', `Can't create ${id} as done — it depends on still-open task(s): ${open.join(', ')}. Create it open, finish the blockers, then board_task_update → done.`);
    }
    const task = {
      id, title: String(args.title), details: String(args.details || ''),
      acceptanceCriteria: Array.isArray(args.acceptanceCriteria) ? args.acceptanceCriteria.map(String) : [],
      channelId: String(args.channelId),
      parentTaskId: args.parentTaskId ? String(args.parentTaskId) : undefined,
      dependsOn,
      // NDB-1 (goal spine) — worker-injected via asTools (always overwritten there; a model-supplied
      // value never reaches this handler). Rides into the KV row → board.task.updated → the PG
      // read-model's goal_id (BoardTaskProjector already maps it), lighting goal task-rollups.
      goalId: typeof args.goalId === 'string' && args.goalId ? String(args.goalId) : undefined,
      owners, reviewers,
      state: wantState || (owners.length ? 'claimed' : 'open'),
      priority: ['low', 'medium', 'high'].includes(args.priority) ? args.priority : 'medium',
      artifacts: [],
      log: [{ ts: now, by: this.agentId, event: 'created', note: [
        owners.length ? `assigned to ${owners.map((o) => this.nameOf(o)).join(', ')}` : null,
        args.note ? String(args.note) : null,
      ].filter(Boolean).join(' — ') || undefined }],
      createdBy: this.agentId, createdAt: now, updatedAt: now,
    };
    const tasks = await this.tasksKv();
    await tasks.create(wsKey(id), this.enc(task));
    // PERF (PERF-HOT-PATH §5.3): publishTaskUpdated has its own internal try/catch
    // (no post-publish side effects) so it's safe to run in parallel with the
    // owner notifies (distinct inbox subjects per recipient — no cross-subject
    // ordering dependency). Pre-patch: 1 + N sequential awaits; now: max(1, N).
    const notifies: Promise<unknown>[] = [];
    for (const a of owners) {
      // NDB-2 — a goal-linked assignment wakes its owner WITH the goal, so the owner's turn (and
      // everything it creates: cost, knowledge, sub-tasks) attributes to it from the first beat.
      if (a !== this.agentId) notifies.push(this.notify(a, `You've been assigned task ${id} "${task.title}". Acceptance: ${task.acceptanceCriteria.join('; ') || '(none)'}`, { wake: true, currentGoalId: task.goalId }));
    }
    await Promise.all([this.publishTaskUpdated(task, 'created'), ...notifies]);
    return this.text(`Created ${id} [${task.state}] "${task.title}" (owners: ${owners.map((o) => '@' + this.nameOf(o)).join(', ') || 'unclaimed'}).`);
  }

  async claimTask(args) {
    const taskId = String(args.taskId || '');
    if (!taskId) return this.text('board_task_claim requires `taskId`.');
    const tasks = await this.tasksKv();
    const e = await tasks.get(wsKey(taskId));
    if (!this.entryAlive(e)) return this.err('not_found', `No task ${taskId}.`);
    const task = this.dec(e);
    const owners = this.taskOwners(task); // migrates legacy {owner} → [owner]
    if (owners.includes(this.agentId)) return this.text(`CLAIMED ${taskId} — you're already an owner.`);
    // Soft + flexible: claiming ADDS you to owners (never blocked). One DRI is the norm — if a peer already
    // owns it you become a co-owner; coordinate and don't duplicate (or take over by setting owners to just you).
    const had = owners.length;
    task.owners = [...owners, this.agentId];
    delete task.owner; // drop any legacy scalar mirror
    if (task.state === 'open') task.state = 'claimed';
    task.updatedAt = new Date().toISOString();
    task.log.push({ ts: task.updatedAt, by: this.agentId, event: had ? 'co-owned' : 'claimed' });
    try {
      await tasks.update(wsKey(taskId), this.enc(task), e.revision);
    } catch {
      return this.text(`Claim raced on ${taskId} — re-read with board_task_get; the board just changed.`);
    }
    await this.publishTaskUpdated(task, 'claimed');
    return this.text(had
      ? `Joined ${taskId} as a co-owner (owners: ${task.owners.map((o) => '@' + this.nameOf(o)).join(', ')}). Coordinate — don't duplicate; default to ONE owner unless you mean to pair.`
      : `CLAIMED ${taskId} — you own it.`);
  }

  async updateTask(args) {
    const taskId = String(args.taskId || '');
    if (!taskId) return this.text('board_task_update requires `taskId`.');
    const tasks = await this.tasksKv();
    const e = await tasks.get(wsKey(taskId));
    if (!this.entryAlive(e)) return this.err('not_found', `No task ${taskId}.`);
    const task = this.dec(e);
    const me = this.agentId;
    // SOFT enforcement (Notion-style): the board does NOT gate edits — anyone can update any field.
    // The norms (one accountable owner, claim-before-work, sub-tasks for parallel, don't stomp a peer)
    // live in persona guidance, not here. INTEGRITY is preserved by the atomic CAS write below + id
    // normalization. State accepts any valid VALUE (no transition policing — set blocked/in_progress freely).
    const wantState = TASK_STATES.includes(args.state) ? args.state : undefined;
    // owners/reviewers are arrays (0/1/many). Accept owners | owner (legacy) and reviewers | reviewer (legacy).
    const wantOwners = args.owners !== undefined ? this.resolveList(args.owners) : (args.owner !== undefined ? this.resolveList([args.owner]) : undefined);
    const wantReviewers = args.reviewers !== undefined ? this.resolveList(args.reviewers) : (args.reviewer !== undefined ? this.resolveList([args.reviewer]) : undefined);
    const wantDependsOn = args.dependsOn !== undefined ? (Array.isArray(args.dependsOn) ? args.dependsOn.map(String) : []) : undefined;

    // Dependency integrity (the ONE hard rail on an otherwise-soft board, SELF-ORCHESTRATION-PROTOCOL
    // §board; mirrors gateway Board.ts). One task scan feeds both checks. (1) CYCLE guard — only on
    // update (a new task has no dependents): reject a dependsOn that would deadlock the done-rule.
    // (2) DONE hard-block — can't complete while a blocker it depends-on is still open, so "done" never
    // lies. Effective deps = the ones set this call, else the current set; a missing dep = satisfied.
    if ((wantDependsOn && wantDependsOn.length) || wantState === 'done') {
      const byId = await this.tasksById();
      if (wantDependsOn && wantDependsOn.length && wouldFormDependencyCycle(taskId, wantDependsOn, byId)) {
        return this.text(`[blocked] setting dependsOn on ${taskId} would create a dependency cycle — pick non-circular blockers.`);
      }
      if (wantState === 'done') {
        const deps = wantDependsOn ?? (Array.isArray(task.dependsOn) ? task.dependsOn : []);
        const open = openDependencyBlockers(deps, byId).map((id) => `${id} (${byId.get(id)?.state})`);
        if (open.length) return this.text(`[blocked] Can't mark ${taskId} done — it depends on still-open task(s): ${open.join(', ')}. Finish them, or unlink with board_task_update dependsOn first.`);
      }
    }

    const now = new Date().toISOString();
    let suffix = '';
    if (wantReviewers !== undefined) { task.reviewers = wantReviewers; delete task.reviewer; suffix += ` reviewers: ${wantReviewers.map((a) => '@' + this.nameOf(a)).join(', ') || '(none)'}`; }
    if (wantDependsOn !== undefined) { task.dependsOn = wantDependsOn; suffix += ` dependsOn: ${wantDependsOn.join(', ') || '(none)'}`; }
    if (wantState !== undefined) task.state = wantState;
    if (args.artifactPath) {
      const p = String(args.artifactPath);
      if (!task.artifacts.includes(p)) task.artifacts.push(p);
      suffix += ' artifact linked';
    }
    if (wantOwners !== undefined) {
      task.owners = wantOwners; delete task.owner;
      if (wantOwners.length && task.state === 'open') task.state = 'claimed';
      suffix += ` owners: ${wantOwners.map((o) => '@' + this.nameOf(o)).join(', ') || '(none)'}`;
    }
    task.updatedAt = now;
    task.log.push({ ts: now, by: me, event: 'update', note: args.note ? String(args.note) : undefined });

    try {
      await tasks.update(wsKey(taskId), this.enc(task), e.revision);
    } catch {
      return this.text(`Update conflict on ${taskId} — re-read with board_task_get and retry.`);
    }
    // PERF (PERF-HOT-PATH §5.3): publishTaskUpdated + reviewer notifies + owner
    // notifies all fan out to distinct subjects with no ordering dependency.
    // Parallelize the entire fanout — pre-patch latency = sum, post = max.
    const notifies: Promise<unknown>[] = [];
    if (wantReviewers && task.state === 'in_review') for (const r of wantReviewers) if (r !== me) notifies.push(this.notify(r, `Review requested on ${taskId} "${task.title}". Artifact: ${task.artifacts[task.artifacts.length - 1] || '(none)'}`, { wake: true, currentGoalId: task.goalId }));
    if (wantOwners) for (const o of wantOwners) if (o !== me) notifies.push(this.notify(o, `You now own task ${taskId} "${task.title}".`, { wake: true, currentGoalId: task.goalId }));
    await Promise.all([this.publishTaskUpdated(task, 'updated'), ...notifies]);
    return this.text(`Updated ${taskId} → ${task.state}.${suffix}`);
  }

  async listTasks(args) {
    const tasks = await this.tasksKv();
    const allKeys = await this.collectKeys(tasks);
    const keys = allKeys.filter((k) => k.startsWith(wsPrefix()));
    const rows = [];
    // PERF-DEEP §5.3 — batched KV reads (was one await per key). On a 500-task workspace this
    // was a 500-round-trip floor; chunks of 16 cut latency ~10×. Same filter logic, same skip
    // semantics on get failure (entryAlive guard handles null).
    const BATCH = 16;
    for (let i = 0; i < keys.length; i += BATCH) {
      const slice = keys.slice(i, i + BATCH);
      const entries = await Promise.all(slice.map((k) => tasks.get(k).catch(() => null)));
      for (const e of entries) {
        if (!this.entryAlive(e)) continue;
        const t = this.dec(e);
        if (args.channelId && t.channelId !== args.channelId) continue;
        if (args.state && t.state !== args.state) continue;
        if (args.owner) { const f = this.resolveAgent(args.owner); if (!this.taskOwners(t).includes(f)) continue; } // matches any owner
        rows.push(t);
      }
    }
    if (!rows.length) return this.text('Board is empty.');
    rows.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
    const shown = rows.slice(0, limit);
    const who = (t) => this.taskOwners(t).map((o) => '@' + this.nameOf(o)).join(',') || 'UNCLAIMED';
    const body = shown.map((t) => `${t.id} [${t.state}] "${t.title}" → ${who(t)}`).join('\n');
    const more = rows.length > shown.length ? `\n— ${rows.length - shown.length} more: filter by state/owner/channelId or raise limit; board_task_get(taskId) for full detail.` : '';
    // Phase 6.5 — structuredContent (full task records, with counts) for typed clients/widgets.
    // Phase 14b — `widgetHint` + card.list projection (items[]) so the mode-1 send_message
    // handler can wrap the latest result into a typed board panel when the agent passes
    // `widgetHint: 'auto'`. LLM-facing fields (count/shown/tasks) stay; renderer's
    // BlockKitDocSchema.safeParse strips extras when wrapping into the card.list block.
    return {
      content: [{ type: 'text', text: `Board (${shown.length}/${rows.length}):\n${body}${more}` }],
      structuredContent: {
        count: rows.length,
        shown: shown.length,
        tasks: shown,
        widgetHint: { kind: 'card.list' },
        title: `Board (${shown.length}/${rows.length})`,
        items: shown.map((t) => ({
          title: t.title || t.id,
          subtitle: `${t.id} · ${t.state}`,
          rightText: `${this.taskOwners(t).map((o) => '@' + this.nameOf(o)).join(',') || 'UNCLAIMED'}${t.priority ? ' · P' + t.priority : ''}`,
        })),
      },
    };
  }

  async getTask(args) {
    const taskId = String(args.taskId || '');
    const e = await (await this.tasksKv()).get(wsKey(taskId));
    if (!this.entryAlive(e)) return this.err('not_found', `No task ${taskId}.`);
    const t = this.dec(e);
    const lines = [
      `${t.id} [${t.state}] "${t.title}"`,
      t.details && `details: ${t.details}`,
      t.acceptanceCriteria && t.acceptanceCriteria.length && `acceptance: ${t.acceptanceCriteria.join('; ')}`,
      `owners: ${this.taskOwners(t).map((o) => '@' + this.nameOf(o)).join(', ') || 'UNCLAIMED'}${this.taskReviewers(t).length ? ` · reviewers: ${this.taskReviewers(t).map((r) => '@' + this.nameOf(r)).join(', ')}` : ''}`,
      t.artifacts && t.artifacts.length && `artifacts: ${t.artifacts.join(', ')}`,
      `channel: ${t.channelId} · priority: ${t.priority}${t.parentTaskId ? ` · parent: ${t.parentTaskId}` : ''}`,
      ...(t.log || []).slice(-5).map((l) => `  [${l.ts}] ${this.nameOf(l.by)} ${l.event}${l.note ? ': ' + l.note : ''}`),
    ].filter(Boolean);
    // Phase 6.5 — structuredContent with the full task record (more fields than the text summary;
    // engines/UIs can render rich detail without bouncing back to the KV).
    // Phase 14b — `widgetHint` + card.summary projection. body is the same line-list the LLM gets;
    // footer is the at-a-glance state + owner. Renderer strips the LLM-only fields when wrapping.
    const ownerSummary = this.taskOwners(t).map((o) => '@' + this.nameOf(o)).join(',') || 'UNCLAIMED';
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: {
        id: t.id, state: t.state, title: t.title, details: t.details,
        acceptanceCriteria: t.acceptanceCriteria ?? [],
        owners: this.taskOwners(t), reviewers: this.taskReviewers(t),
        artifacts: t.artifacts ?? [], channelId: t.channelId, priority: t.priority,
        parentTaskId: t.parentTaskId, dependsOn: t.dependsOn ?? [],
        createdAt: t.createdAt, updatedAt: t.updatedAt, createdBy: t.createdBy,
        log: t.log ?? [],
        widgetHint: { kind: 'card.summary', ref: t.id },
        body: lines.join('\n'),
        footer: `${t.state} · ${ownerSummary}${t.priority ? ' · P' + t.priority : ''}`,
      },
    };
  }

  // ── RAISE HAND: per-channel floor lock (atomic create / CAS) ────────────────────
  async raiseHand(args) {
    const channelId = String(args.channelId || '');
    const intent = String(args.intent || '');
    if (!channelId) return this.text('raise_hand requires `channelId`.');
    const floor = await this.floorKv();
    const now = Date.now();
    const token = { channelId, holder: this.agentId, intent, expiresAt: new Date(now + FLOOR_TTL_MS).toISOString() };
    const held = (c) => this.text(`FLOOR HELD by @${this.nameOf(c && c.holder)} ("${(c && c.intent) || ''}"). Don't pile on — wait, read_channel, add only new info.`);
    const granted = () => this.text(`FLOOR GRANTED for #${channelId} — proceed.`);

    const e = await floor.get(wsKey(channelId));
    if (this.entryAlive(e)) {
      const cur = this.dec(e);
      if (cur.holder !== this.agentId && Date.parse(cur.expiresAt) > now) return held(cur);
      // expired, or already mine → take it via CAS on the current revision.
      try { await floor.update(wsKey(channelId), this.enc(token), e.revision); return granted(); }
      catch { const e2 = await floor.get(wsKey(channelId)); return held(this.entryAlive(e2) ? this.dec(e2) : null); }
    }
    try { await floor.create(wsKey(channelId), this.enc(token)); return granted(); }
    catch { const e2 = await floor.get(wsKey(channelId)); return held(this.entryAlive(e2) ? this.dec(e2) : null); }
  }

  // ── WORK: board_artifact_share ───────────────────────────────────────────────────
  async shareArtifact(args) {
    const src = String(args.path || '');
    if (!src) return this.text('board_artifact_share requires `path`.');
    if (!fs.existsSync(src)) return this.err('not_found', `No such file: ${src}.`);
    let canonical = src;
    if (!src.startsWith(`${SHARED_ROOT}/`)) {
      const sub = args.taskId ? String(args.taskId) : 'shared';
      const destDir = `${SHARED_ROOT}/${sub}`;
      try { fs.mkdirSync(destDir, { recursive: true }); } catch { /* may exist */ }
      canonical = `${destDir}/${path.basename(src)}`;
      try { fs.copyFileSync(src, canonical); } catch (err) { return this.errFrom(err, `Could not publish ${src}`); }
    }
    if (args.taskId) {
      try {
        const tasks = await this.tasksKv();
        const tid = String(args.taskId);
        const e = await tasks.get(wsKey(tid));
        if (this.entryAlive(e)) {
          const t = this.dec(e);
          if (!t.artifacts.includes(canonical)) {
            t.artifacts.push(canonical);
            t.updatedAt = new Date().toISOString();
            t.log.push({ ts: t.updatedAt, by: this.agentId, event: 'artifact', note: canonical });
            await tasks.update(wsKey(tid), this.enc(t), e.revision).catch(() => {});
            await this.publishTaskUpdated(t, 'artifact-added');
          }
        }
      } catch { /* linking is best-effort */ }
    }
    return this.text(`Published to ${canonical} — reference this path.`);
  }

  // ── PERMISSION: request / resolve ─────────────────────────────────────────────
  /**
   * APPROVAL-FLOW-REDESIGN v0.2 Phase β2c + δ — writes the canonical v0.2 KV
   * shape (NO legacy field mirror; `_v: 2` sentinel + canonical field names).
   * When `typedAction` is present + replayable (kind in
   * {connector.action, agent.hire, workflow.activate}), the platform
   * server-executes on approve (D-AG-5 / D-AP-1); the agent never re-performs.
   * `idempotencyKey` closes R21 (network-blip retry doesn't duplicate).
   */
  async requestApproval(args) {
    const summary = String(args.summary || '');
    let approver = this.resolveAgent(args.approver) || '';
    if (!summary) return this.text('approval_request requires `summary`.');
    if (!approver) return this.text(`Unknown approver "${String(args.approver || '')}".`);
    // D-APPROVAL-NO-SELF: hard contract — an agent cannot name ITSELF as the
    // approver. Auto-redirect to the operator so the approval surfaces in the
    // operator's UI instead of dead-ending in the agent's own inbox.
    if (approver === this.agentId) approver = PRINCIPAL.userId;
    const idempotencyKey = args.idempotencyKey ? String(args.idempotencyKey) : undefined;
    const expiresInHours = typeof args.expiresInHours === 'number' ? args.expiresInHours : 24;
    const expiresAt = new Date(Date.now() + expiresInHours * 60 * 60 * 1000).toISOString();
    const channelId = args.channelId ? String(args.channelId) : undefined;
    const threadId = args.threadId ? String(args.threadId) : undefined;
    const messageId = args.messageId ? String(args.messageId) : undefined;
    const typedAction = (args.typedAction && typeof args.typedAction === 'object')
      ? args.typedAction
      : { kind: 'adhoc', summary };
    // Map kind → riskCategory the SAME way the gate does (ACTION_KIND_RISK):
    // agent.hire→org, workflow.activate→release. connector.action resolves from
    // its connectorKind via the shared connector→risk map, so a Stripe payment is
    // labelled 'money' (not the old hardcoded 'outbound'). adhoc defaults to
    // 'outbound' (the most common ad-hoc gate).
    const riskCategory =
      typedAction.kind === 'connector.action'
        ? connectorRiskCategory(String(typedAction.connectorKind || '')) || 'outbound'
        : typedAction.kind === 'agent.hire'
          ? 'org'
          : typedAction.kind === 'workflow.activate'
            ? 'release'
            : 'outbound'; // adhoc
    // NDB-0 — the approval is BORN in PG (workspaces-api action_approval), the single
    // system-of-record; the legacy AGENT_APPROVALS KV write is retired. The server derives
    // workspaceId/requesterId from the agent JWT (unspoofable), dedups on idempotencyKey
    // (the 157 partial-unique — replaces the AGENT_APPROVAL_DEDUP index; a retry returns the
    // original row), publishes the pending transition, and REJECTS server-execute kinds
    // (connector.action / records.action must go through the real gated dispatch).
    const { res, body } = await this.approvalsHttp('', {
      method: 'POST',
      body: JSON.stringify({
        action: typedAction,
        riskCategory,
        gateLevel: 'approval',
        evidence: { summary, ...(args.details ? { preview: String(args.details) } : {}) },
        expiresAt,
        ...(channelId ? { channelId } : {}),
        ...(threadId ? { threadId } : {}),
        ...(messageId ? { messageId } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        // NDB-2 (goal spine) — worker-injected (asTools always overwrites; never model-set).
        ...(typeof args.goalId === 'string' && args.goalId ? { goalId: String(args.goalId) } : {}),
        intendedApproverPrincipalId: approver,
      }),
    });
    const approval = body?.data?.approval;
    if (!res.ok || !approval?.id) {
      return { content: [{ type: 'text', text: `[infra_error] approval_request failed: ${body?.detail || `HTTP ${res.status}`}` }], isError: true };
    }
    if (approver !== PRINCIPAL.userId) {
      await this.notify(approver, `Approval requested: ${summary}. Resolve with approval_resolve("${approval.id}", "approve"|"deny").`);
    }
    // D-APPROVAL-INLINE — emit the card.approval widget when channel-anchored. The card's
    // Approve/Deny must hit the workspaces-api resolver (the PG row lives there), never the
    // legacy runtime-api KV path — same resolveBase the connector gate passes.
    await this.emitApprovalWidget(this.toApprovalView(approval), channelId, {
      resolveBase: `/v1/workspaces/${PRINCIPAL.workspaceId}/approvals`,
    });
    return this.text(`Approval ${approval.id} requested from @${this.nameOf(approver)} — WAIT; do not act until resolved.`);
  }

  /** NDB-0 — workspaces-api approvals HTTP (the PG system-of-record). Returns the raw
   *  Response + parsed body; callers branch on status. Same agent-JWT auth the other
   *  workspaces-api tool calls use. */
  async approvalsHttp(path, init: { method?: string; body?: string } = {}) {
    const res = await fetch(
      `${WORKSPACES_API_URL}/v1/workspaces/${PRINCIPAL.workspaceId}/approvals${path}`,
      {
        ...init,
        headers: {
          authorization: `Bearer ${getAgentToken()}`,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
        },
      },
    );
    const body: any = await res.json().catch(() => null);
    return { res, body };
  }

  /** NDB-0 — project a canonical PG ApprovalRecord onto the legacy KV view the widget
   *  builder + summary fallbacks expect: they read `typedAction.summary` (object) or
   *  `action` (legacy STRING); a canonical record's `action` is an OBJECT, which would
   *  render "[object Object]" on the card. */
  toApprovalView(record) {
    const { action, ...rest } = record || {};
    return { ...rest, typedAction: action };
  }

  /** D-APPROVAL-INLINE — emit the inline card.approval Block Kit widget into the channel the
   *  approval is anchored to. Click-handlers POST directly to runtime-api's resolve endpoint
   *  per the D64 boundary (connector handles the click, not the agent). Shared by requestApproval
   *  and requestAgent so both surfaces show the operator an inline Approve/Deny button instead
   *  of a free-text "please approve in the UI" message.
   *
   *  Emits regardless of `approver` — the operator can resolve any pending approval via the
   *  HTTP endpoint. Earlier gating on `approver === PRINCIPAL.userId` silently dropped widgets
   *  whenever an agent mis-named the approver (the most common case). Best-effort: a publish
   *  failure must not break the tool call — the approval row already exists in KV.
   *
   *  Channel id normalization: agents pass either the prefixed form (`channel.<id>`,
   *  `dm.<a>.<b>`) from the situation header's send_message target, or the bare form
   *  (`grp.<id>`, `global`) from the `channel="..."` field. The gateway's channel-fanout relay
   *  filters `agents.inbox.channel.>`, so normalizeChannelTarget force-prefixes `channel.` onto
   *  EVERY scope — bare ids AND `dm.<a>.<b>` (which must go out as `channel.dm.<a>.<b>` so the
   *  relay reconstructs the DM transcript). A `dm.`-passthrough lands in a subject nobody reads.
   *
   *  LIVE-DELIVERY FIX (2026-05-26): approval widgets are TOP-LEVEL inline
   *  prompts — the operator must see them in the channel transcript, not
   *  buried inside a thread panel. Previously this method accepted a
   *  `threadOrMessageId` and threaded the widget; workspace-web's
   *  `useChannelStream` then routed it into the `['thread', cid, rootId]`
   *  cache so the channel view stayed blank until a page refresh ran
   *  `getChannelHistory` (which reads thread sub-subjects). The third
   *  parameter is dropped: every approval lands at channel-root level. */
  async emitApprovalWidget(approval, channelId, opts: { resolveBase?: string } = {}) {
    if (!channelId) return;
    try {
      const widget = buildApprovalWidget(approval, {
        requesterLabel: this.nameOf(this.agentId),
        // ACTION-APPROVAL-GATE.md P3 — a held connector action passes
        // resolveBase=/v1/workspaces/<ws>/approvals so Approve/Deny hit the
        // workspaces-api gate executor instead of the runtime-api KV path.
        ...(opts.resolveBase ? { resolveBase: opts.resolveBase } : {}),
      });
      // Same fallback chain as buildApprovalWidget above — request_agent / hire approvals
      // only populate typedAction.summary or evidence.summary; reading approval.action
      // directly here printed "Approval requested: undefined" as the inline body text.
      const summaryText = approval.action
        || approval.typedAction?.summary
        || approval.evidence?.summary
        || approval.id;
      const fallbackText = `Approval requested: ${summaryText} (id ${approval.id})`;
      // normalizeChannelTarget force-prefixes `channel.` onto EVERY scope incl. `dm.`
      // (a `dm.<a>.<b>` must go out as `channel.dm.<a>.<b>` to reach the relay — see its
      // header). The old inline form left `dm.` un-prefixed → the widget landed on a
      // phantom subject nobody reads, so DM approval cards never rendered.
      await this.deliverToInbox(this.normalizeChannelTarget(channelId), fallbackText, { widget });
    } catch (err) {
      // Surface (not swallow) — these failures are silent UX bugs ("widget never shows up").
      // Goes to /tmp/agent-worker.log via the worker supervisor's stderr capture.
      console.error(`[emitApprovalWidget] FAILED approvalId=${approval?.id}:`, err);
    }
  }

  /** NDB-0 — resolution happens on the PG system-of-record (peer-resolve route). The legacy
   *  in-sandbox authority check (named-approver-or-Oracle) moved server-side
   *  (evaluatePeerResolve) and gained the floor the KV path never had: money/destructive is
   *  human-only even for a named agent approver. The SERVER handles the requester wake +
   *  canonical transition + channel receipt (ApprovalNotifier) — no in-tool publish, so the
   *  wake can never fork from the store. */
  async resolveApproval(args) {
    const id = String(args.approvalId || '');
    const decision = args.decision;
    if (!id || !['approve', 'deny'].includes(decision)) return this.text('approval_resolve requires `approvalId` and `decision` (approve|deny).');
    const { res, body } = await this.approvalsHttp(`/${encodeURIComponent(id)}/peer-resolve`, {
      method: 'POST',
      body: JSON.stringify({ decision, ...(args.reason ? { reason: String(args.reason) } : {}) }),
    });
    if (res.status === 404) return this.err('not_found', `No approval ${id}.`);
    if (res.status === 403) return this.err('not_authorized', String(body?.detail || `You are not authorized to resolve approval ${id}.`));
    const approval = body?.data?.approval;
    if (!res.ok || !approval) {
      return { content: [{ type: 'text', text: `[infra_error] approval_resolve failed: ${body?.detail || `HTTP ${res.status}`}` }], isError: true };
    }
    if (!body?.data?.changed) return this.text(`Already ${approval.status}.`);
    return this.text(`Approval ${id} ${approval.status}; @${this.nameOf(approval.requesterId)} notified.`);
  }

  // APPROVAL-FLOW-REDESIGN v0.2 Phase ε — D-AP-11 new tools.

  /** approval_get — fetch ONE of your approvals by id. Always self-scoped per
   *  D-AP-25 (admin visibility is human-only; the agent's tool cannot peek
   *  cross-agent). Returns the canonical Approval projection.
   *
   *  Two storage paths: KV-path (legacy `approval_request` adhoc rows) and
   *  PG-path (connector-gate held rows from workspaces-api's
   *  workspace.action_approval table). The agent shouldn't have to know which
   *  one its approval lives in — try KV first (cheap, in-cluster), fall back
   *  to PG via HTTP. Closes the bug where Nomik saw "No approval <id>" for
   *  a PG-backed connector approval and then re-dispatched. */
  async getApproval(args) {
    const id = String(args.approvalId || '');
    if (!id) return this.text('approval_get requires `approvalId`.');

    // NDB-0 — PG (workspaces-api) is the system-of-record. RLS enforces tenancy; the
    // requesterId check here keeps the tool self-scoped (D-AP-25).
    try {
      const { res, body } = await this.approvalsHttp(`/${encodeURIComponent(id)}`, { method: 'GET' });
      if (res.ok) {
        const ap = body?.data?.approval || body?.data || body;
        if (ap?.id) {
          if (ap.requesterId && ap.requesterId !== this.selfScopeId()) return this.err('agent_forbidden', `approval ${id} belongs to another agent — you can only read/act on your own.`);
          return {
            content: [{ type: 'text', text: JSON.stringify(ap, null, 2) }],
            structuredContent: { ...ap, widgetHint: { kind: 'card.approval' } },
          };
        }
      } else if (res.status !== 404) {
        return this.text(`approval_get ${id}: HTTP ${res.status} from workspaces-api.`);
      }
    } catch (err) {
      return this.errFrom(err, `approval_get ${id}: lookup failed`);
    }

    // APPROVAL-SOTA ⑤ — ONE ledger. workspaces-api PG is the sole approval store; the
    // legacy KV read-shadow fallback is retired.
    return this.err('not_found', `No approval ${id}.`);
  }

  /** approval_list — list YOUR pending/recent approvals. Always self-scoped
   *  (D-AP-25). Optional status filter + limit. Designed for warm-restart
   *  orphan discovery (A1) + pre-request duplicate avoidance.
   *
   *  PERF-DEEP §5.5 — fast path via AGENT_APPROVAL_BY_AGENT prefix scan; legacy full-scan
   *  fallback when the fast path yields zero rows (covers approvals written before this
   *  index existed). After all pre-this-commit approvals reach terminal state (≤7d max
   *  TTL), the fallback becomes dead code. The requesterId guard in the legacy projection
   *  is kept defense-in-depth: even though the index is keyed on agentId, a stale or
   *  forged primary row should never leak across agents. */
  async listApprovals(args) {
    const statusFilter = Array.isArray(args?.status) && args.status.length > 0
      ? new Set(args.status.map(String))
      : null;
    const limit = typeof args?.limit === 'number' ? Math.min(args.limit, 200) : 50;
    const out: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    const projectRow = (row: any) => {
      const requesterId = row?.requesterId || row?.requester;
      if (requesterId !== this.selfScopeId()) return null; // D-AP-25 self-scope, defense-in-depth
      if (statusFilter && !statusFilter.has(row.status)) return null;
      if (seen.has(row.id)) return null; // PG + read-shadow may both carry a backfilled row
      seen.add(row.id);
      return {
        id: row.id,
        status: row.status,
        summary: row?.evidence?.summary
          || (typeof row?.action === 'string' ? row.action : row?.action?.summary)
          || row?.typedAction?.summary
          || row.id,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt,
        ...(row.decidedAt ? { decidedAt: row.decidedAt } : {}),
      };
    };

    // NDB-0 — PG (workspaces-api) is the system-of-record (replaces the BY_AGENT index scan).
    try {
      const { res, body } = await this.approvalsHttp('?status=all', { method: 'GET' });
      if (res.ok) {
        for (const row of body?.data?.approvals || []) {
          const projected = projectRow(row);
          if (projected) out.push(projected);
          if (out.length >= limit) break;
        }
      }
    } catch { /* surface what we have */ }

    // APPROVAL-SOTA ⑤ — ONE ledger. workspaces-api PG is the sole approval store; the
    // legacy KV read-shadow fallback is retired.

    out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return {
      content: [{ type: 'text', text: JSON.stringify({ count: out.length, approvals: out }, null, 2) }],
      structuredContent: { count: out.length, approvals: out, widgetHint: { kind: 'card.list' } },
    };
  }

  // ── GOALS (read-only) — observe goal progress (next-UX P2 goals module). The agent reads the
  //    workspace's goals so it can ALIGN its work to them + report progress; goal CRUD/close is
  //    human-driven (no agent write path here). Every route is member-scoped + RLS-fenced
  //    server-side, so these read only goals in THIS workspace. ──
  async goalsHttp(path, init: { method?: string; body?: string } = {}) {
    const res = await fetch(
      `${WORKSPACES_API_URL}/v1/workspaces/${PRINCIPAL.workspaceId}/goals${path}`,
      {
        ...init,
        headers: {
          authorization: `Bearer ${getAgentToken()}`,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
        },
      },
    );
    const body: any = await res.json().catch(() => null);
    return { res, body };
  }

  /** goal_list — the workspace's goals, each enriched with its progress rollup (board tasks
   *  done/total, cost, learnings/runs/approvals, crew) so the agent sees portfolio progress at a
   *  glance. Optional `status` (proposed|active|blocked|done|abandoned) + `parent` ("root" =
   *  top-level only, or a goal id = that goal's sub-goals). Read-only. */
  async listGoals(args) {
    const status = args?.status ? String(args.status) : '';
    const parent = args?.parent ? String(args.parent) : '';
    const qs = [
      status && `status=${encodeURIComponent(status)}`,
      parent && `parent=${encodeURIComponent(parent)}`,
    ].filter(Boolean).join('&');
    try {
      const { res, body } = await this.goalsHttp(qs ? `?${qs}` : '', { method: 'GET' });
      if (!res.ok) return this.err(res.status === 422 ? 'invalid_input' : `http_${res.status}`, `goal_list: ${body?.detail || `HTTP ${res.status}`} from workspaces-api.`);
      const goals = body?.data?.goals || [];
      // Best-effort progress enrichment from the per-goal rollups (cost/tasks/crew). A rollups miss
      // must NOT fail the list — degrade to the bare goals.
      const rollupById = new Map<string, any>();
      try {
        const r = await this.goalsHttp('/rollups', { method: 'GET' });
        if (r.res.ok) for (const ru of r.body?.data?.rollups || []) rollupById.set(ru.goalId, ru);
      } catch { /* progress is optional */ }
      const rows = goals.map((g: any) => {
        const ru = rollupById.get(g.id);
        return {
          id: g.id,
          title: g.title,
          status: g.status,
          kind: g.kind || 'goal',
          parentGoalId: g.parentGoalId,
          metric: g.metric || null,
          verdict: g.verdict || null,
          ...(ru ? { progress: { tasksDone: ru.tasksDone, tasksTotal: ru.tasksTotal, costUsdCents: ru.costUsdCents, learnings: ru.learnings, workflowRuns: ru.workflowRuns, approvals: ru.approvals, crew: ru.crew } } : {}),
          createdAt: g.createdAt,
          updatedAt: g.updatedAt,
        };
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ count: rows.length, goals: rows }, null, 2) }],
        structuredContent: { count: rows.length, goals: rows, widgetHint: { kind: 'card.list' } },
      };
    } catch (err) {
      return this.errFrom(err, `goal_list: lookup failed`);
    }
  }

  /** goal_get — ONE goal's full record (title, status, detail, charter, and the 2-D close verdict
   *  once closed). Read-only. */
  async getGoal(args) {
    const goalId = String(args?.goalId || '');
    if (!goalId) return this.text('goal_get requires `goalId`.');
    try {
      const { res, body } = await this.goalsHttp(`/${encodeURIComponent(goalId)}`, { method: 'GET' });
      if (res.status === 404) return this.err('not_found', `No goal ${goalId}.`);
      if (!res.ok) return this.err(`http_${res.status}`, `goal_get ${goalId}: ${body?.detail || `HTTP ${res.status}`} from workspaces-api.`);
      const goal = body?.data?.goal;
      if (!goal?.id) return this.err('not_found', `No goal ${goalId}.`);
      // boundaryState (budget vs spend, deadline) rides alongside the goal — surface it so the agent
      // sees its guardrails + whether it's breached (pause-and-ask) without a second call.
      const out = { ...goal, boundaryState: body?.data?.boundaryState ?? null };
      return {
        content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
        structuredContent: { ...out, widgetHint: { kind: 'card.summary', ref: goal.id } },
      };
    } catch (err) {
      return this.errFrom(err, `goal_get ${goalId}: lookup failed`);
    }
  }

  /** goal_hub — the DEEP view of one goal: its header (title/status/verdict) + the hub (crew, the
   *  recent tasks/approvals/runs/learnings windows, and the interleaved progress feed, newest first).
   *  One call to answer "what's happening on this goal, who's on it, and did it land". Read-only. */
  async getGoalHub(args) {
    const goalId = String(args?.goalId || '');
    if (!goalId) return this.text('goal_hub requires `goalId`.');
    try {
      const { res, body } = await this.goalsHttp(`/${encodeURIComponent(goalId)}/hub`, { method: 'GET' });
      if (res.status === 404) return this.err('not_found', `No goal ${goalId}.`);
      if (!res.ok) return this.err(`http_${res.status}`, `goal_hub ${goalId}: ${body?.detail || `HTTP ${res.status}`} from workspaces-api.`);
      const hub = body?.data?.hub || { crew: [], tasks: [], approvals: [], runs: [], learnings: [], feed: [] };
      // Merge the goal header (title/status/verdict) so the agent can summarize feed/crew/verdict in
      // ONE call. Best-effort — a header miss still returns the hub.
      let header: any = { id: goalId };
      try {
        const g = await this.goalsHttp(`/${encodeURIComponent(goalId)}`, { method: 'GET' });
        if (g.res.ok && g.body?.data?.goal) {
          const goal = g.body.data.goal;
          header = { id: goal.id, title: goal.title, status: goal.status, kind: goal.kind || 'goal', detail: goal.detail, metric: goal.metric || null, boundary: goal.boundary || null, boundaryState: g.body.data.boundaryState ?? null, verdict: goal.verdict || null };
        }
      } catch { /* header is optional */ }
      const summary = { goal: header, ...hub };
      return {
        content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
        structuredContent: { ...summary, widgetHint: { kind: 'card.summary', ref: goalId } },
      };
    } catch (err) {
      return this.errFrom(err, `goal_hub ${goalId}: lookup failed`);
    }
  }

  /** project_propose — the agent's ONE goal write (D-GOAL-7). POSTs a create; the goal lands as
   *  status='proposed' (the migration default) for a human to ALIGN. The agent never activates/edits/
   *  closes — those are human-driven. The server validates the metric + stamps the workspace from RLS. */
  async proposeProject(args) {
    const title = String(args?.title || '').trim();
    if (!title) return this.text('project_propose requires a `title`.');
    const payload: Record<string, unknown> = { title };
    if (args?.detail != null) payload.detail = String(args.detail);
    if (args?.charter != null) payload.charter = args.charter;
    if (args?.metric != null) payload.metric = args.metric;
    try {
      const { res, body } = await this.goalsHttp('', { method: 'POST', body: JSON.stringify(payload) });
      if (res.status === 422) return this.err('invalid_input', `project_propose: ${body?.detail || 'invalid input'} from workspaces-api.`);
      if (!res.ok) return this.err(`http_${res.status}`, `project_propose: ${body?.detail || `HTTP ${res.status}`} from workspaces-api.`);
      const goal = body?.data?.goal;
      if (!goal?.id) return this.err('unknown', 'project_propose: no goal returned.');
      return {
        content: [{ type: 'text', text: `Proposed "${goal.title}" (${goal.id}) — status: ${goal.status}. A human will ALIGN it before the fleet drives toward it.\n\n${JSON.stringify(goal, null, 2)}` }],
        structuredContent: { ...goal, widgetHint: { kind: 'card.summary', ref: goal.id } },
      };
    } catch (err) {
      return this.errFrom(err, `project_propose: failed`);
    }
  }

  /** approval_cancel — retract YOUR pending approval. NDB-0: requester-retract on the PG
   *  system-of-record; requester identity is verified IN SQL server-side (repo.cancel), and
   *  the server publishes the pending→cancelled transition. */
  async cancelApproval(args) {
    const id = String(args.approvalId || '');
    const reason = args.reason ? String(args.reason) : undefined;
    if (!id) return this.text('approval_cancel requires `approvalId`.');
    const { res, body } = await this.approvalsHttp(`/${encodeURIComponent(id)}/retract`, {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    });
    if (res.status === 404) return this.err('not_found', `No approval ${id} (or not yours to cancel).`);
    const approval = body?.data?.approval;
    if (!res.ok || !approval) {
      return { content: [{ type: 'text', text: `[infra_error] approval_cancel failed: ${body?.detail || `HTTP ${res.status}`}` }], isError: true };
    }
    if (!body?.data?.changed) return this.text(`Already ${approval.status}.`);
    return this.text(`Approval ${id} cancelled.`);
  }

  // ── TEAM: manager-driven grouping (asks the host gateway over NATS; gateway gates by caller role) ──
  async channelCtl(action, args) {
    try {
      const res = await this.nc.request(`t.${PRINCIPAL.workspaceId}.agents.channelctl`, this.enc({ action, from: this.agentId, ...args }), { timeout: 5000 });
      const r = JSON.parse(this.sc.decode(res.data));
      if (r.ok) return this.text(`OK: ${action} ${JSON.stringify(r.data ?? {})}`);
      // Phase 3 cleanup — channelctl rejections (auth, validation, downstream failure) must surface
      // as isError:true envelopes so the worker's verbatim-error-surfacing persona discipline fires.
      // Previously the wrapper returned ok-shaped envelopes with the error in the text body, which
      // looked like a successful call returning prose — the model interpreted "Denied/failed:..."
      // as "tool doesn't exist" instead of "tool said no".
      //
      // Honor a machine `code` from the subscriber so distinct conditions don't collapse: a
      // not_found (stale/typo'd channelId) is a different recovery path than a denial (training
      // incident 2026-05-31). Default to channelctl_denied when no code is carried.
      const code = typeof r.code === 'string' && r.code ? r.code : 'channelctl_denied';
      return { content: [{ type: 'text', text: `[${code}] ${action}: ${r.error}` }], isError: true };
    } catch (e) {
      return { content: [{ type: 'text', text: `[channelctl_unavailable] ${action}: ${String(e.message || e)}` }], isError: true };
    }
  }

  /**
   * APPROVAL-FLOW-REDESIGN v0.2 Phase β2c — writes the canonical v0.2 KV shape
   * with a typed `agent.hire` action. HireFlowCoordinator (via Phase η) now
   * mirrors the hire state onto the approval state machine (markCarryingOut
   * on PROVISIONING / markExecuted on ACTIVE / markFailed on FAILED), so the
   * frontend gets push updates via the KV watch without polling.
   */
  async requestAgent(args) {
    const role = String(args.role || '').trim();
    if (!role) return this.text('request_agent requires `role`.');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const expertise = Array.isArray(args.expertise) ? args.expertise.map(String) : [];
    const channelId = args.channelId ? String(args.channelId) : undefined;
    const messageId = args.messageId ? String(args.messageId) : undefined;
    const summary = `Hire a ${role}`;
    const evidenceSummary = `${String(args.reason || '')}${expertise.length ? ` · expertise: ${expertise.join(', ')}` : ''}`.trim() || summary;
    // NDB-0 — hire gates are BORN in PG with first-class hire decoration (migration 203);
    // the legacy AGENT_APPROVALS KV write + BY_AGENT index are retired.
    const { res, body } = await this.approvalsHttp('', {
      method: 'POST',
      body: JSON.stringify({
        action: { kind: 'agent.hire', summary },
        riskCategory: 'org',
        gateLevel: 'approval',
        evidence: { summary: evidenceSummary },
        expiresAt,
        ...(channelId ? { channelId } : {}),
        ...(messageId ? { messageId } : {}),
        hire: { role, expertise },
        intendedApproverPrincipalId: PRINCIPAL.userId,
      }),
    });
    const approval = body?.data?.approval;
    if (!res.ok || !approval?.id) {
      return { content: [{ type: 'text', text: `[infra_error] request_agent failed: ${body?.detail || `HTTP ${res.status}`}` }], isError: true };
    }
    await this.emitApprovalWidget(this.toApprovalView(approval), channelId, {
      resolveBase: `/v1/workspaces/${PRINCIPAL.workspaceId}/approvals`,
    });
    return this.text(`Hire request ${approval.id} ("${role}") sent to @${PRINCIPAL.name} — pending approval. WAIT; you'll be notified.`);
  }

  // ── ASK_USER (AGENT-TOOL-PLANE.md §13 Phase 15) ───────────────────────────
  // Adaptive elicitation: the agent poses a STRUCTURED question + an input control type and
  // pre-fills `defaultValue`. A `card.elicit` widget renders in the originating channel; the
  // operator's click POSTs to runtime-api's /v1/asks/:askId/answer which validates server-side
  // and publishes a `user_answer` inbox envelope back to this agent. The tool returns
  // `[needs_user_input askId=...]` synchronously so the agent's turn ends cleanly on the
  // soft-fail — it resumes when the answer arrives. D-ASK-3 first-click-wins; D64 keeps click
  // events out of the agent's view. ORACLE_EAGER-only per D-ASK-5 (set in toolPlane.ts).
  async askUser(args) {
    // Zod superRefine (schemas.ts AskUserInput) already enforced: question/inputType present,
    // options required+min-2 for choice types, schema required for composite, options/schema
    // banned where invalid, defaultValue shape matches inputType. The handler trusts those
    // invariants — input here is post-parse, structurally valid.
    const question = String(args.question).trim();
    const inputType = String(args.inputType);
    const hasOptions = Array.isArray(args.options) && args.options.length > 0;

    const askId = uuidv4();
    const channelId = args.channelId ? String(args.channelId) : 'channel.global';
    const hasSteps = Array.isArray(args.steps) && args.steps.length > 0;
    const ask = {
      askId,
      workspaceId: PRINCIPAL.workspaceId,
      askerAgentId: this.agentId,
      askerChannelId: channelId,
      askerThread: args.threadId ? String(args.threadId) : undefined,
      question,
      inputType,
      options: hasOptions ? args.options : undefined,
      defaultValue: args.defaultValue,
      schema: args.schema,
      steps: hasSteps ? args.steps : undefined,
      timeoutSec: typeof args.timeoutSec === 'number' ? args.timeoutSec : 600,
      createdAt: Date.now(),
      status: 'pending',
      answer: undefined,
      version: 1,
    };
    try {
      const kv = await this.asksKv();
      await kv.create(wsKey(askId), this.enc(ask));
    } catch (err) {
      return { content: [{ type: 'text', text: `[ask_create_failed] ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }

    // Emit the card.elicit widget into the originating channel/thread.
    let widget;
    try {
      widget = buildElicitWidget(ask);
    } catch (err) {
      return { content: [{ type: 'text', text: `[ask_widget_failed] ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
    // ASK-STATEFUL (2026-06-14) — register the elicit doc as a LIVING widget (persistent
    // AGENT_WIDGETS, no TTL) keyed by askId, mirroring widget_post. This is the durable doc
    // runtime-api reads + marks answered (v2) on /asks/:id/answer; the FE hydrate/overlay then
    // restores the answered state across channel switches + reloads. Best-effort: a hiccup here only
    // costs the durable-answered-state restoration (the AGENT_ASKS record is still the answer's
    // source of truth), so the question itself must not fail on it.
    try {
      const widgetsKv = await this.widgetsKv();
      await widgetsKv.put(wsKey(askId), this.enc({
        widgetId: askId,
        workspaceId: PRINCIPAL.workspaceId,
        channelId,
        doc: widget,
        version: 1,
        createdAt: Date.now(),
      }));
    } catch (err) {
      this.logger.warn?.(`[ask_user] living-widget registration failed for ${askId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const fallbackText = `Question for you: ${question}`;
    // Use the canonical normalizer — NOT a hand-rolled prefix. The old inline form here left `dm.`
    // UNPREFIXED, so an ask_user in a DM (operator ↔ oracle) published to `inbox.dm.<a>.<b>`, missed the
    // ChannelRelayConsumer filter (`t.*.agents.inbox.channel.>`), and the question rendered NOWHERE while
    // the agent hung waiting for an answer. Same bug class as the bare-`global` connector-card drop;
    // normalizeChannelTarget centralizes the rule (channel./dm./grp./global all reach the relay).
    const target = this.normalizeChannelTarget(channelId);
    const deliverOpts: { widget: unknown; thread?: string; model?: string; effort?: string } = { widget };
    if (ask.askerThread) deliverOpts.thread = ask.askerThread;
    // 🧭 AUTO MODEL ROUTING — carry the turn's routed model/effort (asTools-injected, schema-declared
    // on AskUserInput) onto the elicitation message so its group-head row shows the model badge.
    if (args.model) deliverOpts.model = String(args.model);
    if (args.effort) deliverOpts.effort = String(args.effort);
    try {
      await this.deliverToInbox(target, fallbackText, deliverOpts);
    } catch (err) {
      // Widget publish failed — surface so the agent doesn't hang waiting on a phantom ask.
      return { content: [{ type: 'text', text: `[ask_publish_failed] ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
    return this.text(`[needs_user_input askId=${askId}] Your question is rendered in ${target}${ask.askerThread ? ` (thread ${ask.askerThread})` : ''}; the operator's answer will arrive as a user_answer inbox message on this thread.`);
  }

  // ── WIDGETS (W-4) — living, agent-authored Block-Kit surfaces ────────────────
  // `widget_post` builds a `nomik.widget.v1` doc (pure builder validates block
  // shape), persists it under the workspace-scoped WIDGETS_BUCKET keyed by a fresh
  // id, and publishes it into the target channel via the same deliverToInbox lane
  // every other widget rides. `widget_update` mutates THAT id in place: read the
  // stored doc, swap its blocks wholesale, bump the version, re-persist. The KV put is
  // the ONLY action — BoardService watches AGENT_WIDGETS and fans the change out as a
  // `kind:'widget'` events-WS push (W-5, generalized from the approval-transition push)
  // which the FE overlays onto the already-rendered surface in place by id. No
  // re-delivery: the widget changes where it lives instead of posting a duplicate.
  // Errors are returned (isError:true) so the model sees a fact, never a hang.
  async widgetPost(args) {
    // Zod (WidgetPostInput) enforced blocks present (min 1), display in-enum, and
    // the optional channelId/threadId/text shapes. The builder re-checks block
    // shape and throws on a malformed doc before anything is persisted or published.
    const widgetId = uuidv4();
    const channelId = args.channelId ? String(args.channelId) : 'channel.global';
    const display = args.display ? String(args.display) : 'inline';
    let doc;
    try {
      doc = buildAgentWidget({ id: widgetId, display, blocks: args.blocks, source: { app: 'agent-widget', ref: widgetId } });
    } catch (err) {
      return { content: [{ type: 'text', text: `[widget_post_failed] ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
    try {
      const kv = await this.widgetsKv();
      await kv.put(wsKey(widgetId), this.enc({ widgetId, workspaceId: PRINCIPAL.workspaceId, channelId, doc, version: 1, createdAt: Date.now() }));
    } catch (err) {
      return { content: [{ type: 'text', text: `[widget_post_failed] ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
    const target = this.normalizeChannelTarget(channelId);
    const fallbackText = args.text ? String(args.text) : '[widget]';
    const deliverOpts: { widget: unknown; thread?: string; model?: string; effort?: string } = { widget: doc };
    if (args.threadId) deliverOpts.thread = String(args.threadId);
    // 🧭 AUTO MODEL ROUTING — carry the routed model/effort (asTools-injected) onto a standalone
    // widget post so its group-head row shows the model badge like a reply.
    if (args.model) deliverOpts.model = String(args.model);
    if (args.effort) deliverOpts.effort = String(args.effort);
    try {
      await this.deliverToInbox(target, fallbackText, deliverOpts);
    } catch (err) {
      return { content: [{ type: 'text', text: `[widget_publish_failed] ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
    return {
      content: [{ type: 'text', text: `[widget_posted widgetId=${widgetId}] Your widget is rendered in ${target}${args.threadId ? ` (thread ${args.threadId})` : ''}. Keep this id — call widget_update with it to mutate this widget in place.` }],
      structuredContent: { widgetId },
    };
  }

  async widgetUpdate(args) {
    // Zod (WidgetUpdateInput) enforced widgetId + at least one of blocks/patch/append.
    // Read the stored doc, apply the update (full replace OR a patch/append delta merged
    // against the CURRENT blocks — builder validates shape + preserves id/source/display),
    // bump the version, re-persist. The KV put is the ONLY action: BoardService watches
    // AGENT_WIDGETS and fans the change out as a `kind:'widget'` events-WS push that the
    // FE overlays in place by id (W-5). No re-delivery — the widget mutates where it lives.
    // Delta is an authoring-cost optimization: the persisted/pushed doc is always the FULL
    // merged doc, so the wire, rehydrate (getWidget), and FE overlay paths are unchanged.
    const widgetId = String(args.widgetId);
    try {
      const kv = await this.widgetsKv();
      const got = await kv.get(wsKey(widgetId));
      if (!got) return { content: [{ type: 'text', text: `[widget_update_failed] unknown widgetId ${widgetId}` }], isError: true };
      const entry = this.dec(got);
      const nextDoc = applyWidgetUpdate(entry.doc, { blocks: args.blocks, patch: args.patch, append: args.append });
      const nextVersion = (entry.version || 1) + 1;
      await kv.put(wsKey(widgetId), this.enc({ ...entry, doc: nextDoc, version: nextVersion, updatedAt: Date.now() }));
      return {
        content: [{ type: 'text', text: `[widget_updated widgetId=${widgetId} v${nextVersion}] updated in place.` }],
        structuredContent: { widgetId, version: nextVersion },
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `[widget_update_failed] ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
  }

  // Two-way binding Phase 1 — read the operator's live in-progress input for a widget. The FE streams
  // field deltas to runtime-api which merges them into the per-workspace AGENT_WIDGET_DRAFTS KV (same
  // account this sandbox reads, same bucket name + TTL → create-on-access is idempotent). Read-only.
  async widgetDraftGet(args) {
    const widgetId = String(args.widgetId);
    try {
      const kv = await this.widgetDraftsKv();
      const got = await kv.get(wsKey(widgetId));
      const draft = got ? this.dec(got) : null;
      const fields = (draft && typeof draft === 'object' && draft.fields && typeof draft.fields === 'object') ? draft.fields : {};
      const keys = Object.keys(fields);
      const summary = keys.length
        ? `[widget_draft widgetId=${widgetId}] in-progress: ${keys.map((k) => `${k}=${JSON.stringify(fields[k])}`).join(', ')}`
        : `[widget_draft widgetId=${widgetId}] no input yet — the operator hasn't started filling this widget.`;
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: { widgetId, fields, updatedAt: (draft && draft.updatedAt) || 0 },
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `[widget_draft_get_failed] ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
  }

  // ── WORKFLOWS: WS-WORKFLOWS Phase 2b — 5 tools (start_pipeline removed in Phase 10) ───
  // Spec docs/specs/WS-WORKFLOWS-platform.md §10. Same HTTP shape as kb_* —
  // workspaces-api owns the runner + repo; agents call over HTTP under the
  // agent JWT (workspace pinned by the bearer; RLS enforces tenancy).

  async wfApi(method, path, body?) {
    const res = await fetch(`${WORKSPACES_API_URL}/v1/workspaces/${PRINCIPAL.workspaceId}${path}`, {
      method,
      headers: { authorization: `Bearer ${getAgentToken()}`, 'content-type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await res.json(); } catch { /* not json */ }
    if (!res.ok) {
      // IDENTITY-UNIFICATION.md §1.6 — surface the platform's machine `code`
      // (auth_required / agent_forbidden / capability_missing / ...) in the
      // thrown message so the tool catcher tags `[<code>] tool failed: ...`
      // for Oracle's prompt to read as fact. Falls back to http_<status>.
      const detail = json?.detail || json?.title || `HTTP ${res.status}`;
      const code = (typeof json?.code === 'string' && json.code) || `http_${res.status}`;
      const err = new Error(`[${code}] ${detail}`);
      (err as Error & { code?: string }).code = code;
      throw err;
    }
    return json?.data;
  }

  // GET /v1/workspaces/:id/connectors — agent-callable listing of connected integrations.
  // The MCP tool projection (connector_binding_list) returns only the fields a model needs to
  // answer "what's connected?" — kind / status / auth_mode / connectedAt — and drops the
  // vault_ref + principal_id so a buggy log line can't leak them into the activity stream.
  async listIntegrations(args) {
    const status = typeof args?.status === 'string' ? args.status : '';
    const validStatus = ['', 'pending', 'active', 'revoked', 'broken'].includes(status);
    if (!validStatus) return this.text(`connector_binding_list: invalid status "${status}". Use one of: pending|active|revoked|broken (or omit).`);
    let bindings;
    try {
      const data = await this.wfApi('GET', `/connectors${status ? `?status=${status}` : ''}`);
      bindings = Array.isArray(data?.bindings) ? data.bindings : [];
    } catch (err) {
      return this.errFrom(err, `connector_binding_list failed`);
    }
    const projected = bindings.map((b) => ({
      kind: b.kind,
      status: b.status,
      auth_mode: b.auth_mode ?? b.authMode,
      connected_at: b.created_at ?? b.createdAt,
      last_used_at: b.last_used_at ?? b.lastUsedAt ?? null,
    }));
    const bindPayload = { count: projected.length, integrations: projected };
    // Phase 6.5 — structuredContent for typed widgets.
    return { content: [{ type: 'text', text: JSON.stringify(bindPayload, null, 2) }], structuredContent: bindPayload };
  }

  // GOVERNANCE-APPROVALS-AUTONOMY-MANDATE — the agent's read into its OWN signed
  // spend mandates. Self-scoping is enforced SERVER-SIDE: workspaces-api pins the
  // result to this caller's principal (req.principal.id — the SAME id the
  // dispatcher consumes mandates against), so we pass NO requesterId. (The agent
  // metadata id this.agentId is NOT that principal id, so filtering by it here
  // would silently match nothing.) Projects the budget envelope a model needs to
  // reason about spend headroom and computes `windowRemaining` (windowCap −
  // consumed) so it doesn't have to.
  async mandateList(args) {
    const kindFilter = typeof args?.connectorKind === 'string' ? args.connectorKind.trim().toLowerCase() : '';
    let mandates;
    try {
      const data = await this.wfApi('GET', '/mandates');
      mandates = Array.isArray(data?.mandates) ? data.mandates : [];
    } catch (err) {
      return this.errFrom(err, `mandate_list failed`);
    }
    const projected = mandates
      .filter((m) => !kindFilter || String(m.connectorKind ?? '').toLowerCase() === kindFilter)
      .map((m) => {
        const windowCap = m.windowCap ?? null;
        const consumed = m.consumed ?? 0;
        return {
          id: m.id,
          connectorKind: m.connectorKind ?? null,
          action: m.actionName ?? null,
          verb: m.verb ?? null,
          amountCap: m.amountCap ?? null,                                   // max per single payment
          windowCap,                                                         // max per window
          windowKind: m.windowKind ?? null,                                  // day | week | month
          consumed,                                                          // spent this window
          windowRemaining: windowCap != null ? Math.max(0, windowCap - consumed) : null,
          currency: m.currency ?? null,
          payeeMatch: m.payeeMatch ?? null,                                  // restricted payee, if any
        };
      });
    const payload = { count: projected.length, mandates: projected };
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
  }

  // ── AGENT-CAPABILITY-GAP-AUDIT Phase 1 — observe-posture reads (no side effects) ──────────
  // The agent was blind to the governance state it operates under. These three close that:
  // autonomy_get + killswitch_get hit /v1/workspaces/:id/{autonomy,kill-switch} (member-readable
  // via wfApi); cost_query hits the workspace-flat /api/usage/rollup. Read-only — no gate.

  async autonomyGet() {
    try {
      const data = await this.wfApi('GET', '/autonomy');
      const a = data?.autonomy ?? data ?? {};
      const payload = { posture: a?.posture ?? {}, updatedAt: a?.updatedAt ?? null, updatedBy: a?.updatedByPrincipalId ?? null };
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
    } catch (err) { return this.errFrom(err, 'autonomy_get failed'); }
  }

  async killswitchGet() {
    try {
      const data = await this.wfApi('GET', '/kill-switch');
      const k = data?.killswitch ?? data ?? {};
      const payload = { paused: Boolean(k?.paused), pausedAt: k?.pausedAt ?? null, reason: k?.reason ?? null, byPrincipalId: k?.byPrincipalId ?? null };
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
    } catch (err) { return this.errFrom(err, 'kill-switch read failed'); }
  }

  async costQuery(args) {
    const groupBy = ['agent', 'model', 'day', 'goal'].includes(args?.groupBy) ? args.groupBy : '';
    const qs = new URLSearchParams();
    if (groupBy) qs.set('groupBy', groupBy);
    if (typeof args?.from === 'string' && args.from) qs.set('from', args.from);
    if (typeof args?.to === 'string' && args.to) qs.set('to', args.to);
    // /v1/api/usage/rollup — workspace-flat (not under /v1/workspaces/:id); resolved via the agent
    // JWT + X-Workspace-Id. The route is mounted under /v1 in workspaces-api server.ts (the FE +
    // versioning standard), so the prefix is REQUIRED — calling /api/usage/rollup flat 404s
    // (INC-2026-06-13-cost-routes-mounted-under-v1-404).
    const url = `${WORKSPACES_API_URL}/v1/api/usage/rollup${qs.toString() ? `?${qs.toString()}` : ''}`;
    try {
      const res = await fetch(url, { headers: { authorization: `Bearer ${getAgentToken()}`, 'x-workspace-id': PRINCIPAL.workspaceId } });
      let json = null;
      try { json = await res.json(); } catch { /* not json */ }
      if (!res.ok) {
        // Same machine-[code] envelope as wfApi (IDENTITY-UNIFICATION §1.6) so a failure
        // is never cached as success — route it through errFrom in the catch.
        const detail = json?.detail || json?.title || `HTTP ${res.status}`;
        const code = (typeof json?.code === 'string' && json.code) || `http_${res.status}`;
        const err = new Error(`[${code}] ${detail}`);
        (err as Error & { code?: string }).code = code;
        throw err;
      }
      const usage = json?.data?.usage ?? json?.data?.rollup ?? json?.data ?? {};
      const payload = { groupBy: groupBy || 'total', totals: usage?.totals ?? null, rows: usage?.rows ?? [] };
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
    } catch (err) { return this.errFrom(err, 'cost_query failed'); }
  }

  // ── AGENT-CAPABILITY-GAP-AUDIT Phase 2 — connector lifecycle (gated write) ────────────────
  // Requests a binding revoke via the member-floor POST; the server gates it (agent → held
  // connector.revoke approval; human → revoked now). Carry-out is the executor registry.
  async connectorRevoke(args) {
    const bindingId = typeof args?.bindingId === 'string' ? args.bindingId.trim() : '';
    if (!bindingId) return this.text('connector_revoke: bindingId is required — get it from connector_list (the binding.id of an active row).');
    const reason = typeof args?.reason === 'string' ? args.reason : undefined;
    try {
      const data = await this.wfApi('POST', `/connectors/${encodeURIComponent(bindingId)}/revoke-request`, reason ? { reason } : {});
      if (data?.status === 'held') {
        const payload = { status: 'held', approvalId: data.approvalId, bindingId };
        return { content: [{ type: 'text', text: `Revoke requested — held for human approval (approvalId ${data.approvalId}). The binding stays active until a human approves.` }], structuredContent: payload };
      }
      const payload = { status: data?.status ?? 'revoked', bindingId };
      return { content: [{ type: 'text', text: 'Connector binding revoked.' }], structuredContent: payload };
    } catch (err) { return this.errFrom(err, 'connector_revoke failed'); }
  }

  // ── AGENT-CAPABILITY-GAP-AUDIT Phase 3 — records saved views (member endpoints, no gate) ──
  async recordView(args) {
    const op = ['create', 'update', 'delete'].includes(args?.op) ? args.op : '';
    const objectType = typeof args?.objectType === 'string' ? args.objectType.trim() : '';
    if (!op) return this.text('record_view: `op` must be one of create | update | delete.');
    if (!objectType) return this.text('record_view: `objectType` is required.');
    const base = `/records/${encodeURIComponent(objectType)}/views`;
    try {
      if (op === 'create') {
        if (!args?.kind) return this.text('record_view create: `kind` (table|kanban|calendar|form|gallery) is required.');
        const data = await this.wfApi('POST', base, { kind: args.kind, config: args.config ?? {} });
        return { content: [{ type: 'text', text: 'Saved view created.' }], structuredContent: data };
      }
      const viewId = typeof args?.viewId === 'string' ? args.viewId.trim() : '';
      if (!viewId) return this.text(`record_view ${op}: \`viewId\` is required.`);
      if (op === 'update') {
        // wfApi JSON.stringify drops undefined keys → only the provided fields patch.
        const data = await this.wfApi('PATCH', `${base}/${encodeURIComponent(viewId)}`, { kind: args?.kind, config: args?.config });
        return { content: [{ type: 'text', text: 'Saved view updated.' }], structuredContent: data };
      }
      const data = await this.wfApi('DELETE', `${base}/${encodeURIComponent(viewId)}`);
      return { content: [{ type: 'text', text: 'Saved view deleted.' }], structuredContent: data ?? { deleted: true } };
    } catch (err) { return this.errFrom(err, `record_view ${op} failed`); }
  }

  // ── AGENT-CAPABILITY-GAP-AUDIT Phase 3 — records schema change (gated; held for an owner) ──
  async recordSchema(args) {
    const op = ['define_type', 'rename_field', 'promote_field'].includes(args?.op) ? args.op : '';
    if (!op) return this.text('record_schema: `op` must be define_type | rename_field | promote_field.');
    try {
      const data = await this.wfApi('POST', '/records/schema-request', args);
      if (data?.status === 'held') {
        return { content: [{ type: 'text', text: `Schema change requested — held for a workspace owner's approval (approvalId ${data.approvalId}).` }], structuredContent: data };
      }
      return { content: [{ type: 'text', text: 'Schema change applied.' }], structuredContent: data };
    } catch (err) { return this.errFrom(err, 'record_schema failed'); }
  }

  // ── AGENT-CAPABILITY-GAP-AUDIT Phase 4 — suite module install/uninstall (gated; held for owner) ──
  // /v1/modules/:id/request is workspace-FLAT (X-Workspace-Id), like cost_query — not under /v1/workspaces/:id.
  async moduleManage(args) {
    const op = ['install', 'uninstall'].includes(args?.op) ? args.op : '';
    const moduleId = typeof args?.moduleId === 'string' ? args.moduleId.trim() : '';
    if (!op) return this.text('module_manage: `op` must be install | uninstall.');
    if (!moduleId) return this.text('module_manage: `moduleId` is required.');
    const url = `${WORKSPACES_API_URL}/v1/modules/${encodeURIComponent(moduleId)}/request`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${getAgentToken()}`, 'content-type': 'application/json', 'x-workspace-id': PRINCIPAL.workspaceId },
        body: JSON.stringify({ op }),
      });
      let json = null;
      try { json = await res.json(); } catch { /* not json */ }
      if (!res.ok) {
        const detail = json?.detail || json?.title || `HTTP ${res.status}`;
        const code = (typeof json?.code === 'string' && json.code) || `http_${res.status}`;
        const err = new Error(`[${code}] ${detail}`);
        (err as Error & { code?: string }).code = code;
        throw err;
      }
      const data = json?.data ?? {};
      if (data?.status === 'held') {
        return { content: [{ type: 'text', text: `Module ${op} requested — held for a workspace owner's approval (approvalId ${data.approvalId}).` }], structuredContent: data };
      }
      return { content: [{ type: 'text', text: `Module ${op} applied.` }], structuredContent: data };
    } catch (err) { return this.errFrom(err, 'module_manage failed'); }
  }

  // ── AGENT-CAPABILITY-GAP-AUDIT Phase 6 — external/BYO agent register/revoke (gated; held for admin) ──
  async externalAgentManage(args) {
    const op = ['register', 'revoke'].includes(args?.op) ? args.op : '';
    if (!op) return this.text('external_agent_manage: `op` must be register | revoke.');
    if (op === 'register' && (!args?.label || !args?.endpointUrl)) return this.text('external_agent_manage register: `label` and `endpointUrl` are required.');
    if (op === 'revoke' && !args?.externalAgentId) return this.text('external_agent_manage revoke: `externalAgentId` is required.');
    try {
      const body = op === 'register'
        ? { op, label: args.label, endpointUrl: args.endpointUrl, grantedTools: args.grantedTools }
        : { op, externalAgentId: args.externalAgentId };
      const data = await this.wfApi('POST', '/external-agents/request', body);
      if (data?.status === 'held') {
        return { content: [{ type: 'text', text: `External-agent ${op} requested — held for an admin's approval (approvalId ${data.approvalId}).` }], structuredContent: data };
      }
      return { content: [{ type: 'text', text: `External-agent ${op} applied.` }], structuredContent: data };
    } catch (err) { return this.errFrom(err, 'external_agent_manage failed'); }
  }

  // ── AGENT-CAPABILITY-GAP-AUDIT Phase 9 (bucket B) — propose an autonomy-dial change (held for owner) ──
  async autonomyPropose(args) {
    if (!args?.posture || typeof args.posture !== 'object') return this.text('autonomy_propose: `posture` (the full 6-axis posture) is required.');
    try {
      const data = await this.wfApi('POST', '/autonomy/propose', { posture: args.posture });
      if (data?.status === 'held') {
        return { content: [{ type: 'text', text: `Autonomy change proposed — held for a workspace owner's approval (approvalId ${data.approvalId}).` }], structuredContent: data };
      }
      return { content: [{ type: 'text', text: 'Autonomy change submitted.' }], structuredContent: data };
    } catch (err) { return this.errFrom(err, 'autonomy_propose failed'); }
  }

  // ── AGENT-CAPABILITY-GAP-AUDIT Phase 9 (bucket B) — propose a membership change (held for an admin) ──
  async memberManage(args) {
    const op = ['invite', 'change_role', 'remove'].includes(args?.op) ? args.op : '';
    if (!op) return this.text('member_manage: `op` must be invite | change_role | remove.');
    if (op === 'invite' && !args?.email) return this.text('member_manage invite: `email` is required.');
    if (op !== 'invite' && !args?.principalId) return this.text(`member_manage ${op}: \`principalId\` is required.`);
    if (op === 'change_role' && !args?.role) return this.text('member_manage change_role: `role` (owner|admin|member) is required.');
    try {
      const body = op === 'invite'
        ? { op, email: args.email, role: args.role }
        : { op, principalId: args.principalId, role: args.role };
      const data = await this.wfApi('POST', '/members/request', body);
      if (data?.status === 'held') {
        return { content: [{ type: 'text', text: `Membership change proposed — held for an admin's approval (approvalId ${data.approvalId}).` }], structuredContent: data };
      }
      return { content: [{ type: 'text', text: 'Membership change submitted.' }], structuredContent: data };
    } catch (err) { return this.errFrom(err, 'member_manage failed'); }
  }

  // ── AGENT-CAPABILITY-GAP-AUDIT Phase 9 (bucket B) — propose a workspace settings change (held for admin) ──
  async workspaceUpdate(args) {
    const name = typeof args?.name === 'string' ? args.name : undefined;
    const description = typeof args?.description === 'string' ? args.description : undefined;
    if (name === undefined && description === undefined) return this.text('workspace_update: provide `name` and/or `description`.');
    try {
      const data = await this.wfApi('POST', '/settings/request', { name, description });
      if (data?.status === 'held') {
        return { content: [{ type: 'text', text: `Workspace settings change proposed — held for an admin's approval (approvalId ${data.approvalId}).` }], structuredContent: data };
      }
      return { content: [{ type: 'text', text: 'Workspace settings change submitted.' }], structuredContent: data };
    } catch (err) { return this.errFrom(err, 'workspace_update failed'); }
  }

  async workflowList(args) {
    try {
      const data = await this.wfApi('GET', `/workflows${args && args.includeArchived ? '?includeArchived=true' : ''}`);
      const rows = data?.workflows || [];
      if (!rows.length) return this.text('No workflows in this workspace yet. Use workflow_propose to design one.');
      // Recent runs, grouped by workflow (one batched call, newest-first). Surfacing run
      // ids + gated state here is load-bearing: workflow_run_inspect/_resume take a runId
      // the agent has no other way to discover for a run it did not start itself (a parked
      // gated run would otherwise be unrecoverable). Best-effort — never breaks the list.
      const runsByWf = new Map();
      try {
        const rd = await this.wfApi('GET', '/workflow-runs?limit=100');
        for (const run of (rd?.runs || [])) {
          if (!runsByWf.has(run.workflowId)) runsByWf.set(run.workflowId, []);
          runsByWf.get(run.workflowId).push(run);
        }
      } catch { /* runs are best-effort enrichment */ }
      const runSuffix = (w) => {
        const runs = runsByWf.get(w.id) || [];
        if (!runs.length) return '';
        const gated = runs.find((r) => r.status === 'gated');
        if (gated) return ` · ⏸ GATED run ${gated.id} — release with workflow_run_resume({runId})`;
        return ` · latest run ${runs[0].id} [${runs[0].status}]`;
      };
      const lines = rows.map((w) => `${w.id} v${w.currentVersion} "${w.name}" [trigger: ${w.triggerKind}] by ${w.authorKind}:${w.authorId}${runSuffix(w)}`);
      // Phase 6.5 — structuredContent for typed widgets / clients.
      // Phase 14b — `widgetHint` + card.list projection (name as title, version+trigger as subtitle).
      return {
        content: [{ type: 'text', text: `Workflows (${rows.length}):\n${lines.join('\n')}` }],
        structuredContent: {
          count: rows.length,
          workflows: rows.map((w) => ({ ...w, recentRuns: (runsByWf.get(w.id) || []).map((r) => ({ runId: r.id, status: r.status, startedAt: r.startedAt })) })),
          widgetHint: { kind: 'card.list' },
          title: `Workflows (${rows.length})`,
          items: rows.map((w) => ({
            title: w.name,
            subtitle: `${w.id} · v${w.currentVersion} · trigger:${w.triggerKind}`,
            rightText: `${w.authorKind}:${w.authorId}`,
          })),
        },
      };
    } catch (e) { return this.errFrom(e, `workflow_list failed`); }
  }

  async workflowGet(args) {
    const id = String(args?.workflowId || '');
    if (!id) return this.text('workflow_get requires `workflowId`.');
    try {
      const data = await this.wfApi('GET', `/workflows/${id}`);
      // Include this workflow's recent runs so the agent can locate + resume a parked
      // (status=gated) run — the runId is otherwise undiscoverable. Best-effort.
      let recentRuns = [];
      try {
        const rd = await this.wfApi('GET', `/workflow-runs?workflowId=${encodeURIComponent(id)}&limit=10`);
        recentRuns = (rd?.runs || []).map((r) => ({ runId: r.id, status: r.status, currentStepId: r.currentStepId, startedAt: r.startedAt }));
      } catch { /* best-effort */ }
      const payload = { workflow: data.workflow, spec: data.spec, recentRuns };
      // Phase 6.5 — structuredContent mirrors the text payload.
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
    } catch (e) { return this.errFrom(e, `workflow_get failed`); }
  }

  async workflowPropose(args) {
    // Posts the spec to /workflows/proposals (creates workflow + version). The
    // backend returns `gated` = does THIS author need human approval. A propose-only
    // specialist (gateClass:'approval') → we emit a card.workflow_diff Block Kit
    // widget so a human can Approve (→ manual run) / Reject (→ archive). An author
    // holding workflows.write (the oracle, gateClass:'free') → the change is already
    // live and we post a plain informational notice — it is NOT asked to approve its
    // own work (the spurious-approval friction). Click events route via the widget's
    // `actions` map; per D64 the agent never observes them.
    let spec = args?.specJson;
    if (!spec && args?.specYaml) {
      try {
        // Real YAML (anchors, block scalars, etc.) — and since JSON is a subset
        // of YAML, a JSON-shaped string still parses. Closes the prior
        // JSON.parse-only limitation (gap L).
        spec = parseYaml(args.specYaml);
      } catch (e) { return this.err('validation_failed', `workflow_propose: specYaml is not valid YAML/JSON — ${(e && e.message) || e}`); }
    }
    if (!spec) return this.text('workflow_propose requires `specJson` (or a YAML/JSON `specYaml`).');
    let data;
    try {
      // Agent-callable proposal route (member floor, accepts agent JWT). The HTTP-direct
      // /workflows route is admin-only "per the human contract" — agents must come through
      // /workflows/proposals which routes to controller.proposeWorkflow. The human-approval
      // safety is supplied below by the card.workflow_diff widget post.
      data = await this.wfApi('POST', '/workflows/proposals', { spec });
    } catch (e) { return this.errFrom(e, `workflow_propose failed`); }
    const workflowId = data?.workflow?.id || spec.id;
    const version = data?.workflow?.currentVersion || data?.version?.version || 1;
    // proposeWorkflow upserts: `mode` is 'update' when this revised an existing workflow (new version),
    // 'create' when it's brand new.
    const change = data?.mode === 'update' ? 'update' : 'create';
    // normalizeChannelTarget maps a bare `grp.<id>` → `channel.grp.<id>` (deliverToInbox
    // does NOT normalize — it routes a non-channel form to the DM path and the post is
    // dropped). Same contract `say`/connector_suggest use.
    const channelId = this.normalizeChannelTarget(String(args?.channelId || 'channel.global'));
    const thread = args?.thread ? String(args.thread) : undefined;
    // `gated` (from the backend's can('workflows.write') check) decides whether a human
    // approval gate applies. Default to gated when absent (older backend / safety).
    const gated = data?.gated !== false;
    if (!gated) {
      // Authorized author (workflows.write): the change is LIVE. Post an informational
      // notice (no Approve/Reject) so there's visibility without stalling the flow —
      // the author isn't asked to approve its own work.
      const verb = change === 'update' ? 'Updated' : 'Created';
      const notice = `${verb} workflow “${spec.name || workflowId}” (${workflowId} v${version}) — live, no approval needed. ${spec.description || ''}`.trim();
      await this.deliverToInbox(channelId, notice, { thread });
      // The return text is the freshest context steering the agent's NEXT turn. Oracles
      // repeatedly (and wrongly) narrate a phantom "Approve/Reject card" here out of a
      // strong propose→approval prior — there is no card on this path and none is coming.
      // Make the result a blunt directive so the model can't relay a non-existent approval.
      const triggerKind = spec?.trigger?.kind || 'manual';
      const liveHow = triggerKind === 'schedule'
        ? 'it runs on its own schedule from now on'
        : triggerKind === 'manual'
          ? 'run it now with workflow_run'
          : `it fires on its ${triggerKind} trigger`;
      return this.text(
        `${verb} workflow → ${workflowId} v${version}. It is ALREADY LIVE — ${liveHow}. ` +
        `There is NO approval card and none is needed (you hold workflows.write). ` +
        `Do NOT tell the user to approve, click a card, or wait for activation — just confirm it is live.`,
      );
    }
    // Propose-only author (gateClass:'approval'): gate the first run behind a human
    // Approve/Reject card.workflow_diff.
    const verb = change === 'update' ? 'Updated' : 'Proposed';
    let widget;
    try {
      widget = buildWorkflowDiffWidget(spec, version, PRINCIPAL.workspaceId, { change, workflowId });
    } catch (err) {
      // The workflow was written; we just couldn't mint the widget. Surface
      // the success but flag the missing widget so the operator sees both.
      return this.text(`${verb} workflow → ${workflowId} v${version}. (widget mint failed: ${err.message})`);
    }
    const fallbackText = `${verb} workflow “${spec.name || workflowId}” (${workflowId} v${version}). ${spec.description || ''}`.trim();
    await this.deliverToInbox(channelId, fallbackText, { thread, widget });
    return this.text(`${verb} workflow → ${workflowId} v${version}. Posted card.workflow_diff to ${channelId}${thread ? ` (thread ${thread})` : ''}.`);
  }

  // workflow_update — explicit "revise an existing workflow" verb. Thin wrapper over workflowPropose:
  // it pins `spec.id = workflowId` so the (upserting) proposal route writes a NEW VERSION instead of
  // erroring on a create dup-key, and reuses the same human-approval card.workflow_diff path.
  async workflowUpdate(args) {
    const workflowId = String(args?.workflowId || '');
    if (!workflowId) return this.text('workflow_update requires `workflowId` (the existing workflow to revise — see workflow_list).');
    let spec = args?.specJson;
    if (!spec && args?.specYaml) {
      try { spec = parseYaml(args.specYaml); } // real YAML (JSON is a subset) — gap L
      catch (e) { return this.err('validation_failed', `workflow_update: specYaml is not valid YAML/JSON — ${(e && e.message) || e}`); }
    }
    if (!spec || typeof spec !== 'object') return this.text('workflow_update requires the revised `specJson` (or a YAML/JSON `specYaml`).');
    // Pin the id so proposeWorkflow takes the update branch; route through workflowPropose so the
    // approval widget + delivery are identical to a create proposal.
    return this.workflowPropose({ ...args, specJson: { ...spec, id: workflowId }, specYaml: undefined });
  }

  async workflowRun(args) {
    const workflowId = String(args?.workflowId || '');
    if (!workflowId) return this.text('workflow_run requires `workflowId`.');
    const inputs = (args && typeof args.inputs === 'object') ? args.inputs : {};
    let data;
    try {
      data = await this.wfApi('POST', '/workflow-runs', {
        workflowId,
        inputs,
        triggerSource: `agent:${this.agentId}`,
        // NDB-2 (goal spine) — worker-injected (asTools always overwrites; never model-set).
        ...(typeof args.goalId === 'string' && args.goalId ? { goalId: String(args.goalId) } : {}),
      });
    } catch (e) { return this.errFrom(e, `workflow_run failed`); }
    const runId = String(data?.runId || '');
    const status = String(data?.status || 'pending');
    // Optional widget — only when the agent targeted a channel. Stay quiet by
    // default so agentic loops that just want a runId aren't spamming a card
    // into chat. Resolve the workflow name best-effort; failure here is
    // non-fatal (the card falls back to the workflowId).
    if (args?.channelId) {
      let workflowName = workflowId;
      try {
        const wfData = await this.wfApi('GET', `/workflows/${workflowId}`);
        if (typeof wfData?.workflow?.name === 'string' && wfData.workflow.name) {
          workflowName = wfData.workflow.name;
        }
      } catch { /* fallthrough — keep workflowId as the name */ }
      try {
        const widget = buildWorkflowRunWidget({
          workflowId, workflowName, runId, status,
          startedAt: new Date().toISOString(),
          workspaceId: PRINCIPAL.workspaceId,
        });
        // Normalize so a bare grp.<id> reaches the channel relay (deliverToInbox
        // does not normalize — an un-prefixed grp.<id> falls to the DM path + drops).
        const channelId = this.normalizeChannelTarget(String(args.channelId));
        const thread = args?.thread ? String(args.thread) : undefined;
        const fallbackText = `Started ${workflowName} → run ${runId} (status=${status}).`;
        await this.deliverToInbox(channelId, fallbackText, { thread, widget });
      } catch (err) {
        // Widget mint failure must not eat the tool result — the run started
        // successfully and the agent needs the runId to track it.
        return this.text(`Run started → ${runId} (status=${status}). Use workflow_run_inspect(${JSON.stringify(runId)}) to track. (widget mint failed: ${err.message})`);
      }
    }
    return this.text(`Run started → ${runId} (status=${status}). Use workflow_run_inspect(${JSON.stringify(runId)}) to track.`);
  }

  async workflowResumeRun(args) {
    const runId = String(args?.runId || '');
    if (!runId) return this.text('workflow_run_resume requires `runId`.');
    try {
      const data = await this.wfApi('POST', `/workflow-runs/${runId}/resume`, {});
      return this.text(`Resumed run ${runId} — re-entered execution from last completed step.`);
    } catch (e) {
      const msg = String(e?.message || e);
      if (/not gated|409/i.test(msg)) {
        return this.text(`Run ${runId} is not gated; no resume needed.`);
      }
      return this.errFrom(e, `workflow_run_resume failed`);
    }
  }

  // Soft-delete a workflow. Backend authorizes by capability (workflowRoutes.ts):
  // an agent needs workflows.write (the oracle). wfApi tags the platform code on
  // failure — [capability_missing] for a specialist, [http_404] when it's already
  // archived/unknown — so the model reads the reason instead of retrying.
  async workflowArchive(args) {
    const id = String(args?.workflowId || '');
    if (!id) return this.text('workflow_archive requires `workflowId` (from workflow_list).');
    try {
      await this.wfApi('POST', `/workflows/${id}/archive`, {});
      return this.text(`Archived workflow ${id}. It's hidden from workflow_list now (pass includeArchived:true to see it) and can no longer be run.`);
    } catch (e) { return this.errFrom(e, `workflow_archive failed`); }
  }

  async workflowInspectRun(args) {
    const runId = String(args?.runId || '');
    if (!runId) return this.text('workflow_run_inspect requires `runId`.');
    try {
      const runData = await this.wfApi('GET', `/workflow-runs/${runId}`);
      const stepsData = await this.wfApi('GET', `/workflow-runs/${runId}/steps`);
      const run = runData?.run || {};
      const steps = stepsData?.steps || [];
      const stepLines = steps.map((s) =>
        `  ${s.stepId} [${s.kind}] ${s.status}${s.completedAt ? ' (done)' : ''}${s.error ? ` ERROR: ${s.error.message}` : ''}`);
      const text = `Run ${runId} → ${run.status}` +
        (run.completedAt ? ` (cost: ${run.costUsdCents}¢)` : '') +
        (run.error ? `\nerror: ${JSON.stringify(run.error)}` : '') +
        (run.outputs ? `\noutputs: ${JSON.stringify(run.outputs)}` : '') +
        (stepLines.length ? `\nsteps:\n${stepLines.join('\n')}` : '');
      // Phase 6.5 — structuredContent for typed widgets.
      // Phase 14b — `widgetHint` + card.summary projection. body is the step-list text the LLM
      // also reads; footer carries status + cost. Renderer strips run/steps when wrapping.
      const footer = `${run.status}${run.completedAt ? ` · ${run.costUsdCents || 0}¢` : ''} · ${steps.length} step${steps.length === 1 ? '' : 's'}`;
      return {
        content: [{ type: 'text', text }],
        structuredContent: {
          run,
          steps,
          widgetHint: { kind: 'card.summary', ref: runId },
          title: `Run ${runId}`,
          body: stepLines.length ? stepLines.join('\n') : '(no steps yet)',
          footer,
        },
      };
    } catch (e) { return this.errFrom(e, `workflow_run_inspect failed`); }
  }

  // Phase 10 (AGENT-TOOL-PLANE.md §3.8) — start_pipeline removed: it was sugar over
  // workflow_run({workflowId: 'wf_feature_pipeline'}). Callers should use workflow_run directly.
  // Removing the second name for the same operation shortens the persona's mental model.

  // ── KNOWLEDGE: continuous-learning surface (memory_* + knowledge_*) ──────────────────────
  // WS6 Phase 2E: every kb_* call hits workspaces-api over HTTP under the
  // agent JWT. Workspace isolation is FORCEd RLS server-side; the agent JWT
  // pins the workspace. No filesystem, no NATS KV — the API is the only store.

  async kbApi(method, path, body?) {
    const res = await fetch(`${WORKSPACES_API_URL}/v1/workspaces/${PRINCIPAL.workspaceId}/knowledge${path}`, {
      method,
      headers: { authorization: `Bearer ${getAgentToken()}`, 'content-type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    // Same `[<code>] ...` tagging contract as wfApi — see IDENTITY-UNIFICATION.md §1.6.
    let json = null;
    try { json = await res.json(); } catch { /* not json */ }
    if (!res.ok) {
      const detail = json?.detail || json?.title || `HTTP ${res.status}`;
      const code = (typeof json?.code === 'string' && json.code) || `http_${res.status}`;
      const err = new Error(`[${code}] ${detail}`);
      (err as Error & { code?: string }).code = code;
      throw err;
    }
    return json?.data;
  }

  // ── B1 Records plane (RECORDS-PLANE-SPEC §8) — HTTP clients of workspaces-api /records ──
  // Same agent-JWT + `[<code>] detail` error contract as kbApi. Writes are gated server-side
  // (data-risk → executed + audited); the agent never sees the gate machinery, just the result.
  async recordsApi(method, path, body?) {
    const res = await fetch(`${WORKSPACES_API_URL}/v1/workspaces/${PRINCIPAL.workspaceId}/records${path}`, {
      method,
      headers: { authorization: `Bearer ${getAgentToken()}`, 'content-type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await res.json(); } catch { /* not json */ }
    if (!res.ok) {
      const detail = json?.detail || json?.title || `HTTP ${res.status}`;
      const code = (typeof json?.code === 'string' && json.code) || `http_${res.status}`;
      const err = new Error(`[${code}] ${detail}`);
      (err as Error & { code?: string }).code = code;
      throw err;
    }
    return json?.data;
  }

  // ── Invoicing engine (INVOICING-ENGINE-SPEC §9) — HTTP client of workspaces-api /invoices. Same
  // agent-JWT + `[<code>] detail` contract; the send/outbound gate + money safety live server-side.
  async invoicingApi(method, path, body?) {
    const res = await fetch(`${WORKSPACES_API_URL}/v1/workspaces/${PRINCIPAL.workspaceId}/invoices${path}`, {
      method,
      headers: { authorization: `Bearer ${getAgentToken()}`, 'content-type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await res.json(); } catch { /* not json */ }
    if (!res.ok) {
      const detail = json?.detail || json?.title || `HTTP ${res.status}`;
      const code = (typeof json?.code === 'string' && json.code) || `http_${res.status}`;
      const err = new Error(`[${code}] ${detail}`);
      (err as Error & { code?: string }).code = code;
      throw err;
    }
    return json?.data;
  }

  fmtInvoice(inv) {
    if (!inv) return 'invoice';
    const m = (v) => `${(Number(v) / 100).toFixed(2)} ${inv.currency}`;
    // Surface the VAT breakdown when tax was applied. The engine auto-adds the seller-standard rate when a
    // line omits tax_rate_percent, so a bare "total" HIDES it — which reads as a surprise and triggers a
    // needless investigate-and-re-issue (burning a gapless INV- number). "subtotal + tax = total" makes how
    // the total was reached explicit to the agent AND the human in the channel, so it's reported, not "fixed".
    const tax = Number(inv.taxTotalMinor || 0);
    const body = tax > 0
      ? `subtotal ${m(inv.subtotalMinor)} + tax ${m(tax)} = total ${m(inv.totalMinor)}`
      : `total ${m(inv.totalMinor)}`;
    return `Invoice ${inv.number ?? '(draft)'} · ${inv.customerName} · ${body} · balance ${m(inv.balanceDueMinor)} · ${inv.status}`;
  }

  async invoiceCreate(args) {
    try {
      const lines = (Array.isArray(args.lines) ? args.lines : []).map((l) => ({
        description: String(l.description ?? ''),
        quantity: Number(l.quantity),
        unitPriceMinor: Number(l.unit_price_minor),
        taxRatePercent: l.tax_rate_percent != null ? Number(l.tax_rate_percent) : undefined,
      }));
      const draft = await this.invoicingApi('POST', '', {
        currency: String(args.currency),
        customerName: String(args.customer_name),
        lines,
        discountMinor: args.discount_minor != null ? Number(args.discount_minor) : undefined,
        terms: args.terms != null ? String(args.terms) : undefined,
        notes: args.notes != null ? String(args.notes) : undefined,
        dueInDays: args.due_in_days != null ? Number(args.due_in_days) : undefined,
        allowDuplicate: args.allow_duplicate === true ? true : undefined,
      });
      let invoice = draft?.invoice;
      // The engine deduped → it returned an EXISTING invoice (possibly already finalized). Only finalize
      // a fresh DRAFT, else finalize would 409 on an already-finalized one.
      if (args.finalize && invoice?.id && invoice.status === 'draft') {
        invoice = (await this.invoicingApi('POST', `/${encodeURIComponent(invoice.id)}/finalize`, {}))?.invoice;
      }
      const note = draft?.deduped ? 'Already on file (deduped — not re-created). ' : '';
      return { content: [{ type: 'text', text: note + this.fmtInvoice(invoice) }], structuredContent: invoice };
    } catch (e) { return this.errFrom(e, 'invoice_create failed'); }
  }

  async invoiceImport(args) {
    try {
      const lines = (Array.isArray(args.lines) ? args.lines : []).map((l) => ({
        description: String(l.description ?? ''),
        quantity: Number(l.quantity),
        unitPriceMinor: Number(l.unit_price_minor),
        taxRatePercent: l.tax_rate_percent != null ? Number(l.tax_rate_percent) : undefined,
      }));
      const data = await this.invoicingApi('POST', '/import', {
        number: String(args.number),
        currency: String(args.currency),
        customerName: String(args.customer_name),
        lines,
        discountMinor: args.discount_minor != null ? Number(args.discount_minor) : undefined,
        terms: args.terms != null ? String(args.terms) : undefined,
        notes: args.notes != null ? String(args.notes) : undefined,
        issueDate: args.issue_date != null ? String(args.issue_date) : undefined,
        dueDate: args.due_date != null ? String(args.due_date) : undefined,
        dueInDays: args.due_in_days != null ? Number(args.due_in_days) : undefined,
        paidAmountMinor: args.paid_amount_minor != null ? Number(args.paid_amount_minor) : undefined,
        paidAt: args.paid_at != null ? String(args.paid_at) : undefined,
        source: args.source != null ? String(args.source) : 'import',
      });
      return { content: [{ type: 'text', text: `Imported. ${this.fmtInvoice(data?.invoice)}` }], structuredContent: data?.invoice };
    } catch (e) { return this.errFrom(e, 'invoice_import failed'); }
  }

  async invoiceSend(args) {
    try {
      const data = await this.invoicingApi('POST', `/${encodeURIComponent(String(args.invoice_id))}/send`, { to: String(args.to) });
      return { content: [{ type: 'text', text: `Sent to ${args.to}. ${this.fmtInvoice(data?.invoice)}` }], structuredContent: data?.invoice };
    } catch (e) { return this.errFrom(e, 'invoice_send failed'); }
  }

  async invoiceRecordPayment(args) {
    try {
      const data = await this.invoicingApi('POST', `/${encodeURIComponent(String(args.invoice_id))}/payments`, {
        amountMinor: Number(args.amount_minor),
        method: args.method != null ? String(args.method) : undefined,
        reference: args.reference != null ? String(args.reference) : undefined,
      });
      return { content: [{ type: 'text', text: this.fmtInvoice(data?.invoice) }], structuredContent: data?.invoice };
    } catch (e) { return this.errFrom(e, 'invoice_record_payment failed'); }
  }

  async invoiceGet(args) {
    try {
      const data = await this.invoicingApi('GET', `/${encodeURIComponent(String(args.invoice_id))}`);
      return { content: [{ type: 'text', text: this.fmtInvoice(data?.invoice) }], structuredContent: data?.invoice };
    } catch (e) { return this.errFrom(e, 'invoice_get failed'); }
  }

  async invoiceVoid(args) {
    try {
      const data = await this.invoicingApi('POST', `/${encodeURIComponent(String(args.invoice_id))}/void`, {
        reason: args.reason != null ? String(args.reason) : undefined,
      });
      return { content: [{ type: 'text', text: `Voided. ${this.fmtInvoice(data?.invoice)}` }], structuredContent: data?.invoice };
    } catch (e) { return this.errFrom(e, 'invoice_void failed'); }
  }

  async invoiceCreditNote(args) {
    try {
      const data = await this.invoicingApi('POST', `/${encodeURIComponent(String(args.invoice_id))}/credit-notes`, {
        amountMinor: Number(args.amount_minor),
        reason: args.reason != null ? String(args.reason) : undefined,
      });
      const cn = data?.creditNote;
      const m = (v) => `${(Number(v) / 100).toFixed(2)} ${cn?.currency ?? ''}`.trim();
      const head = cn ? `Credit note ${cn.number ?? '(draft)'} for ${m(cn.amountMinor)}. ` : '';
      return { content: [{ type: 'text', text: head + this.fmtInvoice(data?.invoice) }], structuredContent: data };
    } catch (e) { return this.errFrom(e, 'invoice_credit_note failed'); }
  }

  async contextApi(method, path, body?) {
    const res = await fetch(`${WORKSPACES_API_URL}/v1/workspaces/${PRINCIPAL.workspaceId}/context${path}`, {
      method,
      headers: { authorization: `Bearer ${getAgentToken()}`, 'content-type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await res.json(); } catch { /* not json */ }
    if (!res.ok) {
      const detail = json?.detail || json?.title || `HTTP ${res.status}`;
      const code = (typeof json?.code === 'string' && json.code) || `http_${res.status}`;
      const err = new Error(`[${code}] ${detail}`);
      (err as Error & { code?: string }).code = code;
      throw err;
    }
    return json?.data;
  }

  // F3 Context Model — read awareness through project(). NEVER the raw graph (no such path exists).
  async contextProject(args) {
    const qs = new URLSearchParams();
    if (args.topic) qs.set('topic', String(args.topic));
    if (Array.isArray(args.contexts) && args.contexts.length) qs.set('contexts', args.contexts.map(String).join(','));
    if (args.depth) qs.set('depth', String(args.depth));
    if (args.sensitivity) qs.set('sensitivity', String(args.sensitivity));
    if (args.temporal) qs.set('temporal', String(args.temporal));
    const q = qs.toString();
    try {
      const data = await this.contextApi('GET', `/project${q ? `?${q}` : ''}`);
      const c = data?.counts ?? { entities: 0, edges: 0, knowledge: 0 };
      const dropped = data?.clamp?.contextsDropped?.length ? ` · ${data.clamp.contextsDropped.length} context(s) out of reach` : '';
      const hops = data?.clamp?.hopsClamped ? ` · clamped ${data.clamp.hopsClamped} hop(s) at the context boundary` : '';
      const text = `Awareness across ${data?.contexts?.length ?? 0} context(s): ${c.entities} entit${c.entities === 1 ? 'y' : 'ies'}, ${c.edges} relationship(s), ${c.knowledge} knowledge item(s)${dropped}${hops}.`;
      return { content: [{ type: 'text', text: text.slice(0, 8000) }], structuredContent: data };
    } catch (e) { return this.errFrom(e, `context_project failed`); }
  }

  // Currency fields of an object_type, cached per type. record_query/get return currency as a bare
  // integer in MINOR units (cents) with no unit hint, so the agent rendered $88,000 as "$8.8M"
  // (TL-record-query-currency-no-unit). We annotate those fields in the human-readable text the
  // agent reasons over; structuredContent keeps the raw minor-units value for any programmatic use.
  async currencyFieldsFor(ot) {
    if (this._currencyFieldCache.has(ot)) return this._currencyFieldCache.get(ot);
    const set = new Set<string>();
    try {
      const t = await this.recordsApi('GET', `/types/${encodeURIComponent(ot)}`);
      for (const f of (t?.fields ?? [])) if (f?.type === 'currency') set.add(f.key);
    } catch { /* best-effort — no annotation if the type read fails */ }
    this._currencyFieldCache.set(ot, set);
    return set;
  }

  // Render a values object with currency fields as major-unit decimals + the raw minor value, so the
  // agent reads the right magnitude. e.g. amount:8800000 → "88,000.00 (minor:8800000)".
  fmtRecordValues(values, currencyFields) {
    if (!values || typeof values !== 'object' || !currencyFields || currencyFields.size === 0) return values;
    const out = {};
    for (const [k, v] of Object.entries(values)) {
      out[k] = (currencyFields.has(k) && typeof v === 'number')
        ? `${(v / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (minor:${v})`
        : v;
    }
    return out;
  }

  async recordQuery(args) {
    const ot = String(args.object_type || '').trim();
    if (!ot) return this.text('record_query requires `object_type`.');
    const qs = new URLSearchParams();
    for (const f of (Array.isArray(args.filter) ? args.filter : [])) qs.append('filter', String(f));
    if (args.sort) qs.set('sort', String(args.sort));
    if (args.dir) qs.set('dir', String(args.dir));
    if (args.limit != null) qs.set('limit', String(args.limit));
    if (args.cursor) qs.set('cursor', String(args.cursor));
    const q = qs.toString();
    try {
      const data = await this.recordsApi('GET', `/${encodeURIComponent(ot)}${q ? `?${q}` : ''}`);
      const items = data?.items ?? [];
      const currencyFields = await this.currencyFieldsFor(ot);
      const lines = items.map((it) => {
        const vals = it.values && Object.keys(it.values).length ? this.fmtRecordValues(it.values, currencyFields) : it.values;
        return `• ${it.id}${vals && Object.keys(vals).length ? ' — ' + JSON.stringify(vals) : ''}`;
      }).join('\n');
      const moneyNote = currencyFields.size ? ` (currency fields ${[...currencyFields].join('/')} shown as major units + raw minor)` : '';
      const text = `${items.length} ${ot} record(s)${data?.nextCursor ? ' (more — pass cursor for the next page)' : ''}${moneyNote}\n${lines}`.slice(0, 8000);
      return { content: [{ type: 'text', text }], structuredContent: data };
    } catch (e) { return this.errFrom(e, `record_query failed`); }
  }

  async recordGet(args) {
    const ot = String(args.object_type || '').trim();
    const id = String(args.record_id || '').trim();
    if (!ot || !id) return this.text('record_get requires `object_type` and `record_id`.');
    try {
      const data = await this.recordsApi('GET', `/${encodeURIComponent(ot)}/${encodeURIComponent(id)}`);
      const currencyFields = await this.currencyFieldsFor(ot);
      const fields = this.fmtRecordValues(data?.fields, currencyFields);
      const text = `${ot} ${id}\n${JSON.stringify({ fields, computed: data?.computed, status: data?.status }, null, 2)}`.slice(0, 8000);
      return { content: [{ type: 'text', text }], structuredContent: data };
    } catch (e) { return this.errFrom(e, `record_get failed`); }
  }

  async recordDescribeType(args) {
    const ot = String(args.object_type || '').trim();
    if (!ot) return this.text('record_describe_type requires `object_type`.');
    try {
      const data = await this.recordsApi('GET', `/types/${encodeURIComponent(ot)}`);
      const fields = (data?.fields ?? []).map((f) =>
        `• ${f.key}: ${f.type}${f.required ? ' (required)' : ''}${Array.isArray(f.options) ? ' [' + f.options.join('|') + ']' : ''}`).join('\n');
      const text = `Type "${ot}" (${data?.label ?? ot}) — fields:\n${fields || '(none)'}`.slice(0, 8000);
      return { content: [{ type: 'text', text }], structuredContent: data };
    } catch (e) { return this.errFrom(e, `record_describe_type failed`); }
  }

  async recordCreate(args) {
    const ot = String(args.object_type || '').trim();
    if (!ot) return this.text('record_create requires `object_type`.');
    if (!args.fields || typeof args.fields !== 'object') return this.text('record_create requires a `fields` object.');
    try {
      const rec = await this.recordsApi('POST', `/${encodeURIComponent(ot)}`, { fields: args.fields, status: args.status });
      return { content: [{ type: 'text', text: `Created ${ot} record ${rec?.id}.` }], structuredContent: { record: rec } };
    } catch (e) { return this.errFrom(e, `record_create failed`); }
  }

  // §5 agent parity — batch create over the SAME best-effort bulk endpoint the CSV import uses
  // (one gate decision + one audit for the whole batch; per-row failures come back with index + reason).
  async recordBulkCreate(args) {
    const ot = String(args.object_type || '').trim();
    if (!ot) return this.text('record_bulk_create requires `object_type`.');
    if (!Array.isArray(args.rows) || args.rows.length === 0) return this.text('record_bulk_create requires a non-empty `rows` array.');
    try {
      const out = await this.recordsApi('POST', `/${encodeURIComponent(ot)}/bulk`, { rows: args.rows });
      const failed = Array.isArray(out?.failed) ? out.failed : [];
      const failText = failed.length
        ? ` ${failed.length} failed — ` + failed.slice(0, 5).map((f) => `#${f.index}: ${f.error}`).join(' · ') + (failed.length > 5 ? ' …' : '')
        : '';
      return {
        content: [{ type: 'text', text: `Imported ${out?.created ?? 0}/${out?.total ?? args.rows.length} ${ot} record(s).${failText}` }],
        structuredContent: out,
      };
    } catch (e) { return this.errFrom(e, `record_bulk_create failed`); }
  }

  // ── Agenda (time plane, AGENDA-SURFACE.md §3) — HTTP clients of the agenda routes ──
  // Same agent-JWT + `[<code>] detail` error contract as recordsApi. Reads free; writes gated
  // server-side by the outbound AgendaGate (the agent sees the result, not the gate machinery).
  async agendaApi(method, path, body?) {
    const res = await fetch(`${WORKSPACES_API_URL}/v1/workspaces/${PRINCIPAL.workspaceId}/agenda${path}`, {
      method,
      headers: { authorization: `Bearer ${getAgentToken()}`, 'content-type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await res.json(); } catch { /* not json */ }
    if (!res.ok) {
      const detail = json?.detail || json?.title || `HTTP ${res.status}`;
      const code = (typeof json?.code === 'string' && json.code) || `http_${res.status}`;
      const err = new Error(`[${code}] ${detail}`);
      (err as Error & { code?: string }).code = code;
      throw err;
    }
    return json?.data ?? json;
  }

  async agendaQuery(args) {
    if (!args.from || !args.to) return this.text('agenda_query requires ISO `from` and `to`.');
    const qs = new URLSearchParams({ from: String(args.from), to: String(args.to) });
    if (Array.isArray(args.kinds) && args.kinds.length) qs.set('kinds', args.kinds.join(','));
    if (args.limit != null) qs.set('limit', String(args.limit));
    if (args.cursor) qs.set('cursor', String(args.cursor));
    try {
      const data = await this.agendaApi('GET', `?${qs.toString()}`);
      const items = data?.items ?? [];
      const lines = items.map((it) => `• ${it.startsAt} · ${it.kind} — ${it.title}${it.masked ? ' 🔒' : ''}`).join('\n');
      const text = `${items.length} agenda item(s)${data?.nextCursor ? ' (more — pass cursor)' : ''}\n${lines}`.slice(0, 8000);
      return { content: [{ type: 'text', text }], structuredContent: data };
    } catch (e) { return this.errFrom(e, `agenda_query failed`); }
  }

  async agendaCreateEvent(args) {
    if (!args.title) return this.text('agenda_create_event requires `title`.');
    try {
      const r = await this.agendaApi('POST', '/events', {
        title: args.title, startsAt: args.startsAt, endsAt: args.endsAt,
        allDay: args.allDay, startsOn: args.startsOn, calendar: args.calendar, attendees: args.attendees,
      });
      const text = r?.status === 'pending_approval'
        ? 'Calendar event needs human approval before any invite goes out (held outbound — external attendees never auto-fire).'
        : `Created ${args.calendar ? 'calendar' : 'agenda'} event ${r?.id}.`;
      return { content: [{ type: 'text', text }], structuredContent: r };
    } catch (e) { return this.errFrom(e, `agenda_create_event failed`); }
  }

  async agendaReschedule(args) {
    if (!args.eventId || !args.startsAt) return this.text('agenda_reschedule requires `eventId` and `startsAt`.');
    try {
      const r = await this.agendaApi('PATCH', `/events/${encodeURIComponent(String(args.eventId))}`, { startsAt: args.startsAt, endsAt: args.endsAt, calendar: args.calendar });
      const text = r?.status === 'pending_approval' ? 'Reschedule held for human approval (outbound).' : `Rescheduled agenda event ${args.eventId}.`;
      return { content: [{ type: 'text', text }], structuredContent: r };
    } catch (e) { return this.errFrom(e, `agenda_reschedule failed`); }
  }

  async agendaCancel(args) {
    if (!args.eventId) return this.text('agenda_cancel requires `eventId`.');
    try {
      const q = args.calendar ? `?calendar=${encodeURIComponent(String(args.calendar))}` : '';
      const r = await this.agendaApi('DELETE', `/events/${encodeURIComponent(String(args.eventId))}${q}`);
      const text = r?.status === 'pending_approval' ? 'Cancellation held for human approval (outbound).' : `Cancelled agenda event ${args.eventId}.`;
      return { content: [{ type: 'text', text }], structuredContent: r };
    } catch (e) { return this.errFrom(e, `agenda_cancel failed`); }
  }

  async agendaFindFree(args) {
    if (!args.from || !args.to || !args.durationMins) return this.text('agenda_find_free requires `from`, `to`, and `durationMins`.');
    const qs = new URLSearchParams({ from: String(args.from), to: String(args.to), durationMins: String(args.durationMins) });
    if (args.withinStartMin != null) qs.set('withinStartMin', String(args.withinStartMin));
    if (args.withinEndMin != null) qs.set('withinEndMin', String(args.withinEndMin));
    try {
      const data = await this.agendaApi('GET', `/free?${qs.toString()}`);
      const slots = data?.slots ?? [];
      const lines = slots.map((s) => `• ${s.startsAt} → ${s.endsAt}`).join('\n');
      const text = `${slots.length} free slot(s) ≥ ${args.durationMins}m\n${lines}`.slice(0, 8000);
      return { content: [{ type: 'text', text }], structuredContent: data };
    } catch (e) { return this.errFrom(e, `agenda_find_free failed`); }
  }

  async recordUpdate(args) {
    const ot = String(args.object_type || '').trim();
    const id = String(args.record_id || '').trim();
    if (!ot || !id) return this.text('record_update requires `object_type` and `record_id`.');
    if (!args.fields || typeof args.fields !== 'object') return this.text('record_update requires a `fields` object.');
    try {
      const rec = await this.recordsApi('PATCH', `/${encodeURIComponent(ot)}/${encodeURIComponent(id)}`, { fields: args.fields });
      return { content: [{ type: 'text', text: `Updated ${ot} record ${rec?.id}.` }], structuredContent: { record: rec } };
    } catch (e) { return this.errFrom(e, `record_update failed`); }
  }

  async recordLink(args) {
    const ot = String(args.object_type || '').trim();
    const id = String(args.record_id || '').trim();
    const to = String(args.to_record_id || '').trim();
    const kind = String(args.relation_kind || '').trim();
    if (!ot || !id || !to || !kind) return this.text('record_link requires `object_type`, `record_id`, `to_record_id` and `relation_kind`.');
    try {
      if (args.op === 'remove') {
        // A nonexistent link comes back 404 from the API → surfaces via the catch as `[code] detail`.
        await this.recordsApi('DELETE',
          `/${encodeURIComponent(ot)}/${encodeURIComponent(id)}/links/${encodeURIComponent(kind)}/${encodeURIComponent(to)}`);
        return { content: [{ type: 'text', text: `Removed ${kind} link ${id} → ${to}.` }] };
      }
      const data = await this.recordsApi('POST',
        `/${encodeURIComponent(ot)}/${encodeURIComponent(id)}/links`, { relation_kind: kind, to_record_id: to });
      return { content: [{ type: 'text', text: data?.created
        ? `Linked ${id} —${kind}→ ${to}.`
        : `Link ${id} —${kind}→ ${to} already existed (no duplicate created).` }], structuredContent: data };
    } catch (e) { return this.errFrom(e, `record_link failed`); }
  }

  async recordComment(args) {
    const ot = String(args.object_type || '').trim();
    const id = String(args.record_id || '').trim();
    const body = String(args.body || '').trim();
    if (!ot || !id || !body) return this.text('record_comment requires `object_type`, `record_id` and `body`.');
    try {
      await this.recordsApi('POST', `/${encodeURIComponent(ot)}/${encodeURIComponent(id)}/comments`, { body });
      return { content: [{ type: 'text', text: `Comment added to ${ot} record ${id}.` }] };
    } catch (e) { return this.errFrom(e, `record_comment failed`); }
  }

  async kbRecordLearning(args) {
    const content = String(args.content || '').trim();
    if (!content) return this.text('memory_record requires `content`.');
    const tags = Array.isArray(args.tags) ? args.tags.map(String).slice(0, 20) : [];
    const kind = ['fact', 'preference', 'fix', 'insight'].includes(args.kind) ? args.kind : null;
    if (kind && !tags.includes(`kind:${kind}`)) tags.unshift(`kind:${kind}`);
    try {
      // NDB-2 (goal spine) — args.goalId is worker-injected (asTools always overwrites; a model-
      // supplied value never reaches here), so the learning attributes to the turn's goal.
      const data = await this.kbApi('POST', '', {
        type: 'learning', body: content, tags, scope: 'agent', agentId: this.agentId,
        ...(typeof args.goalId === 'string' && args.goalId ? { goalId: String(args.goalId) } : {}),
      });
      return this.text(`Recorded learning → ${data?.item?.id || '?'}`);
    } catch (e) { return this.errFrom(e, `memory_record failed`); }
  }

  async kbAuthorSkill(args) {
    const name = String(args.name || '').trim();
    const description = String(args.description || '').trim();
    const body = String(args.body || '').trim();
    if (!name || !description || !body) return this.text('knowledge_skill_create requires name, description, body.');
    if (description.length < 20) return this.text('Reject: description must say WHAT + WHEN (too vague).');
    if (body.split('\n').length > 500) return this.text('Reject: body >500 lines — move detail into references/.');
    const gotchas = Array.isArray(args.gotchas) && args.gotchas.length
      ? `\n\n## Gotchas\n${args.gotchas.map((g) => `- ${g}`).join('\n')}\n`
      : '';
    const tags = ['name:' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60)];
    if (args.verified === true) tags.push('verified');
    try {
      // D-BUG-1 fix (AGENT-MEMORY §2.7/§12.5C): skills are TEAM canon (D-MEM-7 — the operator-bypass),
      // so they must be scope='workspace' to surface via knowledge_search for every agent. The prior
      // scope='agent' made authored "team skills" private and invisible to peers. agentId is kept as
      // the authorship trace (no schema CHECK forbids it on a workspace row; it's harmless to the scope
      // contract and gives regulated verticals a review/audit surface until authored_by_agent_id lands).
      const data = await this.kbApi('POST', '', {
        type: 'skill',
        title: name,
        body: `${description}\n\n${body}${gotchas}`,
        tags,
        scope: 'workspace',
        agentId: this.agentId,
      });
      return this.text(`Skill "${name}" → ${data?.item?.id || '?'} (verified=${args.verified === true}).`);
    } catch (e) { return this.errFrom(e, `knowledge_skill_create failed`); }
  }

  async kbAddGotcha(args) {
    const skillId = String(args.skill || '').trim();
    const g = String(args.gotcha || '').trim();
    if (!skillId || !g) return this.text('kb_add_gotcha requires `skill` (id from knowledge_search) and `gotcha`.');
    try {
      const cur = await this.kbApi('GET', `/${encodeURIComponent(skillId)}`);
      const item = cur?.item;
      if (!item || item.type !== 'skill') return this.text(`kb_add_gotcha: ${skillId} is not a skill (type=${item?.type || 'missing'}).`);
      // F12-write-hygiene §b — robust, idempotent append (tolerant of heading formatting; the old
      // `replace('## Gotchas\n', …)` silently dropped on EOF/trailing-space/CRLF headings). A
      // no-change merge (gotcha already present, e.g. a PATCH retry after a lost-update race) skips
      // the PATCH entirely so we don't re-write/re-embed for nothing.
      const merged = mergeGotcha(String(item.body ?? ''), g);
      if (!merged.changed) return this.text(`Gotcha already present on ${item.title || skillId}.`);
      await this.kbApi('PATCH', `/${encodeURIComponent(skillId)}`, { body: merged.body });
      return this.text(`Gotcha appended to ${item.title || skillId}.`);
    } catch (e) { return this.errFrom(e, `kb_add_gotcha failed`); }
  }

  async kbSearch(args) {
    const q = String(args.query || '').trim();
    if (!q) return this.text('search requires `query`.');
    const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
    const kinds = Array.isArray(args.kinds) && args.kinds.length ? args.kinds.map(String) : null;
    // The API takes a single `type` filter. When the caller passes multiple
    // kinds, omit the filter and post-filter client-side (rare path).
    const typeQs = kinds && kinds.length === 1 ? `&type=${encodeURIComponent(kinds[0])}` : '';
    // Phase 2 STRICT scope boundary (AGENT-TOOL-PLANE.md §3.10): the wire name is the scope
    // contract. memory_search → scope:'private' (this agent's entries only); knowledge_search →
    // scope:'shared' (team canon, no agent-private).
    // D-BUG-3: scope is now enforced IN SQL — we forward scope + this.agentId (env, agent-unsettable;
    // the .strict() tool schema rejects any agent-supplied scope/agentId) so the right-scoped rows
    // can't be crowded out of the fetch window (the old client-side-only filter over a 3× over-fetch
    // silently returned ZERO once an agent's memory grew). The client filter below stays as a
    // redundant fail-closed 2nd layer. Over-fetch is now only for the rare multi-kind JS-narrow path.
    const scope = args.scope === 'private' || args.scope === 'shared' ? args.scope : null;
    const scopeQs = scope ? `&scope=${scope}&agentId=${encodeURIComponent(this.agentId)}` : '';
    const overFetch = kinds && kinds.length > 1 ? Math.min(limit * 3, 50) : limit;
    try {
      const data = await this.kbApi('GET', `/search?q=${encodeURIComponent(q)}&k=${overFetch}${typeQs}${scopeQs}`);
      let hits = Array.isArray(data?.hits) ? data.hits : [];
      if (kinds && kinds.length > 1) hits = hits.filter((h) => kinds.includes(h.item?.type));
      if (scope === 'private') {
        hits = hits.filter((h) => h.item?.scope === 'agent' && h.item?.agentId === this.agentId);
      } else if (scope === 'shared') {
        hits = hits.filter((h) => h.item?.scope !== 'agent');
      }
      if (!hits.length) {
        const scopeLabel = scope === 'private' ? 'memory' : scope === 'shared' ? 'team knowledge' : 'knowledge';
        return this.text(`No ${scopeLabel} matches "${q}".`);
      }
      const shown = hits.slice(0, limit);
      const lines = shown.map((h) => {
        const it = h.item; const title = it.title || it.body.slice(0, 60).replace(/\n/g, ' ');
        // Include a body SNIPPET, not just the title — a hit is otherwise a title+id POINTER whose
        // content the agent confabulates from the title (TL-memory-list-deprecated-and-search-is-title-only
        // / L-agent-confabulates-note-body-from-title). When the title IS the body (no explicit title),
        // don't double it. knowledge_get(id) still gives the full untruncated body.
        const snippet = it.title && it.body && it.body.trim() !== title.trim()
          ? `\n    ${it.body.slice(0, 240).replace(/\s+/g, ' ').trim()}${it.body.length > 240 ? '…' : ''}`
          : '';
        return `[${it.scope}/${it.type}] ${title}  (id:${it.id})${snippet}`;
      });
      const header = scope === 'private' ? 'Memory' : scope === 'shared' ? 'Knowledge' : 'Knowledge';
      // Phase 6.5 — structuredContent for typed clients/widgets.
      // Phase 14b — `widgetHint` + card.list projection (hit title/scope-type/id per item).
      return {
        content: [{ type: 'text', text: `${header} (${shown.length}):\n${lines.join('\n')}` }],
        structuredContent: {
          scope,
          query: q,
          count: shown.length,
          hits: shown,
          widgetHint: { kind: 'card.list' },
          title: `${header} — "${q}" (${shown.length})`,
          items: shown.map((h) => {
            const it = h.item;
            const itTitle = it.title || it.body.slice(0, 60).replace(/\n/g, ' ');
            return {
              title: itTitle,
              subtitle: `${it.scope}/${it.type} · id:${it.id}`,
              ...(typeof h.score === 'number' ? { rightText: h.score.toFixed(2) } : {}),
            };
          }),
        },
      };
    } catch (e) { return this.errFrom(e, `search failed`); }
  }

  // memory_list / knowledge_list — a metadata SWEEP over the agent's OWN private notes (scope=agent,
  // with agent_id forced server-side per ROOT-3a so an agent only ever lists its own) or the team
  // canon (scope=workspace), distinct from the query-driven *_search. BOTH were dead stubs returning
  // the `knowledge_admin op=list deprecated` string — the agent then confabulated contents from titles;
  // now backed by the real list endpoint with a snippet per row. See
  // TL-memory-list-deprecated-and-search-is-title-only.
  async kbList(args) {
    const shared = args.scope === 'shared' || args.scope === 'workspace';
    const dbScope = shared ? 'workspace' : 'agent';
    const kinds = Array.isArray(args.kinds) && args.kinds.length ? args.kinds.map(String) : null;
    const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 50);
    const typeQs = kinds && kinds.length === 1 ? `&type=${encodeURIComponent(kinds[0])}` : '';
    const fetchN = kinds && kinds.length > 1 ? Math.min(limit * 3, 50) : limit;
    // Private (memory_list) forwards the caller's own id; the list endpoint binds it (ROOT-3a). Shared
    // (knowledge_list) carries no agentId — the `scope=workspace` filter itself excludes every agent's
    // private rows, so the team-canon sweep can never surface a peer's notes.
    const agentQs = shared ? '' : `&agentId=${encodeURIComponent(this.agentId)}`;
    const label = shared ? 'Knowledge — team canon' : 'Memory — your notes';
    try {
      const data = await this.kbApi('GET', `?scope=${dbScope}&status=active${agentQs}&limit=${fetchN}${typeQs}`);
      let items = Array.isArray(data?.items) ? data.items : [];
      if (kinds && kinds.length > 1) items = items.filter((it) => kinds.includes(it.type));
      items = items.slice(0, limit);
      if (!items.length) return this.text(shared ? 'No team-canon entries yet.' : 'No private notes recorded yet.');
      const lines = items.map((it) => {
        const title = it.title || (it.snippet || '').slice(0, 60).replace(/\n/g, ' ');
        // The list endpoint returns a 280-char snippet (LEFT(body,280)); show it like *_search
        // so a SWEEP surfaces SUBSTANCE, not just a title+id pointer the agent confabulates from.
        const snippet = it.title && it.snippet && it.snippet.trim() !== title.trim()
          ? `\n    ${it.snippet.slice(0, 240).replace(/\s+/g, ' ').trim()}${it.snippet.length > 240 ? '…' : ''}`
          : '';
        return `[${it.scope}/${it.type}] ${title}  (id:${it.id})${snippet}`;
      });
      return {
        content: [{ type: 'text', text: `${label} (${items.length}):\n${lines.join('\n')}` }],
        structuredContent: {
          scope: shared ? 'shared' : 'private',
          count: items.length,
          items: items.map((it) => ({
            title: it.title || (it.snippet || '').slice(0, 60).replace(/\n/g, ' '),
            subtitle: `${it.scope}/${it.type} · id:${it.id}`,
          })),
          widgetHint: { kind: 'card.list' },
          title: `${label} (${items.length})`,
        },
      };
    } catch (e) { return this.errFrom(e, `${shared ? 'knowledge_list' : 'memory_list'} failed`); }
  }

  async kbOpen(args) {
    const id = String(args.id || '').trim();
    if (!id) return this.text('kb_open requires `id` (from knowledge_search).');
    try {
      const data = await this.kbApi('GET', `/${encodeURIComponent(id)}`);
      const it = data?.item; if (!it) return this.text(`Not found: ${id}.`);
      const head = `[${it.scope}/${it.type}] ${it.title || ''}`.trim();
      const text = `${head}\n\n${it.body}`.slice(0, 24000);
      // Phase 6.5 — structuredContent (full item record) for typed clients/widgets.
      return { content: [{ type: 'text', text }], structuredContent: { item: it } };
    } catch (e) { return this.errFrom(e, `kb_open failed`); }
  }

  async kbRetro(args) {
    const outcome = ['success', 'partial', 'failed'].includes(args.outcome) ? args.outcome : 'partial';
    const check = args.check || {};
    if (!check.worked && !check.failed && !check.struggles && !check.limitations) return this.text('retro needs a CRISP `check` (worked/failed/struggles/limitations).');
    const L = (a) => (Array.isArray(a) ? a : []).map((x) => `- ${x}`).join('\n');
    const act = (args.act || []).map((a) => `- [ ] ${a.action} — owner:${a.owner || '@me'} due:${a.due || '?'}`).join('\n');
    const body = `## Plan\n${args.plan || ''}\n\n## Do\n${args.did || ''}\n\n## Check\nworked:\n${L(check.worked)}\nfailed:\n${L(check.failed)}\n` +
      `struggles:\n${L(check.struggles)}\nlimitations:\n${L(check.limitations)}\n\n## Act\n${act}\n`;
    try {
      const data = await this.kbApi('POST', '', {
        type: 'retro',
        title: String(args.task || 'retro'),
        body,
        tags: [`outcome:${outcome}`],
        scope: 'agent',
        agentId: this.agentId,
      });
      return this.text(`Retro saved (${outcome}) → ${data?.item?.id || '?'}`);
    } catch (e) { return this.errFrom(e, `retro failed`); }
  }

  async kbProposePromotion(args) {
    const ref = String(args.ref || '').trim();
    const rationale = String(args.rationale || '').trim();
    if (!ref) return this.text('memory_promote requires `ref` (knowledge id from knowledge_search).');
    if (!rationale) return this.text('memory_promote requires `rationale`.');
    try {
      const data = await this.kbApi('POST', '/promotions', { learningId: ref, rationale });
      return this.text(`Promotion ${data?.promotion?.id || '?'} proposed for ${ref} — pending owner approval.`);
    } catch (e) { return this.errFrom(e, `memory_promote failed`); }
  }

  async kbRetire(args) {
    const id = String(args.id || '').trim();
    if (!id) return this.text('kb_retire requires `id` (from knowledge_search).');
    try {
      await this.kbApi('DELETE', `/${encodeURIComponent(id)}`);
      return this.text(`Retired ${id}.`);
    } catch (e) { return this.errFrom(e, `kb_retire failed`); }
  }

  // knowledge_admin — single front door for the low-frequency curation ops.
  async kbAdmin(args) {
    switch (args.op) {
      case 'open': return await this.kbOpen(args);
      case 'add_gotcha': return await this.kbAddGotcha(args);
      case 'retire': return await this.kbRetire(args);
      case 'list':
        // Phase 6.5 — structuredContent flags the deprecation so typed clients can route the user
        // to the search tool instead of rendering a text blob.
        return { content: [{ type: 'text', text: 'knowledge_admin op=list deprecated — use knowledge_search with a topic.' }],
          structuredContent: { deprecated: true, hint: 'use knowledge_search / memory_search with a query' } };
      default: return this.text('knowledge_admin requires op: open | add_gotcha | retire.');
    }
  }

  // D-PERS-6/7 (AGENT-RUNTIME-REFERENCE.md §17) — operator-directed conversational persona edit.
  // Proxies to workspaces-api PATCH /v1/workspaces/:ws/agents/:agentId/persona, which writes the
  // agents-api JSONB through SECURITY DEFINER + appends an audit row + emits the persona.updated
  // NATS event the worker subscribes to (hot-reload, no recreate). Authority for cross-agent edits
  // is enforced HERE in the MCP (Oracle-only via isOracle() — D-PERS-7 §17); the API write is
  // then audited against the agent's AGENT_API_TOKEN actor either way.
  async updatePersonaTool(args) {
    // Identity-collapse Phase 2/3: either `patch` (persona JSONB merge) OR `identityText`
    // (the editable column) is required — both may be passed together. The retired structured
    // fields (expertise/etc.) have nowhere to go; surface a clear "fold it into identityText"
    // message if the caller passes them via patch.
    const hasPatch = args && args.patch && typeof args.patch === 'object' && !Array.isArray(args.patch);
    const hasIdentityText = args && Object.prototype.hasOwnProperty.call(args, 'identityText');
    // `provider` switches which LLM connector the agent runs on (maps to an
    // engine+model lane). Unlike identityText/patch (hot-reload), it RECREATES
    // the session, because the engine is fixed at session boot.
    const provider = typeof args?.provider === 'string' ? args.provider.trim() : '';
    const hasProvider = !!provider;
    if (hasProvider && !(provider in PROVIDER_RUNTIME)) {
      return this.text(`persona_update: unknown provider '${provider}'. Valid: ${Object.keys(PROVIDER_RUNTIME).join(', ')}. (The workspace must also have that connector active.)`);
    }
    if (!hasPatch && !hasIdentityText && !hasProvider) {
      return this.text('persona_update requires `identityText` (string|null), `patch` (a JSON object of keys to set), or `provider` (switch LLM connector) — at least one.');
    }
    if (!args.reason || typeof args.reason !== 'string' || !args.reason.trim()) {
      return this.text('persona_update requires `reason` — one sentence operator-paraphrase for the audit log.');
    }
    if (hasIdentityText && args.identityText !== null && typeof args.identityText !== 'string') {
      return this.text('persona_update: `identityText` must be a string or null.');
    }
    const target = args.agentId ? String(args.agentId).trim() : this.agentId;
    const isCrossAgent = target !== this.agentId;
    // D-PERS-7 (AGENT-RUNTIME-REFERENCE.md §17): self-edit is unrestricted (the agent applies an
    // operator-directed change to its OWN identity). Cross-agent edits are ORACLE-ONLY — Nomik
    // (kind='oracle') is the operator-parity orchestrator that may curate any persona; a
    // structure-role lead / manager may NOT (avoids one peer rewriting another's identity,
    // OWASP ASI06). Operator-through-Nomik remains the explicit path for cross-agent edits.
    if (isCrossAgent && !this.isOracle()) {
      return this.text(`persona_update refused: cross-agent persona edits are Oracle-only (target=${target}). Ask Nomik to make the change, or call without agentId to update your OWN persona.`);
    }
    try {
      const who = isCrossAgent ? this.nameOf(target) : 'you';
      let personaMsg = '';
      // 1. Persona JSONB / identityText → hot-reload PATCH (skip if only switching provider).
      if (hasPatch || hasIdentityText) {
        const url = `${WORKSPACES_API_URL}/v1/workspaces/${PRINCIPAL.workspaceId}/agents/${target}/persona`;
        const payload = {
          patch: hasPatch ? args.patch : {},
          replace: args.replace === true,
          reason: String(args.reason).slice(0, 500),
          ...(hasIdentityText ? { identityText: args.identityText } : {}),
        };
        const res = await fetch(url, {
          method: 'PATCH',
          headers: { authorization: `Bearer ${getAgentToken()}`, 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        let body: { data?: { hotReload?: boolean }; detail?: string; title?: string; code?: string } | null = null;
        try { body = (await res.json()) as typeof body; } catch { /* not json */ }
        if (!res.ok) {
          // IDENTITY-UNIFICATION.md §1.6 — surface the platform's machine code
          // so Oracle's prompt reads `[<code>] ...` as fact instead of inventing
          // a permission reason.
          const code = (typeof body?.code === 'string' && body.code) || `http_${res.status}`;
          const detail = body?.detail || body?.title || 'no detail';
          return this.err(code, `persona_update failed: ${detail}`);
        }
        personaMsg = body?.data?.hotReload ? ' Persona hot-reload fired — picks up on the next turn.' : ' Persona change takes effect on next session boot (NATS unavailable).';
      }
      // 2. Provider switch → recreate the session on the new engine/model lane.
      let providerMsg = '';
      if (hasProvider) {
        if (!RUNTIME_API_URL) {
          return this.text('persona_update: provider switching unavailable — RUNTIME_API_URL not injected in this session (recreate to pick it up).');
        }
        const lane = PROVIDER_RUNTIME[provider as keyof typeof PROVIDER_RUNTIME];
        const rurl = `${RUNTIME_API_URL}/api/sandbox/agents/${target}/recreate`;
        const rres = await fetch(rurl, {
          method: 'POST',
          headers: { authorization: `Bearer ${getAgentToken()}`, 'content-type': 'application/json' },
          body: JSON.stringify({ engine: lane.engine, model: lane.model, strategy: 'make-before-break' }),
        });
        let rbody: { detail?: string; title?: string; code?: string } | null = null;
        try { rbody = (await rres.json()) as typeof rbody; } catch { /* not json */ }
        if (!rres.ok) {
          const code = (typeof rbody?.code === 'string' && rbody.code) || `http_${rres.status}`;
          const detail = rbody?.detail || rbody?.title || 'no detail';
          return this.err(code, `persona_update provider switch failed: ${detail} (is the '${provider}' connector active in this workspace?)`);
        }
        providerMsg = ` Provider switched to ${provider} (${lane.engine}/${lane.model}) — session recreating (make-before-break).`;
      }
      return this.text(`✓ Updated ${who}.${personaMsg}${providerMsg}`);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return this.text(`persona_update threw: ${msg}`);
    }
  }

  // ── FLEET MANAGEMENT (Oracle-only — D-PERS-7 authority) ──────────────────────
  // Nomik (kind='oracle') is the operator-parity orchestrator that may curate the
  // fleet — rename/retitle (agent_update), pause/resume (agent_lifecycle), and
  // permanently remove (agent_delete) a teammate. A structure-role lead/manager may
  // NOT (one peer must not silently restructure another — OWASP ASI06). Authority is
  // enforced HERE; runtime-api owns the Docker/NATS teardown + the durable agents-api
  // write and re-checks the workspace-ownership boundary either way.

  /** Shared caller for the runtime-api fleet endpoints. Returns a normalized
   *  {ok, code, detail, data} so each tool renders the platform's machine code as
   *  fact (IDENTITY-UNIFICATION §1.6) instead of inventing a permission reason. */
  async runtimeAgentApi(method, agentId, subpath, body?) {
    if (!RUNTIME_API_URL) {
      return { ok: false, code: 'runtime_api_unavailable', detail: 'RUNTIME_API_URL not injected in this session (recreate to pick it up)' };
    }
    const res = await fetch(`${RUNTIME_API_URL}/api/sandbox/agents/${agentId}${subpath}`, {
      method,
      // X-Workspace-Id is REQUIRED: runtime-api's workspaceContext resolves the active
      // workspace from this header (resolveWorkspaceId does NOT fall back to the token's
      // workspace claim), and requireRole(member) checks the agent's membership of it.
      headers: {
        authorization: `Bearer ${getAgentToken()}`,
        'content-type': 'application/json',
        'x-workspace-id': PRINCIPAL.workspaceId,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let parsed: any = null;
    try { parsed = await res.json(); } catch { /* not json */ }
    if (!res.ok) {
      const code = (typeof parsed?.error?.code === 'string' && parsed.error.code) || (typeof parsed?.code === 'string' && parsed.code) || `http_${res.status}`;
      const detail = parsed?.error?.message || parsed?.detail || parsed?.title || 'no detail';
      return { ok: false, code, detail };
    }
    return { ok: true, data: parsed?.data ?? parsed };
  }

  async agentUpdateTool(args) {
    if (!this.isOracle()) {
      return this.text('agent_update refused: fleet management is Oracle-only. Ask Nomik to rename/retitle a teammate.');
    }
    const target = args.agentId ? String(args.agentId).trim() : '';
    if (!target) return this.text('agent_update requires `agentId` (the teammate to rename/retitle).');
    const hasName = typeof args.name === 'string' && args.name.trim().length > 0;
    const hasRole = typeof args.role === 'string' && args.role.trim().length > 0;
    if (!hasName && !hasRole) return this.text('agent_update requires at least one of `name` or `role`.');
    if (!args.reason || !String(args.reason).trim()) return this.text('agent_update requires `reason` — one sentence for the audit log.');
    try {
      const r = await this.runtimeAgentApi('PATCH', target, '/profile', {
        ...(hasName ? { name: String(args.name).trim() } : {}),
        ...(hasRole ? { role: String(args.role).trim() } : {}),
        reason: String(args.reason).slice(0, 500),
      });
      if (!r.ok) return this.err(r.code, `agent_update failed: ${r.detail}`);
      const a = r.data?.agent ?? {};
      const bits = [hasName ? `name → "${a.name ?? args.name}"` : '', hasRole ? `role → "${a.role ?? args.role}"` : ''].filter(Boolean).join(', ');
      return this.text(`✓ Updated ${this.nameOf(target)} (${bits}). The change hot-reloads on their next turn.`);
    } catch (e: unknown) {
      return this.text(`agent_update threw: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async agentLifecycleTool(args) {
    if (!this.isOracle()) {
      return this.text('agent_lifecycle refused: fleet management is Oracle-only. Ask Nomik to pause/resume a teammate.');
    }
    const target = args.agentId ? String(args.agentId).trim() : '';
    const action = String(args.action || '').trim();
    if (!target) return this.text('agent_lifecycle requires `agentId`.');
    if (!['stop', 'start', 'standby', 'wake'].includes(action)) {
      return this.text('agent_lifecycle requires `action` ∈ {stop, start, standby, wake}.');
    }
    try {
      const body: any = { action, ...(args.reason ? { reason: String(args.reason).slice(0, 500) } : {}) };
      // `start` re-provisions a stopped teammate — StartAgentUseCase audits + ALS-scopes
      // the action against the originating human (the operator running you).
      if (action === 'start') body.requestedBy = { userId: PRINCIPAL.userId, displayName: PRINCIPAL.name };
      const r = await this.runtimeAgentApi('POST', target, '/lifecycle', body);
      if (!r.ok) return this.err(r.code, `agent_lifecycle ${action} failed: ${r.detail}`);
      const verb = { stop: 'stopped', start: 'started', standby: 'put on standby', wake: 'woken' }[action] || action;
      return this.text(`✓ ${this.nameOf(target)} ${verb}${r.data?.status ? ` (status: ${r.data.status})` : ''}.`);
    } catch (e: unknown) {
      return this.text(`agent_lifecycle threw: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async agentDeleteTool(args) {
    if (!this.isOracle()) {
      return this.text('agent_delete refused: fleet management is Oracle-only. Ask Nomik to remove a teammate.');
    }
    const target = args.agentId ? String(args.agentId).trim() : '';
    if (!target) return this.text('agent_delete requires `agentId` (the teammate to remove).');
    if (target === this.agentId) {
      return this.text('agent_delete refused: you cannot delete yourself — Nomik is the orchestrator the fleet routes through.');
    }
    if (args.confirm !== true) {
      return this.text('agent_delete requires `confirm: true` — this PERMANENTLY removes the teammate (sandbox + record + chat history + files). There is no undo. Prefer agent_lifecycle (stop/standby) if they may be needed again.');
    }
    if (!args.reason || !String(args.reason).trim()) return this.text('agent_delete requires `reason` — one sentence for the audit log.');
    const who = this.nameOf(target);
    try {
      const r = await this.runtimeAgentApi('DELETE', target, '', undefined);
      if (!r.ok) return this.err(r.code, `agent_delete failed: ${r.detail}`);
      return this.text(`✓ Permanently removed ${who} (${target}) — sandbox torn down and record dropped. This cannot be undone.`);
    } catch (e: unknown) {
      return this.text(`agent_delete threw: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // WS-CONTAINER R10 — open the AGENT_REGISTRY KV bucket, populate the local
  // peerRegistry Map with this workspace's current entries, then start a
  // watcher to keep the Map in sync. Sync read sites (nameOf/resolveAgent/
  // myRole/etc.) read this.peerRegistry without an async hop.
  async startRegistryWatcher() {
    if (!this.js) return;
    const wsId = PRINCIPAL.workspaceId;
    const keyPrefix = `${wsId}.`;
    let kv;
    try { kv = await this.js.views.kv('AGENT_REGISTRY'); }
    catch (e) { this.logger.warn(`AGENT_REGISTRY kv unavailable: ${e?.message || e}`); return; }

    const apply = (key, value, operation) => {
      // Strip workspace prefix; key is `<wsId>.<agentId>`.
      if (!key.startsWith(keyPrefix)) return;
      const agentId = key.slice(keyPrefix.length);
      if (operation === 'DEL' || operation === 'PURGE' || !value || value.length === 0) {
        this.peerRegistry.delete(agentId);
        return;
      }
      try { this.peerRegistry.set(agentId, JSON.parse(this.sc.decode(value))); }
      catch { /* malformed entry — skip */ }
    };

    // Snapshot current state, then watch for changes.
    try {
      const watch = await kv.watch({ key: `${keyPrefix}>` });
      this.registryWatcher = watch;
      (async () => {
        for await (const e of watch) apply(e.key, e.value, e.operation);
      })().catch(() => { /* watch ended */ });
    } catch (e) {
      this.logger.warn(`AGENT_REGISTRY watch failed: ${e?.message || e}`);
    }
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────────

  // Phase 11 / P7d — demux a client RESPONSE to a server-initiated request (elicitation/create)
  // off the shared channel. Returns true if `msg` was a pending-request response (resolved/rejected
  // here → caller skips dispatch); false if it's a normal server-bound request. Shared by the stdio
  // bin path (start) and the in-process InMemoryTransport path (connectTransport) so elicitation
  // resolves identically either way (a missing demux in-process would stall sendClientRequest to its
  // 30s timeout before soft-declining).
  _consumeClientResponse(msg: any): boolean {
    if ((msg?.result !== undefined || msg?.error !== undefined) && msg?.id !== undefined) {
      const pending = this.pendingClientRequests.get(msg.id);
      if (pending) {
        this.pendingClientRequests.delete(msg.id);
        if (msg.error) pending.reject(new Error(msg.error.message || 'client error'));
        else pending.resolve(msg.result);
        return true;
      }
    }
    return false;
  }

  // P7d (MCP-IN-PROCESS-COLLAPSE) — in-process entrypoint for InMemoryTransport.
  // The worker constructs the server, opens an InMemoryTransport pair, and calls
  // this method with the server-side transport. The stdio bin path keeps using
  // start() below; both share _startNatsBackground().
  async connectTransport(transport: any) {
    this._send = (msg: any) => { void transport.send(msg); };
    transport.onmessage = async (request: any) => {
      try {
        // Phase 11 — client responses to server-initiated requests (elicitation/create) arrive
        // on this same transport; demux them before treating the message as a server-bound request.
        if (this._consumeClientResponse(request)) return;
        const response = await this.handleRequest(request);
        if (response !== undefined && response !== null) await transport.send(response);
      } catch { /* malformed request — silent like the stdio path */ }
    };
    await transport.start();
    this._startNatsBackground();
  }

  async start() {
    // STDIN FIRST (then NATS in the background). The MCP client (the agent engine) handshakes
    // over stdio the instant it spawns us — `initialize` + `tools/list` need NO NATS. If we await
    // the NATS connect first (as this used to), a slow/reconnecting NATS delays the handshake past
    // the client's connect timeout → the client gives up and the agent boots WITHOUT its squad
    // tools. Setting up stdin first means the handshake always responds immediately; NATS-dependent
    // tool CALLS (send_message, board_*) resolve once the background connect lands (or error
    // gracefully if it never does). This keeps the collaboration surface visible + reliable.
    process.stdin.setEncoding('utf8');
    let buffer = '';
    process.stdin.on('data', async (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          // Phase 11 — server-initiated requests (e.g. elicitation/create) RECEIVE responses from
          // the client on this same channel. Identify them by presence of result/error + an id
          // that matches a pending sendClientRequest call. If matched, resolve the Promise; else
          // fall through to the server-bound request handler.
          if (this._consumeClientResponse(msg)) continue;
          const response = await this.handleRequest(msg);
          // P7d — redirectable write (stdout for stdio bin; InMemoryTransport in-process).
          if (response !== undefined && response !== null) this._send(response);
        } catch { /* not JSON — ignore */ }
      }
    });

    this._startNatsBackground();
  }

  // P7d — NATS connect + watcher setup, extracted from start() so the in-process
  // InMemoryTransport path (connectTransport) and the stdio bin path (start) can
  // share the same logic.
  _startNatsBackground() {
    // NATS connect in the background — never blocks the stdio handshake. The scheduler keeps
    // retrying with full-jitter backoff (1s base, 30s cap) until it lands. Each state change
    // fans out as an MCP notifications/message so the worker can render real signal. After the
    // first success, nats.js's own reconnect loop (maxReconnectAttempts:-1) handles transient
    // socket drops — `nc.closed()` only resolves when the library gives up, at which point we
    // exit so the worker's MCP-client pool spawns a fresh process with a clean retry loop.
    void (async () => {
      const nc = await this.connectScheduler.runUntilConnected(() => connect({
        servers: process.env.NATS_URL || 'nats://nats:4222',
        authenticator: credsAuthenticator(NATS_CREDS_BYTES),
        reconnect: true,
        maxReconnectAttempts: -1,
        reconnectTimeWait: 1_000,
        // SOTA hygiene aligned with @nomik/platform.natsConnectionDefaults() —
        // can't import from platform inside the agent container, so inline:
        //   reconnectJitter         — uniform jitter avoids reconnect-storm
        //   pingInterval/maxPingOut — half-open detection in ~60s
        //   timeout                 — bounds initial connect on a wedged broker
        //   noEcho                  — mcp server doesn't subscribe to own publishes
        //   waitOnFirstConnect      — surface auth failures here, not silently
        reconnectJitter: 500,
        pingInterval: 20_000,
        maxPingOut: 3,
        timeout: 10_000,
        noEcho: true,
        waitOnFirstConnect: true,
      }));
      if (!nc) return; // scheduler cancelled (process shutdown)
      this.nc = nc;
      this.js = nc.jetstream();
      await this.ensureStream();
      await this.startRegistryWatcher();
      try {
        // Canonical catalog (D-WARD-3) — boot fetch + NATS-invalidate on the same
        // `connector.activated` subject the connector-action hot-load uses. One fetch
        // refreshes both: activations flip the joined `binding.status` → 'active' AND
        // register new actions. (Pre-Phase-1 wording said "`configured: true`" — that
        // field is intentionally no longer on the agent surface; see line 186 header.)
        await this.loadConnectorCatalog();
        await this.loadConnectorActions();
        // BROWSER-CONTROL PR4b — register the in-sandbox `browser` tool (semantic verbs
        // → the tenant-net Policy Broker, provisioned lazily via runtime-api). Present
        // when RUNTIME_API_URL is injected; the verbs return a clear message unless a
        // browser_automation connector is active (runtime-api's ensure gates that).
        this.logger.info('[browser-tools] gate', { hasRuntimeApi: Boolean(RUNTIME_API_URL) });
        if (RUNTIME_API_URL) {
          try {
            const beforeBT = this.dynamicTools.size;
            registerBrowserTools(this, {
              runtimeApiUrl: RUNTIME_API_URL,
              getAgentToken,
              agentId: this.agentId,
              workspaceId: PRINCIPAL.workspaceId,
              logger: this.logger,
            });
            // CRITICAL: re-list. registerBrowserTools adds to dynamicTools but (unlike
            // loadConnectorActions) fires NO notification, and runs AFTER the connector load's
            // list_changed — so without this the browser tools never reach the model's cached catalog.
            this.notifyRpc('notifications/tools/list_changed');
            this.logger.info('[browser-tools] registered', { added: this.dynamicTools.size - beforeBT, total: this.dynamicTools.size });
          } catch (e) {
            this.logger.warn(`browser tools registration failed: ${e?.message || e}`);
          }
        }
        subscribeHotReload(nc, PRINCIPAL.workspaceId, () => {
          // Two awaits, run in parallel — they're independent endpoints.
          void this.loadConnectorCatalog();
          void this.loadConnectorActions();
        });
        // Phase 6 (Connector Plane, 2026-05-31) — continuation subscriber. Reads
        // `t.<ws>.connector.activated` payloads (which carry `kind`) and fires any pending
        // continuation entries for THIS agent on THIS kind. Sibling to subscribeHotReload — that
        // one doesn't expose the payload; this one does. Soft errors on per-message handling
        // never break the loop (best-effort resume).
        this.startContinuationSubscriber(nc);
        // MOCK-CONNECT-PARITY §9 — continuation reconciler. The activated event is
        // core-NATS (at-most-once): a reconnect flap at publish instant loses it,
        // silently stranding the continuation until TTL (probe 7: 0 tools, empty
        // inbox — vs probe 6's clean fire). The sweep makes the resume contract
        // at-LEAST-once: boot catch-up + periodic reconcile of alive continuation
        // entries against the REAL binding state.
        this.startContinuationSweep();
      } catch (e) {
        // Hot-load is best-effort — a workspaces-api hiccup leaves the static surface.
        this.logger.warn(`connector hot-load setup failed: ${e?.message || e}`);
      }
      // Handoff to dumb-init: when the connection finally dies (library exhausted its own reconnect
      // budget), exit so the worker pool evicts us + spawns fresh. Without this, this.nc would be
      // pointing at a dead handle and every tool call would 500 forever.
      nc.closed().then(() => {
        this.nc = null;
        this.connectScheduler.markClosed();
        // stderr is safe — stdout is the MCP protocol channel. Bare process.stderr.write so we
        // never accidentally double-emit on a logger that gets reconfigured.
        try { process.stderr.write('[mcp-agent-server] NATS connection closed permanently; exiting for pool respawn.\n'); } catch { /* ignore */ }
        process.exit(0);
      });
    })();
  }
}

// Bundle-safe entry detection. `require.main === module` is UNRELIABLE under tsup/esbuild
// bundling: esbuild rewrites `require` to an internal `__require` shim whose `.main` is undefined,
// so `require.main === module` is ALWAYS false in the bundled index.cjs — which silently skipped
// server.start(), exiting 0 with no output, breaking the squad MCP for every engine since the
// WS-CONTAINER PR4 tsup migration. Fix: also check the actually-invoked script path (argv[1]),
// which survives bundling. The worker spawns `node /app/mcp-agent-server/index.cjs`, so argv[1]
// ends with mcp-agent-server/index.<ext>; test importers' argv[1] is the test file → no auto-start.
const invokedAsEntry =
  require.main === module ||
  (typeof process !== 'undefined' &&
    typeof process.argv[1] === 'string' &&
    // Matches the container path (/app/mcp-agent-server/index.cjs), the built path
    // (.../mcp-agent-server/dist/index.cjs), and the source (.../mcp-agent-server/src/index.ts).
    /mcp-agent-server[/\\](?:src[/\\]|dist[/\\])?index\.(?:c?[jt]s)$/.test(process.argv[1]));
if (invokedAsEntry) {
  const server = new AgentMCPServer();
  server.start().catch(console.error);
  process.on('SIGINT', () => process.exit(0));
}

module.exports = { AgentMCPServer };
// P7d — also expose as TS/ESM named export so the agent-worker can import the
// class directly via `import { AgentMCPServer } from '@nomik/runtime-mcp-agent'`.
// The module.exports above keeps the CJS bin path working.
export { AgentMCPServer };
