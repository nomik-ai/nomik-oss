// next-UX P3 (frame 10, cost-by-goal vs budget) — the per-goal budget lives on the goal's free
// JSONB charter (charter.budgetUsd, in whole USD) — no migration, set on the Goal HUB, read by both
// the HUB and the cost dashboard's by-goal panel. Pure math + parsing; unit-tested.

export interface BudgetView {
  /** The set budget in USD, or null when none is set. */
  budgetUsd: number | null
  /** Spend in USD (from the cost rollup's cents). */
  spentUsd: number
  /** spent / budget in [0, ∞); null when no budget. */
  ratio: number | null
  /** Graduated state — the 9-state vocabulary maps onto it (warn early, error over). */
  tone: 'none' | 'ok' | 'warning' | 'over'
}

/** Read budgetUsd off a goal's charter — tolerant of the free JSONB (non-number/≤0 → null). */
export function readBudgetUsd(charter: Record<string, unknown> | null | undefined): number | null {
  const v = charter?.budgetUsd
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null
}

/** Combine a goal's budget (charter) with its spend (rollup cents) into a render-ready view.
 *  Warn at ≥80% (graduated alerting — "warn before it bites"), error once over. */
export function budgetView(charter: Record<string, unknown> | null | undefined, spentUsdCents: number): BudgetView {
  const budgetUsd = readBudgetUsd(charter)
  const spentUsd = spentUsdCents / 100
  if (budgetUsd === null) return { budgetUsd: null, spentUsd, ratio: null, tone: 'none' }
  const ratio = spentUsd / budgetUsd
  const tone: BudgetView['tone'] = ratio >= 1 ? 'over' : ratio >= 0.8 ? 'warning' : 'ok'
  return { budgetUsd, spentUsd, ratio, tone }
}

/** Merge a budget into a charter for a PATCH — sets a positive number, or removes the key when
 *  cleared (null/≤0), so a cleared budget leaves no stale field. Returns a new object. */
export function withBudget(charter: Record<string, unknown> | null | undefined, budgetUsd: number | null): Record<string, unknown> {
  const next = { ...(charter ?? {}) }
  if (budgetUsd !== null && Number.isFinite(budgetUsd) && budgetUsd > 0) next.budgetUsd = budgetUsd
  else delete next.budgetUsd
  return next
}
