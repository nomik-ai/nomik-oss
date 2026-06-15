// Gemini engine — @google/genai adapter, brought to ISO-PERIMETER parity with claude.engine +
// codex.engine per the engine grand rule ([[feedback-engine-iso-perimeter]]). Same shared surface:
// per-session ToolRegistry (BUILT_IN_TOOLS + MCP via registerMcpTools, bare names), HookRegistry
// (defaultHooks + PreToolUse/PostToolUse), recursive sub-agent spawner, guarded session resume
// (sessionStore with the toolset fingerprint), and the explicit agentic tool loop.
//
// Deep-limit divergences (legit): Gemini has no Anthropic-style prompt-cache breakpoints, and its
// tool surface is expressed as functionDeclarations (OpenAPI-subset) rather than Anthropic tools[].
// We run the loop with `ai.models.generateContentStream` (NOT chats.sendMessage) so WE drive
// tool dispatch through the shared registry + hooks — no in-SDK automaticFunctionCalling.
// Streaming is D-RFS-2 iso-perimeter parity with claude/openai/codex (assistant_delta events).

import { GoogleGenAI } from '@google/genai';
import { LLM_REQUEST_TIMEOUT_MS } from './httpOptions';
import { streamReplyTurn } from './streamReply';
import {
  ToolRegistry,
  sanitizeSchemaForAnthropic,
  eagerToolNames,
  type ToolCtx,
} from '../tools';
import { engineHost } from '../host';
import { mcpServerAsTools, registerMcpTools, type McpServerSpec } from '../mcp';
import { HookRegistry, type HookCtx } from '../hooks';
import { normalizeToolName, truncateForEvent } from './types';
import { usdFrom } from './pricing';
import { turnMetricsFromUsage, reasoningRatio } from './usage';
import { createTurnQueue } from './queue';
import {
  detectProvider,
  normalizeHeaders,
  extractProviderRequestId,
  extractRateLimitHeaders,
  detectRegionFromHeaders,
} from './providers';
import { saveSession, loadSession } from './sessionStore';
import { geminiHistoryGuard } from '../resilience/historyGuard';
import { freshTruncationState, CONTINUE_TEXT_PROMPT, MAX_TEXT_CONTINUATIONS } from '../resilience/truncation';
import { ToolAdaptationTracker } from '../resilience/toolAdaptation';
import { maybeCompact, windowForModel, geminiMasker } from '../resilience/compaction';
import { classifyFailure } from '../resilience/classifyFailure';
import { pruneForRecovery, MAX_MALFORMED_RECOVERIES } from '../resilience/recover';
// Phase 3.5 LEARNING — args-shape SHA (PII-safe args clustering).
import { computeArgsShapeSha } from '../observability/argsShape';
// 🧭 AUTO MODEL ROUTING (docs/specs/AUTO-MODEL-ROUTING.md) — per-turn model + thinkingConfig budget
// on the Gemini wire. L1 heuristic router (the L2 classifier is claude-lane in v1).
import { createRouter, extractSignals, reasoningParamsFor, ladderFor, shouldClassify, buildClassifyRequest, parseClassification, type Router } from '../routing';
import { setCurrentModel } from '../runContext';
// 🧭 Hard cap on the optional L2 first-turn classifier call (shared default with claude.engine).
const CLASSIFY_TIMEOUT_MS = Number(process.env.AGENT_AUTO_CLASSIFIER_TIMEOUT_MS) || 2000;

const ENV_AGENT_ID = process.env.AGENT_ID || 'unknown-agent';
const ENV_WORKSPACE_ID = process.env.WORKSPACE_ID || 'unknown-workspace';
const ENV_MEM_DIR = process.env.AGENT_MEMORY || '/workspace/agent/workspace/.memory';
// Resolved live (not a frozen const) so the jail root tracks AGENT_CWD at tool-execution time —
// production sets AGENT_CWD once in the container (value identical to the old const); tests can
// point the file-tool jail at a temp workspace without racing module-load order.
const agentCwd = (): string => process.env.AGENT_CWD || '/workspace';
// Default to the 2026 reasoning-tier model (AGENT-EFFICIENCY §3 capability matrix). Speed-tier
// callers pass `model: 'gemini-3.5-flash'` (alias: `gemini-3-flash`) explicitly.
const DEFAULT_MODEL = 'gemini-3.1-pro';
const DEFAULT_MAX_TURNS = 100;

// Gemini Content/Part shapes (subset we use). Exported (type-only) for the shared historyGuard adapter.
export interface GeminiFunctionCall { id?: string; name?: string; args?: Record<string, unknown> }
export interface GeminiPart {
  text?: string;
  thought?: boolean; // when true + text present, this is a reasoning-summary part (includeThoughts)
  functionCall?: GeminiFunctionCall;
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
  // Server-tool parts (BUG-E parity): the model's inline code_execution surfaces as an
  // `executableCode` part + a matching `codeExecutionResult` part in the SAME response.
  executableCode?: { code?: string; language?: string };
  codeExecutionResult?: { outcome?: string; output?: string };
}
export interface GeminiContent { role: 'user' | 'model'; parts: GeminiPart[] }

interface OpenSessionOpts {
  threadId: string;
  systemPrompt: string;
  /** D-PROMPT-1 — shared-base prefix of systemPrompt. Gemini doesn't cache, so it ignores this and
   *  uses the full systemPrompt as-is; the field exists only for the worker's engine-blind call. */
  systemBase?: string;
  model?: string;
  mcp?: McpServerSpec[];
  resumeId?: string;
  history?: GeminiContent[];
  maxTurns?: number;
  apiKey?: string;
  /** Cross-engine parity: agent tier for eager-tool projection (default 'fleet'). Same shape as
   *  claude.engine. Without this, Gemini would send ALL ~60 tool schemas every request, past the
   *  empirical accuracy-drop threshold for tool selection. */
  /** Opaque kind hint forwarded to the host's eagerPolicy. */
  kind?: string;
  /** Opt in to Gemini's native server tools — google_search grounding + code_execution (the
   *  Gemini equivalent of claude's web_search/web_fetch). Off by default so a bare session doesn't
   *  pay the grounding meter; the worker flips it on for the fleet (agent-worker.ts makeSession). */
  serverTools?: boolean;
  /** 🧭 AUTO MODEL ROUTING — scale model (flash↔pro) + thinkingConfig budget per turn. */
  auto?: boolean;
  /** 🧭 'eco' = cost-minimizing bias; 'auto' (default) = balanced. Ignored unless `auto`. */
  routingMode?: 'auto' | 'eco';
  /** TEST SEAM (internal) — inject a fake GoogleGenAI client so the events() loop is testable
   *  without a real API key. Production never sets this. Propagated to sub-agents. */
  _client?: Pick<GoogleGenAI, 'models'>;
}

// `trustedAsk`: true iff the ask traces to human-authored intent (operator/workflow). Gates the skill
// INFLUENCE force-push (TL-skill-influence-push-confabulation-feedback-loop). Omitted ⇒ true.
interface HostTurn { type: 'user'; message: { role: 'user'; content: string }; trustedAsk?: boolean }

type EngineEvent =
  | { type: 'session_init'; sessionId?: string; model?: string; tools?: number }
  | { type: 'assistant_text'; text: string }
  | { type: 'assistant_delta'; text: string }  // D-RFS-2 token streaming — iso-perimeter parity with claude/openai/codex.
  | { type: 'thinking'; text: string; tokens?: number }
  | { type: 'tool_use'; tool: string; input: unknown }
  // A team skill governed this turn via the influence path (RULES inline-pushed) — surfaced as "skill
  // used" in the chat reply (parity with claude.engine.ts).
  | { type: 'skill_applied'; skill: string; title?: string }
  | { type: 'tool_result'; tool: string; toolUseId?: string; ok: boolean; content: string; structuredContent?: unknown }
  | { type: 'history_repaired'; repaired: number; dropped: number; reconciled: number; pruned?: number }
  | { type: 'compacted'; strategy: 'observation_mask'; preTokens: number; postTokens: number; maskedCount: number }
  // TOOL-ECONOMICS Phase 3 — per-event analytics (parity with claude.engine.ts).
  | { type: 'analytics_tool_event'; entry: import('../observability/analyticsEvents').ToolEventInput }
  | { type: 'analytics_llm_call_event'; entry: import('../observability/analyticsEvents').LlmCallEventInput }
  | {
      type: 'turn_result';
      subtype: 'success' | 'error' | 'interrupt' | 'max_turns';
      costUsd: number;
      sessionCostUsd?: number;
      error?: string;
      // Per-turn reliability telemetry (M3/M6/M7/M8/M9) — engine-iso-perimeter parity with
      // claude.engine.ts. All optional so an erroring turn can omit them; the worker's emit at
      // agent-worker.ts:513–520 only forwards defined fields.
      latencyMs?: number;
      ttftMs?: number;
      apiCalls?: number;
      toolCalls?: number;
      toolErrors?: number;
      contextTokens?: number;
      cacheHitRate?: number;
      retries?: number;      // D-HEAL-14 — transient-provider retries this turn
      truncations?: number;  // D-HEAL-14 — output-cap recoveries this turn (prose continuations)
      // Streaming smoothness telemetry (REPLY-FEEL P0). Undefined for tool-only turns.
      deltaGapP50Ms?: number;
      deltaGapP95Ms?: number;
      deltaGapP99Ms?: number;
      charsPerSec?: number;
      // ── TOOL-ECONOMICS Phase 0 analytics-v1 (docs/specs/TOOL-ECONOMICS.md §0.9) ──
      // Same shape as claude.engine.ts; engine-iso-perimeter parity. All optional.
      bytesCatalog?: number;
      bytesHistory?: number;
      bytesSystem?: number;
      bytesTurn?: number;
      iterCount?: number;
      ceremonyRatio?: number;
      historyRepairedCount?: number;
    };

const geminiEngine = {
  name: 'gemini' as const,

  openSession(opts: OpenSessionOpts) {
    const { threadId, systemPrompt, mcp = [], resumeId, maxTurns = DEFAULT_MAX_TURNS, serverTools = false } = opts;
    // 🧭 AUTO MODEL ROUTING — `model` is the LIVE request model (router reassigns per turn in auto
    // mode; constant pinned). Initial value anchors the lane + starting rung.
    let model = opts.model || DEFAULT_MODEL;
    const ai = opts._client ?? new GoogleGenAI({ apiKey: opts.apiKey || process.env.GOOGLE_API_KEY, httpOptions: { timeout: LLM_REQUEST_TIMEOUT_MS } });
    // TOOL-ECONOMICS Phase 3.5+ — per-session canonical provider. Default base = Google AI
    // Studio direct API. If GOOGLE_GENAI_USE_VERTEXAI or GOOGLE_CLOUD_PROJECT is set, the SDK
    // routes to Vertex AI (regional, separately quota'd) → tag as google-vertex.
    const sessionProvider = (process.env.GOOGLE_GENAI_USE_VERTEXAI === 'true' || !!process.env.GOOGLE_CLOUD_PROJECT)
      ? detectProvider(`https://${process.env.GOOGLE_CLOUD_LOCATION || 'us-central1'}-aiplatform.googleapis.com`)
      : detectProvider('https://generativelanguage.googleapis.com');

    // 🧭 AUTO MODEL ROUTING — per-session router (auto mode only). Off ⇒ null, byte-for-byte pinned.
    const router: Router | null = opts.auto ? createRouter({ provider: sessionProvider, anchorModel: model, mode: opts.routingMode }) : null;
    let prevToolDepth = 0;
    let prevTruncated = false;
    let prevToolErrors = 0;
    let prevRetries = 0;
    // 🧠 Revealed reasoning effort of the PRIOR turn (0..1) — the self-aware routing signal.
    let prevReasoningRatio = 0;
    let turnCount = 0;

    const tq = createTurnQueue();
    const toolTracker = new ToolAdaptationTracker(); // D-HEAL-9 per-session tool-failure/loop tracker
    const contents: GeminiContent[] = [...(opts.history ?? [])];
    let busy = false;
    let lastUsed = Date.now();
    let interrupted = false;
    // In-flight Gemini stream (D-RFS-2 parity). interrupt() aborts it for barge-in / cancel mid-generation.
    let currentStream: { abort: () => void } | null = null;
    let sessionCostUsd = 0;
    let lastContextPct = 0; // D-HEAL-12: prior turn's context-utilization → dynamic budget reminder
    let registry: ToolRegistry | null = null;
    let hooks: HookRegistry | null = null;
    let initEmitted = false;

    const hookCtx: HookCtx = { agentId: ENV_AGENT_ID, threadId, workspaceId: ENV_WORKSPACE_ID, engine: 'gemini' };

    async function ensureInit(): Promise<void> {
      if (registry) return;

      registry = new ToolRegistry();
      registry.registerAll([...engineHost().builtinTools]);

      const mcpToolSets = await Promise.all(mcp.map(async (spec) => {
        try {
          return await mcpServerAsTools(spec);
        } catch (err) {
          console.error(
            `[gemini.engine] MCP server '${spec.name}' failed to connect after retries — ` +
            `agent ${ENV_AGENT_ID} runs WITHOUT its tools this session: ${err instanceof Error ? err.message : String(err)}`,
          );
          return [];
        }
      }));
      for (const set of mcpToolSets) registerMcpTools(registry, set, 'gemini.engine');

      if (contents.length === 0 && !resumeId) {
        const toolNames = registry.list().map((t) => t.name);
        const resumed = await loadSession<GeminiContent>(
          { memDir: ENV_MEM_DIR, threadId, engine: 'gemini' },
          toolNames,
          {
            // D-HEAL-1: full pairing repair (not just trailing) — heals an orphan functionCall anywhere.
            trimTrailingOrphan: ((m: GeminiContent[]) => geminiHistoryGuard.repair(m).messages) as <T>(m: T[]) => T[],
            onDiscard: (reason) => console.error(`[gemini.engine] resume discarded for thread ${threadId}: ${reason}`),
          },
        );
        if (resumed) contents.push(...resumed);
      }

      hooks = new HookRegistry();
      hooks.registerAll(engineHost().makeHooks(ENV_MEM_DIR));

      // Phase 9 (AGENT-TOOL-PLANE.md §9): req.abortSignal from Agent({async:true}) → TaskStop
      // wires to sub.interrupt() so TaskStop actually aborts the sub-session. Same shape as
      // claude.engine.ts spawner. Belt-and-suspenders: abort listener + per-iteration check.
      engineHost().registerSpawner?.(async (req) => {
        const sub = geminiEngine.openSession({
          threadId: `${threadId}.sub.${req.parentToolUseId}`,
          systemPrompt: `[SUB-AGENT type="${req.agentType}"] ${systemPrompt}`,
          model,
          mcp,
          maxTurns: 50,
          apiKey: opts.apiKey,
          serverTools, // inherit native-server-tool access into sub-agents
          _client: opts._client,
        });
        sub.enqueue({ type: 'user', message: { role: 'user', content: req.prompt } });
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
      // start (fire-and-forget — never block boot on the knowledge fetch), exactly like claude.engine.
      // No-op when WORKSPACES_API_URL/WORKSPACE_ID are unset (tests, sub-agents).
      void engineHost().skills?.refreshWorkspaceSkills();
    }

    return {
      get busy() { return busy; },
      get lastUsed() { return lastUsed; },
      enqueue(turn: HostTurn) { busy = true; lastUsed = Date.now(); tq.enqueue(turn); },
      interrupt() { interrupted = true; try { currentStream?.abort(); } catch { /* */ } },
      drainPending(): HostTurn[] { return tq.drain() as HostTurn[]; },
      getHistory(): GeminiContent[] { return [...contents]; },
      dispose() {
        tq.dispose();
        engineHost().registerSpawner?.(null);
        if (hooks) hooks.fire('SessionEnd', { finalCostUsd: sessionCostUsd }, hookCtx).catch(() => { /* */ });
      },

      async *events(): AsyncGenerator<EngineEvent> {
        await ensureInit();

        while (!tq.disposed) {
          const turn = (await tq.next()) as HostTurn | null;
          if (!turn || tq.disposed) break;

          const userText = turn.message.content ?? '';
          const turnStartCost = sessionCostUsd;
          // Per-turn reliability telemetry (M3/M6/M7/M8/M9). Reset each user-turn so it can ride
          // every turn_result branch below (success / error / interrupt / max_turns).
          const turnStartMs = Date.now();
          let ttftMs: number | undefined;
          let apiCalls = 0;
          let toolCalls = 0;
          let toolErrors = 0;
          let contextTokens = 0;
          let cacheHitRate = 0;
          // D-HEAL-4 output-truncation state — Gemini's output budget is dynamic (no cap set), so we
          // don't escalate a cap; we use this only to bound truncated-prose continuations.
          const truncState = freshTruncationState();
          let retries = 0; // D-HEAL-14 recovery telemetry — provider retries this turn
          let overflowRetried = false; // D-HEAL-7: at most one force-compact + retry on overflow
          let malformedRecoveries = 0; // D-HEAL-16: bounded prune→fresh on a residual malformed-request 400
          let malformedResponseRetries = 0; const MAX_MALFORMED_RESPONSE_RETRIES = 2; // bounded re-issue when the provider streams unparseable output
          // Streaming smoothness telemetry (REPLY-FEEL P0); populated by streamReplyTurn.reportDeltaStats.
          let deltaGapP50Ms: number | undefined;
          let deltaGapP95Ms: number | undefined;
          let deltaGapP99Ms: number | undefined;
          let charsPerSec: number | undefined;

          const submitOut = await hooks!.fire('UserPromptSubmit', { userText }, hookCtx);
          if (submitOut.block) {
            yield { type: 'turn_result', subtype: 'error', costUsd: 0, sessionCostUsd, error: `prompt blocked by hook: ${submitOut.reason ?? 'no reason'}`, latencyMs: Date.now() - turnStartMs, ttftMs, apiCalls, toolCalls, toolErrors, deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec };
            busy = false;
            continue;
          }
          // activememory-3 / context-cache-1 (engine parity): the activeMemory recall is MUTATING
          // per-turn context — it must ride the USER turn (like budgetNote / skillLine / connectorLine),
          // not the systemInstruction. Keep effectiveSystem === the stable systemPrompt and wrap the
          // recall into a <recall>…</recall> block prepended to the per-turn user part below.
          const effectiveSystem = systemPrompt;
          const recallBlock = submitOut.injectedContext ? `<recall>\n${submitOut.injectedContext}\n</recall>` : '';

          // D-HEAL-12: dynamic budget reminder on the USER tip when the prior turn left context ≥70% full.
          const budgetNote = lastContextPct >= 0.70
            ? `\n\n[system] Context is ~${Math.round(lastContextPct * 100)}% full — prefer to summarize, finish up, or save durable notes to a file now rather than starting large new work.`
            : '';
          // F9 engine parity: the same connector-reach + skills hints claude.engine surfaces, built by
          // the engine-agnostic buildTurnHints. Both '' when there's nothing to surface → byte-for-byte
          // unchanged for connector-less / skill-less sessions. Order matches claude: connector hint +
          // the ACTUAL ask first (prominent), then the matched skill's rules as the final instruction
          // (recency), then the budget note. Rides the per-turn USER part (Gemini doesn't cache).
          const { connectorLine, skillLine, appliedSkills } = await (engineHost().skills?.buildTurnHints(
            registry!.list().map((t) => t.name),
            userText,
            { trustedAsk: turn.trustedAsk },
          ) ?? Promise.resolve({ connectorLine: '', skillLine: '', appliedSkills: [] }));
          contents.push({ role: 'user', parts: [{ text: (recallBlock ? `${recallBlock}\n\n` : '') + connectorLine + userText + (skillLine ? `\n\n${skillLine}` : '') + budgetNote }] });
          // Surface this turn's influence-path skills (parity with claude.engine.ts) — worker stamps
          // thread/run so the trace tracker binds "skill used" to this turn's reply.
          for (const s of appliedSkills) yield { type: 'skill_applied', skill: s.name, title: s.title };

          // 🧭 AUTO MODEL ROUTING — pick this turn's model + thinking budget once, before the tool
          // loop (stable across iterations). Off ⇒ reasoningParams {} (default thinkingConfig holds).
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
            // L2 micro-classifier (first turn, gated) — one cheap generateContent on the lane's fast
            // model, folded as a FLOOR; bounded by CLASSIFY_TIMEOUT_MS, degrades to L1 on any error.
            if (shouldClassify(signals)) {
              try {
                const req = buildClassifyRequest(userText);
                const classified = await Promise.race([
                  ai.models.generateContent({
                    model: ladderFor(sessionProvider, model).fast,
                    contents: [{ role: 'user', parts: [{ text: req.user }] }] as Parameters<typeof ai.models.generateContent>[0]['contents'],
                    config: { systemInstruction: req.system, maxOutputTokens: Math.max(req.maxTokens, 16) },
                  }),
                  new Promise<null>((resolve) => setTimeout(() => resolve(null), CLASSIFY_TIMEOUT_MS)),
                ]);
                const txt = (classified as { text?: string } | null)?.text ?? '';
                const parsed = parseClassification(typeof txt === 'string' ? txt : '');
                if (parsed) router.noteClassifier(parsed.tier, parsed.effortFloor);
              } catch { /* classifier is best-effort — L1 covers it */ }
            }
            const decision = router.route(signals);
            model = decision.model;
            lastRouteEffort = decision.effort;
            lastRouteReason = decision.reason;
            reasoningParams = reasoningParamsFor({ wire: 'gemini', provider: sessionProvider, model, decision });
            setCurrentModel(threadId, model, decision.effort); // 🧭 stamp routed model for send_message/say
          }

          let iterError: string | null = null;
          let iter = 0;
          // TOOL-ECONOMICS Phase 0 analytics-v1 — turn-scoped capture (§0.9), parity with
          // claude.engine.ts + openaiCompat.ts.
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
          let turnReasoningTokens = 0;
          let turnOutputTokens = 0;
          const computeCeremony = () => (textBlockCount + toolUseBlockCount) > 0
            ? Math.round((toolUseBlockCount / (textBlockCount + toolUseBlockCount)) * 1000) / 1000
            : undefined;
          for (iter = 0; iter < maxTurns; iter++) {
            if (interrupted) {
              yield { type: 'turn_result', subtype: 'interrupt', costUsd: sessionCostUsd - turnStartCost, sessionCostUsd, latencyMs: Date.now() - turnStartMs, ttftMs, apiCalls, toolCalls, toolErrors, contextTokens, cacheHitRate, deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec,
                bytesCatalog: bytesCatalogFirst, bytesHistory: bytesHistoryFirst, bytesSystem: bytesSystemFirst, bytesTurn: bytesTurnFirst,
                iterCount: iter, ceremonyRatio: computeCeremony(), historyRepairedCount };
              interrupted = false; iterError = 'interrupted'; break;
            }

            // D-HEAL-1/15 before-send guard: no orphan functionCall, and no functionCall referencing a
            // now-unavailable tool (connector rename/revoke) — the live tool-name set enables reconcile.
            {
              const g = geminiHistoryGuard.repair(contents, new Set(registry!.list().map((t) => t.name)));
              if (g.repaired || g.dropped || g.reconciled) {
                contents.length = 0; contents.push(...g.messages);
                historyRepairedCount++;
                yield { type: 'history_repaired', repaired: g.repaired, dropped: g.dropped, reconciled: g.reconciled }; // D-HEAL-14
              }
            }

            let response: ReturnType<GeminiAbortableStream['final']>;
            try {
              // D-RFS-2 token streaming (engine-iso-perimeter): generateContentStream so the model's
              // text emerges as `assistant_delta` events for a live typewriter feel. The shared
              // streamReplyTurn driver owns retry + breaker + coalescing + barge-in (D-HEAL-7/8);
              // geminiReplyDeltas is the SDK-specific chunk walk + final-response synthesis.
              const params = {
                model,
                contents: contents as unknown as Parameters<typeof ai.models.generateContentStream>[0]['contents'],
                config: {
                  systemInstruction: effectiveSystem,
                  // Cross-engine parity: apply eager filter (AGENT-TOOL-PLANE.md). Gemini has no
                  // native defer_loading primitive — deferred tools simply not sent.
                  tools: toGeminiTools(registry!, serverTools, eagerToolNames(registry!.list().map((t) => t.name), opts.kind)),
                  // Return reasoning summaries so thinking is observable (the model thinks + bills
                  // regardless — includeThoughts only surfaces it; no extra cost). Budget stays
                  // dynamic (model default) — we don't cap how much it reasons.
                  thinkingConfig: { includeThoughts: true },
                  // 🧭 AUTO MODEL ROUTING — override thinkingConfig with the routed budget when auto
                  // mode is on (low→512, medium→4096, high→dynamic, max→24576); {} otherwise.
                  ...reasoningParams,
                },
              };
              // TOOL-ECONOMICS Phase 0 — FIRST-CALL bytes (§0.9, parity with claude/openaiCompat).
              // Gemini: system is config.systemInstruction; contents[] = history + latest user turn.
              if (iter === 0) {
                try {
                  bytesCatalogFirst = Buffer.byteLength(JSON.stringify(params.config.tools));
                  bytesSystemFirst = Buffer.byteLength(effectiveSystem || '');
                  const historyOnly = contents.slice(0, -1);
                  bytesHistoryFirst = Buffer.byteLength(JSON.stringify(historyOnly));
                  const lastTurn = contents[contents.length - 1];
                  bytesTurnFirst = Buffer.byteLength(JSON.stringify(lastTurn?.parts ?? ''));
                } catch { /* sub-µs */ }
              }
              // TOOL-ECONOMICS Phase 3 — per-call timing for analytics_llm_call_event emission below.
              const callStartMs = Date.now();
              const callStartedIso = new Date(callStartMs).toISOString();
              let callTtftMs: number | undefined;
              const thisCallSeq = callSeq++;
              response = yield* streamReplyTurn(
                {
                  breakerKey: `gemini:${model}`,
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
                  open: () => new GeminiAbortableStream(ai.models.generateContentStream(params)),
                  deltas: geminiReplyDeltas,
                  final: (s) => Promise.resolve(s.final()),
                },
              );
              // TOOL-ECONOMICS Phase 3 — emit per-HTTP-call analytics event.
              {
                const callEndedMs = Date.now();
                const reqBytes = Buffer.byteLength(JSON.stringify(params));
                const respBytes = Buffer.byteLength(JSON.stringify(response));
                const usageMeta = (response as { usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number; thoughtsTokenCount?: number } }).usageMetadata;
                const tokensIn = usageMeta?.promptTokenCount ?? 0;
                const tokensOut = usageMeta?.candidatesTokenCount ?? 0;
                const cachedTokens = usageMeta?.cachedContentTokenCount ?? 0;
                // 🧠 Self-aware routing: accumulate revealed reasoning vs output. Gemini reports
                // thoughts SEPARATELY from candidate output, so the turn-end ratio uses thoughts/(thoughts+output).
                turnReasoningTokens += usageMeta?.thoughtsTokenCount ?? 0;
                turnOutputTokens += tokensOut;
                const finishReason = (response.candidates?.[0] as { finishReason?: string } | undefined)?.finishReason;
                // TOOL-ECONOMICS Phase 3.5+ — Gemini SDK exposes responseId on the final response.
                // No direct Fetch headers surface, so rate-limit + region remain NULL (the panel
                // shows "—" rather than fake zeroes). agent_region still flows from worker env below.
                const geminiRespId = (response as { responseId?: string }).responseId;
                yield {
                  type: 'analytics_llm_call_event',
                  entry: {
                    turnSeq: 0,
                    callSeq: thisCallSeq,
                    iter,
                    engine: 'gemini',
                    provider: sessionProvider,
                    model,
                    endpoint: 'generateContent',
                    mode: 'byok',
                    ...(lastRouteEffort ? { effort: lastRouteEffort } : {}),
                    ...(lastRouteReason ? { routeReason: lastRouteReason } : {}),
                    requestBytes: reqBytes,
                    responseBytes: respBytes,
                    streamed: true,
                    streamAborted: false,
                    nToolsOffered: (params.config.tools?.[0] as { functionDeclarations?: unknown[] } | undefined)?.functionDeclarations?.length ?? 0,
                    tokensInput: tokensIn,
                    tokensOutput: tokensOut,
                    tokensCacheRead: cachedTokens,
                    tokensTotal: tokensIn + tokensOut,
                    latencyMs: callEndedMs - callStartMs,
                    ttftMs: callTtftMs,
                    wallClockStartedAt: callStartedIso,
                    wallClockEndedAt: new Date(callEndedMs).toISOString(),
                    httpStatus: 200,
                    finishReason,
                    finishReasonRaw: finishReason,
                    providerRequestId: geminiRespId,
                    // providerRegion / rateLimit* intentionally undefined — Gemini SDK doesn't surface them
                  },
                };
              }
            } catch (err) {
              // Barge-in / cancel aborted the in-flight stream → emit interrupt (partial already streamed).
              if (interrupted) {
                yield {
                  type: 'turn_result',
                  subtype: 'interrupt',
                  costUsd: sessionCostUsd - turnStartCost,
                  sessionCostUsd,
                  latencyMs: Date.now() - turnStartMs,
                  ttftMs, apiCalls, toolCalls, toolErrors, contextTokens, cacheHitRate,
                  deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec,
                  // TOOL-ECONOMICS Phase 0 — analytics carry-through on mid-stream interrupt.
                  bytesCatalog: bytesCatalogFirst, bytesHistory: bytesHistoryFirst,
                  bytesSystem: bytesSystemFirst, bytesTurn: bytesTurnFirst,
                  iterCount: iter, ceremonyRatio: computeCeremony(), historyRepairedCount,
                };
                interrupted = false;
                iterError = 'interrupted';
                break;
              }
              iterError = err instanceof Error ? err.message : String(err);
              // D-HEAL-7: context-overflow → force observation-masking once + retry (else an overflowed
              // thread re-overflows every turn — a size-based bricked thread).
              if (!overflowRetried && classifyFailure(err).class === 'context_overflow') {
                const w = windowForModel(model);
                const comp = maybeCompact(contents, { inputTokens: w, windowTokens: w, masker: geminiMasker, keepRecent: 4 });
                if (comp.compacted) {
                  contents.length = 0; contents.push(...comp.messages);
                  overflowRetried = true;
                  yield { type: 'compacted', strategy: 'observation_mask', preTokens: comp.preTokens, postTokens: comp.postTokens, maskedCount: comp.maskedCount };
                  continue;
                }
              }
              // D-HEAL-16 (liveness guarantee): residual malformed-request 400 → progressively prune
              // the history and retry (last resort: a bare user turn can't be malformed).
              if (classifyFailure(err).class === 'malformed_request' && malformedRecoveries < MAX_MALFORMED_RECOVERIES) {
                const before = contents.length;
                const pruned = pruneForRecovery(contents, malformedRecoveries, (c) => c.role === 'user' && (c.parts ?? []).some((p) => p.text !== undefined));
                malformedRecoveries += 1;
                contents.length = 0; contents.push(...pruned);
                yield { type: 'history_repaired', repaired: 0, dropped: 0, reconciled: 0, pruned: before - pruned.length };
                continue;
              }
              // D-HEAL (malformed RESPONSE): the provider streamed unparseable output and a client-side
              // parse threw (no HTTP status). History is clean (the failed generation was never appended),
              // so re-issue the SAME request — bounded so a deterministic defect terminates. Surfaced via
              // `retries`. Without this a transient provider defect kills the turn and the reply vanishes.
              if (classifyFailure(err).class === 'malformed_response' && malformedResponseRetries < MAX_MALFORMED_RESPONSE_RETRIES) {
                malformedResponseRetries += 1;
                retries += 1;
                continue;
              }
              if (process.env.GEMINI_ENGINE_DEBUG === '1') console.error('[gemini.engine] API call failed:', err);
              yield { type: 'turn_result', subtype: 'error', costUsd: sessionCostUsd - turnStartCost, sessionCostUsd, error: iterError, latencyMs: Date.now() - turnStartMs, ttftMs, apiCalls, toolCalls, toolErrors, contextTokens, cacheHitRate, retries, truncations: truncState.escalations + truncState.continuations, deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec,
                bytesCatalog: bytesCatalogFirst, bytesHistory: bytesHistoryFirst, bytesSystem: bytesSystemFirst, bytesTurn: bytesTurnFirst,
                iterCount: iter, ceremonyRatio: computeCeremony(), historyRepairedCount };
              break;
            }

            apiCalls++;
            // ttftMs is now stamped by streamReplyTurn's markTtft on first delta (D-RFS-2). For a
            // tool-only turn that emits no text, ttftMs stays undefined — same shape as claude/openai.

            if (!initEmitted) {
              initEmitted = true;
              yield { type: 'session_init', sessionId: response.responseId, model, tools: registry!.size() };
            }

            sessionCostUsd += usdFrom(response.usageMetadata, model);
            const metrics = turnMetricsFromUsage(response.usageMetadata);
            contextTokens = metrics.contextTokens;
            cacheHitRate = metrics.cacheHitRate;
            { const w = windowForModel(model); lastContextPct = w > 0 ? contextTokens / w : 0; } // D-HEAL-12

            // Walk the raw parts to surface (a) reasoning-summary thoughts (§8) and (b) the model's
            // inline code_execution — executableCode + codeExecutionResult parts — as tool_use /
            // tool_result events, the Gemini analogue of claude's server_tool_use surfacing (BUG-B).
            // Without this, code_execution research is invisible in the trace.
            const rawParts = (response.candidates?.[0]?.content?.parts ?? []) as GeminiPart[];
            for (const p of rawParts) {
              if (p.thought && p.text?.trim()) yield { type: 'thinking', text: p.text };
              if (p.executableCode?.code) {
                toolCalls++;
                yield { type: 'tool_use', tool: 'code_execution', input: { code: p.executableCode.code, language: p.executableCode.language } };
              }
              if (p.codeExecutionResult) {
                const ok = (p.codeExecutionResult.outcome ?? 'OUTCOME_OK') === 'OUTCOME_OK';
                if (!ok) toolErrors++;
                yield { type: 'tool_result', tool: 'code_execution', ok, content: truncateForEvent(p.codeExecutionResult.output ?? '') };
              }
            }
            // google_search grounding ran server-side if groundingMetadata is present — surface it as
            // a web_search tool_use so the trace records the research (queries when the SDK exposes them).
            const grounding = (response.candidates?.[0] as { groundingMetadata?: { webSearchQueries?: string[] } } | undefined)?.groundingMetadata;
            if (grounding) {
              toolCalls++;
              yield { type: 'tool_use', tool: 'web_search', input: { query: (grounding.webSearchQueries ?? []).join(' · ') } };
            }

            const text = response.text;
            if (text && text.trim()) {
              textBlockCount++;
              yield { type: 'assistant_text', text };
            }

            const calls = (response.functionCalls ?? []) as GeminiFunctionCall[];
            toolUseBlockCount += calls.length;
            const finishReason = (response.candidates?.[0] as { finishReason?: string } | undefined)?.finishReason;
            if (calls.length === 0) {
              // Record the model turn for resume continuity.
              if (text) contents.push({ role: 'model', parts: [{ text }] });
              // D-HEAL-4: truncated prose → ask the model to continue once, then loop (bounded).
              if (finishReason === 'MAX_TOKENS' && truncState.continuations < MAX_TEXT_CONTINUATIONS) {
                truncState.continuations += 1;
                contents.push({ role: 'user', parts: [{ text: CONTINUE_TEXT_PROMPT }] });
                continue;
              }
              // D-HEAL-13: near the window, elide old functionResponse bodies for the next turn.
              const comp = maybeCompact(contents, { inputTokens: contextTokens, windowTokens: windowForModel(model), masker: geminiMasker });
              if (comp.compacted) {
                contents.length = 0;
                contents.push(...comp.messages);
                yield { type: 'compacted', strategy: 'observation_mask', preTokens: comp.preTokens, postTokens: comp.postTokens, maskedCount: comp.maskedCount };
              }
              yield { type: 'turn_result', subtype: 'success', costUsd: sessionCostUsd - turnStartCost, sessionCostUsd, latencyMs: Date.now() - turnStartMs, ttftMs, apiCalls, toolCalls, toolErrors, contextTokens, cacheHitRate, retries, truncations: truncState.escalations + truncState.continuations, deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec,
                bytesCatalog: bytesCatalogFirst, bytesHistory: bytesHistoryFirst, bytesSystem: bytesSystemFirst, bytesTurn: bytesTurnFirst,
                iterCount: iter, ceremonyRatio: computeCeremony(), historyRepairedCount };
              break;
            }

            // Record the model's functionCall parts (+ any text) for history fidelity.
            const modelParts: GeminiPart[] = [];
            if (text) modelParts.push({ text });
            for (const c of calls) modelParts.push({ functionCall: c });
            contents.push({ role: 'model', parts: modelParts });

            // Emit tool_use events first (the generator can only yield from its own body, not
            // from inside the parallel map below).
            for (const c of calls) yield { type: 'tool_use', tool: normalizeToolName(c.name ?? ''), input: c.args ?? {} };
            // TOOL-ECONOMICS Phase 3 — per-tool execution timing (parallel dispatch).
            const toolStartMs = calls.map(() => Date.now());
            // Execute every functionCall through the shared registry + hooks (PARALLEL).
            const outcomes = await Promise.all(
              calls.map((c) => executeGeminiCall(c.name ?? '', c.args ?? {}, c.id, registry!, hooks!, hookCtx, threadId)),
            );
            const toolEndMs = Date.now();
            // Surface each tool OUTPUT (§2.4 gap), truncated for the event. outcomes[i] ↔ calls[i].
            for (let i = 0; i < outcomes.length; i++) {
              const fr = outcomes[i].part.functionResponse;
              if (!fr) continue;
              const resp = (fr.response ?? {}) as { result?: unknown; error?: unknown };
              const ok = !('error' in resp);
              toolCalls++;
              if (!ok) toolErrors++;
              const text = String(ok ? resp.result ?? '' : resp.error ?? '');
              // D-HEAL-9: grounded nudge into the functionResponse when a tool keeps failing/looping.
              const obs = toolTracker.observe(calls[i]?.name ?? '', calls[i]?.args ?? {}, !ok, text);
              if (obs.nudge) fr.response = ok ? { result: text + obs.nudge } : { error: text + obs.nudge };
              yield {
                type: 'tool_result',
                tool: normalizeToolName(fr.name),
                toolUseId: fr.id,
                ok,
                content: truncateForEvent(text + (obs.nudge ?? '')),
                ...(outcomes[i].structuredContent !== undefined ? { structuredContent: outcomes[i].structuredContent } : {}),
              };
              // TOOL-ECONOMICS Phase 3 — emit per-tool analytics event.
              {
                const toolName = normalizeToolName(fr.name);
                const toolDef = registry!.list().find((t) => t.name === toolName);
                const ann = toolDef?.annotations ?? {
                  readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
                };
                const inputJson = JSON.stringify(calls[i]?.args ?? {});
                yield {
                  type: 'analytics_tool_event',
                  entry: {
                    turnSeq: 0,
                    callSeq: callSeq - 1,
                    toolSeq: toolSeq++,
                    toolName,
                    toolSource: 'engine',
                    toolClass: ann.readOnlyHint ? 'read' : 'write',
                    mcpServerName: 'mcp-agent-server',
                    annotations: ann,
                    execMs: Math.max(0, toolEndMs - toolStartMs[i]),
                    ok,
                    isError: !ok,
                    inputBytes: Buffer.byteLength(inputJson),
                    outputBytes: Buffer.byteLength(text),
                    structured: outcomes[i].structuredContent !== undefined,
                    engine: 'gemini',
                    model,
                    mode: 'byok',
                    // Phase 3.5 LEARNING — args-shape SHA (PII-safe).
                    inputArgsShapeSha: computeArgsShapeSha(calls[i]?.args ?? {}),
                  },
                };
              }
            }

            contents.push({ role: 'user', parts: outcomes.map((o) => o.part) });
          }

          if (iter >= maxTurns && !iterError) {
            yield { type: 'turn_result', subtype: 'max_turns', costUsd: sessionCostUsd - turnStartCost, sessionCostUsd, error: `max_turns (${maxTurns}) reached`, latencyMs: Date.now() - turnStartMs, ttftMs, apiCalls, toolCalls, toolErrors, contextTokens, cacheHitRate, deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec,
              bytesCatalog: bytesCatalogFirst, bytesHistory: bytesHistoryFirst, bytesSystem: bytesSystemFirst, bytesTurn: bytesTurnFirst,
              iterCount: iter, ceremonyRatio: computeCeremony(), historyRepairedCount };
          }

          // 🧭 AUTO MODEL ROUTING — carry this turn's outcome into the next turn's signals.
          turnCount += 1;
          prevToolDepth = iter;
          prevTruncated = (truncState.escalations + truncState.continuations) > 0;
          prevToolErrors = toolErrors;
          prevRetries = retries;
          // 🧠 Resolve the model's revealed reasoning effort into the 0..1 signal that drives next
          // turn's self-aware routing. Gemini reports thoughts SEPARATELY from candidate output → false.
          prevReasoningRatio = reasoningRatio(turnReasoningTokens, turnOutputTokens, false);

          busy = false;
          const toolNames = registry!.list().map((t) => t.name);
          saveSession({ memDir: ENV_MEM_DIR, threadId, engine: 'gemini' }, toolNames, contents).catch(() => { /* */ });
        }
      },
    };
  },
};

// Phase 6.5 — returns the Gemini wire part AND the underlying MCP structuredContent (if any).
// Gemini's functionResponse schema is text-only at the model boundary, so structuredContent is
// observability-only here (forwarded to the tool_result EngineEvent → worker.log → traces) but not
// fed back to the model.
interface GeminiToolOutcome { part: GeminiPart; structuredContent?: unknown; }
async function executeGeminiCall(
  name: string,
  input: Record<string, unknown>,
  id: string | undefined,
  registry: ToolRegistry,
  hooks: HookRegistry,
  hookCtx: HookCtx,
  threadId: string,
): Promise<GeminiToolOutcome> {
  const ctx: ToolCtx = {
    agentId: ENV_AGENT_ID, threadId, workspaceId: ENV_WORKSPACE_ID,
    toolUseId: id ?? name, cwd: agentCwd(), memDir: ENV_MEM_DIR,
  };
  const pre = await hooks.fire('PreToolUse', { toolName: name, toolInput: input }, hookCtx);
  if (pre.permissionDecision === 'deny') {
    return { part: { functionResponse: { id, name, response: { error: pre.reason ?? 'denied by hook' } } } };
  }
  const effectiveInput = (pre.transformedInput ?? input) as Record<string, unknown>;
  const result = await registry.execute(name, effectiveInput, ctx);
  const post = await hooks.fire('PostToolUse', { toolName: name, toolInput: effectiveInput, toolResult: result }, hookCtx);
  const finalResult = post.transformedResult ?? result;
  const textOut = typeof finalResult.content === 'string'
    ? finalResult.content
    : finalResult.content.map((b) => ('text' in b ? b.text : JSON.stringify(b))).join('\n');
  return {
    part: { functionResponse: { id, name, response: finalResult.isError ? { error: textOut } : { result: textOut } } },
    ...(finalResult.structuredContent !== undefined ? { structuredContent: finalResult.structuredContent } : {}),
  };
}

/** registry → Gemini tools[]. The MCP/built-in tools become one `functionDeclarations` entry;
 *  Anthropic-hosted server tools (t.serverTool) are dropped (they're declared engine-side, not as
 *  function decls). When `serverTools` is on, append Gemini's OWN native server tools — google_search
 *  grounding + code_execution — as separate tools[] entries (the Gemini analogue of claude's
 *  web_search/web_fetch). Each native tool is its own `{ googleSearch }` / `{ codeExecution }` entry.
 *
 *  ⚠️ Live-verify caveat: older Gemini rejected combining functionDeclarations with built-in tools in
 *  one request. Gemini 2.0+ relaxed this; we target 3.1-pro, where the mix is expected to work — but
 *  this needs a live gemini turn to confirm. If the API 400s on the mix, the fallback is to send the
 *  native tools OR the function decls per request, not both. */
function toGeminiTools(
  registry: ToolRegistry,
  serverTools = false,
  eager?: ReadonlySet<string>,
): Array<Record<string, unknown>> {
  const decls = registry
    .list()
    .filter((t) => !t.serverTool)
    .filter((t) => !eager || eager.has(t.name))
    .map((t) => ({
      name: t.name,
      description: t.description,
      parameters: sanitizeSchemaForAnthropic(t.inputSchema) as Record<string, unknown>,
    }));
  const tools: Array<Record<string, unknown>> = decls.length ? [{ functionDeclarations: decls }] : [];
  // googleSearch grounding DROPPED — web search is now the agnostic in-process web_search tool (a
  // functionDeclaration above), so Gemini reaches the web the same way every engine does. We keep
  // codeExecution (a distinct capability, not a web tool). See AGNOSTIC-WEB-TOOLS-SPEC.md §5.7.
  if (serverTools) {
    tools.push({ codeExecution: {} });
  }
  return tools;
}

/** Trim a trailing model turn whose functionCall(s) never got a functionResponse — an orphaned
 *  call from a turn that errored mid-flight; Gemini rejects resuming it. */
function trimTrailingFunctionCall(contents: GeminiContent[]): GeminiContent[] {
  let end = contents.length;
  while (end > 0) {
    const last = contents[end - 1];
    const hasCall = last.role === 'model' && Array.isArray(last.parts) && last.parts.some((p) => p.functionCall);
    if (!hasCall) break;
    end -= 1;
  }
  return end === contents.length ? contents : contents.slice(0, end);
}

export default geminiEngine;
export { toGeminiTools, trimTrailingFunctionCall };

/** Synthesized "GenerateContentResponse"-like shape we hand back to the engine loop. Same field
 *  surface the non-streaming path used, so the downstream tool-call / thinking / grounding /
 *  finishReason / usageMetadata code is unchanged. */
interface GeminiAccumulated {
  responseId?: string;
  usageMetadata?: unknown;
  text?: string;
  functionCalls?: GeminiFunctionCall[];
  candidates: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
    groundingMetadata?: { webSearchQueries?: string[] };
  }>;
}

/** Abortable wrapper around `ai.models.generateContentStream`'s Promise<AsyncGenerator>. Walks the
 *  chunked stream, accumulating per-chunk additions (text deltas → reply; non-text parts → thinking
 *  + code_execution events; final-chunk metadata → usage/grounding/finishReason) into a synthesized
 *  GenerateContentResponse-shape `final()`. `abort()` flips a flag; the iterator's next chunk-pull
 *  throws and unwinds. D-RFS-2 iso-perimeter with claude/openai/codex. */
class GeminiAbortableStream {
  private aborted = false;
  private accumulated: {
    responseId?: string;
    usageMetadata?: unknown;
    text: string;
    parts: GeminiPart[];
    functionCalls: GeminiFunctionCall[];
    finishReason?: string;
    groundingMetadata?: { webSearchQueries?: string[] };
  } = { text: '', parts: [], functionCalls: [] };
  constructor(private readonly streamP: Promise<AsyncGenerator<unknown>>) {}
  abort() { this.aborted = true; }
  async *iterate(): AsyncGenerator<string> {
    const gen = await this.streamP;
    for await (const c of gen) {
      if (this.aborted) throw new Error('aborted by interrupt');
      const chunk = c as {
        responseId?: string;
        usageMetadata?: unknown;
        text?: string;
        functionCalls?: GeminiFunctionCall[];
        candidates?: Array<{
          content?: { parts?: GeminiPart[] };
          finishReason?: string;
          groundingMetadata?: { webSearchQueries?: string[] };
        }>;
      };
      if (this.accumulated.responseId === undefined && chunk.responseId) this.accumulated.responseId = chunk.responseId;
      if (chunk.usageMetadata) this.accumulated.usageMetadata = chunk.usageMetadata;
      const cand = chunk.candidates?.[0];
      if (cand?.finishReason) this.accumulated.finishReason = cand.finishReason;
      const newParts = cand?.content?.parts ?? [];
      for (const p of newParts) this.accumulated.parts.push(p);
      const fcs = chunk.functionCalls ?? [];
      for (const fc of fcs) this.accumulated.functionCalls.push(fc);
      const gm = cand?.groundingMetadata;
      if (gm) this.accumulated.groundingMetadata = gm;
      const delta = chunk.text;
      if (delta) { this.accumulated.text += delta; yield delta; }
    }
  }
  final(): GeminiAccumulated {
    return {
      responseId: this.accumulated.responseId,
      usageMetadata: this.accumulated.usageMetadata,
      text: this.accumulated.text,
      functionCalls: this.accumulated.functionCalls,
      candidates: [{
        content: { parts: this.accumulated.parts },
        finishReason: this.accumulated.finishReason,
        groundingMetadata: this.accumulated.groundingMetadata,
      }],
    };
  }
}

/** SDK-specific source for streamReplyTurn (D-RFS-2). Iso-perimeter with claudeReplyDeltas /
 *  openaiReplyDeltas — just walks chunks and yields the delta text; the driver coalesces + emits
 *  `assistant_delta`. */
async function* geminiReplyDeltas(stream: GeminiAbortableStream): AsyncGenerator<string> {
  yield* stream.iterate();
}
