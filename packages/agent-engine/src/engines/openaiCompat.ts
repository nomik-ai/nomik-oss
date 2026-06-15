// Shared OpenAI-chat-completions agentic loop — the ONE implementation behind BOTH the `codex`
// engine (cloud OpenAI / gpt-5-codex) and the `openai` engine (local/self-hosted vLLM·Ollama·LM
// Studio). Per the iso-perimeter grand rule ([[feedback-engine-iso-perimeter]]) these two engines
// MUST expose the same capability surface; they differ ONLY in config — so they share this loop and
// a fix to one is structurally a fix to both. Mirrors claude.engine's shape: per-session
// ToolRegistry + HookRegistry, recursive sub-agent spawner, robust MCP, guarded session resume.
//
// Both vLLM and Ollama speak OpenAI-compatible function calling + multi-turn (verified 2026-05),
// so the local hop is NOT tool-limited — the only legit divergence is COST: local servers don't
// bill, so the openai engine reports costUsd=0 (mode='local' in the ledger). That is the single
// `priced:false` knob below; everything else is identical to codex.
//
//   • OpenAI chat tool calls are stringified JSON in `tool_calls[].function.arguments` (vs
//     Anthropic's parsed `input`) — we JSON.parse before dispatch.
//   • Cost: OpenAI usage is `{prompt_tokens, completion_tokens}` — usdFrom handles the shape.

import OpenAI from 'openai';
import { LLM_REQUEST_TIMEOUT_MS, LLM_MAX_RETRIES } from './httpOptions';
import { saveSession, loadSession } from './sessionStore';
import {
  ToolRegistry,
  sanitizeSchemaForAnthropic,
  eagerToolNames,
  type ToolCtx,
} from '../tools';
import { engineHost } from '../host';
import { mcpServerAsTools, registerMcpTools, type McpServerSpec } from '../mcp';
import { HookRegistry, type HookCtx } from '../hooks';
import { openaiHistoryGuard } from '../resilience/historyGuard';
import { decideTruncation, freshTruncationState, CONTINUE_TEXT_PROMPT, type TruncationDecision } from '../resilience/truncation';
import { ToolAdaptationTracker, appendNudge } from '../resilience/toolAdaptation';
import { maybeCompact, windowForModel, openaiMasker } from '../resilience/compaction';
import { classifyFailure } from '../resilience/classifyFailure';
import { pruneForRecovery, MAX_MALFORMED_RECOVERIES } from '../resilience/recover';
import { normalizeToolName, truncateForEvent } from './types';
import { usdFrom } from './pricing';
import { turnMetricsFromUsage, reasoningRatio } from './usage';
import { createTurnQueue } from './queue';
import { streamReplyTurn } from './streamReply';
import {
  detectProvider,
  normalizeHeaders,
  extractProviderRequestId,
  extractRateLimitHeaders,
  detectRegionFromHeaders,
} from './providers';
// 🧭 AUTO MODEL ROUTING (docs/specs/AUTO-MODEL-ROUTING.md) — per-turn model + reasoning_effort
// on the OpenAI wire. L1 heuristic router (the L2 classifier is claude-lane in v1).
import { createRouter, extractSignals, reasoningParamsFor, ladderFor, shouldClassify, buildClassifyRequest, parseClassification, type Router } from '../routing';
import { setCurrentModel } from '../runContext';
// 🧭 Hard cap on the optional L2 first-turn classifier call (shared default with claude.engine).
const CLASSIFY_TIMEOUT_MS = Number(process.env.AGENT_AUTO_CLASSIFIER_TIMEOUT_MS) || 2000;
// Phase 3.5 LEARNING — args-shape SHA (PII-safe args clustering).
import { computeArgsShapeSha } from '../observability/argsShape';

const ENV_AGENT_ID = process.env.AGENT_ID || 'unknown-agent';
const ENV_WORKSPACE_ID = process.env.WORKSPACE_ID || 'unknown-workspace';
const ENV_MEM_DIR = process.env.AGENT_MEMORY || '/workspace/agent/workspace/.memory';
// Resolved live (not a frozen const) so the jail root tracks AGENT_CWD at tool-execution time —
// production sets AGENT_CWD once in the container (value identical to the old const); tests can
// point the file-tool jail at a temp workspace without racing module-load order.
const agentCwd = (): string => process.env.AGENT_CWD || '/workspace';
const DEFAULT_MAX_TURNS = 100;
// Output cap is per-turn + escalating — see resilience/truncation.ts (D-HEAL-4): starts at
// DEFAULT_MAX_OUTPUT (16384), raised on-demand to MAX_OUTPUT_CAP (32768) on a truncated call.

export interface OpenSessionOpts {
  threadId: string;
  systemPrompt: string;
  /** D-PROMPT-1 — shared-base prefix of systemPrompt. OpenAI-compat engines don't cache, so they
   *  ignore this and use the full systemPrompt as-is; the field exists only for the worker's
   *  engine-blind call. */
  systemBase?: string;
  model?: string;
  mcp?: McpServerSpec[];
  resumeId?: string;
  /** Cross-engine parity: agent tier for eager-tool projection (default 'fleet'). Same shape as
   *  claude.engine. Without this, OpenAI engines would send ALL ~60 tool schemas every request,
   *  past the empirical accuracy-drop threshold for tool selection. */
  /** Opaque kind hint forwarded to the host's eagerPolicy. */
  kind?: string;
  history?: OpenAI.Chat.ChatCompletionMessageParam[];
  maxTurns?: number;
  /** Override the OpenAI API key per-session — same DI pattern as claude.engine.apiKey. */
  apiKey?: string;
  /** Override the base URL. OpenAI-compatible servers (vLLM/Ollama/Together/Fireworks/...). */
  baseURL?: string;
  /** 🧭 AUTO MODEL ROUTING — scale model + reasoning_effort per turn within the provider ladder. */
  auto?: boolean;
  /** 🧭 'eco' = cost-minimizing bias; 'auto' (default) = balanced. Ignored unless `auto`. */
  routingMode?: 'auto' | 'eco';
  /** TEST SEAM (internal) — inject a fake OpenAI client so the events() loop is testable without a
   *  real API key. Production never sets this. Propagated to sub-agents. */
  _client?: Pick<OpenAI, 'chat'>;
}

export interface HostTurn {
  type: 'user';
  message: { role: 'user'; content: string };
  // Provenance: true iff the ask traces to human-authored intent (operator/workflow). Gates the
  // skill INFLUENCE force-push (TL-skill-influence-push-confabulation-feedback-loop). Omitted ⇒ true.
  trustedAsk?: boolean;
}

type EngineEvent =
  | { type: 'session_init'; sessionId?: string; model?: string; tools?: number }
  | { type: 'assistant_text'; text: string }
  // D-RFS-1 token streaming — incremental chars of the send_message reply field (REPLY-FEEL §2).
  | { type: 'assistant_delta'; text: string }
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
      subtype: 'success' | 'error' | 'interrupt' | 'max_tokens' | 'max_turns';
      costUsd: number;
      sessionCostUsd?: number;
      error?: string;
      usage?: OpenAI.CompletionUsage;
      // Per-turn reliability telemetry (M3/M6/M7/M8/M9) — engine-iso-perimeter parity with
      // claude.engine.ts. All optional; the worker forwards only defined fields.
      latencyMs?: number;
      ttftMs?: number;
      apiCalls?: number;
      toolCalls?: number;
      toolErrors?: number;
      contextTokens?: number;
      cacheHitRate?: number;
      retries?: number;      // D-HEAL-14 — transient-provider retries this turn
      truncations?: number;  // D-HEAL-14 — output-cap recoveries this turn
      // Streaming smoothness telemetry (REPLY-FEEL P0). Undefined for tool-only turns.
      deltaGapP50Ms?: number;
      deltaGapP95Ms?: number;
      deltaGapP99Ms?: number;
      charsPerSec?: number;
      // ── TOOL-ECONOMICS Phase 0 analytics-v1 (docs/specs/TOOL-ECONOMICS.md §0.9) ──
      // Same shape as claude.engine.ts; engine-iso-perimeter parity. All optional.
      bytesCatalog?: number;     // Buffer.byteLength of tools JSON at iter===0 (first call only)
      bytesHistory?: number;     // Buffer.byteLength of messages JSON at iter===0
      bytesSystem?: number;      // Buffer.byteLength of system blocks JSON at iter===0
      bytesTurn?: number;        // Buffer.byteLength of latest user content at iter===0
      iterCount?: number;        // final iter index
      ceremonyRatio?: number;    // tool_use blocks / (tool_use + text) over the turn, 0..1
      historyRepairedCount?: number; // count of history_repaired events fired this turn
    };

/** Config that distinguishes the two OpenAI-shaped engines. Everything NOT here is identical. */
export interface OpenAICompatConfig {
  /** Engine name — drives the cost-enum, the sessionStore namespace, hookCtx.engine, log prefix. */
  readonly name: string;
  /** Fallback model id when neither opts.model nor the env override is set. */
  readonly defaultModel: string;
  /** Env var consulted for the default model (openai: 'AGENT_MODEL'). */
  readonly modelEnvVar?: string;
  /** true → compute USD from the pricing table; false → 0 (local servers don't bill, mode='local'). */
  readonly priced: boolean;
  /** Env var consulted for the base URL (openai: 'OPENAI_BASE_URL'). */
  readonly baseURLEnvVar?: string;
  /** When true, a missing base URL is surfaced as a clear per-turn error (the local hop needs an
   *  endpoint). codex leaves this off — it defaults to the cloud OpenAI endpoint. */
  readonly requireBaseURL?: boolean;
  /** Fallback API key when none is configured (openai local servers usually ignore it). */
  readonly apiKeyFallback?: string;
}

export function makeOpenAICompatEngine(config: OpenAICompatConfig) {
  const DEBUG_ENV = `${config.name.toUpperCase()}_ENGINE_DEBUG`;
  const LOG = `[${config.name}.engine]`;

  const engine = {
    name: config.name,

    openSession(opts: OpenSessionOpts) {
      const {
        threadId,
        systemPrompt,
        mcp = [],
        resumeId,
        maxTurns = DEFAULT_MAX_TURNS,
      } = opts;
      // 🧭 AUTO MODEL ROUTING — `model` is the LIVE request model (router reassigns it per turn
      // in auto mode; constant in pinned mode). The initial value anchors the provider lane + rung.
      let model =
        opts.model || (config.modelEnvVar ? process.env[config.modelEnvVar] : undefined) || config.defaultModel;
      const baseURL = opts.baseURL || (config.baseURLEnvVar ? process.env[config.baseURLEnvVar] : undefined);
      const apiKey = opts.apiKey || process.env.OPENAI_API_KEY || config.apiKeyFallback;
      const client = opts._client ?? new OpenAI({ apiKey, baseURL, timeout: LLM_REQUEST_TIMEOUT_MS, maxRetries: LLM_MAX_RETRIES });
      // TOOL-ECONOMICS Phase 3.5+ — per-session canonical provider. The openaiCompat loop
      // serves OpenAI, vLLM, Ollama, OpenRouter, Together, Groq, Mistral, Fireworks,
      // Perplexity, Anyscale, DeepSeek (OpenAI-format) — detectProvider() reads the
      // operative baseURL and resolves the actual upstream. Falls back to `priced ? openai : self-hosted`.
      const sessionBaseURL = baseURL || (config.priced ? 'https://api.openai.com/v1' : '');
      const sessionProvider = sessionBaseURL
        ? detectProvider(sessionBaseURL)
        : (config.priced ? 'openai' : 'self-hosted');
      const missingEndpoint = Boolean(config.requireBaseURL) && !baseURL && !opts._client;

      // 🧭 AUTO MODEL ROUTING — per-session router (auto mode only). Off ⇒ null and the request is
      // byte-for-byte the pinned-model path. Prior-turn outcome feeds the next turn's escalation.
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
      const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
        { role: 'system', content: systemPrompt },
        ...(opts.history ?? []),
      ];
      let busy = false;
      let lastUsed = Date.now();
      let interrupted = false;
      // In-flight stream (D-RFS-1). interrupt() aborts it for barge-in / cancel mid-generation.
      let currentStream: { abort: () => void } | null = null;
      let sessionCostUsd = 0;
      let lastContextPct = 0; // D-HEAL-12: prior turn's context-utilization → dynamic budget reminder
      let sessionId: string | undefined = resumeId;
      let registry: ToolRegistry | null = null;
      let hooks: HookRegistry | null = null;

      const hookCtx: HookCtx = {
        agentId: ENV_AGENT_ID,
        threadId,
        workspaceId: ENV_WORKSPACE_ID,
        engine: config.name,
      };

      async function ensureInit(): Promise<void> {
        if (registry) return;

        registry = new ToolRegistry();
        registry.registerAll([...engineHost().builtinTools]);

        // Robust MCP connect (timeout + retry); loud log on failure so a tool-starved agent is visible.
        const mcpToolSets = await Promise.all(mcp.map(async (spec) => {
          try {
            return await mcpServerAsTools(spec);
          } catch (err) {
            console.error(
              `${LOG} MCP server '${spec.name}' failed to connect after retries — ` +
              `agent ${ENV_AGENT_ID} runs WITHOUT its tools this session: ${err instanceof Error ? err.message : String(err)}`,
            );
            return [];
          }
        }));
        for (const set of mcpToolSets) registerMcpTools(registry, set, `${config.name}.engine`);

        // Resume prior history only after the tool surface is known — discard a resume whose toolset
        // fingerprint differs (same guard as claude.engine). messages[0] is the system prompt.
        if (messages.length <= 1 && !resumeId) {
          const toolNames = registry.list().map((t) => t.name);
          const resumed = await loadSession<OpenAI.Chat.ChatCompletionMessageParam>(
            { memDir: ENV_MEM_DIR, threadId, engine: config.name },
            toolNames,
            {
              // D-HEAL-1: full pairing repair (not just trailing) — heals an orphan tool_call anywhere.
              trimTrailingOrphan: ((m: OpenAI.Chat.ChatCompletionMessageParam[]) => openaiHistoryGuard.repair(m).messages) as <T>(m: T[]) => T[],
              onDiscard: (reason) => console.error(`${LOG} resume discarded for thread ${threadId}: ${reason}`),
            },
          );
          if (resumed) messages.push(...resumed);
        }

        hooks = new HookRegistry();
        hooks.registerAll(engineHost().makeHooks(ENV_MEM_DIR));

        // Phase 9 (AGENT-TOOL-PLANE.md §9): req.abortSignal from Agent({async:true}) → TaskStop
        // wires to sub.interrupt() so TaskStop actually aborts. Same pattern as claude/gemini.
        engineHost().registerSpawner?.(async (req) => {
          const sub = engine.openSession({
            threadId: `${threadId}.sub.${req.parentToolUseId}`,
            systemPrompt: `[SUB-AGENT type="${req.agentType}"] ${systemPrompt}`,
            model,
            mcp,
            maxTurns: 50,
            apiKey: opts.apiKey,
            baseURL: opts.baseURL,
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

        // F9 engine parity: materialize workspace team-skills onto the skill_load filesystem at
        // session start (fire-and-forget — never block boot on the knowledge fetch), exactly like
        // claude.engine. No-op when WORKSPACES_API_URL/WORKSPACE_ID are unset (tests, sub-agents).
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
        drainPending(): HostTurn[] { return tq.drain() as HostTurn[]; },
        getHistory(): OpenAI.Chat.ChatCompletionMessageParam[] { return [...messages]; },

        dispose() {
          tq.dispose();
          engineHost().registerSpawner?.(null);
          if (hooks) hooks.fire('SessionEnd', { finalCostUsd: sessionCostUsd }, hookCtx).catch(() => { /* */ });
        },

        async *events(): AsyncGenerator<EngineEvent> {
          await ensureInit();
          let initEmitted = false;

          while (!tq.disposed) {
            const turn = (await tq.next()) as HostTurn | null;
            if (!turn || tq.disposed) break;

            // Local hop with no endpoint configured — surface a clear, actionable error PER TURN
            // (consuming the turn so it isn't re-enqueued into a tight rebuild loop).
            if (missingEndpoint) {
              yield {
                type: 'turn_result',
                subtype: 'error',
                costUsd: 0,
                sessionCostUsd,
                error: `${config.baseURLEnvVar ?? 'OPENAI_BASE_URL'} is not set — the ${config.name} engine requires an OpenAI-compatible endpoint (e.g. vLLM / Ollama / LM Studio).`,
              };
              busy = false;
              continue;
            }

            const userText = turn.message.content ?? '';
            const turnStartCost = sessionCostUsd;
            // Per-turn reliability telemetry (M3/M6/M7/M8/M9) — engine-iso-perimeter parity with
            // claude.engine.ts. Reset each user-turn so it can ride every turn_result branch.
            const turnStartMs = Date.now();
            let ttftMs: number | undefined;
            let apiCalls = 0;
            let toolCalls = 0;
            let toolErrors = 0;
            let contextTokens = 0;
            let cacheHitRate = 0;
            // D-HEAL-4 output-truncation state — escalations/continuations/maxOutput, reset per user-turn.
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
              yield {
                type: 'turn_result',
                subtype: 'error',
                costUsd: 0,
                sessionCostUsd,
                error: `prompt blocked by hook: ${submitOut.reason ?? 'no reason'}`,
                latencyMs: Date.now() - turnStartMs,
                ttftMs, apiCalls, toolCalls, toolErrors,
                deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec,
              };
              busy = false;
              continue;
            }
            // activememory-3 / engine-parity-4: the activeMemory recall is MUTATING per-turn context.
            // Pushing it as its own {role:'system'} message PERSISTED it into history, so memory blocks
            // ACCUMULATED across turns (vs a transient slot on Claude/Gemini). Instead wrap it into a
            // <recall>…</recall> block and prepend it to THIS turn's user message below — transient,
            // single-turn, and consistent with the other engines.
            const recallBlock = submitOut.injectedContext ? `<recall>\n${submitOut.injectedContext}\n</recall>` : '';

            // D-HEAL-12: dynamic budget reminder on the USER tip (cache-safe — never the system prefix)
            // when the prior turn left context ≥70% full.
            const budgetNote = lastContextPct >= 0.70
              ? `\n\n[system] Context is ~${Math.round(lastContextPct * 100)}% full — prefer to summarize, finish up, or save durable notes to a file now rather than starting large new work.`
              : '';
            // F9 engine parity: the same connector-reach + skills hints claude.engine surfaces, built
            // by the engine-agnostic buildTurnHints. Both '' when there's nothing to surface →
            // byte-for-byte unchanged for connector-less / skill-less sessions. Order matches claude:
            // connector hint + the ACTUAL ask first (prominent), then the matched skill's rules as the
            // final instruction (recency), then the budget note. Rides the per-turn USER message.
            const { connectorLine, skillLine, appliedSkills } = await (engineHost().skills?.buildTurnHints(
              registry!.list().map((t) => t.name),
              userText,
              { trustedAsk: turn.trustedAsk },
            ) ?? Promise.resolve({ connectorLine: '', skillLine: '', appliedSkills: [] }));
            messages.push({ role: 'user', content: (recallBlock ? `${recallBlock}\n\n` : '') + connectorLine + userText + (skillLine ? `\n\n${skillLine}` : '') + budgetNote });
            // Surface this turn's influence-path skills (parity with claude.engine.ts) — worker stamps
            // thread/run so the trace tracker binds "skill used" to this turn's reply.
            for (const s of appliedSkills) yield { type: 'skill_applied', skill: s.name, title: s.title };

            // PERF-DEEP §5.1 — compute the OpenAI tool schemas ONCE per user-turn (was: rebuilt
            // every retry iteration). For 60+ tools × ~3-5 retry iters per turn, this was a
            // measurable per-turn drag with no benefit (registry doesn't change mid-turn; tool
            // hot-reload fires between user turns, not within a turn's retry loop).
            const turnTools = toOpenAITools(registry!, eagerToolNames(registry!.list().map((t) => t.name), opts.kind));

            // 🧭 AUTO MODEL ROUTING — pick this turn's model + reasoning_effort once, before the
            // tool loop (stable across iterations). Off ⇒ reasoningParams {} and model pinned.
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
              // L2 micro-classifier (first turn, gated) — one cheap call to the lane's fast model on
              // the OpenAI wire; folds into the router as a FLOOR. Bounded by CLASSIFY_TIMEOUT_MS;
              // degrades to the deterministic L1 router on any error/timeout/empty (reasoning models
              // may consume the tiny budget → empty → L1, which is never worse than no classifier).
              if (shouldClassify(signals)) {
                try {
                  const req = buildClassifyRequest(userText);
                  const classified = await Promise.race([
                    client.chat.completions.create({
                      model: ladderFor(sessionProvider, model).fast,
                      max_completion_tokens: Math.max(req.maxTokens, 16),
                      messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.user }],
                    } as Parameters<typeof client.chat.completions.create>[0]),
                    new Promise<null>((resolve) => setTimeout(() => resolve(null), CLASSIFY_TIMEOUT_MS)),
                  ]);
                  const txt = (classified as { choices?: Array<{ message?: { content?: unknown } }> } | null)?.choices?.[0]?.message?.content;
                  const parsed = parseClassification(typeof txt === 'string' ? txt : '');
                  if (parsed) router.noteClassifier(parsed.tier, parsed.effortFloor);
                } catch { /* classifier is best-effort — L1 covers it */ }
              }
              const decision = router.route(signals);
              model = decision.model;
              lastRouteEffort = decision.effort;
              lastRouteReason = decision.reason;
              reasoningParams = reasoningParamsFor({ wire: 'openai', provider: sessionProvider, model, decision });
              setCurrentModel(threadId, model, decision.effort); // 🧭 stamp routed model for send_message/say
            }

            let iterError: string | null = null;
            let iter = 0;
            // TOOL-ECONOMICS Phase 0 analytics-v1 — turn-scoped capture (§0.9), parity with
            // claude.engine.ts. All in-scope at the capture sites; free.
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
            for (iter = 0; iter < maxTurns; iter++) {
              if (interrupted) {
                yield {
                  type: 'turn_result',
                  subtype: 'interrupt',
                  costUsd: sessionCostUsd - turnStartCost,
                  sessionCostUsd,
                  latencyMs: Date.now() - turnStartMs,
                  ttftMs, apiCalls, toolCalls, toolErrors,
                  deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec, contextTokens, cacheHitRate,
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

              // D-HEAL-1/15 before-send guard: no orphan tool_call, and no tool_call referencing a
              // now-unavailable tool (connector rename/revoke) — the live tool-name set enables reconcile.
              {
                const g = openaiHistoryGuard.repair(messages, new Set(registry!.list().map((t) => t.name)));
                if (g.repaired || g.dropped || g.reconciled) {
                  messages.length = 0; messages.push(...g.messages);
                  historyRepairedCount++;
                  yield { type: 'history_repaired', repaired: g.repaired, dropped: g.dropped, reconciled: g.reconciled }; // D-HEAL-14
                }
              }

              let response: OpenAI.Chat.ChatCompletion;
              try {
                // D-RFS-1 token streaming: chat.completions.stream() so the send_message reply field
                // streams out as `assistant_delta` (REPLY-FEEL §2). finalChatCompletion() returns the
                // SAME ChatCompletion the non-streaming path returned, so everything below is unchanged.
                // The shared streamReplyTurn driver owns retry + breaker + coalescing + barge-in;
                // openaiReplyDeltas is just the SDK-specific chunk walk. include_usage so the streamed
                // finalChatCompletion still carries token usage (the .stream() helper omits it by default).
                const streamBody = {
                  model,
                  messages,
                  // PERF-DEEP §5.1 — reuse the per-turn-cached tool schemas (was: re-serialized
                  // every iter). Eager filter + tool-surface discipline (AGENT-TOOL-PLANE.md) is
                  // applied once at turnTools build above.
                  tools: turnTools,
                  max_completion_tokens: truncState.maxOutput,
                  // 🧭 AUTO MODEL ROUTING — reasoning_effort for reasoning-capable models; {} for
                  // open-weight chat models and pinned mode (the call-site cast forwards it).
                  ...reasoningParams,
                  stream_options: { include_usage: true },
                };
                // TOOL-ECONOMICS Phase 0 — FIRST-CALL bytes (§0.9, parity with claude.engine.ts).
                // openai/compat puts the system as messages[0]; everything after is history; last is the user turn.
                if (iter === 0) {
                  try {
                    bytesCatalogFirst = Buffer.byteLength(JSON.stringify(turnTools));
                    const sysMsg = messages[0];
                    bytesSystemFirst = sysMsg?.role === 'system'
                      ? Buffer.byteLength(typeof sysMsg.content === 'string' ? sysMsg.content : JSON.stringify(sysMsg.content))
                      : 0;
                    const historyOnly = messages.slice(1, -1);
                    bytesHistoryFirst = Buffer.byteLength(JSON.stringify(historyOnly));
                    const lastMsg = messages[messages.length - 1];
                    bytesTurnFirst = typeof lastMsg?.content === 'string'
                      ? Buffer.byteLength(lastMsg.content)
                      : Buffer.byteLength(JSON.stringify(lastMsg?.content ?? ''));
                  } catch { /* sub-µs; tolerate cyclic */ }
                }
                // TOOL-ECONOMICS Phase 3 — per-call timing for analytics_llm_call_event emission below.
                const callStartMs = Date.now();
                const callStartedIso = new Date(callStartMs).toISOString();
                let callTtftMs: number | undefined;
                const thisCallSeq = callSeq++;
                response = yield* streamReplyTurn(
                  {
                    breakerKey: `${config.name}:${model}`,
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
                    open: () => client.chat.completions.stream(streamBody as unknown as Parameters<typeof client.chat.completions.stream>[0]),
                    deltas: openaiReplyDeltas,
                    final: (s) => s.finalChatCompletion(),
                  },
                );
                // TOOL-ECONOMICS Phase 3 — emit per-HTTP-call analytics event. Worker fills
                // engine/mode/turnSeq with authoritative values. Provider resolved from the engine
                // config (openai/codex → cloud; openaiCompat sub-types determine). All fields free.
                {
                  const callEndedMs = Date.now();
                  const reqBytes = Buffer.byteLength(JSON.stringify(streamBody));
                  const respBytes = Buffer.byteLength(JSON.stringify(response));
                  const usage = response.usage;
                  const tokensIn = usage?.prompt_tokens ?? 0;
                  const tokensOut = usage?.completion_tokens ?? 0;
                  const cachedTokens = (usage?.prompt_tokens_details as { cached_tokens?: number } | undefined)?.cached_tokens ?? 0;
                  // 🧠 Self-aware routing: accumulate revealed reasoning vs output (OpenAI folds
                  // reasoning_tokens into completion_tokens) → resolved to a ratio at turn end.
                  turnReasoningTokens += (usage?.completion_tokens_details as { reasoning_tokens?: number } | undefined)?.reasoning_tokens ?? 0;
                  turnOutputTokens += tokensOut;
                  const choice = response.choices?.[0];
                  // TOOL-ECONOMICS Phase 3.5+ — per-call headers. OpenAI's ChatCompletionStream
                  // doesn't directly expose the Fetch Response, but typically attaches `_response`
                  // / `response` to the runner during `_connected`. We probe defensively + fall
                  // back to the completion.id as provider_request_id (every OpenAI-format provider
                  // returns it). Self-hosted vLLM/Ollama lack rate-limit headers — emits as NULL.
                  let hdrs: Record<string, string | undefined> = {};
                  let providerReqId: string | undefined;
                  try {
                    const runner = currentStream as { response?: { headers?: unknown } | Promise<unknown>; _response?: { headers?: unknown } };
                    const r = runner?._response ?? (runner?.response && !(runner.response as Promise<unknown>).then ? runner.response : undefined);
                    if (r) hdrs = normalizeHeaders((r as { headers?: unknown }).headers);
                    providerReqId = extractProviderRequestId(hdrs) ?? response.id;
                  } catch { providerReqId = response.id; }
                  const rateLimits = extractRateLimitHeaders(hdrs);
                  yield {
                    type: 'analytics_llm_call_event',
                    entry: {
                      turnSeq: 0,
                      callSeq: thisCallSeq,
                      iter,
                      engine: config.name as 'openai' | 'codex',
                      provider: sessionProvider,
                      model,
                      modelVersionReturned: response.model,
                      endpoint: 'chat.completions',
                      mode: config.priced ? 'byok' : 'local',
                      ...(lastRouteEffort ? { effort: lastRouteEffort } : {}),
                      ...(lastRouteReason ? { routeReason: lastRouteReason } : {}),
                      requestBytes: reqBytes,
                      responseBytes: respBytes,
                      streamed: true,
                      streamAborted: false,
                      maxTokens: truncState.maxOutput,
                      nToolsOffered: turnTools.length,
                      tokensInput: tokensIn,
                      tokensOutput: tokensOut,
                      tokensCacheRead: cachedTokens,
                      tokensTotal: tokensIn + tokensOut,
                      latencyMs: callEndedMs - callStartMs,
                      ttftMs: callTtftMs,
                      wallClockStartedAt: callStartedIso,
                      wallClockEndedAt: new Date(callEndedMs).toISOString(),
                      httpStatus: 200,
                      finishReason: choice?.finish_reason ?? undefined,
                      finishReasonRaw: choice?.finish_reason ?? undefined,
                      providerRequestId: providerReqId,
                      providerRegion: detectRegionFromHeaders(hdrs),
                      rateLimitRequestsRemaining: rateLimits.requestsRemaining,
                      rateLimitTokensRemaining: rateLimits.tokensRemaining,
                      rateLimitRequestsResetAfterSec: rateLimits.requestsResetAfterSec,
                      rateLimitTokensResetAfterSec: rateLimits.tokensResetAfterSec,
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
                    ttftMs, apiCalls, toolCalls, toolErrors,
                  deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec, contextTokens, cacheHitRate,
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
                // D-HEAL-7: context-overflow → force observation-masking once + retry (else an
                // overflowed thread re-overflows every turn — a size-based bricked thread).
                if (!overflowRetried && classifyFailure(err).class === 'context_overflow') {
                  const w = windowForModel(model);
                  const comp = maybeCompact(messages, { inputTokens: w, windowTokens: w, masker: openaiMasker, keepRecent: 4 });
                  if (comp.compacted) {
                    messages.length = 0; messages.push(...comp.messages);
                    overflowRetried = true;
                    yield { type: 'compacted', strategy: 'observation_mask', preTokens: comp.preTokens, postTokens: comp.postTokens, maskedCount: comp.maskedCount };
                    continue;
                  }
                }
                // D-HEAL-16 (liveness guarantee): residual malformed-request 400 → progressively prune
                // the history and retry (last resort: a bare user turn can't be malformed).
                if (classifyFailure(err).class === 'malformed_request' && malformedRecoveries < MAX_MALFORMED_RECOVERIES) {
                  const before = messages.length;
                  const pruned = pruneForRecovery(messages, malformedRecoveries, (m) => m.role === 'user');
                  malformedRecoveries += 1;
                  messages.length = 0; messages.push(...pruned);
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
                if (process.env[DEBUG_ENV] === '1') {
                  console.error(`${LOG} API call failed:`, err);
                }
                yield {
                  type: 'turn_result',
                  subtype: 'error',
                  costUsd: sessionCostUsd - turnStartCost,
                  sessionCostUsd,
                  error: iterError,
                  latencyMs: Date.now() - turnStartMs,
                  ttftMs, apiCalls, toolCalls, toolErrors,
                  deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec, contextTokens, cacheHitRate,
                  // TOOL-ECONOMICS Phase 0 — analytics carry-through on API-call error.
                  bytesCatalog: bytesCatalogFirst, bytesHistory: bytesHistoryFirst,
                  bytesSystem: bytesSystemFirst, bytesTurn: bytesTurnFirst,
                  iterCount: iter,
                  ceremonyRatio: (textBlockCount + toolUseBlockCount) > 0
                    ? Math.round((toolUseBlockCount / (textBlockCount + toolUseBlockCount)) * 1000) / 1000
                    : undefined,
                  historyRepairedCount,
                  retries, truncations: truncState.escalations + truncState.continuations,
                };
                break;
              }

              apiCalls++;
              if (ttftMs === undefined) ttftMs = Date.now() - turnStartMs; // first model response this turn

              if (!initEmitted) {
                initEmitted = true;
                sessionId = sessionId || response.id;
                yield { type: 'session_init', sessionId, model: response.model, tools: registry!.size() };
              }

              const turnCost = config.priced ? usdFrom(response.usage, response.model) : 0;
              sessionCostUsd += turnCost;
              const metrics = turnMetricsFromUsage(response.usage);
              contextTokens = metrics.contextTokens;
              cacheHitRate = metrics.cacheHitRate;
              { const w = windowForModel(model); lastContextPct = w > 0 ? contextTokens / w : 0; } // D-HEAL-12

              const choice = response.choices[0];
              const assistantMsg = choice.message;
              const replyToolCalls = assistantMsg.tool_calls ?? [];

              // D-HEAL-4 truncation: finish_reason 'length' = output cap hit. 'escalate' discards this
              // partial response and retries the SAME turn at a higher budget; others fall through.
              let truncDecision: TruncationDecision | null = null;
              if (choice.finish_reason === 'length') {
                truncDecision = decideTruncation(replyToolCalls.length > 0, truncState);
                if (truncDecision.action === 'escalate') continue;
              }

              messages.push(assistantMsg);

              if (assistantMsg.content && typeof assistantMsg.content === 'string' && assistantMsg.content.trim()) {
                textBlockCount++;
                yield { type: 'assistant_text', text: assistantMsg.content };
              }

              toolUseBlockCount += replyToolCalls.length;
              for (const tc of replyToolCalls) {
                if (tc.type === 'function') {
                  let input: unknown = {};
                  try { input = JSON.parse(tc.function.arguments); } catch { /* malformed JSON */ }
                  yield { type: 'tool_use', tool: normalizeToolName(tc.function.name), input };
                }
              }

              if (truncDecision) {
                if (truncDecision.action === 'continue_text') {
                  messages.push({ role: 'user', content: CONTINUE_TEXT_PROMPT });
                  continue;
                }
                if (truncDecision.action === 'synthesize_and_continue') {
                  continue; // before-send guard answers the orphan tool_calls; the model adapts
                }
                // 'accept' → fall through; the finish_reason check below yields max_tokens + breaks.
              }

              if (choice.finish_reason !== 'tool_calls' || replyToolCalls.length === 0) {
                // D-HEAL-13: near the window, elide old tool-result bodies for the next turn (high
                // trigger preserves any provider-side caching). Heals in place so the save is compacted.
                const comp = maybeCompact(messages, { inputTokens: contextTokens, windowTokens: windowForModel(model), masker: openaiMasker });
                if (comp.compacted) {
                  messages.length = 0;
                  messages.push(...comp.messages);
                  yield { type: 'compacted', strategy: 'observation_mask', preTokens: comp.preTokens, postTokens: comp.postTokens, maskedCount: comp.maskedCount };
                }
                yield {
                  type: 'turn_result',
                  subtype: mapFinishReason(choice.finish_reason),
                  costUsd: sessionCostUsd - turnStartCost,
                  sessionCostUsd,
                  usage: response.usage,
                  latencyMs: Date.now() - turnStartMs,
                  ttftMs, apiCalls, toolCalls, toolErrors,
                  deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec, contextTokens, cacheHitRate,
                  retries, truncations: truncState.escalations + truncState.continuations,
                  // TOOL-ECONOMICS Phase 0 — analytics-v1 carry-through on success.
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

              // TOOL-ECONOMICS Phase 3 — per-tool execution timing (parallel dispatch).
              const toolFns = replyToolCalls.filter((tc): tc is OpenAI.Chat.ChatCompletionMessageToolCall & { type: 'function' } => tc.type === 'function');
              const toolStartMs = toolFns.map(() => Date.now());
              const toolOutcomes = await Promise.all(
                toolFns.map((tc) => executeToolCall(tc, registry!, hooks!, hookCtx, threadId)),
              );
              const toolEndMs = Date.now();
              // Surface each tool OUTPUT (§2.4 gap), truncated for the event.
              for (let i = 0; i < toolOutcomes.length; i++) {
                const o = toolOutcomes[i];
                toolCalls++;
                if (!o.ok) toolErrors++;
                // D-HEAL-9: grounded nudge into the tool message when a tool keeps failing/looping.
                const obs = toolTracker.observe(o.name, o.input, !o.ok, o.content);
                if (obs.nudge) {
                  o.message.content = appendNudge(o.message.content, obs.nudge);
                  o.content += obs.nudge;
                }
                yield { type: 'tool_result', tool: normalizeToolName(o.name), toolUseId: o.toolCallId, ok: o.ok, content: truncateForEvent(o.content), ...(o.structuredContent !== undefined ? { structuredContent: o.structuredContent } : {}) };

                // TOOL-ECONOMICS Phase 3 — emit per-tool analytics event.
                {
                  const toolDef = registry!.list().find((t) => t.name === o.name);
                  const ann = toolDef?.annotations ?? {
                    readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
                  };
                  const inputJson = JSON.stringify(o.input);
                  yield {
                    type: 'analytics_tool_event',
                    entry: {
                      turnSeq: 0,
                      callSeq: callSeq - 1,
                      toolSeq: toolSeq++,
                      toolName: normalizeToolName(o.name),
                      toolSource: 'engine',
                      toolClass: ann.readOnlyHint ? 'read' : 'write',
                      mcpServerName: 'mcp-agent-server',
                      annotations: ann,
                      execMs: Math.max(0, toolEndMs - toolStartMs[i]),
                      ok: o.ok,
                      isError: !o.ok,
                      inputBytes: Buffer.byteLength(inputJson),
                      outputBytes: Buffer.byteLength(o.content),
                      structured: o.structuredContent !== undefined,
                      engine: config.name as 'openai' | 'codex',
                      model,
                      mode: config.priced ? 'byok' : 'local',
                      // Phase 3.5 LEARNING — args-shape SHA (PII-safe).
                      inputArgsShapeSha: computeArgsShapeSha(o.input),
                    },
                  };
                }
              }
              messages.push(...toolOutcomes.map((o) => o.message));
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
                  deltaGapP50Ms, deltaGapP95Ms, deltaGapP99Ms, charsPerSec, contextTokens, cacheHitRate,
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

            // 🧭 AUTO MODEL ROUTING — carry this turn's outcome into the next turn's signals.
            turnCount += 1;
            prevToolDepth = iter;
            prevTruncated = (truncState.escalations + truncState.continuations) > 0;
            prevToolErrors = toolErrors;
            prevRetries = retries;
            // 🧠 Resolve the model's revealed reasoning effort into the 0..1 signal that drives next
            // turn's self-aware routing. OpenAI folds reasoning_tokens INTO completion_tokens → true.
            prevReasoningRatio = reasoningRatio(turnReasoningTokens, turnOutputTokens, true);

            busy = false;
            const toolNames = registry!.list().map((t) => t.name);
            saveSession({ memDir: ENV_MEM_DIR, threadId, engine: config.name }, toolNames, messages).catch(() => { /* */ });
          }
        },
      };
    },
  };

  return engine;
}

/** SDK-specific source for streamReplyTurn (D-RFS-2 reply-as-text, 2026-05-28): walk an OpenAI
 *  stream's chunks, yielding each newly-generated assistant text character as the model writes its
 *  reply. The driver coalesces + emits assistant_delta. Iso-perimeter with claude.engine's
 *  claudeReplyDeltas — same architectural choice (stream text, not the send_message tool arg) for
 *  the same reason: text streams smoothly on every provider, tool-arg streaming is provider-roulette.
 *  See REPLY-FEEL-AND-STREAMING.md §2.1 + the Anthropic probe in
 *  REPLY-FEEL-STREAMING-PERF-INVESTIGATION-2026-05-28.md §4.
 *
 *  Tool-call deltas (`delta.tool_calls`) still flow — the engine yields tool_use events from the
 *  assembled completion's `choices[0].message.tool_calls` (see the post-stream loop), so tool
 *  execution is unchanged. We just don't stream tool-arg text as the reply. */
async function* openaiReplyDeltas(
  stream: ReturnType<OpenAI['chat']['completions']['stream']>,
): AsyncGenerator<string> {
  for await (const chunk of stream) {
    const text = chunk.choices?.[0]?.delta?.content;
    if (text) yield text;
  }
}

/** Drop a trailing assistant turn with tool_calls that have no following tool messages — an
 *  orphaned tool call from a turn that errored mid-flight. OpenAI rejects a history whose last
 *  assistant turn has unanswered tool_calls. */
export function trimTrailingToolCalls(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
): OpenAI.Chat.ChatCompletionMessageParam[] {
  let end = messages.length;
  while (end > 0) {
    const last = messages[end - 1];
    const hasUnansweredToolCalls = last.role === 'assistant' &&
      Array.isArray((last as OpenAI.Chat.ChatCompletionAssistantMessageParam).tool_calls) &&
      (last as OpenAI.Chat.ChatCompletionAssistantMessageParam).tool_calls!.length > 0;
    if (!hasUnansweredToolCalls) break;
    end -= 1;
  }
  return end === messages.length ? messages : messages.slice(0, end);
}

interface ToolOutcome {
  message: OpenAI.Chat.ChatCompletionToolMessageParam;
  name: string;
  toolCallId: string;
  ok: boolean;
  content: string;
  input: unknown; // the model's parsed tool input — keys the D-HEAL-9 failure/loop tracker
  // Phase 6.5 — forwarded into the tool_result EngineEvent (observability only; OpenAI's
  // tool-call response shape is text-only at the model boundary, so this is logged but not seen).
  structuredContent?: unknown;
}

async function executeToolCall(
  tc: OpenAI.Chat.ChatCompletionMessageToolCall & { type: 'function' },
  registry: ToolRegistry,
  hooks: HookRegistry,
  hookCtx: HookCtx,
  threadId: string,
): Promise<ToolOutcome> {
  let input: unknown = {};
  try { input = JSON.parse(tc.function.arguments); } catch { /* */ }

  const ctx: ToolCtx = {
    agentId: ENV_AGENT_ID,
    threadId,
    workspaceId: ENV_WORKSPACE_ID,
    toolUseId: tc.id,
    cwd: agentCwd(),
    memDir: ENV_MEM_DIR,
  };

  const pre = await hooks.fire('PreToolUse', { toolName: tc.function.name, toolInput: input }, hookCtx);
  if (pre.permissionDecision === 'deny') {
    const reason = pre.reason ?? 'denied by hook';
    return {
      message: { role: 'tool', tool_call_id: tc.id, content: reason },
      name: tc.function.name, toolCallId: tc.id, ok: false, content: reason, input,
    };
  }
  const effectiveInput = pre.transformedInput ?? input;

  const result = await registry.execute(tc.function.name, effectiveInput, ctx);
  const post = await hooks.fire(
    'PostToolUse',
    { toolName: tc.function.name, toolInput: effectiveInput, toolResult: result },
    hookCtx,
  );
  const finalResult = post.transformedResult ?? result;

  const contentStr = typeof finalResult.content === 'string'
    ? finalResult.content
    : finalResult.content.map((b) => ('text' in b ? b.text : JSON.stringify(b))).join('\n');

  return {
    message: { role: 'tool', tool_call_id: tc.id, content: contentStr },
    name: tc.function.name, toolCallId: tc.id, ok: finalResult.isError !== true, content: contentStr, input,
    ...(finalResult.structuredContent !== undefined ? { structuredContent: finalResult.structuredContent } : {}),
  };
}

/** Build OpenAI's function-tool array from the registry. Phase 9 §3.6 + cross-engine parity
 *  (AGENT-TOOL-PLANE.md §3.18): when `eager` is provided, ONLY tools whose names are in the eager
 *  set are sent — same discipline as Claude's defer_loading split, just without the native MCP
 *  primitive (OpenAI doesn't have one; deferred tools are unreachable on this engine until they
 *  show up in another engine's eager set or are accessed via the LLM proposing the name verbatim). */
export function toOpenAITools(registry: ToolRegistry, eager?: ReadonlySet<string>): OpenAI.Chat.ChatCompletionTool[] {
  return registry
    .list()
    .filter((t) => !t.serverTool)
    .filter((t) => !eager || eager.has(t.name))
    .map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: sanitizeSchemaForAnthropic(t.inputSchema) as Record<string, unknown>,
      },
    }));
}

export function mapFinishReason(
  raw: OpenAI.Chat.ChatCompletion.Choice['finish_reason'],
): 'success' | 'max_tokens' | 'error' {
  if (raw === 'stop') return 'success';
  if (raw === 'length') return 'max_tokens';
  if (raw === 'content_filter') return 'error';
  return 'success';
}
