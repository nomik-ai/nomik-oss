// INTERACTION-TRACE — client mirror of the workspaces-api trace contract.
// Source of truth: services/workspaces-api/src/modules/trace/domain/types.ts.
// Kept as a hand-mirror (not a shared package) because workspace-web has no build-time
// dependency on the API's TS; the shapes are small and stable.

export type TraceMatchedAs = 'traceId' | 'runId' | 'messageId' | 'threadId'

export interface TraceResolveResult {
  key: string
  traceId: string
  matchedAs: TraceMatchedAs
}

export type TraceFlag =
  | 'error'
  | 'tool_loop_max'
  | 'partial'
  | 'interrupted'
  | 'retried'
  | 'history_repaired'
  | 'cost_outlier'
  | 'slow'

export interface TraceLlmAction {
  kind: 'llm'
  callSeq: number
  iter: number
  model: string
  provider: string | null
  endpoint: string | null
  tokensInput: number
  tokensOutput: number
  tokensReasoning: number
  tokensTotal: number
  latencyMs: number
  ttftMs: number | null
  httpStatus: number | null
  finishReason: string | null
  apiErrorClass: string | null
  apiErrorCode: string | null
  costUsd: number
  retried: boolean
  effort: string | null
  routeReason: string | null
  ts: string
}

export interface TraceToolAction {
  kind: 'tool'
  toolSeq: number
  turnSeq: number
  toolName: string
  toolClass: string
  toolSource: string
  mcpServerName: string | null
  decisionMs: number | null
  execMs: number
  ok: boolean
  isError: boolean
  errorCode: string | null
  inputBytes: number
  outputBytes: number
  ts: string
}

export type TraceAction = TraceLlmAction | TraceToolAction

export interface TraceTurnNode {
  kind: 'turn'
  runId: string
  spanId: string
  parentRunId: string | null
  triggeredByMessageIds: string[]
  agentId: string
  agentKind: 'oracle' | 'specialist' | null
  threadId: string | null
  goalId: string | null
  model: string
  engine: string
  costUsd: number
  tokensInput: number
  tokensOutput: number
  tokensReasoning: number
  tokensCacheRead: number
  tokensCacheWrite: number
  cacheHitRate: number | null
  latencyMs: number | null
  ttftMs: number | null
  outcome: string | null
  interrupted: boolean | null
  retries: number | null
  iterCount: number | null
  toolCallsCount: number | null
  llmCallsCount: number | null
  startedAt: string
  flags: TraceFlag[]
  actions: TraceAction[]
}

export type TraceEdgeType = 'consumes' | 'causes'

export interface TraceEdge {
  type: TraceEdgeType
  from: string
  to: string
}

export interface TraceSummary {
  turns: number
  agents: string[]
  costUsd: number
  tokensIn: number
  tokensOut: number
  toolCalls: number
  llmCalls: number
  errors: number
  anomalies: number
  startedAt: string | null
  endedAt: string | null
  wallMs: number | null
}

export interface InteractionTrace {
  traceId: string
  w3cTraceId: string
  workspaceId: string
  summary: TraceSummary
  turns: TraceTurnNode[]
  edges: TraceEdge[]
}
