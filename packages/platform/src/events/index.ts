// Event envelope + type catalog — cross-WS wire contract for NATS events.
//
// Owned by WS8 (notifications-api routes on this), consumed by WS3/4/7/11 emit
// paths and any consumer (digest composer, audit log, WS9 billing rollups).
// Per WS-DECISIONS-LOG R2.Q3/R8.Q2: TS const + zod (compile-time safety for TS
// producers; zod parse at the consumer trust boundary for runtime safety against
// JS emitters / NATS payloads).
//
// Canonical wire format is **camelCase**. Producers whose stores are snake_case
// (WS3 `cost_event.workspace_id`, WS4 `automation_run`) MUST serialize to this
// shape on emit; the consumer never re-maps (WS8 §134 reconciliation).

import { z } from 'zod';

// ── Envelope (the cross-WS contract; every event extends this) ─────────────────

// Routing class — coarse-grained, drives notification routing without re-deriving
// from the event type. Pre-baked because WS8 routes channel-per-class
// (notification_pref.per_class). The four classes are LOCKED by WS-DECISIONS-LOG
// R6.27 + WS8 §144 (per-class channel matrix): approval/mention/threshold/routine.
// New event types map onto one of these — don't grow the enum without WS8's say.
export const EVENT_CLASSES = ['approval', 'mention', 'threshold', 'routine'] as const;
export type EventClass = (typeof EVENT_CLASSES)[number];

export const ActorSchema = z
  .object({
    type: z.enum(['human', 'agent', 'system']),
    id: z.string().min(1)
  })
  .strict();

export type Actor = z.infer<typeof ActorSchema>;

export const EVENT_PRIORITIES = ['low', 'normal', 'high', 'critical'] as const;
export type EventPriority = (typeof EVENT_PRIORITIES)[number];

// The base envelope shared by every event. `type` is the discriminator (e.g.
// 'cost.recorded'); `class` is the routing class (e.g. 'cost'). Required-both
// so the consumer never has to split the type string to route.
export const EventEnvelopeSchema = z
  .object({
    type: z.string().min(1),
    class: z.enum(EVENT_CLASSES),
    workspaceId: z.string().uuid(),
    actor: ActorSchema,
    needs_judgment: z.boolean(),
    priority: z.enum(EVENT_PRIORITIES),
    emittedAt: z.string().datetime({ offset: true }),
    // Optional PRECISE event identity — the raw provider event name, kind-prefixed
    // (e.g. 'stripe.invoice.payment_failed'), as distinct from the coarse routing
    // `type` (e.g. 'stripe.dunning_or_churn', which collapses many provider events
    // into one business class). Lets event-driven consumers (WorkflowEventTrigger,
    // automation rules) match the EXACT upstream event, not just its routing class.
    // Optional so producers without a raw provider event (internal emits, cost
    // events) round-trip unchanged.
    sourceEvent: z.string().min(1).optional()
  })
  .strict();

export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;

// ── WS3 cost events (day-1 producers) ───────────────────────────────────────────

// One row per `turn_result` — the durable ledger entry (WS3 §2.4). Mirrors the
// `cost_event` table but in wire-camelCase. Routes as `routine` (browse-only;
// WS8 §144 → inbox `priority='low'`, no delivery channel).
export const CostRecordedSchema = EventEnvelopeSchema.extend({
  type: z.literal('cost.recorded'),
  class: z.literal('routine'),
  needs_judgment: z.literal(false), // routine browse-only by definition
  payload: z
    .object({
      eventId: z.string().uuid(),
      agentId: z.string().uuid(),
      sessionId: z.string().uuid().optional(),
      threadId: z.string().optional(),
      squadId: z.string().optional(),
      engine: z.enum(['claude', 'codex', 'gemini', 'openai']),
      model: z.string().min(1),
      mode: z.enum(['byok', 'managed', 'local']),
      tokensIn: z.number().int().nonnegative(),
      tokensOut: z.number().int().nonnegative(),
      // Cache + reasoning token volume — optional with a 0 default so older
      // producers (and engines without the concept) round-trip unchanged while
      // newer producers carry the fields that make M3 (cache hit ratio) and
      // reasoning-cost analytics computable from the ledger alone.
      tokensCacheRead: z.number().int().nonnegative().default(0),
      tokensCacheWrite: z.number().int().nonnegative().default(0),
      tokensReasoning: z.number().int().nonnegative().default(0),
      costUsd: z.number().nonnegative(),

      // ── TOOL-ECONOMICS Phase 0 — analytics-v1 extensions (docs/specs/TOOL-ECONOMICS.md §0.9) ──
      // All optional so older workers / non-claude engines round-trip unchanged. Mirror columns
      // added in migration 159. The worker populates these from values ALREADY in scope at the
      // emit site (no new computation — §0.5 zero-latency invariant).
      runId: z.string().uuid().optional(),
      cacheHitRate: z.number().min(0).max(1).optional(),
      latencyMs: z.number().int().nonnegative().optional(),
      ttftMs: z.number().int().nonnegative().optional(),
      bytesCatalog: z.number().int().nonnegative().optional(),
      bytesHistory: z.number().int().nonnegative().optional(),
      bytesSystem: z.number().int().nonnegative().optional(),
      bytesTurn: z.number().int().nonnegative().optional(),

      // Turn-level rollups (fast dashboard without per-event aggregation)
      toolCallsCount: z.number().int().nonnegative().optional(),
      llmCallsCount: z.number().int().nonnegative().optional(),
      apiCallsCount: z.number().int().nonnegative().optional(),
      toolErrorsCount: z.number().int().nonnegative().optional(),
      retriesCount: z.number().int().nonnegative().optional(),
      iterCount: z.number().int().nonnegative().optional(),

      // Context economics
      ceremonyRatio: z.number().min(0).max(1).optional(),
      assemblyContextPct: z.number().min(0).max(1).optional(),
      promptSha: z.string().optional(),
      toolsCatalogSha: z.string().optional(),

      // Runtime + agent classification
      runtimeImageSha: z.string().optional(),
      agentRole: z.string().optional(),
      /** ORACLE-UNIFICATION (2026-06-03 — D-ORC-23, §5 P3+P4): canonical 'oracle'|'specialist'. */
      agentKind: z.enum(['oracle', 'specialist']).optional(),

      // Health signals
      turnInterrupted: z.boolean().optional(),
      historyRepairedCount: z.number().int().nonnegative().optional(),
      budgetNoteEmitted: z.boolean().optional(),

      // ── Phase 3.5 LEARNING extensions (docs/specs/TOOL-ECONOMICS.md §0.9.C) ──
      // run_outcome = success|partial|failed|interrupted|tool_loop_max.
      // Worker maps turn_result.subtype at emit. Unlocks "$ per successful run".
      runOutcome: z.enum(['success', 'partial', 'failed', 'interrupted', 'tool_loop_max']).optional(),
      // Per-agent persona version at turn time (from agent.persona JSONB).
      // Lets the backoffice correlate persona edits with behavior regressions.
      personaVersion: z.number().int().nonnegative().optional(),
      // next-UX P2 (goal spine) — the goal the producing turn served, from the worker's run
      // context (InboxMessage.currentGoalId; context-stamped, never model-set). Lands on
      // cost_event.goal_id + the cost_rollup goal bucket, lighting cost-by-goal.
      goalId: z.string().uuid().optional(),

      // ── INTERACTION-TRACE Phase 1 — the saga span spine (docs/specs/INTERACTION-TRACE.md §1) ──
      // The cross-turn correlation that reassembles independent turns into ONE interaction.
      // All optional: older workers + self-start/root turns omit them; the DB column stores
      // NULL/empty. Populated by the worker from values already in scope (sess.traceId, the
      // inbound envelope's runId, the coalesced trigger-message ids) — no new hot-path compute.
      //   traceId               — the saga key (cross-hop, propagated on the inbox envelope).
      //   parentRunId           — the runId of the turn that CAUSED this one (delegation/mention).
      //   triggeredByMessageIds — the inbound message ids this turn consumed (coalesced set).
      traceId: z.string().uuid().optional(),
      parentRunId: z.string().uuid().optional(),
      triggeredByMessageIds: z.array(z.string().min(1)).max(64).optional()
    })
    .strict()
}).strict();

export type CostRecorded = z.infer<typeof CostRecordedSchema>;

// ── TOOL-ECONOMICS Phase 1 — analytics ingest schemas (HTTP POST body) ─────────
// docs/specs/TOOL-ECONOMICS.md §0.8 (HTTP transport) + §0.9 (maximum-fidelity payload).
//
// Worker batches tool + llm-call events per turn in an in-memory buffer and POSTs the batch
// at turn_result to /v1/workspaces/:id/agents/:agentId/analytics/turn-detail. The cost event
// stays on NATS (cost.recorded) unchanged. This separation keeps billing on a durable bus
// (JetStream) while best-effort analytics rides HTTP — zero new NATS load.

// One MCP tool invocation. Nested in TurnDetailIngest.toolEvents[]. Snake_case wire fields
// are mapped to the table at the repo. Bytes only, no body capture per ASK-LA-4.
export const ToolEventEntrySchema = z
  .object({
    eventId: z.string().uuid(),
    turnSeq: z.number().int().nonnegative(),
    callSeq: z.number().int().nonnegative(),
    toolSeq: z.number().int().nonnegative(),
    ts: z.string().datetime({ offset: true }),

    // Identity + classification
    toolName: z.string().min(1).max(128),
    toolSource: z.enum(['squad', 'connector', 'engine', 'fleet', 'oracle']),
    toolClass: z.enum(['read', 'write', 'decide', 'meta']),
    toolVersion: z.string().max(64).optional(),
    mcpServerName: z.string().min(1).max(64),
    idempotencyKey: z.string().max(128).optional(),

    // Annotations forwarded verbatim from MCP tools/list
    annotations: z
      .object({
        readOnlyHint: z.boolean(),
        destructiveHint: z.boolean(),
        idempotentHint: z.boolean(),
        openWorldHint: z.boolean()
      })
      .strict(),

    // Timing
    decisionMs: z.number().int().nonnegative().optional(),
    execMs: z.number().int().nonnegative(),

    // Outcome
    ok: z.boolean(),
    schemaInvalid: z.boolean().default(false),
    isError: z.boolean().default(false),
    errorCode: z.string().max(64).optional(),
    replayOf: z.string().uuid().optional(),

    // Size (bytes only — no body capture)
    inputBytes: z.number().int().nonnegative().max(10_000_000),
    outputBytes: z.number().int().nonnegative().max(10_000_000),
    structured: z.boolean().default(false),

    // Provenance
    engine: z.enum(['claude', 'codex', 'gemini', 'openai']),
    model: z.string().min(1).max(128),
    mode: z.enum(['byok', 'managed', 'local']),

    // Cross-table link to llm_call_event row that produced this tool call
    callEventId: z.string().uuid().optional(),

    // ── Phase 3.5 LEARNING extension (§0.9.C) ──
    // SHA-256 truncated to 16 hex chars of the args object's KEYS only — never
    // values. Lets us cluster "same shape calls" across runs without violating
    // the bytes-only PII contract.
    inputArgsShapeSha: z.string().length(16).optional()
  })
  .strict();

export type ToolEventEntry = z.infer<typeof ToolEventEntrySchema>;

// One LLM provider HTTP call. Nested in TurnDetailIngest.llmCallEvents[].
export const LlmCallEventEntrySchema = z
  .object({
    eventId: z.string().uuid(),
    turnSeq: z.number().int().nonnegative(),
    callSeq: z.number().int().nonnegative(),
    iter: z.number().int().nonnegative(),
    ts: z.string().datetime({ offset: true }),

    // Provider identity
    engine: z.enum(['claude', 'codex', 'gemini', 'openai']),
    // One engine can ride many providers (Anthropic-format compat endpoints,
    // OpenAI-format compat at vLLM/Ollama/OpenRouter/Together/Groq/Mistral,
    // Vertex AI wrap of Gemini). Widened 2026-06-01 so the Provider Health
    // panel groups by ACTUAL upstream, not by engine code.
    provider: z.enum([
      'anthropic', 'openai', 'azure-openai', 'google', 'google-vertex',
      'deepseek', 'openrouter', 'together', 'groq', 'mistral', 'fireworks',
      'perplexity', 'anyscale', 'cohere', 'replicate', 'cerebras',
      'self-hosted', 'other',
    ]),
    model: z.string().min(1).max(128),
    modelVersionReturned: z.string().max(128).optional(),
    endpoint: z.string().min(1).max(64),
    mode: z.enum(['byok', 'managed', 'local']),
    providerRequestId: z.string().max(128).optional(),
    providerRegion: z.string().max(64).optional(),
    // 2026-06-01 — sandbox region (env AGENT_REGION) for cross-region latency analysis.
    agentRegion: z.string().max(64).optional(),

    // Request shape (bytes only)
    requestBytes: z.number().int().nonnegative().max(100_000_000),
    responseBytes: z.number().int().nonnegative().max(100_000_000),
    streamed: z.boolean(),
    streamChunks: z.number().int().nonnegative().optional(),
    streamAborted: z.boolean().default(false),

    // Call parameters
    temperature: z.number().min(0).max(2).optional(),
    topP: z.number().min(0).max(1).optional(),
    maxTokens: z.number().int().nonnegative().optional(),
    thinkingEnabled: z.boolean().default(false),
    thinkingBudgetTokens: z.number().int().nonnegative().optional(),
    // 🧭 AUTO MODEL ROUTING — the per-turn routed reasoning effort + the short decision reason
    // ("mode=auto score=5 tier=deep effort=max …"). MUST be declared or this .strict() schema drops
    // them at the ingestion boundary → routing decisions would be unauditable. See docs/specs/AUTO-MODEL-ROUTING.md.
    effort: z.string().max(16).optional(),
    routeReason: z.string().max(256).optional(),
    toolChoice: z.string().max(128).optional(),
    nToolsOffered: z.number().int().nonnegative().optional(),

    // Prompt provenance
    promptSha: z.string().max(128).optional(),
    toolsCatalogSha: z.string().max(128).optional(),
    cacheBreakpoints: z.number().int().min(0).max(4).optional(),
    cacheBlocksMarked: z.array(z.string().max(32)).max(8).optional(),

    // Tokens (per call)
    tokensInput: z.number().int().nonnegative().default(0),
    tokensOutput: z.number().int().nonnegative().default(0),
    tokensReasoning: z.number().int().nonnegative().default(0),
    tokensCacheRead: z.number().int().nonnegative().default(0),
    tokensCacheWrite: z.number().int().nonnegative().default(0),
    tokensTotal: z.number().int().nonnegative().default(0),

    // Timing
    latencyMs: z.number().int().nonnegative().max(600_000),
    ttftMs: z.number().int().nonnegative().optional(),
    wallClockStartedAt: z.string().datetime({ offset: true }).optional(),
    wallClockEndedAt: z.string().datetime({ offset: true }).optional(),

    // Outcome
    httpStatus: z.number().int().min(100).max(599),
    finishReason: z.string().max(64).optional(),
    finishReasonRaw: z.string().max(64).optional(),
    apiErrorClass: z
      .enum(['rate_limit', 'overloaded', 'timeout', 'content_filter', 'invalid_request', 'auth', 'server_error', 'unknown'])
      .optional(),
    apiErrorCode: z.string().max(128).optional(),
    apiErrorMessage: z.string().max(256).optional(), // redacted, length-capped

    // Provider rate-limit headers
    rateLimitRequestsRemaining: z.number().int().nonnegative().optional(),
    rateLimitTokensRemaining: z.number().int().nonnegative().optional(),
    rateLimitRequestsResetAfterSec: z.number().int().nonnegative().optional(),
    rateLimitTokensResetAfterSec: z.number().int().nonnegative().optional(),

    // Retry chain (separate rows per ASK-LA-2)
    retried: z.boolean().default(false),
    retryOf: z.string().uuid().optional(),
    retryReason: z.string().max(128).optional(),
    retryIsInferred: z.boolean().default(false),

    // Cost
    costUsd: z.number().nonnegative().default(0),
    pricingTableVersion: z.string().max(64).optional(),

    // Meta
    capState: z.enum(['ok', 'soft', 'hard']).optional(),
    interrupted: z.boolean().default(false),

    // ── Phase 3.5 LEARNING extensions (§0.9.C) ──
    // Reasoning/thinking content size — engine knows it already at emit.
    reasoningChars: z.number().int().nonnegative().optional(),
    reasoningTruncated: z.boolean().default(false),
    // Worker-computed gap to next call within this turn — populated at flush
    // time when the per-turn buffer has both wall_clock timestamps. Lets the
    // backoffice detect "between-call worker bottlenecks".
    gapMsBeforeNextCall: z.number().int().nonnegative().optional()
  })
  .strict();

export type LlmCallEventEntry = z.infer<typeof LlmCallEventEntrySchema>;

// The HTTP POST body for /v1/workspaces/:id/agents/:agentId/analytics/turn-detail.
// Workspace + agent are in the URL path (validated by auth middleware), NOT here, so the
// principal can't lie about either. Top-level turn-scoped fields + the two event arrays.
//
// Bounded arrays (max 50 tool events + max 30 llm-call events) to prevent runaway payloads
// from a misbehaving worker. Steady-state averages ~7 tool events + 3 call events per turn.
export const TurnDetailIngestSchema = z
  .object({
    schemaVersion: z.literal('1'),
    runId: z.string().uuid(),
    sessionId: z.string().uuid().optional(),
    threadId: z.string().max(256).optional(),
    turnSeq: z.number().int().nonnegative(),

    // Runtime provenance (env vars cached at worker boot)
    runtimeImageSha: z.string().max(128).optional(),
    runtimeSemver: z.string().max(64).optional(),
    runtimeBuiltAt: z.string().datetime({ offset: true }).optional(),
    sandboxId: z.string().max(128).optional(),

    // Agent classification at turn time
    /** ORACLE-UNIFICATION (2026-06-03 — D-ORC-23, §5 P3+P4): canonical 'oracle'|'specialist'. */
    agentKind: z.enum(['oracle', 'specialist']).optional(),
    agentRole: z.string().max(128).optional(),
    agentModelConfig: z.string().max(128).optional(),

    // Turn lifecycle
    turnStartedAt: z.string().datetime({ offset: true }),
    turnEndedAt: z.string().datetime({ offset: true }),
    turnLatencyMs: z.number().int().nonnegative().max(600_000),
    turnTtftMs: z.number().int().nonnegative().optional(),
    turnInterrupted: z.boolean().default(false),

    // Turn-level rollups
    toolCallsCount: z.number().int().nonnegative(),
    llmCallsCount: z.number().int().nonnegative(),
    apiCallsCount: z.number().int().nonnegative(),
    toolErrorsCount: z.number().int().nonnegative().default(0),
    retriesCount: z.number().int().nonnegative().default(0),
    iterCount: z.number().int().nonnegative().default(0),

    // Context economics
    assemblyContextPct: z.number().min(0).max(1).optional(),
    ceremonyRatio: z.number().min(0).max(1).optional(),
    bytesCatalogFirst: z.number().int().nonnegative().optional(),
    bytesHistoryFirst: z.number().int().nonnegative().optional(),
    bytesSystemFirst: z.number().int().nonnegative().optional(),
    bytesTurnFirst: z.number().int().nonnegative().optional(),
    promptShaFirst: z.string().max(128).optional(),
    toolsCatalogShaFirst: z.string().max(128).optional(),

    // Health signals
    historyRepaired: z
      .object({
        repaired: z.boolean(),
        dropped: z.number().int().nonnegative(),
        reconciled: z.number().int().nonnegative()
      })
      .strict()
      .optional(),
    budgetNoteEmitted: z.boolean().default(false),

    // Event arrays (bounded to prevent payload bloat)
    toolEvents: z.array(ToolEventEntrySchema).max(50),
    llmCallEvents: z.array(LlmCallEventEntrySchema).max(30)
  })
  .strict();

export type TurnDetailIngest = z.infer<typeof TurnDetailIngestSchema>;

// Soft cap = warn (WS3 §2.5: notifications + Activity marker; no enforcement).
// Routes as `threshold` (WS3 §7 line 149; WS8 §144 → push channel).
export const CostCapSoftSchema = EventEnvelopeSchema.extend({
  type: z.literal('cost.cap.soft'),
  class: z.literal('threshold'),
  needs_judgment: z.literal(false), // operator can react but no gate
  payload: z
    .object({
      scope: z.enum(['agent', 'squad', 'workspace']),
      scopeId: z.string().min(1),
      window: z.enum(['day', 'month', 'lifetime']),
      limitUsd: z.number().positive(),
      actualUsd: z.number().nonnegative(),
      percentage: z.number().nonnegative() // 0–100+
    })
    .strict()
}).strict();

export type CostCapSoft = z.infer<typeof CostCapSoftSchema>;

// Hard cap = pause (WS3 §2.5: drives the existing budget-pause path).
// needs_judgment=true so notifications-api routes as an interrupt. Class
// `threshold` per WS3 §7 line 149 (explicit spec contract).
export const CostCapHardSchema = EventEnvelopeSchema.extend({
  type: z.literal('cost.cap.hard'),
  class: z.literal('threshold'),
  needs_judgment: z.literal(true),
  priority: z.literal('high'),
  payload: z
    .object({
      scope: z.enum(['agent', 'squad', 'workspace']),
      scopeId: z.string().min(1),
      window: z.enum(['day', 'month', 'lifetime']),
      limitUsd: z.number().positive(),
      actualUsd: z.number().nonnegative()
    })
    .strict()
}).strict();

export type CostCapHard = z.infer<typeof CostCapHardSchema>;

// ── Discriminated union + parser ────────────────────────────────────────────────

// All currently-shipped event types. WS4/WS7/WS11 add their own schemas in their
// own commits and extend this union when they land.
export const EventSchema = z.discriminatedUnion('type', [
  CostRecordedSchema,
  CostCapSoftSchema,
  CostCapHardSchema
]);

export type Event = z.infer<typeof EventSchema>;

// Parse an unknown JSON payload (e.g. a NATS msg) into a typed event. Throws if
// the shape doesn't match — consumers do this AT the trust boundary, once. After
// that, TypeScript carries the type through.
export function parseEvent(raw: unknown): Event {
  return EventSchema.parse(raw);
}

// Safe variant — returns {success, data}|{success, error}; for code paths that
// route on multiple sources and want to skip malformed payloads instead of throwing.
export function safeParseEvent(raw: unknown): z.SafeParseReturnType<unknown, Event> {
  return EventSchema.safeParse(raw);
}

// Envelope-only safe parser — for consumers that route on envelope fields
// (`class`, `priority`, `needs_judgment`, `workspaceId`) and forward the raw
// payload through as `unknown`. The discriminated `safeParseEvent` rejects any
// event whose `type` hasn't been added to the union yet (WS4 automation_run,
// WS11 gate.*, future mentions) — the notifications subscriber doesn't need to
// gatekeep on payload shape, only on the envelope contract, so this widens the
// trust boundary without losing it.
//
// Strips `payload` before validating because EventEnvelopeSchema is `.strict()`
// (extra keys throw); returns the stripped payload alongside the typed envelope.
export type EnvelopeParseResult =
  | { success: true; envelope: EventEnvelope; payload: unknown }
  | { success: false; error: z.ZodError };

export function safeParseEnvelope(raw: unknown): EnvelopeParseResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return EventEnvelopeSchema.safeParse(raw) as EnvelopeParseResult;
  }
  const { payload, ...envelopeFields } = raw as Record<string, unknown>;
  const parsed = EventEnvelopeSchema.safeParse(envelopeFields);
  if (!parsed.success) return { success: false, error: parsed.error };
  return { success: true, envelope: parsed.data, payload };
}

// NATS subject helper — every WS3 cost event lands on `cost.recorded.<workspaceId>`
// per WS3 spec; this is the place subjects are derived from envelopes so producers
// never compose subjects ad-hoc (drift risk).
export function subjectFor(event: Pick<EventEnvelope, 'type' | 'workspaceId'>): string {
  return `${event.type}.${event.workspaceId}`;
}

// Agent messaging wire envelopes (AGENT-NATS-PROTOCOL §3 + Appendix A) — the canonical shared
// contract for inbox/channel/control/activity messages, promoted out of the four files that
// previously defined them inline (the drift that caused Gaps 1 & 2). See ./messaging.ts.
export {
  WidgetDocSchema,
  InboxMessageSchema,
  ChannelMessageSchema,
  ChatMessageSchema,
  SystemMessageSchema,
  SystemEventSchema,
  ControlMessageSchema,
  ActivityEventSchema,
  CONTROL_ACTIONS,
  parseInboxMessage,
  parseChannelMessage,
  parseControlMessage,
  parseActivityEvent,
} from './messaging';
export type {
  WidgetDoc,
  InboxMessage,
  ChannelMessage,
  ChatMessage,
  SystemMessage,
  SystemEvent,
  ControlMessage,
  ActivityEvent,
} from './messaging';
