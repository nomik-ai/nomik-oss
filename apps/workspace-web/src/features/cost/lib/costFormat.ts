// next-UX P3 (M3), frame f16 — pure presentation helpers for the cost dashboard. Keeps the page JSX
// dumb: USD/token formatting that survives sub-cent NUMERIC(14,6) spend, plus a spend-sorted breakdown
// where each row carries its share-of-total for the bars. No DOM, no React — unit-tested in
// costFormat.test.ts.

import type { CostRollupRow } from '../api/types'

/** A breakdown row enriched for the bars: a display label + its fraction (0..1) of total spend. */
export interface RollupBar extends CostRollupRow {
  label: string
  /** Share of the window's total cost, 0..1. 0 when the total is 0 (no divide-by-zero). */
  pct: number
}

/** USD with cents, thousands-grouped per the viewer's locale (amounts stay USD — only the number
 *  grouping/decimals localize). cost_usd is NUMERIC(14,6), so a real spend can be $0.0004 — a tiny
 *  non-zero amount keeps 4 fractional digits rather than rounding to a misleading "$0.00".
 *  `locale` defaults to 'en-US' so existing callers/tests are byte-for-byte unchanged. */
export function formatUsd(usd: number, locale = 'en-US'): string {
  if (!Number.isFinite(usd) || usd === 0) return formatUsdAmount(0, locale, 2)
  const fractionDigits = Math.abs(usd) < 0.01 ? 4 : 2
  return formatUsdAmount(usd, locale, fractionDigits)
}

/** USD currency-style format at a fixed fraction-digit count, locale-grouped. */
function formatUsdAmount(usd: number, locale: string, fractionDigits: number): string {
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(usd)
}

/** Compact token counts: 1234 → "1.2k", 3_400_000 → "3.4M". One decimal under 10×, none above. */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0)}M`
}

/** Prompt-cache hit ratio (0..1) = cache_read / (cache_read + cache_write + input). The single
 *  highest-leverage cost metric — cache reads bill ~90% below fresh input. Returns null when there's
 *  no input-side traffic yet (so the tile shows "—" rather than a misleading 0%). */
export function cacheHitRate(t: { tokensIn: number; tokensCacheRead: number; tokensCacheWrite: number }): number | null {
  const denom = t.tokensCacheRead + t.tokensCacheWrite + t.tokensIn
  return denom > 0 ? t.tokensCacheRead / denom : null
}

/** A ratio (0..1) as a whole-percent string ("73%"), or "—" when null. */
export function formatPct(ratio: number | null): string {
  return ratio === null ? '—' : `${Math.round(ratio * 100)}%`
}

/** A human label for a 'day'-grouped key ('2026-06-01' → 'Jun 1'), localized per the viewer's locale
 *  (UTC so the calendar day never shifts). `locale` defaults to 'en-US' (keeps "Jun 1"). Pass-through
 *  if unparseable. */
export function formatDayKey(key: string, locale = 'en-US'): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(key)
  if (!m) return key
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(date)
}

/** Sort a rollup's rows by spend (desc) and stamp each with its share of total + a display label.
 *  `labelFor` resolves a raw key (agent/goal id, model, day) to something human; it falls back to the
 *  key when it returns undefined. The 'none' sentinel (unattributed) is the caller's to label. */
export function summarizeRollup(
  rows: CostRollupRow[],
  totalCost: number,
  labelFor?: (key: string) => string | undefined,
): RollupBar[] {
  const denom = totalCost > 0 ? totalCost : 0
  return rows
    .map((r) => ({
      ...r,
      label: labelFor?.(r.key) ?? r.key,
      pct: denom > 0 ? r.costUsd / denom : 0,
    }))
    .sort((a, b) => b.costUsd - a.costUsd)
}
