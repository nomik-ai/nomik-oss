// next-UX P5 (M4) — pure presentation helpers for the org-home cost roll-up. Cents→USD formatting +
// each workspace's share of the org total (for the spend bars). The roll-up arrives spend-sorted from
// workspace.org_cost_rollup, so this only stamps the share. No DOM — unit-tested in orgCost.test.ts.

import type { OrgWorkspaceCost } from '../api/types'

/** Integer cents → USD "$X,XXX.XX", grouped per the viewer's locale (amount stays USD — only the
 *  number grouping/decimals localize). The org cost roll-up sums in cents to avoid float drift.
 *  `locale` defaults to 'en-US' so existing callers/tests are byte-for-byte unchanged. */
export function formatCents(cents: number, locale = 'en-US'): string {
  const usd = Number.isFinite(cents) ? cents / 100 : 0
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(usd)
}

export interface OrgCostBar extends OrgWorkspaceCost {
  /** Share of the org's total spend, 0..1 (0 when the total is 0 — no divide-by-zero). */
  pct: number
}

export function withShare(workspaces: OrgWorkspaceCost[], totalCents: number): OrgCostBar[] {
  const denom = totalCents > 0 ? totalCents : 0
  return workspaces.map((w) => ({ ...w, pct: denom > 0 ? w.costUsdCents / denom : 0 }))
}
