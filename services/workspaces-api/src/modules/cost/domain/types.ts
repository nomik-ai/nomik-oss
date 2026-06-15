// 🟢 DOMAIN-ADJACENT TYPES - WS3 cost module shared shapes.
//
// The wire shape (CostRecorded from @nomik/platform/events) is camelCase; the
// DB row is snake_case. Repository methods take a CostEventInput shaped like
// the unpacked CostRecorded.payload + envelope fields the consumer needs.

export type Engine = 'claude' | 'codex' | 'gemini' | 'openai';
export type Mode = 'byok' | 'managed' | 'local';
export type CapState = 'ok' | 'soft' | 'hard';
export type CapWindow = 'day' | 'month' | 'lifetime';

// Insert payload — the worker→consumer transport already validated this against
// CostRecordedSchema (zod) at the trust boundary, so the repo trusts shape.
//
// Phase 0 (TOOL-ECONOMICS §0.9 + migration 159): 22 OPTIONAL analytics-v1 fields appended
// at the tail. Worker populates from in-scope values; older workers / non-claude engines
// omit them and the column stores NULL.
export interface CostEventInput {
  eventId: string;          // CostRecorded.payload.eventId — natural-key dedupe alongside (agent, session, ts, thread)
  ts: Date;                 // wall-clock from CostRecorded.emittedAt (worker authoritative)
  workspaceId: string;      // envelope.workspaceId
  agentId: string;          // payload.agentId
  sessionId?: string | null;
  threadId?: string | null;
  squadId?: string | null;
  engine: Engine;
  model: string;
  mode: Mode;
  tokensInput: number;
  tokensOutput: number;
  tokensReasoning: number;
  tokensCacheRead: number;  // 90%-off prefix hits (M3 cache hit ratio)
  tokensCacheWrite: number; // cache-creation (5m/1h write surcharge)
  costUsd: number;          // 0 for local (priced=false) — provider/list cost
  priced: boolean;
  capState?: CapState | null; // step 4 fills this at insert-time

  // ── Phase 0 analytics-v1 extensions (migration 159) ──────────────────────────
  runId?: string | null;
  cacheHitRate?: number | null;
  latencyMs?: number | null;
  ttftMs?: number | null;
  bytesCatalog?: number | null;
  bytesHistory?: number | null;
  bytesSystem?: number | null;
  bytesTurn?: number | null;
  toolCallsCount?: number | null;
  llmCallsCount?: number | null;
  apiCallsCount?: number | null;
  toolErrorsCount?: number | null;
  retriesCount?: number | null;
  iterCount?: number | null;
  ceremonyRatio?: number | null;
  assemblyContextPct?: number | null;
  promptSha?: string | null;
  toolsCatalogSha?: string | null;
  runtimeImageSha?: string | null;
  agentRole?: string | null;
  /** ORACLE-UNIFICATION (D-ORC-23, §5 P3+P4): canonical 'oracle'|'specialist'. */
  agentKind?: 'oracle' | 'specialist' | null;
  turnInterrupted?: boolean | null;
  historyRepairedCount?: number | null;
  budgetNoteEmitted?: boolean | null;

  // ── Phase 3.5 LEARNING extensions ──
  runOutcome?: 'success' | 'partial' | 'failed' | 'interrupted' | 'tool_loop_max' | null;
  personaVersion?: number | null;
  // feedbackPolarity + feedbackAt are NOT set by the worker — they're populated
  // by a future /v1/cost-events/:id/feedback endpoint when the UI ships.

  // ── next-UX P2 (goal spine) ── the goal the producing turn served (worker run context,
  // context-stamped). NULL = unattributed (pre-goal rows + non-goal turns). Soft-FK (mig 207).
  goalId?: string | null;

  // ── INTERACTION-TRACE Phase 1 (migration 267) — the saga span spine ──
  // traceId = saga key; parentRunId = the causing turn (delegation/mention); triggeredBy
  // = the inbound message ids this turn consumed. NULL/empty for root + legacy rows.
  traceId?: string | null;
  parentRunId?: string | null;
  triggeredByMessageIds?: string[] | null;
}

// Row shape — all DB columns mapped to camelCase. Phase 0 analytics fields are nullable
// because (a) the column is NULL for legacy rows pre-mig 159 and (b) non-claude engines may
// not populate every field even post-migration.
export interface CostEventRow {
  id: string;
  eventId: string;
  ts: Date;
  workspaceId: string;
  agentId: string;
  sessionId: string | null;
  threadId: string | null;
  squadId: string | null;
  engine: Engine;
  model: string;
  mode: Mode;
  tokensInput: number;
  tokensOutput: number;
  tokensReasoning: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  costUsd: number;
  priced: boolean;
  capState: CapState | null;
  source: string;

  // Phase 0 analytics-v1 (all nullable in the row even though some have NOT NULL defaults
  // on the column — keeping `| null` makes legacy-row reads through this interface honest).
  runId: string | null;
  cacheHitRate: number | null;
  latencyMs: number | null;
  ttftMs: number | null;
  bytesCatalog: number | null;
  bytesHistory: number | null;
  bytesSystem: number | null;
  bytesTurn: number | null;
  toolCallsCount: number | null;
  llmCallsCount: number | null;
  apiCallsCount: number | null;
  toolErrorsCount: number | null;
  retriesCount: number | null;
  iterCount: number | null;
  ceremonyRatio: number | null;
  assemblyContextPct: number | null;
  promptSha: string | null;
  toolsCatalogSha: string | null;
  runtimeImageSha: string | null;
  agentRole: string | null;
  /** ORACLE-UNIFICATION (D-ORC-23, §5 P3+P4): canonical 'oracle'|'specialist'. */
  agentKind: 'oracle' | 'specialist' | null;
  turnInterrupted: boolean | null;
  historyRepairedCount: number | null;
  budgetNoteEmitted: boolean | null;

  // Phase 3.5 learning extensions
  runOutcome: 'success' | 'partial' | 'failed' | 'interrupted' | 'tool_loop_max' | null;
  personaVersion: number | null;
  feedbackPolarity: -1 | 0 | 1 | null;
  feedbackAt: Date | null;

  // INTERACTION-TRACE Phase 1 (migration 267) — saga span spine
  traceId: string | null;
  parentRunId: string | null;
  triggeredByMessageIds: string[] | null;
}

export interface InsertResult {
  inserted: boolean;        // false if natural-key dedupe / event_id collision
  row: CostEventRow | null;
}

export interface WorkspaceCostCap {
  workspaceId: string;
  window: CapWindow;
  limitUsd: number;
  softPct: number;
  enabled: boolean;
  updatedByPrincipalId: string | null;
  updatedAt: Date;
}

// ── TOOL-ECONOMICS Phase 1 — tool_event input/row shapes ───────────────────────
// docs/specs/TOOL-ECONOMICS.md §4 + migrations 160 + 162. Worker → wire shape
// (ToolEventEntry from @nomik/platform/events) → this Input → snake_case row.

export type ToolSource = 'squad' | 'connector' | 'engine' | 'fleet' | 'oracle';
export type ToolClass = 'read' | 'write' | 'decide' | 'meta';

export interface ToolEventInput {
  eventId: string;
  ts: Date;
  workspaceId: string;
  agentId: string;
  sessionId?: string | null;
  threadId?: string | null;
  runId: string;                       // NOT NULL per mig 160
  turnSeq: number;
  toolSeq: number;
  toolName: string;
  toolClass: ToolClass;
  toolSource: ToolSource;
  toolVersion?: string | null;
  mcpServerName: string;
  idempotencyKey?: string | null;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
  decisionMs?: number | null;
  execMs: number;
  ok: boolean;
  schemaInvalid: boolean;
  isError: boolean;
  errorCode?: string | null;
  replayOf?: string | null;
  inputBytes: number;
  outputBytes: number;
  structured: boolean;
  engine: Engine;
  model: string;
  mode: Mode;
  callEventId?: string | null;         // populated when llm_call_event row exists (mig 162)
  // Phase 3.5 learning extension
  inputArgsShapeSha?: string | null;
}

export interface ToolEventRow extends Required<Omit<ToolEventInput,
  'sessionId' | 'threadId' | 'toolVersion' | 'idempotencyKey' | 'decisionMs' | 'errorCode' | 'replayOf' | 'callEventId' | 'inputArgsShapeSha'
>> {
  id: string;
  sessionId: string | null;
  threadId: string | null;
  toolVersion: string | null;
  idempotencyKey: string | null;
  decisionMs: number | null;
  errorCode: string | null;
  replayOf: string | null;
  callEventId: string | null;
  inputArgsShapeSha: string | null;
  source: string;
}

// ── TOOL-ECONOMICS Phase 1 — llm_call_event input/row shapes ───────────────────
// docs/specs/TOOL-ECONOMICS.md §16.2 + migration 161.

// 2026-06-01 — Widened per TOOL-ECONOMICS Phase 3.5+ — one engine can ride many
// providers (Anthropic-format compat, OpenAI-format aggregators, Vertex wrap of
// Gemini). Engines now derive provider from baseURL at runtime via
// agent-worker/src/engines/providers.ts → detectProvider().
export type Provider =
  | 'anthropic' | 'openai' | 'azure-openai' | 'google' | 'google-vertex'
  | 'deepseek' | 'openrouter' | 'together' | 'groq' | 'mistral' | 'fireworks'
  | 'perplexity' | 'anyscale' | 'cohere' | 'replicate' | 'cerebras'
  | 'self-hosted' | 'other';
export type ApiErrorClass =
  | 'rate_limit'
  | 'overloaded'
  | 'timeout'
  | 'content_filter'
  | 'invalid_request'
  | 'auth'
  | 'server_error'
  | 'unknown';

export interface LlmCallEventInput {
  eventId: string;
  ts: Date;
  workspaceId: string;
  agentId: string;
  sessionId?: string | null;
  threadId?: string | null;
  runId: string;
  turnSeq: number;
  callSeq: number;
  iter: number;

  engine: Engine;
  provider: Provider;
  model: string;
  modelVersionReturned?: string | null;
  endpoint: string;
  mode: Mode;
  providerRequestId?: string | null;
  providerRegion?: string | null;

  requestBytes: number;
  responseBytes: number;
  streamed: boolean;
  streamChunks?: number | null;
  streamAborted: boolean;

  temperature?: number | null;
  topP?: number | null;
  maxTokens?: number | null;
  thinkingEnabled: boolean;
  thinkingBudgetTokens?: number | null;
  toolChoice?: string | null;
  nToolsOffered?: number | null;

  promptSha?: string | null;
  toolsCatalogSha?: string | null;
  cacheBreakpoints?: number | null;
  cacheBlocksMarked?: string[] | null;

  tokensInput: number;
  tokensOutput: number;
  tokensReasoning: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  tokensTotal: number;

  latencyMs: number;
  ttftMs?: number | null;
  wallClockStartedAt?: Date | null;
  wallClockEndedAt?: Date | null;

  httpStatus: number;
  finishReason?: string | null;
  finishReasonRaw?: string | null;
  apiErrorClass?: ApiErrorClass | null;
  apiErrorCode?: string | null;
  apiErrorMessage?: string | null;

  rateLimitRequestsRemaining?: number | null;
  rateLimitTokensRemaining?: number | null;
  rateLimitRequestsResetAfterSec?: number | null;
  rateLimitTokensResetAfterSec?: number | null;

  retried: boolean;
  retryOf?: string | null;
  retryReason?: string | null;
  retryIsInferred: boolean;

  costUsd: number;
  pricingTableVersion?: string | null;

  capState?: CapState | null;
  interrupted: boolean;

  // ── Phase 3.5 LEARNING extensions ──
  reasoningChars?: number | null;
  reasoningTruncated?: boolean;
  gapMsBeforeNextCall?: number | null;
  // ── Phase 3.5+ region telemetry (mig 164) ──
  agentRegion?: string | null;
  // ── 🧭 AUTO MODEL ROUTING (mig 262) — the per-turn routed effort + decision reason. ──
  effort?: string | null;
  routeReason?: string | null;
}

export interface LlmCallEventRow extends Required<Omit<LlmCallEventInput,
  | 'sessionId' | 'threadId' | 'modelVersionReturned' | 'providerRequestId' | 'providerRegion'
  | 'streamChunks' | 'temperature' | 'topP' | 'maxTokens' | 'thinkingBudgetTokens' | 'toolChoice'
  | 'nToolsOffered' | 'promptSha' | 'toolsCatalogSha' | 'cacheBreakpoints' | 'cacheBlocksMarked'
  | 'ttftMs' | 'wallClockStartedAt' | 'wallClockEndedAt'
  | 'finishReason' | 'finishReasonRaw' | 'apiErrorClass' | 'apiErrorCode' | 'apiErrorMessage'
  | 'rateLimitRequestsRemaining' | 'rateLimitTokensRemaining'
  | 'rateLimitRequestsResetAfterSec' | 'rateLimitTokensResetAfterSec'
  | 'retryOf' | 'retryReason' | 'pricingTableVersion' | 'capState'
  | 'reasoningChars' | 'reasoningTruncated' | 'gapMsBeforeNextCall'
  | 'agentRegion' | 'effort' | 'routeReason'
>> {
  id: string;
  sessionId: string | null;
  threadId: string | null;
  modelVersionReturned: string | null;
  providerRequestId: string | null;
  providerRegion: string | null;
  streamChunks: number | null;
  temperature: number | null;
  topP: number | null;
  maxTokens: number | null;
  thinkingBudgetTokens: number | null;
  toolChoice: string | null;
  nToolsOffered: number | null;
  promptSha: string | null;
  toolsCatalogSha: string | null;
  cacheBreakpoints: number | null;
  cacheBlocksMarked: string[] | null;
  ttftMs: number | null;
  wallClockStartedAt: Date | null;
  wallClockEndedAt: Date | null;
  finishReason: string | null;
  finishReasonRaw: string | null;
  apiErrorClass: ApiErrorClass | null;
  apiErrorCode: string | null;
  apiErrorMessage: string | null;
  rateLimitRequestsRemaining: number | null;
  rateLimitTokensRemaining: number | null;
  rateLimitRequestsResetAfterSec: number | null;
  rateLimitTokensResetAfterSec: number | null;
  retryOf: string | null;
  retryReason: string | null;
  pricingTableVersion: string | null;
  capState: CapState | null;
  source: string;
  // Phase 3.5 learning extensions
  reasoningChars: number | null;
  reasoningTruncated: boolean;
  gapMsBeforeNextCall: number | null;
  // Phase 3.5+ region telemetry
  agentRegion: string | null;
}

// Insert outcomes — mirror the existing InsertResult shape so callers (modules) handle
// dedupe-vs-fresh uniformly. Batch insert returns counts only (rows are write-only here).
export interface BatchInsertResult {
  attempted: number;
  inserted: number;
  deduped: number;
}
