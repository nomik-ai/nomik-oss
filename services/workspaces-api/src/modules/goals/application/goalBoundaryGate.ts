// 🟡 APPLICATION — the pause-and-ask boundary-gate input (D-GOAL-8). Resolves whether an action's goal
// is over its boundary RIGHT NOW (budget breach OR overdue) so the connector dispatcher can escalate a
// would-be-allowed consequential AGENT action to approval ("pause and ask: extend or stop?"). This is the
// caller-resolved signal the dispatcher consumes — exactly like egressScope: the goals data stays here,
// the dispatcher only sees a boolean. Reads under the caller's already-bound RLS scope; no goal / no
// boundary → false (nothing to escalate). The clock is injected so the resolution stays testable.

import type { Database } from '@nomik/platform';
import { evaluateBoundary, isBudgetExhausted } from '../domain/boundary';
import type { GoalBoundary } from '../domain/types';

// Defense-in-depth: pin every read to the bound workspace GUC (FORCE RLS already isolates, this is the
// same belt-and-suspenders the repo uses).
const WS = "current_setting('app.current_workspace', true)::uuid";

/** The two boundary signals the connector gate consumes (CONDUCTOR-LOOP §G4):
 *   - `breached`        — budget breach OR overdue → the SOFT escalate-to-approval pause-and-ask.
 *   - `budgetExhausted` — cost ceiling crossed → the HARD WALL: new consequential work is denied. */
export interface GoalBoundarySignal {
  readonly breached: boolean;
  readonly budgetExhausted: boolean;
}

/** Resolve a goal's LIVE boundary signal at `nowIso` under the caller's bound RLS scope (one query path
 *  for both signals). Unknown goal / no boundary → both false (nothing to gate). */
export async function resolveGoalBoundarySignal(db: Database, goalId: string, nowIso: string): Promise<GoalBoundarySignal> {
  const g = await db.query<{ boundary: GoalBoundary | null }>(
    `SELECT fields->'boundary' AS boundary FROM workspace.record
      WHERE id = $1 AND object_type = 'goal' AND workspace_id = ${WS}`,
    [goalId],
  );
  const boundary = g.rowCount === 0 ? null : g.rows[0].boundary;
  if (!boundary) return { breached: false, budgetExhausted: false };

  // Same per-goal spend expression the rollup + boundaryState use (cents).
  const c = await db.query<{ v: string | number | null }>(
    `SELECT COALESCE(round(sum(cost_usd) * 100), 0) AS v FROM workspace.cost_event WHERE goal_id = $1 AND workspace_id = ${WS}`,
    [goalId],
  );
  const raw = c.rowCount === 0 ? 0 : c.rows[0].v;
  const spent = typeof raw === 'number' ? raw : parseFloat(String(raw ?? 0));
  const state = evaluateBoundary(boundary, Number.isFinite(spent) ? spent : 0, nowIso);
  return { breached: state.breached, budgetExhausted: isBudgetExhausted(state) };
}
