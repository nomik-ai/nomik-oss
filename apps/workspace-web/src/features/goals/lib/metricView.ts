// Pure presentation helpers for the goal METRIC + the achievement axis (frame #f9). No React, no I/O —
// just label/format/tone derivations the goal card + verdict banner render. Unit-tested in metricView.test.ts.

import type { GoalMetric, GoalAchievement, MetricComparator } from '../api/types'

const COMPARATOR_SYMBOL: Record<MetricComparator, string> = { '>=': '≥', '<=': '≤', '==': '=' }

export function comparatorSymbol(c: MetricComparator): string {
  return COMPARATOR_SYMBOL[c] ?? c
}

/** Format a metric value with its unit. A unit of '$' / '¢' / '%' hugs the number; others trail it.
 *  The number is grouped per the viewer's locale; React callers pass `fmt.ctx.locale`. */
export function formatMetricValue(value: number, unit: string | null, locale: string = 'en-US'): string {
  const n = Number.isInteger(value)
    ? new Intl.NumberFormat(locale).format(value)
    : new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value)
  if (!unit) return n
  if (unit === '$') return `$${n}`
  if (unit === '¢' || unit === '%') return `${n}${unit}`
  return `${n} ${unit}`
}

/** The target restated as a goal: "≤ 50 count" / "≥ $1,000". */
export function metricTargetLabel(metric: GoalMetric, locale: string = 'en-US'): string {
  return `${comparatorSymbol(metric.comparator)} ${formatMetricValue(metric.target, metric.unit, locale)}`
}

/** The headline a card shows for a measured goal: "Open tickets · ≤ 50 count". */
export function metricSummary(metric: GoalMetric, locale: string = 'en-US'): string {
  return `${metric.label} · ${metricTargetLabel(metric, locale)}`
}

export interface AchievementView { label: string; tone: 'positive' | 'negative' | 'neutral' }

const ACHIEVEMENT_VIEW: Record<GoalAchievement, AchievementView> = {
  hit: { label: 'Hit', tone: 'positive' },
  miss: { label: 'Missed', tone: 'negative' },
  unmeasured: { label: 'Unmeasured', tone: 'neutral' },
}

export function achievementView(achievement: GoalAchievement): AchievementView {
  return ACHIEVEMENT_VIEW[achievement] ?? ACHIEVEMENT_VIEW.unmeasured
}

export interface MetricMovement { from: number | null; to: number; delta: number | null; deltaLabel: string | null }

/** The "moved the needle" delta from baseline → the read value. null baseline ⇒ no delta to show. */
export function metricMovement(metric: GoalMetric, value: number, locale: string = 'en-US'): MetricMovement {
  if (metric.baseline === null) return { from: null, to: value, delta: null, deltaLabel: null }
  const delta = value - metric.baseline
  const sign = delta > 0 ? '+' : delta < 0 ? '−' : '±'
  return { from: metric.baseline, to: value, delta, deltaLabel: `${sign}${formatMetricValue(Math.abs(delta), metric.unit, locale)}` }
}
