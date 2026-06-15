// 🟢 DOMAIN — INTERACTION-TRACE Phase 2 — the assembled-trace contract.
//
// Spec: docs/specs/INTERACTION-TRACE.md §2 (the read model).
//
// One human↔agent interaction is NOT a single turn — it's a causal DAG: a stimulus (a
// human message, an approval wake, a schedule tick) fans out to one or more agent turns,
// each of which may emit replies and cause FURTHER turns (delegation, @mention). The four
// scopes that make it navigable:
//
//   • action — one LLM call or one tool call (the atom). Joins to its turn by run_id.
//   • turn   — one engine execution (THE unit). Keyed by runId; the cost_event row.
//   • saga   — the full causal ripple of one stimulus. Keyed by traceId (this file's root).
//   • edges  — the many-to-many causality a parent-child tree can't express:
//              `consumes` (message → turn) and `causes` (turn → turn).
//
// All of this is assembled READ-SIDE from the durable ledger (cost_event ⋈ tool_event ⋈
// llm_call_event) — nothing here is a new write. The shapes are OTLP-adjacent on purpose:
// w3cTraceId + per-turn spanId map 1:1 to a W3C trace/span so an OTLP export is a trivial
// projection (a UUID with dashes stripped IS a 16-byte W3C trace id).

/** How a free-form lookup key resolved to a saga. */
export type TraceMatchedAs = 'traceId' | 'runId' | 'messageId' | 'threadId';

export interface TraceResolveResult {
  key: string;
  traceId: string;
  matchedAs: TraceMatchedAs;
}

/** Per-turn anomaly flags, computed server-side so every consumer (UI, alerting, the
 *  promote-to-scenario flow) agrees on what's pathological. */
export type TraceFlag =
  | 'error' // run_outcome = failed
  | 'tool_loop_max' // hit the tool-iteration ceiling
  | 'partial' // max_tokens / refusal / pause
  | 'interrupted' // barge-in / cancel
  | 'retried' // ≥1 transient provider retry
  | 'history_repaired' // self-healed an orphaned tool call (D-HEAL)
  | 'cost_outlier' // cost ≫ the saga's median turn cost
  | 'slow'; // latency ≫ the saga's median turn latency

export interface TraceLlmAction {
  kind: 'llm';
  callSeq: number;
  iter: number;
  model: string;
  provider: string | null;
  endpoint: string | null;
  tokensInput: number;
  tokensOutput: number;
  tokensReasoning: number;
  tokensTotal: number;
  latencyMs: number;
  ttftMs: number | null;
  httpStatus: number | null;
  finishReason: string | null;
  apiErrorClass: string | null;
  apiErrorCode: string | null;
  costUsd: number;
  retried: boolean;
  effort: string | null; // 🧭 auto-routing decision
  routeReason: string | null; // why the router picked this tier
  ts: string;
}

export interface TraceToolAction {
  kind: 'tool';
  toolSeq: number;
  turnSeq: number;
  toolName: string;
  toolClass: string;
  toolSource: string;
  mcpServerName: string | null;
  decisionMs: number | null; // model's time-to-decide on this tool
  execMs: number; // tool execution wall time
  ok: boolean;
  isError: boolean;
  errorCode: string | null; // the MCP `[<code>]` tag, if any
  inputBytes: number;
  outputBytes: number;
  ts: string;
}

export type TraceAction = TraceLlmAction | TraceToolAction;

/** One agent turn = one DAG node. */
export interface TraceTurnNode {
  kind: 'turn';
  runId: string;
  spanId: string; // OTel-derived: first 16 hex of run_id (a W3C span id)
  parentRunId: string | null; // the turn that caused this one (delegation/mention); null = root
  triggeredByMessageIds: string[]; // the inbound message ids this turn consumed (coalesced set)
  agentId: string;
  agentKind: 'oracle' | 'specialist' | null;
  threadId: string | null;
  goalId: string | null;
  model: string;
  engine: string;
  costUsd: number;
  tokensInput: number;
  tokensOutput: number;
  tokensReasoning: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  cacheHitRate: number | null;
  latencyMs: number | null;
  ttftMs: number | null;
  outcome: string | null; // run_outcome
  interrupted: boolean | null;
  retries: number | null;
  iterCount: number | null;
  toolCallsCount: number | null;
  llmCallsCount: number | null;
  startedAt: string; // ts
  flags: TraceFlag[];
  actions: TraceAction[]; // ordered llm + tool actions within the turn
}

export type TraceEdgeType = 'consumes' | 'causes';

/** A causal edge.
 *  - 'consumes': from = inbound messageId, to = the turn's runId (message → turn).
 *  - 'causes':   from = parent turn's runId, to = child turn's runId (turn → turn). */
export interface TraceEdge {
  type: TraceEdgeType;
  from: string;
  to: string;
}

export interface TraceSummary {
  turns: number;
  agents: string[];
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  toolCalls: number;
  llmCalls: number;
  errors: number; // turns whose outcome failed
  anomalies: number; // turns carrying ≥1 flag
  startedAt: string | null;
  endedAt: string | null;
  wallMs: number | null; // end − start across the saga
}

export interface InteractionTrace {
  traceId: string;
  w3cTraceId: string; // traceId with dashes stripped = an OTLP-ready W3C trace id
  workspaceId: string;
  summary: TraceSummary;
  turns: TraceTurnNode[]; // chronological (oldest → newest)
  edges: TraceEdge[];
}

export interface TraceRepository {
  /** Resolve any of {traceId, runId, messageId, threadId} to a single saga's traceId. */
  resolve(workspaceId: string, key: string): Promise<TraceResolveResult | null>;
  /** Assemble the full DAG for one saga. Returns null when the trace has no turns. */
  assemble(workspaceId: string, traceId: string): Promise<InteractionTrace | null>;
}
