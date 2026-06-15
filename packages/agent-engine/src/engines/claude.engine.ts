// Claude engine — raw @anthropic-ai/sdk implementation of the agentic loop. Per WS-RUNTIME-cli-
// less-engines D-CLI-5. Same EngineEvent contract as the pre-rewrite engine — the worker host
// loop is unchanged. The prior @anthropic-ai/claude-agent-sdk wrapper (which spawned the
// claude-code CLI binary) is gone from the deps + the sandbox image.
//
// What it does, per spec §2.2:
//   1. Build a ToolRegistry per session — engineHost().builtinTools (the worker's BUILT_IN_TOOLS;
//      nomik-local's gate-wrapped specs) + SERVER_TOOLS + MCP-wrapped tools
//   2. Build a HookRegistry per session — engineHost().makeHooks (the worker's defaultHooks)
//   3. Register a sub-agent spawner via engineHost().registerSpawner — the host's Agent tool
//      recursively openSession()s a child
//   4. Per enqueued user turn: fire UserPromptSubmit hook → run the agentic loop:
//        client.messages.create → assistant content (text + tool_use) →
//        execute tool_use blocks in PARALLEL (each guarded by PreToolUse, observed by
//        PostToolUse) → append tool_results as next user turn → repeat until stop_reason !=
//        'tool_use'
//   5. Layered prompt caching (D-CLI-6): 1h on tools last entry + 1h on system + 5m on the
//      message tip. Verify hit rate via response.usage.cache_read_input_tokens.
//   6. Persist messages[] to MEM/sessions/<threadId>.messages.json so the next session
//      transparently resumes (host bind-mount survives container recreation).

import Anthropic from '@anthropic-ai/sdk';
import { LLM_REQUEST_TIMEOUT_MS, LLM_MAX_RETRIES } from './httpOptions';
import {
  SERVER_TOOLS,
  ToolSearchTool,
  ToolRegistry,
  eagerToolNames,
  type Tool,
  type ToolCtx,
} from '../tools';
import { engineHost } from '../host';
import { mcpServerAsTools, registerMcpTools, subscribeToolChanges, type McpServerSpec } from '../mcp';
import { HookRegistry, type HookCtx } from '../hooks';
import { saveSession, loadSession } from './sessionStore';
import { anthropicHistoryGuard } from '../resilience/historyGuard';
import { decideTruncation, freshTruncationState, CONTINUE_TEXT_PROMPT, type TruncationDecision } from '../resilience/truncation';
import { ToolAdaptationTracker, appendNudge } from '../resilience/toolAdaptation';
import { maybeCompact, windowForModel, anthropicMasker } from '../resilience/compaction';
import { classifyFailure } from '../resilience/classifyFailure';
import { pruneForRecovery, MAX_MALFORMED_RECOVERIES } from '../resilience/recover';
import {
  detectProvider,
  normalizeHeaders,
  extractProviderRequestId,
  extractRateLimitHeaders,
  detectRegionFromHeaders,
} from './providers';
import { normalizeToolName, truncateForEvent } from './types';
import { usdFrom } from './pricing';
import { reasoningRatio } from './usage';
import { createTurnQueue } from './queue';
import { streamReplyTurn } from './streamReply';
// Phase 3.5 LEARNING — args-shape SHA (PII-safe args clustering).
import { computeArgsShapeSha } from '../observability/argsShape';
import { setCurrentModel } from '../runContext';
// 🧭 AUTO MODEL ROUTING (docs/specs/AUTO-MODEL-ROUTING.md) — per-turn model + effort.
import {
  createRouter,
  extractSignals,
  ladderFor,
  reasoningParamsFor,
  shouldClassify,
  buildClassifyRequest,
  parseClassification,
  type Router,
} from '../routing';

const ENV_AGENT_ID = process.env.AGENT_ID || 'unknown-agent';
const ENV_WORKSPACE_ID = process.env.WORKSPACE_ID || 'unknown-workspace';
const ENV_MEM_DIR = process.env.AGENT_MEMORY || '/workspace/agent/workspace/.memory';
// Resolved live (not a frozen const) so the jail root tracks AGENT_CWD at tool-execution time —
// production sets AGENT_CWD once in the container (value identical to the old const); tests can
// point the file-tool jail at a temp workspace without racing module-load order.
const agentCwd = (): string => process.env.AGENT_CWD || '/workspace';
// Last-resort default if opts.model and AGENT_MODEL are both unset. Operator
// can retune the fleet-wide specialist default via FLEET_MODEL_DEFAULT on
// runtime-api (forwarded to the sandbox env by CreateSessionUseCase).
const DEFAULT_MODEL = process.env.FLEET_MODEL_DEFAULT || 'claude-haiku-4-5-20251001';
const DEFAULT_MAX_TURNS = 100;
// 🧭 AUTO MODEL ROUTING — hard cap on the optional L2 first-turn classifier call so a slow/hung
// classify never delays the real turn; on timeout we fall back to the deterministic L1 router.
const CLASSIFY_TIMEOUT_MS = Number(process.env.AGENT_AUTO_CLASSIFIER_TIMEOUT_MS) || 2000;
// Output cap is now per-turn + escalating — see resilience/truncation.ts (D-HEAL-4). The starting
// value is DEFAULT_MAX_OUTPUT (16384), raised on-demand to MAX_OUTPUT_CAP (32768) on a truncated call.

// Context window (input tokens) for context-utilization% (M7) — delegate to the single
// shared table in resilience/compaction.ts (windowForModel) so this never drifts from the
// compaction trigger. The old local 4-entry table fell to a 200K default for non-Anthropic
// models (e.g. deepseek-v4-flash, whose real window is 1.048M), reporting context_pct >300%.
function contextWindowFor(model: string): number {
  return windowForModel(model);
}

interface OpenSessionOpts {
  threadId: string;
  systemPrompt: string;
  /** D-PROMPT-1 — the shared, agent-agnostic prefix of `systemPrompt` (renderSharedBase()). When
   *  present AND systemPrompt starts with it, the system block is split into TWO 1h cache blocks:
   *  the shared base (a cross-agent cacheable prefix — every agent on the key shares one entry) and
   *  the per-agent tail. Absent (e.g. sub-agents) → single block, identical to prior behavior. */
  systemBase?: string;
  model?: string;
  mcp?: McpServerSpec[];
  resumeId?: string;
  history?: Anthropic.MessageParam[];
  maxTurns?: number;
  /** Opt in to Anthropic-hosted server tools (web_search + web_fetch). Off by default so the
   *  engine doesn't accidentally send tool defs to models that don't support them yet — caller
   *  flips this on per-session once they know the model supports them. */
  serverTools?: boolean;
  /** Override the Anthropic API key for this session. Used by oraclePrep to pass
   *  NOMIK_ORACLE_ANTHROPIC_KEY without polluting process.env.ANTHROPIC_API_KEY (which would
   *  affect other sessions in the same worker). Defaults to process.env.ANTHROPIC_API_KEY. */
  apiKey?: string;
  /** Override the Anthropic-SDK baseURL for this session. Used by oraclePrep to
   *  route Nomik traffic through an Anthropic-format compat endpoint (e.g. DeepSeek's
   *  https://api.deepseek.com/anthropic) when NOMIK_ORACLE_PROVIDER!='anthropic'. Empty/undefined
   *  → SDK default (api.anthropic.com). */
  baseURL?: string;
  /** Agent kind — selects the eager tool projection (Tool Search Tool split). 'specialist' by
   *  default; oraclePrep forces 'oracle' for the Oracle persona. Both share the full surface
   *  (parity); only which tools ride eager vs deferred differs. See tools/toolPlane.ts. */
  /** Opaque kind hint forwarded to the host's eagerPolicy (e.g. the platform's 'oracle'|'specialist'). */
  kind?: string;
  /** 🧭 AUTO MODEL ROUTING — when true, the session scales model + reasoning effort PER TURN
   *  within the bound provider's ladder (Haiku→Sonnet→Opus × effort, DeepSeek flash→pro, …) instead
   *  of staying pinned to `model`. `model` becomes the per-turn anchor (fixes the provider lane +
   *  starting rung); the router resolves the live model from it. Off ⇒ byte-for-byte the pinned path. */
  auto?: boolean;
  /** 🧭 AUTO MODEL ROUTING — 'eco' = cost-minimizing bias; 'auto' (default) = balanced. Ignored
   *  unless `auto` is true. */
  routingMode?: 'auto' | 'eco';
  /** TEST SEAM (internal) — inject a fake Anthropic client so the events() loop can be exercised
   *  deterministically without a real API key. Production never sets this; the engine constructs
   *  its own per-session client. Propagated to sub-agents so recursion is testable too. */
  _client?: Pick<Anthropic, 'messages'>;
}

// A user turn's content is normally a plain string (every chat turn). WS5 voice
// PR2 (video) additively allows a content-BLOCK array so a voice turn can carry
// an image alongside the transcript text — `content: [{type:'image',…},{type:'text',…}]`.
// String content is the byte-for-byte-unchanged common path; the array form is
// ONLY produced for a voice_mode turn that actually has a frame (see
// agent-worker.ts userContent construction). Existing call sites that enqueue a
// string are unaffected.
type TurnContentBlock = Anthropic.ContentBlockParam;
interface HostTurn {
  type: 'user';
  message: { role: 'user'; content: string | TurnContentBlock[] };
  // Provenance: true iff the ask traces to human-authored intent (operator/workflow). Gates the
  // skill INFLUENCE force-push (TL-skill-influence-push-confabulation-feedback-loop). Omitted ⇒ true.
  trustedAsk?: boolean;
}

// EngineEvent — keep shape parallel to engines/types.ts documentation. The worker host loop is
// engine-blind and reads these by .type to drive activity logging, commitment tracking, cost
// ingest, and self-heal on errors.
type EngineEvent =
  | { type: 'session_init'; sessionId?: string; model?: string; tools?: number; eagerTools?: number; deferredTools?: number }
  | { type: 'assistant_text'; text: string }
  // D-RFS-1 token streaming — incremental chars of the send_message reply field (REPLY-FEEL §2).
  | { type: 'assistant_delta'; text: string }
  | { type: 'thinking'; text: string; tokens?: number }
  | { type: 'tool_use'; tool: string; input: unknown }
  // A team skill governed this turn via the influence path (its RULES were inline-pushed). Surfaced in
  // the chat reply as "skill used" — the consumed-by-construction counterpart to a visible skill_load.
  | { type: 'skill_applied'; skill: string; title?: string }
  | { type: 'tool_result'; tool: string; toolUseId?: string; ok: boolean; content: string; structuredContent?: unknown }
  | { type: 'history_repaired'; repaired: number; dropped: number; reconciled: number; pruned?: number }
  | { type: 'compacted'; strategy: 'observation_mask'; preTokens: number; postTokens: number; maskedCount: number }
  // ── TOOL-ECONOMICS Phase 3 — per-event analytics emissions ────────────────
  // Engines emit one analytics_tool_event per MCP tool invocation (paired tool_use
  // + tool_result) and one analytics_llm_call_event per HTTP call to the provider.
  // The worker accumulates these in a turn-scoped buffer (emitAnalytics.ts) and
  // POSTs the batch fire-and-forget at turn_result. Engine knows everything required
  // at the emit site; no new computation on the hot path.
  | { type: 'analytics_tool_event'; entry: import('../observability/analyticsEvents').ToolEventInput }
  | { type: 'analytics_llm_call_event'; entry: import('../observability/analyticsEvents').LlmCallEventInput }
  | {
      type: 'turn_result';
      subtype: 'success' | 'error' | 'interrupt' | 'max_tokens' | 'refusal' | 'pause_turn' | 'max_turns';
      costUsd: number;
      sessionCostUsd?: number;
      error?: string;
      usage?: Anthropic.Usage;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
      // Reliability/quality telemetry (AGENT-EFFICIENCY §5 Gap 4). All per-turn; aggregation
      // (p50/p95/p99) happens downstream from these emissions.
      latencyMs?: number;        // M9 — wall-time of the whole user-turn (all API round-trips)
      ttftMs?: number;           // M8-ish — time to the FIRST model response (no token streaming)
      apiCalls?: number;         // round-trips in the turn (tool-loop depth + 1)
      toolCalls?: number;        // M6 denominator
      toolErrors?: number;       // M6 — tool-call failures (is_error results)
      contextTokens?: number;    // total input (uncached + cache_read + cache_creation)
      contextPct?: number;       // M7 — contextTokens / model window, 0..1
      cacheHitRate?: number;     // M3 — cache_read / (cache_read + cache_creation), 0..1
      retries?: number;          // D-HEAL-14 — transient-provider retries this turn (backoff)
      truncations?: number;      // D-HEAL-14 — output-cap recoveries this turn (escalate/continue)
      // Streaming smoothness telemetry (REPLY-FEEL P0 instrumentation). All undefined for
      // tool-only turns (no text stream); populated by streamReplyTurn.reportDeltaStats.
      deltaGapP50Ms?: number;    // inter-emit median gap (ms, post 50ms coalesce)
      deltaGapP95Ms?: number;    // inter-emit p95 — the actionable jitter signal
      deltaGapP99Ms?: number;    // inter-emit p99 — tail-stall detector
      charsPerSec?: number;      // effective output rate (chars / span-ms × 1000)
      // ── TOOL-ECONOMICS Phase 0 analytics-v1 (docs/specs/TOOL-ECONOMICS.md §0.9) ──
      // Captured FREE at the points the values are already in scope on the hot path
      // (§0.5 zero-UX-latency invariant). All optional — engines that don't yet emit
      // a given field pass through undefined; worker omits from cost.recorded payload.
      bytesCatalog?: number;     // Buffer.byteLength of tools JSON at iter===0 (first call only)
      bytesHistory?: number;     // Buffer.byteLength of messages JSON at iter===0
      bytesSystem?: number;      // Buffer.byteLength of systemBlocks JSON at iter===0
      bytesTurn?: number;        // Buffer.byteLength of userText + budgetNote at iter===0
      iterCount?: number;        // final iter index (the loop's tool-step depth)
      ceremonyRatio?: number;    // tool_use blocks / (tool_use + text) across the turn, 0..1
      historyRepairedCount?: number; // count of history_repaired events fired this turn
    };

const claudeEngine = {
  name: 'claude' as const,

  openSession(opts: OpenSessionOpts) {
    const {
      threadId,
      systemPrompt,
      systemBase,
      mcp = [],
      resumeId,
      maxTurns = DEFAULT_MAX_TURNS,
    } = opts;
    // 🧭 AUTO MODEL ROUTING — `model` is the LIVE request model. In auto mode the router
    // reassigns it per turn within the provider ladder; the initial value is the anchor (fixes
    // the provider lane + starting rung). Pinned mode leaves it constant (unchanged behavior).
    let model = opts.model || DEFAULT_MODEL;
    // Per-session client — opts.apiKey wins, else env. Constructed inside openSession so
    // multiple sessions (oracle + fleet) sharing a worker process don't fight over a
    // shared module-level client / env var.
    const client = opts._client ?? new Anthropic({ apiKey: opts.apiKey || process.env.ANTHROPIC_API_KEY, baseURL: opts.baseURL || undefined, timeout: LLM_REQUEST_TIMEOUT_MS, maxRetries: LLM_MAX_RETRIES });
    // TOOL-ECONOMICS Phase 3.5+ — per-session canonical provider for analytics emission.
    // Anthropic SDK default is https://api.anthropic.com; opts.baseURL overrides for compat endpoints
    // (DeepSeek's Anthropic-format proxy, org-internal gateways). Resolved once at session open.
    const sessionBaseURL = opts.baseURL || 'https://api.anthropic.com';
    const sessionProvider = detectProvider(sessionBaseURL);
    // Anthropic-compat endpoints (DeepSeek today; potentially others) speak the Messages API but
    // reject Anthropic-proprietary tool `type` discriminators — both `tool_search_tool_bm25_*`
    // (the Tool Search Tool, registered when defer_loading mode activates) and the SERVER_TOOLS
    // `web_search_*` / `web_fetch_*` variants. Detect compat by presence of a custom baseURL
    // (the SDK default api.anthropic.com is undefined here); when on compat, disable defer_loading
    // mode entirely — every tool ships eager (the Anthropic ≤25 accuracy threshold isn't claimed
    // by DeepSeek and friends; live-verified 2026-05-31). The serverTools drop happens at the
    // caller (oraclePrep + tier/fleet flag), so this guard is the defense-in-depth one. */
    const supportsAdvancedToolUse = !opts.baseURL;

    // 🧭 AUTO MODEL ROUTING — created once per session when auto mode is on. `sessionProvider`
    // selects the ladder (anthropic native effort+adaptive thinking · DeepSeek-compat model-tier
    // only) and the anchor model fixes the starting rung. Off ⇒ router stays null and the request
    // is byte-for-byte the pinned-model path. Prior-turn outcome (tool depth, truncation, errors)
    // is carried forward as the next turn's escalation signal.
    const router: Router | null = opts.auto ? createRouter({ provider: sessionProvider, anchorModel: model, mode: opts.routingMode }) : null;
    let turnCount = 0;
    let prevToolDepth = 0;
    let prevTruncated = false;
    let prevToolErrors = 0;
    let prevRetries = 0;
    // 🧠 Revealed reasoning effort of the PRIOR turn (0..1) — the self-aware routing signal.
    let prevReasoningRatio = 0;

    const tq = createTurnQueue();
    // D-HEAL-9: per-session tool-failure/loop tracker (nudges injected into tool_results).
    const toolTracker = new ToolAdaptationTracker();
    // D-HEAL-1: the resumed transcript (the host loadHist path does NO validation) is repaired by the
    // before-send guard on the FIRST create() below — which also emits a `history_repaired` event
    // (→ Sentry + UI activity feed), so an unbricked thread is observable, not silently console-logged.
    const messages: Anthropic.MessageParam[] = [...(opts.history ?? [])];
    let busy = false;
    let lastUsed = Date.now();
    let interrupted = false;
    // PERF-DEEP §5.9 — cache assembled systemBlocks across turns. Identity-keyed on `effectiveSystem`,
    // which is now always === systemPrompt (the stable per-agent prefix): the activeMemory recall rides
    // the USER turn (activememory-3), so the system block never mutates and the cache hits every turn
    // after the first, skipping the D-PROMPT-1 split + cache_control object rebuild.
    let systemBlocksCache: { src: string; blocks: Anthropic.TextBlockParam[] } | null = null;
    // In-flight Claude stream (D-RFS-1). interrupt() aborts it for barge-in / cancel mid-generation.
    let currentStream: { abort: () => void } | null = null;
    let sessionCostUsd = 0;
    // D-HEAL-12: context-utilization of the PRIOR turn → drives the dynamic budget reminder below.
    let lastContextPct = 0;
    let sessionId: string | undefined = resumeId;
    let registry: ToolRegistry | null = null;
    let hooks: HookRegistry | null = null;
    // Tool Search Tool split (set in ensureInit): when deferActive, the long tail of MCP tools is
    // emitted with defer_loading and the model expands them on demand via the Tool Search Tool —
    // keeping the eager schema count ≤25 (tools/toolPlane.ts). eagerSet is the names that stay eager.
    let eagerSet: Set<string> | null = null;
    let deferActive = false;
    // Mid-session connector tools (arrive via tools/list_changed). Tracked per MCP server so a
    // revoke removes only that server's vanished tools. Unsubs are torn down on dispose.
    const dynamicByServer = new Map<string, Set<string>>();
    const mcpUnsubs: Array<() => void> = [];

    /** Reconcile a server's freshly-listed tools into the live session registry: register tools the
     *  registry doesn't have yet (new connector tools — pre-filtered so static tools aren't
     *  re-prefixed), drop previously-added tools from THIS server that vanished (connector revoked),
     *  then recompute the eager/deferred projection so new tools defer behind the Tool Search Tool. */
    function reconcileMcpTools(serverName: string, freshTools: Tool[]): void {
      if (!registry) return;
      const freshNames = new Set(freshTools.map((t) => t.name));
      let added = 0;
      const tracked = dynamicByServer.get(serverName) ?? new Set<string>();
      for (const t of freshTools) {
        if (!registry.has(t.name)) {
          registry.register(t);
          tracked.add(t.name);
          added++;
        }
      }
      for (const name of [...tracked]) {
        if (!freshNames.has(name)) {
          registry.unregister(name);
          tracked.delete(name);
        }
      }
      dynamicByServer.set(serverName, tracked);
      if (added > 0 || tracked.size > 0) {
        eagerSet = eagerToolNames(registry.list().map((t) => t.name), opts.kind);
        deferActive = supportsAdvancedToolUse
          && registry.list().some((t) => t.serverTool !== true && !eagerSet!.has(t.name));
        if (deferActive && !registry.has(ToolSearchTool.name)) {
          registry.register(ToolSearchTool);
        } else if (!deferActive && registry.has(ToolSearchTool.name)) {
          // Deferred set drained to zero (connector revoke shrunk the surface back under the eager
          // cap). Drop Tool Search Tool so it stops occupying an eager slot + the next turn's
          // serialized tools[] doesn't carry a now-unreachable entry.
          registry.unregister(ToolSearchTool.name);
        }
      }
    }

    const hookCtx: HookCtx = {
      agentId: ENV_AGENT_ID,
      threadId,
      workspaceId: ENV_WORKSPACE_ID,
      engine: 'claude',
    };

    async function ensureInit(): Promise<void> {
      if (registry) return;

      registry = new ToolRegistry();
      registry.registerAll([...engineHost().builtinTools]);
      if (opts.serverTools) {
        registry.registerAll([...SERVER_TOOLS]);
      }

      // Connect every MCP server in parallel (robust: timeout + retry inside mcpServerAsTools).
      // A failure here means the agent boots WITHOUT that server's tools — for the squad server
      // that's the whole collaboration surface (agent_list/send_message/board), so we log it
      // LOUDLY (to the worker log) rather than swallowing silently. Degraded-but-alive beats a
      // dead session, but the operator must be able to SEE that an agent is tool-starved.
      const mcpToolSets = await Promise.all(mcp.map(async (spec) => {
        try {
          const tools = await mcpServerAsTools(spec);
          return tools;
        } catch (err) {
          console.error(
            `[claude.engine] MCP server '${spec.name}' failed to connect after retries — ` +
            `agent ${ENV_AGENT_ID} runs WITHOUT its tools this session: ${err instanceof Error ? err.message : String(err)}`,
          );
          return [];
        }
      }));
      for (const set of mcpToolSets) registerMcpTools(registry, set, 'claude.engine');

      // Tool Search Tool split (A2 tool-fatigue fix). Project the eager set for this tier; if any
      // registered tool falls outside it, those defer behind the Tool Search Tool — which we add to
      // the registry (eager, never deferred) so the model can expand the tail on demand. When the
      // surface already fits eagerly (e.g. a tiny sub-agent toolset), we skip the split entirely.
      const provisionalEager = eagerToolNames(registry.list().map((t) => t.name), opts.kind);
      deferActive = supportsAdvancedToolUse
        && registry.list().some((t) => t.serverTool !== true && !provisionalEager.has(t.name));
      if (deferActive && !registry.has(ToolSearchTool.name)) registry.register(ToolSearchTool);
      eagerSet = eagerToolNames(registry.list().map((t) => t.name), opts.kind);

      // Subscribe to mid-session tool changes (the squad server hot-loads <kind>.<action> connector
      // tools after its background NATS connect + on connector.activated/revoked, emitting
      // tools/list_changed). On each, re-list + reconcile into this session's registry so connector
      // tools reach the model on the next turn (deferred behind the Tool Search Tool by policy).
      //
      // PERF-DEEP §5.8 — fire in the background instead of awaiting. The first user turn uses the
      // tool snapshot taken at mcpServerAsTools above (already in `registry`); subscription wiring
      // only matters for hot-loaded tools that arrive AFTER ensureInit. By deferring with
      // queueMicrotask, the first turn's TTFT no longer waits ~50–150ms for N MCP servers to
      // confirm their list_changed subscriptions. A tool change that fires during that 50–150ms
      // window will appear by turn 2 instead of turn 1 — acceptable per spec verify gate.
      queueMicrotask(() => {
        void Promise.allSettled(mcp.map(async (spec) => {
          try {
            const unsub = await subscribeToolChanges(spec, (tools) => reconcileMcpTools(spec.name, tools));
            mcpUnsubs.push(unsub);
          } catch {
            // Server/SDK without list_changed support → static surface only. Non-fatal.
          }
        }));
      });

      // Resume prior history ONLY now that the tool surface is known — the session store discards
      // a resume whose toolset fingerprint differs (so the model never inherits reasoning about a
      // different/older tool set, e.g. its own past "those tools aren't available" conclusions).
      if (messages.length === 0 && !resumeId) {
        const toolNames = registry.list().map((t) => t.name);
        const resumed = await loadSession<Anthropic.MessageParam>(
          { memDir: ENV_MEM_DIR, threadId, engine: 'claude' },
          toolNames,
          {
            // D-HEAL-1: full pairing repair (not just trailing) — heals an orphan anywhere in
            // the persisted array, e.g. a max_tokens cutoff followed by later turns.
            trimTrailingOrphan: ((m: Anthropic.MessageParam[]) => anthropicHistoryGuard.repair(m).messages) as <T>(m: T[]) => T[],
            onDiscard: (reason) => console.error(`[claude.engine] resume discarded for thread ${threadId}: ${reason}`),
          },
        );
        if (resumed) messages.push(...resumed);
      }

      hooks = new HookRegistry();
      hooks.registerAll(engineHost().makeHooks(ENV_MEM_DIR));

      // Sub-agent spawner — recursive openSession with the sub-agent's own message array.
      // Phase 9: req.abortSignal (from Agent({async:true}) → TaskStop) wires to sub.interrupt()
      // so TaskStop actually aborts the running SDK stream + breaks the events() loop.
      engineHost().registerSpawner?.(async (req) => {
        const sub = claudeEngine.openSession({
          threadId: `${threadId}.sub.${req.parentToolUseId}`,
          systemPrompt: subAgentSystemPrompt(req.agentType, systemPrompt),
          model,
          mcp,
          maxTurns: 50,
          kind: opts.kind,
          apiKey: opts.apiKey,
          // CRITICAL (TL-async-subagents-return-empty-output): forward baseURL so the sub-session
          // detects the Anthropic-compat endpoint (supportsAdvancedToolUse = !opts.baseURL, L217).
          // _client carries the compat baseURL but opts.baseURL drives compat DETECTION; without it
          // the sub mis-reads as real Anthropic, enables defer_loading + registers the
          // tool_search_tool_bm25_* ToolSearchTool + the advanced-tool-use beta header — which
          // DeepSeek-compat REJECTS (400) → no assistant_text → empty finalText → the sub-agent
          // "completes" with nothing and delegation never pays off. Must mirror the parent's detection.
          baseURL: opts.baseURL,
          _client: opts._client,
        });
        sub.enqueue({ type: 'user', message: { role: 'user', content: req.prompt } });

        // Phase 9 — if TaskStop fires, abort the sub-session immediately. The listener removes
        // itself on completion to avoid leaks.
        const onAbort = () => { try { sub.interrupt(); } catch { /* */ } };
        if (req.abortSignal) {
          if (req.abortSignal.aborted) onAbort();
          else req.abortSignal.addEventListener('abort', onAbort, { once: true });
        }

        await hooks!.fire('SubagentStart', { parentToolUseId: req.parentToolUseId }, hookCtx);

        let finalText = '';
        try {
          for await (const ev of sub.events()) {
            if (ev.type === 'assistant_text') finalText += ev.text;
            if (ev.type === 'turn_result') break;
            // Belt-and-suspenders: also poll abortSignal between events in case the SDK
            // swallowed the abort but the loop is still draining buffered events.
            if (req.abortSignal?.aborted) break;
          }
        } finally {
          if (req.abortSignal) req.abortSignal.removeEventListener('abort', onAbort);
          sub.dispose();
        }
        if (req.abortSignal?.aborted) throw new Error('AbortError: TaskStop');
        await hooks!.fire('SubagentStop', { parentToolUseId: req.parentToolUseId, finalText }, hookCtx);
        return finalText;
      });

      await hooks.fire('SessionStart', {}, hookCtx);

      // F9 engine parity: materialize workspace team-skills onto the skill_load filesystem at session
      // start (fire-and-forget — never block boot on the knowledge fetch). buildTurnHints also
      // refreshes per-turn, but seeding here means skill_list/skill_load see skills before the first
      // turn's hint runs. No-op for hosts without a skills source (tests, sub-agents, nomik-local).
      void engineHost().skills?.refreshWorkspaceSkills();
    }

    return {
      get busy() { return busy; },
      get lastUsed() { return lastUsed; },

      enqueue(turn: HostTurn) {
        busy = true;
        lastUsed = Date.now();
        tq.enqueue(turn);
      },

      interrupt() { interrupted = true; try { currentStream?.abort(); } catch { /* */ } },

      drainPending(): HostTurn[] {
        return tq.drain() as HostTurn[];
      },

      getHistory(): Anthropic.MessageParam[] {
        return [...messages];
      },

      dispose() {
        tq.dispose();
        engineHost().registerSpawner?.(null);
        for (const unsub of mcpUnsubs) { try { unsub(); } catch { /* */ } }
        mcpUnsubs.length = 0;
        if (hooks) hooks.fire('SessionEnd', { finalCostUsd: sessionCostUsd }, hookCtx).catch(() => { /* */ });
      },

      async *events(): AsyncGenerator<EngineEvent> {
        await ensureInit();
        let initEmitted = false;

        while (!tq.disposed) {
          const turn = (await tq.next()) as HostTurn | null;
          if (!turn || tq.disposed) break;

          // `content` is a string for every chat turn (unchanged path) and a
          // content-block array only for a voice_mode turn carrying an image
          // (WS5 PR2). `userText` is the plain-text projection the hooks +
          // budget-note logic operate on; for the array form it's the joined
          // text blocks (the image block has no text to surface to a hook).
          const turnContent = turn.message.content ?? '';
          const userText = typeof turnContent === 'string'
            ? turnContent
            : turnContent
                .filter((b): b is Anthropic.TextBlockParam => (b as { type?: string }).type === 'text')
                .map((b) => b.text)
                .join('\n');
          const turnStartCost = sessionCostUsd;
          // Per-turn reliability telemetry (M3/M6/M7/M8/M9). Reset each user-turn.
          const turnStartMs = Date.now();
          let ttftMs: number | undefined;
          let apiCalls = 0;
          let toolCalls = 0;
          let toolErrors = 0;
          // Streaming smoothness telemetry (Phase 0 of REPLY-FEEL P0 instrumentation). Populated by
          // streamReplyTurn's reportDeltaStats when ≥1 delta emitted; undefined for tool-only turns.
          let deltaGapP50Ms: number | undefined;
          let deltaGapP95Ms: number | undefined;
          let deltaGapP99Ms: number | undefined;
          let charsPerSec: number | undefined;
          // Server-tool container handle (BUG-D). When the model uses a container-backed server tool
          // (web_search_20260209 / web_fetch / code_execution), Anthropic runs it in a sandbox
          // container and returns its id on `response.container`. A follow-up create() in the same
          // turn (e.g. after a client tool_use like send_message) that carries the prior assistant
          // message's server-tool blocks MUST echo the container id, or the API 400s with
          // "container_id is required when there are pending tool uses generated by code execution".
          // Reset per user-turn so a long-expired id from an earlier turn is never reused.
          let containerId: string | undefined;
          // D-HEAL-4 output-truncation state — escalations/continuations/maxOutput, reset per user-turn.
          const truncState = freshTruncationState();
          // D-HEAL-14 recovery telemetry — provider retries this turn (truncations derive from truncState).
          let retries = 0;
          let overflowRetried = false; // D-HEAL-7: at most one force-compact + retry on context overflow
          let malformedRecoveries = 0; // D-HEAL-16: bounded prune→fresh on a residual malformed-request 400
          let malformedResponseRetries = 0; const MAX_MALFORMED_RESPONSE_RETRIES = 2; // bounded re-issue when the provider streams unparseable output

          const submitOut = await hooks!.fire('UserPromptSubmit', { userText }, hookCtx);
          if (submitOut.block) {
            yield {
              type: 'turn_result',
              subtype: 'error',
              costUsd: 0,
              sessionCostUsd,
              error: `prompt blocked by hook: ${submitOut.reason ?? 'no reason'}`,
            };
            busy = false;
            continue;
          }

          // activememory-3 / context-cache-1: the activeMemory hook's injectedContext is MUTATING
          // per-turn context (it changes every memory-bearing turn). Per the codebase invariant it
          // must ride the USER turn (like budgetNote / skillLine / connectorLine), NOT the cached
          // system block — concatenating it onto the system prefix re-charges the whole 1h
          // system+tools cache on exactly the turns recall fires. So effectiveSystem stays === the
          // stable systemPrompt (cacheable), and the recall is wrapped into a <recall>…</recall>
          // block prepended to the per-turn user content below.
          const effectiveSystem = systemPrompt;
          const recallBlock = submitOut.injectedContext
            ? `<recall>\n${submitOut.injectedContext}\n</recall>`
            : '';
          // D-PROMPT-1: split the system into a shared-base cache block (a cross-agent cacheable
          // prefix — every agent on the key shares one entry) + the per-agent tail, when the base
          // is present and is the prefix. Two 1h breakpoints; with the tools cacheTail + the 5m
          // message tip that's the 4-breakpoint Anthropic max. Empty tail → base-only (single block);
          // no base / non-prefix (sub-agents) → single block, identical to prior behavior.
          // PERF-DEEP §5.9 — cache by identity. systemBase + cache_control shape is invariant for
          // the session; only effectiveSystem varies (and only when a hook injects context).
          let systemBlocks: Anthropic.TextBlockParam[];
          if (systemBlocksCache && systemBlocksCache.src === effectiveSystem) {
            systemBlocks = systemBlocksCache.blocks;
          } else {
            const tailAfterBase = systemBase && effectiveSystem.startsWith(systemBase)
              ? effectiveSystem.slice(systemBase.length)
              : null;
            systemBlocks = tailAfterBase !== null
              ? [
                  { type: 'text', text: systemBase!, cache_control: { type: 'ephemeral', ttl: '1h' } },
                  ...(tailAfterBase.trim()
                    ? [{ type: 'text' as const, text: tailAfterBase, cache_control: { type: 'ephemeral' as const, ttl: '1h' as const } }]
                    : []),
                ]
              : [{ type: 'text', text: effectiveSystem, cache_control: { type: 'ephemeral', ttl: '1h' } }];
            systemBlocksCache = { src: effectiveSystem, blocks: systemBlocks };
          }
          // D-HEAL-12: dynamic budget feedback — if the prior turn left context ≥70% full, remind the
          // agent to wrap up / write durable notes rather than starting large new work. Appended to the
          // USER turn (the cache tip), NOT the system block: caching is prefix-based, so mutating the
          // system block here would invalidate the whole 1h system+tools prefix at exactly the
          // high-context moment when a re-charge is most expensive.
          const budgetNote = lastContextPct >= 0.70
            ? `\n\n[system] Context is ~${Math.round(lastContextPct * 100)}% full — prefer to summarize, finish up, or save durable notes to a file now rather than starting large new work.`
            : '';
          // CR-active-connectors-in-turn-context / L-connector-reach-blind-on-noun-collision +
          // TL-skills-three-disconnected-stores: the connector-reach hint + the skills hint are both
          // built by the engine-agnostic buildTurnHints (F9 engine parity) so claude/gemini/openai
          // surface them identically. connectorLine is derived from the `<kind>_action` umbrella
          // tools already in the registry (no fetch); skillLine names the available team skills (and
          // its getSkillHint call triggers the only materialization refresh). Both ride the per-turn
          // USER message (cache-safe; never the cached system prefix); both '' when there's nothing
          // to surface → byte-for-byte unchanged for connector-less / skill-less sessions.
          const { connectorLine, skillLine, appliedSkills } = await (engineHost().skills?.buildTurnHints(
            registry ? registry.list().map((t) => t.name) : [],
            typeof userText === 'string' ? userText : '',
            { trustedAsk: turn.trustedAsk },
          ) ?? Promise.resolve({ connectorLine: '', skillLine: '', appliedSkills: [] }));
          // GATE: a string turn pushes `connectorLine + userText + budgetNote` (the
          // connectorLine is '' when nothing is bound, so the byte-for-byte path is
          // preserved for connector-less sessions). The content-block array (voice_mode +
          // image, PR2) prepends the connector hint as a leading text block.
          // Order: connector hint + the ACTUAL ask first (kept prominent), then the matched skill's
          // rules as the FINAL instruction (recency), then the budget note.
          // recallBlock (activeMemory injectedContext, wrapped in <recall>…</recall>) is prepended:
          // it's prior context the agent should hold BEFORE the ask, and riding the user turn keeps
          // the 1h system+tools cache byte-stable across memory-bearing turns (activememory-3).
          if (typeof turnContent === 'string') {
            messages.push({ role: 'user', content: (recallBlock ? `${recallBlock}\n\n` : '') + connectorLine + userText + (skillLine ? `\n\n${skillLine}` : '') + budgetNote });
          } else {
            messages.push({
              role: 'user',
              content: [
                ...(recallBlock ? [{ type: 'text' as const, text: recallBlock }] : []),
                ...(connectorLine ? [{ type: 'text' as const, text: connectorLine }] : []),
                ...turnContent,
                ...(skillLine ? [{ type: 'text' as const, text: skillLine }] : []),
                ...(budgetNote ? [{ type: 'text' as const, text: budgetNote }] : []),
              ],
            });
          }
          // Surface the influence-path skills this turn (the inline-pushed RULES the agent now follows
          // by construction) so the chat reply shows "skill used" — the worker stamps thread/run on this
          // event exactly like tool_use, and the trace tracker binds it to this turn.
          for (const s of appliedSkills) yield { type: 'skill_applied', skill: s.name, title: s.title };

          // 🧭 AUTO MODEL ROUTING — pick THIS turn's model + reasoning effort once, before the
          // tool loop (the model stays stable across the turn's tool iterations so the prompt cache
          // and thinking-block continuity hold within the turn; escalation rides the NEXT turn via
          // the prior-outcome signals). Off ⇒ reasoningParams stays {} and model is the pinned value.
          let reasoningParams: Record<string, unknown> = {};
          let lastRouteEffort: string | undefined;
          let lastRouteReason: string | undefined;
          if (router) {
            const signals = extractSignals({
              text: userText,
              turnIndex: turnCount,
              priorToolDepth: prevToolDepth,
              contextPct: lastContextPct,
              recentTruncation: prevTruncated,
              recentToolErrors: prevToolErrors,
              recentRetries: prevRetries,
              priorReasoningRatio: prevReasoningRatio,
            });
            // L2 micro-classifier (first turn, gated): one cheap call to the lane's fast model,
            // folded into the router as a FLOOR. Hard-bounded by CLASSIFY_TIMEOUT_MS and falls back
            // to the deterministic L1 router on any error/timeout (best-effort, never blocks a turn).
            if (shouldClassify(signals)) {
              try {
                const req = buildClassifyRequest(userText);
                const classified = await Promise.race([
                  client.messages.create({
                    model: ladderFor(sessionProvider, model).fast,
                    max_tokens: req.maxTokens,
                    system: req.system,
                    messages: [{ role: 'user', content: req.user }],
                  }),
                  new Promise<null>((resolve) => setTimeout(() => resolve(null), CLASSIFY_TIMEOUT_MS)),
                ]);
                if (classified && 'content' in classified) {
                  const txt = classified.content
                    .map((b) => (b.type === 'text' ? b.text : ''))
                    .join('');
                  const parsed = parseClassification(txt);
                  if (parsed) router.noteClassifier(parsed.tier, parsed.effortFloor);
                }
              } catch { /* classifier is best-effort — L1 covers it */ }
            }
            const decision = router.route(signals);
            model = decision.model;
            lastRouteEffort = decision.effort;
            lastRouteReason = decision.reason;
            reasoningParams = reasoningParamsFor({ wire: 'anthropic', provider: sessionProvider, model, decision });
            // 🧭 Record the routed model on the in-flight run context so asTools stamps it onto this
            // turn's send_message/say replies (the model badge on agent-initiated messages).
            setCurrentModel(threadId, model, decision.effort);
            // Observability: the routed model is already attributed per-call via the llm_call event's
            // `model` field; effort + reason ride the llm_call event below (no user-facing pollution).
          }

          let iterError: string | null = null;
          let iter = 0;
          // TOOL-ECONOMICS Phase 0 analytics-v1 — turn-scoped capture (§0.9).
          // All free at the points they're captured (in-scope at the iter loop sites).
          let bytesCatalogFirst: number | undefined;
          let bytesHistoryFirst: number | undefined;
          let bytesSystemFirst: number | undefined;
          let bytesTurnFirst: number | undefined;
          let textBlockCount = 0;
          let toolUseBlockCount = 0;
          let historyRepairedCount = 0;
          // TOOL-ECONOMICS Phase 3 — per-event sequencing counters scoped to this turn.
          let callSeq = 0;
          let toolSeq = 0;
          // 🧠 Revealed-reasoning accumulators (self-aware routing) — summed across the turn's tool loop;
          // resolved to a 0..1 ratio at turn end → next turn's `priorReasoningRatio` signal.
          let turnReasoningChars = 0;
          let turnOutputTokens = 0;
          for (iter = 0; iter < maxTurns; iter++) {
            if (interrupted) {
              yield {
                type: 'turn_result',
                subtype: 'interrupt',
                costUsd: sessionCostUsd - turnStartCost,
                sessionCostUsd,
                latencyMs: Date.now() - turnStartMs,
                ttftMs, apiCalls, toolCalls, toolErrors,
                deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec,
                // TOOL-ECONOMICS Phase 0 — analytics carry-through on early interrupt.
                bytesCatalog: bytesCatalogFirst, bytesHistory: bytesHistoryFirst,
                bytesSystem: bytesSystemFirst, bytesTurn: bytesTurnFirst,
                iterCount: iter,
                ceremonyRatio: (textBlockCount + toolUseBlockCount) > 0
                  ? Math.round((toolUseBlockCount / (textBlockCount + toolUseBlockCount)) * 1000) / 1000
                  : undefined,
                historyRepairedCount,
              };
              interrupted = false;
              iterError = 'interrupted';
              break;
            }

            // D-HEAL-1/15 (before-send guard, the guarantee): never send an orphan tool_use NOR a
            // tool_use referencing a now-unavailable tool (connector rename/revoke). Passing the live
            // tool-name set enables tool-reference reconciliation (degrade gone-tool calls to text).
            // No-op on a clean history; heals in place when it isn't so the next save is clean too.
            {
              const g = anthropicHistoryGuard.repair(messages, new Set(registry!.list().map((t) => t.name)));
              if (g.repaired || g.dropped || g.reconciled) {
                messages.length = 0;
                messages.push(...g.messages);
                historyRepairedCount++;
                // D-HEAL-14: surface the self-heal (Sentry + UI) — an unbricked thread is observable.
                yield { type: 'history_repaired', repaired: g.repaired, dropped: g.dropped, reconciled: g.reconciled };
              }
            }

            let response: Anthropic.Message;
            try {
              // D-RFS-1 token streaming: messages.stream() so the send_message reply field streams out
              // as `assistant_delta` (REPLY-FEEL §2). finalMessage() returns the SAME Anthropic.Message
              // the non-streaming path returned, so every block / tool-loop / telemetry line below is
              // unchanged. The shared streamReplyTurn driver owns retry + breaker + coalescing + barge-in;
              // claudeReplyDeltas is just the SDK-specific event walk.
              const streamParams = {
                model,
                max_tokens: truncState.maxOutput,
                system: systemBlocks,
                tools: registry!.toApiSchema({
                  cacheTail: { type: 'ephemeral', ttl: '1h' },
                  // Pass the Set directly (PERF-HOT-PATH §5.4) — registry's cache
                  // keys on Set identity. eagerSet is reassigned (never mutated in
                  // place) inside reconcileMcpTools, so identity check is sound.
                  ...(deferActive ? { eager: eagerSet! } : {}),
                }) as Anthropic.ToolUnion[],
                messages: withTipCache(messages),
                // 🧭 AUTO MODEL ROUTING — provider-correct reasoning knobs for this turn
                // (Anthropic: output_config.effort + thinking:{type:'adaptive'}; empty for Haiku /
                // DeepSeek-compat / pinned mode). The call-site cast below forwards these even on SDK
                // versions whose static types predate output_config.
                ...reasoningParams,
                // Reuse the server-tool container across this turn's calls (BUG-D).
                ...(containerId ? { container: containerId } : {}),
              };
              // TOOL-ECONOMICS Phase 0 — capture FIRST-CALL bytes (per resolved ASK).
              // All four values measure ALREADY-ASSEMBLED objects via Buffer.byteLength
              // on JSON.stringify, sub-µs per call. The capture happens once per turn at
              // iter===0 so subsequent iterations (which carry larger conversation history)
              // don't pollute the cost-event row with iteration-dependent values.
              if (iter === 0) {
                try {
                  bytesCatalogFirst = Buffer.byteLength(JSON.stringify(streamParams.tools));
                  bytesHistoryFirst = Buffer.byteLength(JSON.stringify(streamParams.messages));
                  bytesSystemFirst = Buffer.byteLength(JSON.stringify(streamParams.system));
                  const lastUser = streamParams.messages[streamParams.messages.length - 1];
                  bytesTurnFirst = typeof lastUser?.content === 'string'
                    ? Buffer.byteLength(lastUser.content)
                    : Buffer.byteLength(JSON.stringify(lastUser?.content ?? ''));
                } catch { /* in-scope sub-µs; tolerate the off chance of a cyclic ref */ }
              }
              // The Tool Search Tool + defer_loading require the advanced-tool-use beta. Only send
              // the header when we're actually deferring tools.
              const reqOpts = deferActive ? { headers: { 'anthropic-beta': 'advanced-tool-use-2025-11-20' } } : undefined;
              // TOOL-ECONOMICS Phase 3 — per-call timing for the analytics_llm_call_event emission below.
              const callStartMs = Date.now();
              const callStartedIso = new Date(callStartMs).toISOString();
              let callTtftMs: number | undefined;
              const thisCallSeq = callSeq++;
              response = yield* streamReplyTurn(
                {
                  breakerKey: `claude:${model}`,
                  onRetry: () => { retries += 1; },
                  setStream: (s) => { currentStream = s; },
                  isInterrupted: () => interrupted,
                  markTtft: () => {
                    if (ttftMs === undefined) ttftMs = Date.now() - turnStartMs;
                    if (callTtftMs === undefined) callTtftMs = Date.now() - callStartMs;
                  },
                  reportDeltaStats: (s) => {
                    deltaGapP50Ms = s.gapMs.p50;
                    deltaGapP95Ms = s.gapMs.p95;
                    deltaGapP99Ms = s.gapMs.p99;
                    charsPerSec = s.spanMs > 0 ? Math.round((1000 * s.charsTotal) / s.spanMs) : 0;
                  },
                },
                {
                  open: () => client.messages.stream(streamParams as Parameters<typeof client.messages.stream>[0], reqOpts),
                  deltas: claudeReplyDeltas,
                  final: (s) => s.finalMessage(),
                },
              );
              // TOOL-ECONOMICS Phase 3 — emit per-HTTP-call analytics event. All fields free
              // at this point (response.usage parsed in-line above; byte sizes via Buffer
              // on already-serialized objects sub-µs each). engine='claude', provider auto-resolved
              // by the worker from engine name; the worker fills mode/runId/agentId.
              {
                const callEndedMs = Date.now();
                const reqBytes = Buffer.byteLength(JSON.stringify(streamParams));
                const respBytes = Buffer.byteLength(JSON.stringify(response));
                const cacheRead = response.usage.cache_read_input_tokens ?? 0;
                const cacheCreation = response.usage.cache_creation_input_tokens ?? 0;
                // 🧠 Self-aware routing: accumulate the model's revealed reasoning this turn. Anthropic
                // folds thinking into output_tokens; thinking text ≈ chars/4 tokens (resolved at turn end).
                turnOutputTokens += response.usage.output_tokens ?? 0;
                for (const b of response.content) {
                  if (b.type === 'thinking' && typeof b.thinking === 'string') turnReasoningChars += b.thinking.length;
                }
                // TOOL-ECONOMICS Phase 3.5+ — read SDK-exposed Fetch Response headers
                // for provider_request_id + rate-limit telemetry. The Anthropic SDK's
                // MessageStream exposes `.response` (Fetch Response) + `.request_id` getters
                // after stream completion. All reads are sync property access; cost <1µs.
                let hdrs: Record<string, string | undefined> = {};
                let providerReqId: string | undefined;
                try {
                  const stream = currentStream as { response?: { headers?: unknown }; request_id?: string | null };
                  providerReqId = stream?.request_id ?? undefined;
                  hdrs = normalizeHeaders(stream?.response?.headers);
                  // Header-derived request id wins over the SDK getter (sometimes the SDK
                  // exposes neither; the headers version covers Vercel-fronted DeepSeek etc.)
                  providerReqId = extractProviderRequestId(hdrs) ?? providerReqId;
                } catch { /* observability is fire-and-forget */ }
                const rateLimits = extractRateLimitHeaders(hdrs);
                yield {
                  type: 'analytics_llm_call_event',
                  entry: {
                    turnSeq: 0,            // worker overwrites with session.turnSeq
                    callSeq: thisCallSeq,
                    iter,
                    engine: 'claude',
                    provider: sessionProvider,
                    model,
                    modelVersionReturned: response.model,
                    endpoint: 'messages',
                    mode: 'byok',          // worker overwrites with COST_MODE
                    ...(lastRouteEffort ? { effort: lastRouteEffort } : {}),
                    ...(lastRouteReason ? { routeReason: lastRouteReason } : {}),
                    requestBytes: reqBytes,
                    responseBytes: respBytes,
                    streamed: true,
                    streamAborted: false,
                    maxTokens: truncState.maxOutput,
                    nToolsOffered: streamParams.tools.length,
                    cacheBreakpoints: 4,   // D-CLI-6: system base + system tail + tools tail + message tip
                    cacheBlocksMarked: ['system_base', 'system_tail', 'tools_tail', 'tip'],
                    tokensInput: response.usage.input_tokens ?? 0,
                    tokensOutput: response.usage.output_tokens ?? 0,
                    tokensCacheRead: cacheRead,
                    tokensCacheWrite: cacheCreation,
                    tokensTotal: (response.usage.input_tokens ?? 0) + (response.usage.output_tokens ?? 0) + cacheRead + cacheCreation,
                    latencyMs: callEndedMs - callStartMs,
                    ttftMs: callTtftMs,
                    wallClockStartedAt: callStartedIso,
                    wallClockEndedAt: new Date(callEndedMs).toISOString(),
                    httpStatus: 200,
                    finishReason: response.stop_reason ?? undefined,
                    finishReasonRaw: response.stop_reason ?? undefined,
                    providerRequestId: providerReqId,
                    providerRegion: detectRegionFromHeaders(hdrs),
                    rateLimitRequestsRemaining: rateLimits.requestsRemaining,
                    rateLimitTokensRemaining: rateLimits.tokensRemaining,
                    rateLimitRequestsResetAfterSec: rateLimits.requestsResetAfterSec,
                    rateLimitTokensResetAfterSec: rateLimits.tokensResetAfterSec,
                    // ── Phase 3.5 LEARNING — reasoning content size ─────────
                    // Anthropic returns thinking blocks in response.content. Sum their
                    // text lengths. Cheap walk over already-parsed response.content.
                    ...(() => {
                      let chars = 0;
                      let truncated = false;
                      for (const block of response.content) {
                        if (block.type === 'thinking' && typeof block.thinking === 'string') {
                          chars += block.thinking.length;
                        }
                        if (block.type === 'redacted_thinking') truncated = true;
                      }
                      return chars > 0 || truncated
                        ? { reasoningChars: chars, reasoningTruncated: truncated }
                        : {};
                    })(),
                  },
                };
              }
            } catch (err) {
              // Barge-in / cancel aborted the in-flight stream → emit interrupt (the partial reply was
              // already streamed). Mirrors the top-of-loop interrupt check for between-turn cancels.
              if (interrupted) {
                yield {
                  type: 'turn_result',
                  subtype: 'interrupt',
                  costUsd: sessionCostUsd - turnStartCost,
                  sessionCostUsd,
                  latencyMs: Date.now() - turnStartMs,
                  ttftMs, apiCalls, toolCalls, toolErrors,
                deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec,
                  // TOOL-ECONOMICS Phase 0 — analytics carry-through on mid-stream interrupt.
                  bytesCatalog: bytesCatalogFirst, bytesHistory: bytesHistoryFirst,
                  bytesSystem: bytesSystemFirst, bytesTurn: bytesTurnFirst,
                  iterCount: iter,
                  ceremonyRatio: (textBlockCount + toolUseBlockCount) > 0
                    ? Math.round((toolUseBlockCount / (textBlockCount + toolUseBlockCount)) * 1000) / 1000
                    : undefined,
                  historyRepairedCount,
                };
                interrupted = false;
                iterError = 'interrupted';
                break;
              }
              iterError = err instanceof Error ? err.message : String(err);
              // D-HEAL-7: a context-overflow 400 → force observation-masking once + retry this turn.
              // The proactive 0.85 trigger runs at turn-END; a single long turn (e.g. reading a big
              // document) can overflow mid-loop, and an errored turn never compacts — so without this
              // every subsequent turn would re-overflow (a size-based bricked thread). Compacting here
              // also unsticks future turns.
              if (!overflowRetried && classifyFailure(err).class === 'context_overflow') {
                const w = contextWindowFor(model);
                const comp = maybeCompact(messages, { inputTokens: w, windowTokens: w, masker: anthropicMasker, keepRecent: 4 });
                if (comp.compacted) {
                  messages.length = 0; messages.push(...comp.messages);
                  overflowRetried = true;
                  yield { type: 'compacted', strategy: 'observation_mask', preTokens: comp.preTokens, postTokens: comp.postTokens, maskedCount: comp.maskedCount };
                  continue;
                }
              }
              // D-HEAL-16 (the liveness guarantee): a malformed-request 400 that survived the before-send
              // guard is a NOVEL cause — progressively prune the history and retry (last resort: a bare
              // user turn can't be malformed), so the thread never stays permanently bricked.
              if (classifyFailure(err).class === 'malformed_request' && malformedRecoveries < MAX_MALFORMED_RECOVERIES) {
                const before = messages.length;
                const pruned = pruneForRecovery(messages, malformedRecoveries, (m) =>
                  m.role === 'user' && (typeof m.content === 'string' || (Array.isArray(m.content) && m.content.some((b) => (b as { type?: string }).type === 'text'))));
                malformedRecoveries += 1;
                messages.length = 0; messages.push(...pruned);
                yield { type: 'history_repaired', repaired: 0, dropped: 0, reconciled: 0, pruned: before - pruned.length };
                continue;
              }
              // D-HEAL (malformed RESPONSE): the provider streamed unparseable output — finalMessage()'s
              // client-side JSON.parse threw (no HTTP status; common with DeepSeek's Anthropic-compat
              // endpoint). The history is CLEAN — the failed generation was never appended to `messages`
              // (we throw at finalMessage, before the response is pushed) — so re-issuing the SAME request
              // is safe and the model almost always emits valid JSON on retry. Only the never-committed
              // failed generation re-runs (prior tool-loop iterations are already in `messages`). Bounded
              // so a deterministic provider defect terminates rather than loops; surfaced via `retries`.
              // Without this the turn dies with subtype:'error' and the reply the operator saw stream live
              // silently vanishes (INCIDENT 2026-06-05).
              if (classifyFailure(err).class === 'malformed_response' && malformedResponseRetries < MAX_MALFORMED_RESPONSE_RETRIES) {
                malformedResponseRetries += 1;
                retries += 1;
                continue;
              }
              if (process.env.CLAUDE_ENGINE_DEBUG === '1') {
                console.error('[claude.engine] API call failed:', err);
              }
              yield {
                type: 'turn_result',
                subtype: 'error',
                costUsd: sessionCostUsd - turnStartCost,
                sessionCostUsd,
                error: iterError,
                latencyMs: Date.now() - turnStartMs,
                ttftMs, apiCalls, toolCalls, toolErrors,
                deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec,
                retries, truncations: truncState.escalations + truncState.continuations,
                // TOOL-ECONOMICS Phase 0 — analytics carry-through on API-call error.
                bytesCatalog: bytesCatalogFirst, bytesHistory: bytesHistoryFirst,
                bytesSystem: bytesSystemFirst, bytesTurn: bytesTurnFirst,
                iterCount: iter,
                ceremonyRatio: (textBlockCount + toolUseBlockCount) > 0
                  ? Math.round((toolUseBlockCount / (textBlockCount + toolUseBlockCount)) * 1000) / 1000
                  : undefined,
                historyRepairedCount,
              };
              break;
            }

            apiCalls++;
            if (ttftMs === undefined) ttftMs = Date.now() - turnStartMs; // first model response this turn
            // Capture the server-tool container so the next create() in this turn can reuse it (BUG-D).
            if (response.container?.id) containerId = response.container.id;

            if (!initEmitted) {
              initEmitted = true;
              sessionId = sessionId || response.id;
              const total = registry!.size();
              const eagerCount = deferActive
                ? registry!.list().filter((t) => t.serverTool === true || eagerSet!.has(t.name)).length
                : total;
              yield {
                type: 'session_init',
                sessionId,
                model: response.model,
                tools: total,
                eagerTools: eagerCount,
                deferredTools: total - eagerCount,
              };
            }

            const turnCost = usdFrom(
              {
                inputTokens: response.usage.input_tokens,
                outputTokens: response.usage.output_tokens,
                // Prompt-caching: cache_read ~0.1x input, cache_creation ~1.25x input. Without
                // these fields every cached Claude turn undercounted cost on the ledger.
                cacheReadInputTokens: response.usage.cache_read_input_tokens,
                cacheCreationInputTokens: response.usage.cache_creation_input_tokens,
              },
              response.model,
            );
            sessionCostUsd += turnCost;

            // D-HEAL-4 truncation: if the turn hit the output cap, decide BEFORE persisting it.
            // 'escalate' discards this partial response and retries the SAME turn at a higher budget
            // (the tokens spent are already counted above); the other actions fall through to the
            // push + post-push handling below.
            let truncDecision: TruncationDecision | null = null;
            if (response.stop_reason === 'max_tokens') {
              const lastBlock = response.content[response.content.length - 1] as { type?: string } | undefined;
              truncDecision = decideTruncation(lastBlock?.type === 'tool_use', truncState);
              if (truncDecision.action === 'escalate') continue;
            }

            for (const block of response.content) {
              if (block.type === 'text' && block.text?.trim()) {
                textBlockCount++;
                yield { type: 'assistant_text', text: block.text };
              }
              // Extended-thinking blocks (only present when the caller enabled thinking) — surface
              // them as a first-class event so reasoning is observable + feed-anchorable (§8).
              if (block.type === 'thinking' && block.thinking?.trim()) {
                yield { type: 'thinking', text: block.thinking };
              }
              if (block.type === 'tool_use') {
                toolUseBlockCount++;
                yield { type: 'tool_use', tool: normalizeToolName(block.name), input: block.input };
              }
              // Anthropic server tools (web_search / web_fetch / code_execution) run INLINE: they
              // arrive as a `server_tool_use` block + a matching `*_tool_result` block in the SAME
              // response, and the model keeps generating (stop_reason stays 'end_turn'), so the
              // client-tool loop below never sees them. Surface both as tool_use / tool_result so
              // the trace records the research instead of silently swallowing it — a turn that only
              // researched would otherwise show `tools: 0` and an empty, non-expandable trace.
              // (BUG-B / ENGINE-TELEMETRY-PARITY.md). The model's `<cite>` citation markup in the
              // accompanying text is stripped client-side in ChatMarkdown (BUG-A).
              if (block.type === 'server_tool_use') {
                toolCalls++;
                yield { type: 'tool_use', tool: normalizeToolName(block.name), input: block.input };
              }
              if (block.type === 'web_search_tool_result' || block.type === 'web_fetch_tool_result') {
                const r = serverToolResultSummary(block.content);
                if (!r.ok) toolErrors++;
                yield {
                  type: 'tool_result',
                  tool: block.type === 'web_fetch_tool_result' ? 'WebFetch' : 'WebSearch',
                  toolUseId: block.tool_use_id,
                  ok: r.ok,
                  content: truncateForEvent(r.text),
                };
              }
            }

            messages.push({ role: 'assistant', content: response.content });

            // D-HEAL-4 truncation recovery (post-push). escalate was already handled above.
            if (truncDecision) {
              if (truncDecision.action === 'continue_text') {
                // Truncated prose → ask the model to continue exactly where it left off, then loop.
                messages.push({ role: 'user', content: CONTINUE_TEXT_PROMPT });
                continue;
              }
              if (truncDecision.action === 'synthesize_and_continue') {
                // Escalation exhausted on a truncated tool-call → loop so the before-send guard
                // answers the orphan with a synthetic is_error and the model can adapt (no orphan persists).
                continue;
              }
              // 'accept' → fall through; the stop_reason !== 'tool_use' branch yields max_tokens + breaks.
            }

            // D-HEAL-5: a server-tool turn that paused mid-flight (web_search/web_fetch/code_execution
            // hit the internal iteration cap) must be RESUBMITTED to continue, not treated as done. The
            // assistant content is already pushed above and the container id is reused (BUG-D), so just
            // loop — the next create() carries the paused turn and the model continues. Bounded by maxTurns.
            if (response.stop_reason === 'pause_turn') continue;

            if (response.stop_reason !== 'tool_use') {
              const cacheRead = response.usage.cache_read_input_tokens ?? 0;
              const cacheCreation = response.usage.cache_creation_input_tokens ?? 0;
              const contextTokens = (response.usage.input_tokens ?? 0) + cacheRead + cacheCreation;
              const cacheInput = cacheRead + cacheCreation;
              const contextPct = Math.round((contextTokens / contextWindowFor(model)) * 1000) / 1000;
              lastContextPct = contextPct; // D-HEAL-12: feeds next turn's budget reminder
              // D-HEAL-13: near the window, elide old tool-result bodies so the NEXT turn has headroom.
              // Triggered high (0.85) to preserve the prompt cache; heals in place so the save is compacted.
              const comp = maybeCompact(messages, { inputTokens: contextTokens, windowTokens: windowForModel(model), masker: anthropicMasker });
              if (comp.compacted) {
                messages.length = 0;
                messages.push(...comp.messages);
                yield { type: 'compacted', strategy: 'observation_mask', preTokens: comp.preTokens, postTokens: comp.postTokens, maskedCount: comp.maskedCount };
              }
              // TOOL-ECONOMICS Phase 0 — ceremony ratio = tool_use blocks / (tool_use + text)
              // across all iters of the turn. Undefined when neither was emitted (e.g. a
              // pure-thinking turn) so the cost-event row stores NULL.
              const blockDenom = textBlockCount + toolUseBlockCount;
              const ceremonyRatio = blockDenom > 0
                ? Math.round((toolUseBlockCount / blockDenom) * 1000) / 1000
                : undefined;
              yield {
                type: 'turn_result',
                subtype: mapStopReason(response.stop_reason),
                costUsd: sessionCostUsd - turnStartCost,
                sessionCostUsd,
                usage: response.usage,
                cacheReadTokens: cacheRead,
                cacheCreationTokens: cacheCreation,
                latencyMs: Date.now() - turnStartMs,
                ttftMs,
                apiCalls,
                toolCalls,
                toolErrors,
                contextTokens,
                contextPct,
                cacheHitRate: cacheInput > 0 ? Math.round((cacheRead / cacheInput) * 1000) / 1000 : 0,
                retries, truncations: truncState.escalations + truncState.continuations,
                deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec,
                // ── Phase 0 analytics-v1 carry-through ─────────────────────────
                bytesCatalog: bytesCatalogFirst,
                bytesHistory: bytesHistoryFirst,
                bytesSystem: bytesSystemFirst,
                bytesTurn: bytesTurnFirst,
                iterCount: iter,
                ceremonyRatio,
                historyRepairedCount,
              };
              break;
            }

            const toolUses = response.content.filter(
              (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
            );
            // TOOL-ECONOMICS Phase 3 — per-tool execution timing. Parallel execution
            // so we measure each via Promise.all's settled timestamps.
            const toolStartMs = toolUses.map(() => Date.now());
            // SEQUENTIAL-MESSAGES-SAY-TOOL.md §9 — deterministic side-effect ORDER. A turn's tool batch
            // runs in parallel (Promise.all) for speed, but parallel execution races the async side
            // effects — most visibly, ≥2 messages to one conversation render out of order (their
            // publishInbox calls + the concurrent runtime-api relay race the stream seq the UI sorts by).
            // Principle: a turn's WRITES run in the model's emitted (block) order; pure READS still
            // parallelize. We classify with the SAME `readOnlyHint` annotation the engine already uses for
            // tool_class (~:1092), kept populated by the test:tool-annotations-coverage CI gate — so there
            // is NO hand-maintained tool list to drift. Serialize only when ≥2 writes are present (a lone
            // write can't be misordered; all-read batches stay fully parallel).
            const isWriteTool = (tu: Anthropic.ToolUseBlock) => registry!.get(tu.name)?.annotations?.readOnlyHint !== true;
            const serializeBatch = toolUses.filter(isWriteTool).length >= 2;
            let executed: Awaited<ReturnType<typeof executeToolUse>>[];
            if (serializeBatch) {
              executed = [];
              for (const tu of toolUses) {
                executed.push(await executeToolUse(tu, registry!, hooks!, hookCtx, threadId));
              }
            } else {
              executed = await Promise.all(
                toolUses.map((tu) => executeToolUse(tu, registry!, hooks!, hookCtx, threadId)),
              );
            }
            const toolEndMs = Date.now();
            // Surface each tool OUTPUT (not just the call) so the feed shows what came back (§2.4
            // gap). Truncated in the event; the full result stays in the persisted transcript (Q3).
            for (let i = 0; i < executed.length; i++) {
              const tr = executed[i].anthropic;
              const sc = executed[i].structuredContent;
              toolCalls++;
              const isErr = tr.is_error === true;
              if (isErr) toolErrors++;
              // D-HEAL-9: if this tool keeps failing / looping, append a grounded nudge (real error +
              // count) to the result the model reads next — "try something else", not blind reflection.
              const obs = toolTracker.observe(toolUses[i].name, toolUses[i].input, isErr, toolResultText(tr.content));
              if (obs.nudge) tr.content = appendNudge(tr.content, obs.nudge);
              // Phase 6.5 — forward structuredContent on the EngineEvent so worker.log captures the
              // typed payload (UIs can render rich widgets; activity tap can introspect without
              // re-parsing the text content).
              yield {
                type: 'tool_result',
                tool: normalizeToolName(toolUses[i].name),
                toolUseId: toolUses[i].id,
                ok: !isErr,
                content: truncateForEvent(toolResultText(tr.content)),
                ...(sc !== undefined ? { structuredContent: sc } : {}),
              };

              // TOOL-ECONOMICS Phase 3 — emit per-tool analytics event. All fields
              // are in-scope at this point. Worker maps tool→source/class and fills
              // mode/runId. Annotations from the registered Tool definition.
              {
                const toolDef = registry!.list().find((t) => t.name === toolUses[i].name);
                const ann = toolDef?.annotations ?? {
                  readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
                };
                const inputJson = JSON.stringify(toolUses[i].input);
                const outputStr = toolResultText(tr.content);
                yield {
                  type: 'analytics_tool_event',
                  entry: {
                    turnSeq: 0,             // worker overwrites with session.turnSeq
                    callSeq: callSeq - 1,   // the call that produced this tool_use
                    toolSeq: toolSeq++,
                    toolName: normalizeToolName(toolUses[i].name),
                    toolSource: 'engine',   // worker remaps from registry-tag if known
                    toolClass: ann.readOnlyHint ? 'read' : 'write',
                    mcpServerName: 'mcp-agent-server',  // worker may override if known
                    annotations: ann,
                    execMs: Math.max(0, toolEndMs - toolStartMs[i]),
                    ok: !isErr,
                    isError: isErr,
                    inputBytes: Buffer.byteLength(inputJson),
                    outputBytes: Buffer.byteLength(outputStr),
                    structured: sc !== undefined,
                    engine: 'claude',
                    model,
                    mode: 'byok',           // worker overwrites with COST_MODE
                    // Phase 3.5 LEARNING — args-shape SHA (PII-safe args clustering).
                    inputArgsShapeSha: computeArgsShapeSha(toolUses[i].input),
                  },
                };
              }
            }

            messages.push({ role: 'user', content: executed.map((e) => e.anthropic) });
          }

          if (iter >= maxTurns && !iterError) {
            yield {
              type: 'turn_result',
              subtype: 'max_turns',
              costUsd: sessionCostUsd - turnStartCost,
              sessionCostUsd,
              error: `max_turns (${maxTurns}) reached`,
              latencyMs: Date.now() - turnStartMs,
              ttftMs, apiCalls, toolCalls, toolErrors,
              // TOOL-ECONOMICS Phase 0 — analytics carry-through on max_turns saturation.
              bytesCatalog: bytesCatalogFirst, bytesHistory: bytesHistoryFirst,
              bytesSystem: bytesSystemFirst, bytesTurn: bytesTurnFirst,
              iterCount: iter,
              ceremonyRatio: (textBlockCount + toolUseBlockCount) > 0
                ? Math.round((toolUseBlockCount / (textBlockCount + toolUseBlockCount)) * 1000) / 1000
                : undefined,
              historyRepairedCount,
            };
          }

          // 🧭 AUTO MODEL ROUTING — snapshot this turn's outcome as the NEXT turn's escalation
          // signals (agentic depth, truncation, tool errors, retries). Cheap; only meaningful in
          // auto mode but harmless otherwise.
          turnCount += 1;
          prevToolDepth = iter;
          prevTruncated = (truncState.escalations + truncState.continuations) > 0;
          prevToolErrors = toolErrors;
          prevRetries = retries;
          // 🧠 Resolve the model's revealed reasoning effort into the 0..1 signal that drives next
          // turn's self-aware routing. Anthropic has no separate reasoning count + folds thinking into
          // output_tokens → pass thinking-block chars/4 as the estimate (outputIncludesReasoning=true).
          prevReasoningRatio = reasoningRatio(turnReasoningChars / 4, turnOutputTokens, true);

          busy = false;
          // Persist with the current tool fingerprint so a future resume can verify the tool
          // surface is unchanged before trusting this history.
          const toolNames = registry!.list().map((t) => t.name);
          saveSession({ memDir: ENV_MEM_DIR, threadId, engine: 'claude' }, toolNames, messages).catch(() => { /* */ });
        }
      },
    };
  },
};

/** SDK-specific source for streamReplyTurn (D-RFS-2 reply-as-text, 2026-05-28): walk a Claude stream's
 *  text-block deltas, yielding each newly-generated character as the model writes its reply. The driver
 *  coalesces + emits assistant_delta.
 *
 *  Why text, not the send_message tool-arg: live-probe proved Anthropic streams `text_delta` smoothly
 *  across the generation window (real typewriter) but delivers tool-call `input_json_delta` in a terminal
 *  burst (no perceived streaming). Same on every provider that has text_delta. The D-RFS-1 implementation
 *  (walking input_json_delta for send_message's `message` field) is preserved in git history for
 *  archaeology; superseded by this version. See REPLY-FEEL-AND-STREAMING.md §2.1.
 *
 *  Tool-use blocks (read_channel, send_message-for-cross-channel, etc.) are inert here — the engine still
 *  yields tool_use events from the assembled response.content (see the post-stream loop), so tool execution
 *  is unchanged. Sub-agents that emit text blocks WILL stream, but the spawner consumes their `finalText`
 *  (the parent doesn't render sub-agent text), so sub-agent streaming is invisible to the channel UI. */
async function* claudeReplyDeltas(
  stream: ReturnType<Anthropic['messages']['stream']>,
): AsyncGenerator<string> {
  // Track the content-block index of the last yielded text_delta so we can
  // insert a paragraph break when the model emits a NEW text block after a
  // tool_use (or another text block). Without this, [text("On it…")] →
  // [tool_use(read_inbox)] → [text("Good — …")] concatenates as
  // "On it…notifications.Good — …" — no separator between the two utterances
  // in the streamed reply. The committed reply (assembled from response.content
  // server-side) already handles this; the streaming overlay didn't.
  let lastIndex: number | undefined;
  for await (const ev of stream) {
    if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta' && ev.delta.text) {
      if (lastIndex !== undefined && lastIndex !== ev.index) yield '\n\n';
      lastIndex = ev.index;
      yield ev.delta.text;
    }
  }
}

/** Phase 6.5 — return both the Anthropic ToolResultBlockParam (sent to the API) AND the optional
 *  `structuredContent` from the underlying ToolResult (forwarded to the EngineEvent for the
 *  worker.log + UI widgets). Anthropic's tool_result API doesn't accept JSON content blocks yet,
 *  so the text-content form is the back-compat fallback; structuredContent rides side-channel. */
interface ExecutedTool {
  anthropic: Anthropic.ToolResultBlockParam;
  structuredContent?: unknown;
}

async function executeToolUse(
  tu: Anthropic.ToolUseBlock,
  registry: ToolRegistry,
  hooks: HookRegistry,
  hookCtx: HookCtx,
  threadId: string,
): Promise<ExecutedTool> {
  const ctx: ToolCtx = {
    agentId: ENV_AGENT_ID,
    threadId,
    workspaceId: ENV_WORKSPACE_ID,
    toolUseId: tu.id,
    cwd: agentCwd(),
    memDir: ENV_MEM_DIR,
  };

  const pre = await hooks.fire('PreToolUse', { toolName: tu.name, toolInput: tu.input }, hookCtx);
  if (pre.permissionDecision === 'deny') {
    return {
      anthropic: {
        type: 'tool_result',
        tool_use_id: tu.id,
        content: pre.reason ?? `denied by hook`,
        is_error: true,
      },
    };
  }
  const effectiveInput = pre.transformedInput ?? tu.input;

  const result = await registry.execute(tu.name, effectiveInput, ctx);

  const post = await hooks.fire(
    'PostToolUse',
    { toolName: tu.name, toolInput: effectiveInput, toolResult: result },
    hookCtx,
  );
  const finalResult = post.transformedResult ?? result;

  return {
    anthropic: {
      type: 'tool_result',
      tool_use_id: tu.id,
      content: finalResult.content as Anthropic.ToolResultBlockParam['content'],
      ...(finalResult.isError ? { is_error: true as const } : {}),
    },
    ...(finalResult.structuredContent !== undefined ? { structuredContent: finalResult.structuredContent } : {}),
  };
}

/** Tag the last content block of the last message with cache_control: ephemeral (5m) — the
 *  conversation tip. Combined with the 1h breakpoint on tools + system, this is the layered
 *  caching pattern from D-CLI-6 (1h must appear BEFORE 5m, satisfied since system+tools cache
 *  before messages). Returns a new array — never mutates the input. */
function withTipCache(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  if (messages.length === 0) return messages;
  const last = messages[messages.length - 1];

  if (typeof last.content === 'string') {
    return [
      ...messages.slice(0, -1),
      {
        role: last.role,
        content: [{ type: 'text', text: last.content, cache_control: { type: 'ephemeral' } }],
      },
    ];
  }

  if (Array.isArray(last.content) && last.content.length > 0) {
    const blocks = last.content;
    const tip = blocks[blocks.length - 1];
    const taggedTip = { ...tip, cache_control: { type: 'ephemeral' as const } };
    return [
      ...messages.slice(0, -1),
      { role: last.role, content: [...blocks.slice(0, -1), taggedTip as typeof tip] },
    ];
  }

  return messages;
}

/** Flatten an Anthropic tool_result content (string | block[]) to plain text for the activity event. */
function toolResultText(content: Anthropic.ToolResultBlockParam['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === 'object' && 'text' in b ? String((b as { text?: unknown }).text ?? '') : JSON.stringify(b)))
      .join('\n');
  }
  return '';
}

// Summarize an Anthropic server-tool result block (web_search / web_fetch) for the trace's
// tool_result line. Success content is either an array of result blocks (web_search) or a single
// fetched-page block (web_fetch); errors are an object whose `type` ends in `_error`. (BUG-B)
function serverToolResultSummary(content: unknown): { ok: boolean; text: string } {
  if (Array.isArray(content)) {
    const titles = content
      .map((r) => (r && typeof r === 'object' && 'title' in r ? String((r as { title?: unknown }).title ?? '') : ''))
      .filter(Boolean);
    return { ok: true, text: `${content.length} result${content.length === 1 ? '' : 's'}${titles.length ? ': ' + titles.slice(0, 3).join(' · ') : ''}` };
  }
  if (content && typeof content === 'object') {
    const type = String((content as { type?: unknown }).type ?? '');
    if (type.endsWith('_error')) return { ok: false, text: `error: ${String((content as { error_code?: unknown }).error_code ?? type)}` };
    const url = (content as { url?: unknown }).url;
    return { ok: true, text: typeof url === 'string' ? `fetched ${url}` : 'fetched a page' };
  }
  return { ok: true, text: '' };
}

function mapStopReason(
  raw: Anthropic.Message['stop_reason'],
): 'success' | 'max_tokens' | 'refusal' | 'pause_turn' | 'error' {
  if (raw === 'end_turn') return 'success';
  if (raw === 'max_tokens') return 'max_tokens';
  if (raw === 'refusal') return 'refusal';
  if (raw === 'pause_turn') return 'pause_turn';
  return 'error';
}

function subAgentSystemPrompt(agentType: string, parentSystem: string): string {
  return [
    `You are a focused SUB-AGENT (type: "${agentType}") spawned by a parent agent. You have your`,
    `own context window — your tool calls + reasoning are NOT visible to the parent. You receive`,
    `ONE task in the user message; return ONLY your final answer (no preamble, no narration). The`,
    `parent uses your final text verbatim, so be complete but concise.`,
    ``,
    `Inherited operating principles from parent:`,
    parentSystem,
  ].join('\n');
}

export default claudeEngine;
export { withTipCache, mapStopReason, subAgentSystemPrompt };
