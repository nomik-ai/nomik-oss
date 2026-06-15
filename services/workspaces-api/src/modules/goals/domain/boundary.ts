// 🟢 DOMAIN LAYER — the goal BOUNDARY: the declared guardrails + their LIVE state + the pause-and-ask
// gate policy (D-GOAL-8). PURE: no pg / express / clock (the clock is injected as `nowIso`). The budget
// state is computed from the per-goal cost sum the rollup already produces; a breach escalates the gate
// to "pause and ask", never deletes work. Unit-tested in test/goal-boundary-test.ts.
//
// NOTE: the gate-level / risk-class vocabularies below MIRROR packages/platform's gate policy. The
// domain layer takes no external deps (architecture standard), so they are restated here, not imported.

import type { GoalBoundary, BoundaryState } from './types';

/** Gate levels, mirrored from @nomik/platform GateLevel (free < review < approval). */
export const GATE_LEVELS: readonly string[] = ['free', 'review', 'approval'];
/** Risk classes, mirrored from @nomik/platform RiskCategory. */
export const RISK_CLASSES: readonly string[] = ['outbound', 'money', 'destructive', 'release', 'access', 'org', 'data'];

const DEFAULT_SOFT_PCT = 80;
const DUE_SOON_HOURS = 24;

export type BoundaryValidation = { ok: true; boundary: GoalBoundary } | { ok: false; error: string };

/** Validate a raw `boundary` payload → a typed GoalBoundary or a 422-able message. Every field is
 *  optional (D-GOAL-8: guardrails are nudged + reversible); an empty object is a valid (inert) boundary. */
export function validateBoundary(raw: unknown): BoundaryValidation {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: '`boundary` must be an object' };
  const b = raw as Record<string, unknown>;

  const budgetUsdCents = b.budgetUsdCents === undefined || b.budgetUsdCents === null ? null : b.budgetUsdCents;
  if (budgetUsdCents !== null && (typeof budgetUsdCents !== 'number' || !Number.isInteger(budgetUsdCents) || budgetUsdCents < 0)) {
    return { ok: false, error: '`boundary.budgetUsdCents` must be a non-negative integer (cents) or null' };
  }
  const softPct = b.softPct === undefined || b.softPct === null ? null : b.softPct;
  if (softPct !== null && (typeof softPct !== 'number' || !Number.isInteger(softPct) || softPct < 1 || softPct > 99)) {
    return { ok: false, error: '`boundary.softPct` must be an integer 1–99 or null' };
  }
  const deadline = b.deadline === undefined || b.deadline === null ? null : b.deadline;
  if (deadline !== null && (typeof deadline !== 'string' || Number.isNaN(Date.parse(deadline)))) {
    return { ok: false, error: '`boundary.deadline` must be an ISO timestamp string or null' };
  }
  let autonomy: Record<string, string> | null = null;
  if (b.autonomy !== undefined && b.autonomy !== null) {
    if (typeof b.autonomy !== 'object' || Array.isArray(b.autonomy)) return { ok: false, error: '`boundary.autonomy` must be an object or null' };
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(b.autonomy as Record<string, unknown>)) {
      if (!RISK_CLASSES.includes(k)) return { ok: false, error: `\`boundary.autonomy\` key must be one of: ${RISK_CLASSES.join(', ')}` };
      if (typeof v !== 'string' || !GATE_LEVELS.includes(v)) return { ok: false, error: `\`boundary.autonomy.${k}\` must be one of: ${GATE_LEVELS.join(', ')}` };
      out[k] = v;
    }
    autonomy = out;
  }
  return { ok: true, boundary: { budgetUsdCents, softPct, deadline, autonomy } };
}

/** Compute the LIVE boundary state from the goal's spend (cents, from the rollup) + the clock.
 *  budget: spent ≥ limit → breach; spent ≥ soft% of limit → soft; else ok.
 *  deadline: past → overdue; within 24h → due_soon; else ok.
 *  breached = budget breach OR overdue → the pause-and-ask signal. */
export function evaluateBoundary(boundary: GoalBoundary, spentUsdCents: number, nowIso: string): BoundaryState {
  const now = Date.parse(nowIso);

  let budget: BoundaryState['budget'] = null;
  if (boundary.budgetUsdCents !== null && boundary.budgetUsdCents > 0) {
    const limit = boundary.budgetUsdCents;
    const spent = Math.max(0, Math.round(spentUsdCents));
    const ratioPct = (spent / limit) * 100;      // exact — drives the state threshold
    const pct = Math.round(ratioPct);            // rounded — for display only
    const softPct = boundary.softPct ?? DEFAULT_SOFT_PCT;
    const state = spent >= limit ? 'breach' : ratioPct >= softPct ? 'soft' : 'ok';
    budget = { limitUsdCents: limit, spentUsdCents: spent, remainingUsdCents: limit - spent, pct, state };
  }

  let deadline: BoundaryState['deadline'] = null;
  if (boundary.deadline !== null) {
    const at = Date.parse(boundary.deadline);
    if (!Number.isNaN(at) && !Number.isNaN(now)) {
      const hoursRemaining = Math.round(((at - now) / 3_600_000) * 10) / 10;
      const state = hoursRemaining < 0 ? 'overdue' : hoursRemaining <= DUE_SOON_HOURS ? 'due_soon' : 'ok';
      deadline = { at: boundary.deadline, state, hoursRemaining };
    }
  }

  const breached = budget?.state === 'breach' || deadline?.state === 'overdue';
  return { budget, deadline, breached };
}

/** The pause-and-ask gate policy (D-GOAL-8): a boundary breach escalates a would-be-allowed action to
 *  approval ("pause and ask: extend or stop?"). It NEVER relaxes the gate — a breach can only tighten.
 *  Pure; the live dispatcher feeds this alongside evaluateGate. (No-op when the goal is in bounds.) */
export function escalateGateOnBreach(level: string, breached: boolean): string {
  if (breached && (level === 'free' || level === 'review')) return 'approval';
  return level;
}

/** D-GOAL-8 HARD WALL (CONDUCTOR-LOOP §G4) — a BUDGET breach (cost ceiling crossed) is a wall, not a
 *  speed-bump: once the goal's cost allowance is spent, NEW consequential work must HALT rather than keep
 *  escalating to approvals a human can grind through (the gap that let an over-budget goal burn forever).
 *  A DEADLINE overdue is softer and stays the escalate-to-approval pause-and-ask (escalateGateOnBreach) —
 *  the work may still be worth finishing. The lever to clear the wall is to EXTEND the budget or CLOSE the
 *  goal, both OFF the spend path. PURE; the live dispatcher maps `true` → a hard refusal. */
export function isBudgetExhausted(state: BoundaryState): boolean {
  return state.budget?.state === 'breach';
}
