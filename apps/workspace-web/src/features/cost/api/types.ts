// next-UX P3 (M3), frame f16 — the cost-dashboard read shapes. Mirrors workspaces-api
// CostController.getRollupSummary → { usage: { totals, rows } }, read off the pre-aggregated
// workspace.cost_rollup (NOT raw cost_event). `goal` is the dimension cost_rollup adds over the
// billing-exact /api/usage path.

export type RollupGroupBy = 'agent' | 'model' | 'day' | 'goal'

export interface CostRollupRow {
  /** The grouping key: an agent id, a model name, an ISO day, or a goal id ('none' = unattributed). */
  key: string
  costUsd: number
  tokensIn: number
  tokensOut: number
  /** Prompt-cache reads (cheap, ~90% off input) — the numerator of the cache-hit ratio. */
  tokensCacheRead: number
  /** Prompt-cache writes (cache creation) — counted in the cache-hit denominator. */
  tokensCacheWrite: number
  /** Turns (events) rolled into this bucket — SUM(turn_count). */
  rowCount: number
}

export interface CostRollup {
  totals: { costUsd: number; tokensIn: number; tokensOut: number; tokensCacheRead: number; tokensCacheWrite: number; rowCount: number }
  rows: CostRollupRow[]
}

export interface RollupParams {
  /** ISO date — bounds bucket_day (inclusive lower). */
  from?: string
  /** ISO date — bounds bucket_day (inclusive upper). */
  to?: string
  groupBy?: RollupGroupBy
}

// ── Live stream + cap gauges (frame f16) ────────────────────────────────────
// Mirrors workspaces-api CostStreamHub.CostStreamEvent + CapService.CapWindowSnapshot.

export type CapState = 'ok' | 'soft' | 'hard'
export type CapWindow = 'day' | 'month' | 'lifetime'

export interface CapWindowSnapshot {
  window: CapWindow
  state: CapState
  actualUsd: number
  limitUsd: number
  softPct: number
  percentage: number
}

/** One billed turn off the SSE stream — the dashboard's live tick. */
export interface CostTurnEvent {
  kind: 'turn'
  ts: string
  agentId: string
  model: string
  costUsd: number
  tokensIn: number
  tokensOut: number
  tokensCacheRead: number
  tokensCacheWrite: number
}

export interface CostCapEvent {
  kind: 'cap'
  state: CapState
  perWindow: CapWindowSnapshot[]
}

export type CostStreamEvent = CostTurnEvent | CostCapEvent
