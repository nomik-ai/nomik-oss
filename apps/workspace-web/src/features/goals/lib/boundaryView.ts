// Pure presentation helpers for the goal BOUNDARY + its live state (D-GOAL-8). No React, no I/O — just
// label/format/tone derivations the goal card + budget meter render. Unit-tested in boundaryView.test.ts.

import type { BoundaryState } from '../api/types'

// Localizes the NUMBER format per the viewer's locale; the currency stays USD — never converted.
function dollars(cents: number, locale: string): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' }).format(cents / 100)
}

export type BoundaryTone = 'positive' | 'warning' | 'negative' | 'neutral'

/** The budget meter line: "$3.50 / $4.00 (88%)" + a tone (ok→positive, soft→warning, breach→negative).
 *  React callers pass `fmt.ctx.locale`; defaults to 'en-US' so unit tests stay green. */
export function budgetView(state: BoundaryState | null, locale: string = 'en-US'): { label: string; tone: BoundaryTone; pct: number } | null {
  if (!state?.budget) return null
  const b = state.budget
  const tone: BoundaryTone = b.state === 'breach' ? 'negative' : b.state === 'soft' ? 'warning' : 'positive'
  return { label: `${dollars(b.spentUsdCents, locale)} / ${dollars(b.limitUsdCents, locale)} (${b.pct}%)`, tone, pct: Math.min(100, b.pct) }
}

/** The deadline line: "Overdue" / "Due in 6h" / "Due in 3d". */
export function deadlineView(state: BoundaryState | null): { label: string; tone: BoundaryTone } | null {
  if (!state?.deadline) return null
  const d = state.deadline
  if (d.state === 'overdue') return { label: 'Overdue', tone: 'negative' }
  const h = d.hoursRemaining
  const label = h < 24 ? `Due in ${Math.max(1, Math.round(h))}h` : `Due in ${Math.round(h / 24)}d`
  return { label, tone: d.state === 'due_soon' ? 'warning' : 'neutral' }
}

/** The single pause-and-ask banner a breached goal shows — null when in bounds. */
export function breachBanner(state: BoundaryState | null): string | null {
  if (!state?.breached) return null
  if (state.budget?.state === 'breach' && state.deadline?.state === 'overdue') return 'Over budget and past deadline — pause and ask: extend or stop?'
  if (state.budget?.state === 'breach') return 'Over budget — pause and ask: extend or stop?'
  return 'Past deadline — pause and ask: extend or stop?'
}
