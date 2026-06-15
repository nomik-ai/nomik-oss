// Analytics event SHAPES the engines emit (TOOL-ECONOMICS Phase 3 §0.9 — max-fidelity payload).
// Extracted from the worker's observability/emitAnalytics.ts in the engine-package move: the
// SHAPES are part of the engine's EngineEvent vocabulary (analytics_tool_event /
// analytics_llm_call_event ride the events() stream), so they live with the engines; the
// EMITTER (buffer + fire-and-forget HTTP POST to workspaces-api) stays in the worker and
// re-imports these types. Mirror of TurnDetailIngestSchema entry shapes in @nomik/platform/events.

import type { CanonicalProvider } from '../engines/providers';

export interface ToolEventInput {
  eventId?: string;             // auto-generated if absent
  turnSeq: number;
  callSeq: number;
  toolSeq: number;
  ts?: string;                  // ISO ts; defaults to now
  toolName: string;
  toolSource: 'squad' | 'connector' | 'engine' | 'fleet' | 'oracle';
  toolClass: 'read' | 'write' | 'decide' | 'meta';
  toolVersion?: string;
  mcpServerName: string;
  idempotencyKey?: string;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  decisionMs?: number;
  execMs: number;
  ok: boolean;
  schemaInvalid?: boolean;
  isError?: boolean;
  errorCode?: string;
  replayOf?: string;
  inputBytes: number;
  outputBytes: number;
  structured?: boolean;
  engine: 'claude' | 'codex' | 'gemini' | 'openai';
  model: string;
  mode: 'byok' | 'managed' | 'local';
  callEventId?: string;
  // Phase 3.5 learning extension — args-shape SHA-256 truncated to 16 hex chars.
  inputArgsShapeSha?: string;
}

export interface LlmCallEventInput {
  eventId?: string;
  turnSeq: number;
  callSeq: number;
  iter: number;
  ts?: string;
  engine: 'claude' | 'codex' | 'gemini' | 'openai';
  // Single source for the provider set — see providers.ts detectProvider().
  // (Was a duplicated inline union; importing CanonicalProvider kills the drift.)
  provider: CanonicalProvider;
  model: string;
  modelVersionReturned?: string;
  endpoint: string;
  mode: 'byok' | 'managed' | 'local';
  providerRequestId?: string;
  providerRegion?: string;
  // 2026-06-01 — where THIS sandbox runs (env AGENT_REGION). Lets the panel diff
  // "sandbox in fra1 → provider in iad" latency. Worker fills, not engine.
  agentRegion?: string;
  requestBytes: number;
  responseBytes: number;
  streamed: boolean;
  streamChunks?: number;
  streamAborted?: boolean;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  thinkingEnabled?: boolean;
  thinkingBudgetTokens?: number;
  toolChoice?: string;
  nToolsOffered?: number;
  promptSha?: string;
  toolsCatalogSha?: string;
  cacheBreakpoints?: number;
  cacheBlocksMarked?: string[];
  tokensInput?: number;
  tokensOutput?: number;
  tokensReasoning?: number;
  tokensCacheRead?: number;
  tokensCacheWrite?: number;
  tokensTotal?: number;
  latencyMs: number;
  ttftMs?: number;
  wallClockStartedAt?: string;
  wallClockEndedAt?: string;
  httpStatus: number;
  finishReason?: string;
  finishReasonRaw?: string;
  apiErrorClass?: 'rate_limit' | 'overloaded' | 'timeout' | 'content_filter' | 'invalid_request' | 'auth' | 'server_error' | 'unknown';
  apiErrorCode?: string;
  apiErrorMessage?: string;
  rateLimitRequestsRemaining?: number;
  rateLimitTokensRemaining?: number;
  rateLimitRequestsResetAfterSec?: number;
  rateLimitTokensResetAfterSec?: number;
  retried?: boolean;
  retryOf?: string;
  retryReason?: string;
  retryIsInferred?: boolean;
  costUsd?: number;
  pricingTableVersion?: string;
  capState?: 'ok' | 'soft' | 'hard';
  interrupted?: boolean;
  // Phase 3.5 learning extensions
  reasoningChars?: number;
  reasoningTruncated?: boolean;
  gapMsBeforeNextCall?: number;
  // 🧭 AUTO MODEL ROUTING — the per-turn routing decision (auto mode only; undefined when the
  // session is pinned). `model`/`modelVersionReturned` above already attribute the routed model;
  // these add the effort tier + the short decision reason for the observability panel.
  effort?: string;
  routeReason?: string;
}
