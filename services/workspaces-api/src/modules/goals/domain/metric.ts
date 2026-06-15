// 🟢 DOMAIN LAYER — the goal METRIC: the declared destination + the ACHIEVEMENT evaluator. PURE: no
// pg / express / clock. The achievement axis of the 2-D verdict is SERVER-COMPUTED at close from a
// PLATFORM-READ value (never the request body) — this module decides hit/miss; the repo sources the
// value. Unit-tested in test/goal-metric-test.ts.

import type { GoalMetric, GoalAchievement, MetricComparator, MetricSource } from './types';

export const METRIC_COMPARATORS: readonly MetricComparator[] = ['>=', '<=', '=='];

// INTERNAL sources read LIVE off the same goal_id aggregates the rollup computes — unspoofable, RLS-
// scoped, zero connector infra. A count source always has a reading (0 is a valid reading).
export const INTERNAL_METRIC_SOURCES: readonly MetricSource[] = ['tasks_done', 'tasks_total', 'cost_usd_cents', 'workflow_runs', 'approvals', 'learnings'];
// RECORDED sources take their value from the latest trusted goal_metric_reading. 'manual' = a human
// records it; 'connector' = a bound connection's automation records it (another platform writer of the
// SAME readings — never the agent). 'unmeasured' until a reading exists.
export const RECORDED_METRIC_SOURCES: readonly MetricSource[] = ['manual', 'connector'];
export const METRIC_SOURCES: readonly MetricSource[] = [...INTERNAL_METRIC_SOURCES, ...RECORDED_METRIC_SOURCES];

/** Does this metric read LIVE off the rollup (true) or off a recorded reading (false)? */
export function isInternalSource(source: MetricSource): boolean {
  return INTERNAL_METRIC_SOURCES.includes(source);
}

/** ACHIEVEMENT = did the platform-read value meet the target? hit when (value <comparator> target).
 *  A null/non-finite reading (source not bound / no reading recorded yet) → 'unmeasured' — honest,
 *  blameless. NEVER derived from a client/agent assertion (the caller sources `reading` server-side). */
export function evaluateAchievement(metric: GoalMetric, reading: number | null): GoalAchievement {
  if (reading === null || !Number.isFinite(reading)) return 'unmeasured';
  switch (metric.comparator) {
    case '>=': return reading >= metric.target ? 'hit' : 'miss';
    case '<=': return reading <= metric.target ? 'hit' : 'miss';
    case '==': return reading === metric.target ? 'hit' : 'miss';
    default:   return 'unmeasured';
  }
}

export type MetricValidation = { ok: true; metric: GoalMetric } | { ok: false; error: string };

/** Validate a raw `metric` payload → a typed GoalMetric or a 422-able message. PURE (the controller
 *  maps the error). A goal metric is optional (D-GOAL-3); this only runs when one is supplied. */
export function validateMetric(raw: unknown): MetricValidation {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: '`metric` must be an object' };
  const m = raw as Record<string, unknown>;
  if (typeof m.key !== 'string' || !m.key.trim() || m.key.length > 120) return { ok: false, error: '`metric.key` must be a non-empty string <= 120 chars' };
  if (typeof m.label !== 'string' || !m.label.trim() || m.label.length > 120) return { ok: false, error: '`metric.label` must be a non-empty string <= 120 chars' };
  if (typeof m.target !== 'number' || !Number.isFinite(m.target)) return { ok: false, error: '`metric.target` must be a finite number' };
  if (typeof m.comparator !== 'string' || !METRIC_COMPARATORS.includes(m.comparator as MetricComparator)) {
    return { ok: false, error: `\`metric.comparator\` must be one of: ${METRIC_COMPARATORS.join(', ')}` };
  }
  if (typeof m.source !== 'string' || !METRIC_SOURCES.includes(m.source as MetricSource)) {
    return { ok: false, error: `\`metric.source\` must be one of: ${METRIC_SOURCES.join(', ')}` };
  }
  const unit = m.unit === undefined || m.unit === null ? null : m.unit;
  if (unit !== null && (typeof unit !== 'string' || unit.length > 24)) return { ok: false, error: '`metric.unit` must be a string <= 24 chars or null' };
  const baseline = m.baseline === undefined || m.baseline === null ? null : m.baseline;
  if (baseline !== null && (typeof baseline !== 'number' || !Number.isFinite(baseline))) return { ok: false, error: '`metric.baseline` must be a finite number or null' };
  // connectorId — which connection writes this metric's readings. Required for source 'connector' (the
  // binding is what makes a connector source meaningful); must be absent/null for every other source.
  const connectorId = m.connectorId === undefined || m.connectorId === null ? null : m.connectorId;
  if (connectorId !== null && (typeof connectorId !== 'string' || !connectorId.trim() || connectorId.length > 200)) {
    return { ok: false, error: '`metric.connectorId` must be a string <= 200 chars or null' };
  }
  if (m.source === 'connector' && connectorId === null) return { ok: false, error: "`metric.connectorId` is required when `metric.source` is 'connector'" };
  if (m.source !== 'connector' && connectorId !== null) return { ok: false, error: "`metric.connectorId` is only valid when `metric.source` is 'connector'" };
  return {
    ok: true,
    metric: {
      key: m.key.trim(),
      label: m.label.trim(),
      target: m.target,
      comparator: m.comparator as MetricComparator,
      source: m.source as MetricSource,
      unit: unit as string | null,
      baseline: baseline as number | null,
      connectorId: connectorId === null ? null : (connectorId as string).trim(),
    },
  };
}
