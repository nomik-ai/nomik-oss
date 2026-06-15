// 🟢 DOMAIN LAYER — goal repository contract. The Postgres implementation lives in
// infrastructure/PostgresGoalRepository.ts; every method runs under the request's
// app.current_workspace GUC (FORCEd RLS), so all reads/writes are workspace-isolated.

import type { Goal, GoalHub, GoalRollup, GoalVerdict, GoalMetric, GoalStatus, MetricReading, SubtreeRollup, CreateGoalInput, UpdateGoalInput, ListGoalsOptions } from './types';
// (GoalBoundary state is computed in the controller from goalSpendUsdCents + domain/boundary.ts.)

export interface GoalRepository {
  /** Insert a goal in the active workspace. Validates parentGoalId (if given) is in-workspace,
   *  throwing ParentGoalNotFoundError otherwise. */
  create(input: CreateGoalInput): Promise<Goal>;
  findById(id: string): Promise<Goal | null>;
  list(opts: ListGoalsOptions): Promise<Goal[]>;
  /** Patch the mutable fields; returns the updated row, or null if the id isn't in-workspace. A status
   *  patch (always to a NON-terminal value — terminal goes through close()) clears any prior close
   *  record, i.e. re-opening a closed goal drops its stale verdict. */
  update(id: string, input: UpdateGoalInput): Promise<Goal | null>;
  /** Atomically close a goal: set the terminal status + the server-computed verdict + closed_at/by.
   *  The ONLY writer of the verdict column. Returns the closed row, or null if not in-workspace. */
  close(id: string, status: GoalStatus, verdict: GoalVerdict, closedByPrincipalId: string | null): Promise<Goal | null>;
  /** Board-task evidence for a goal's completion axis: tasks done / total attributed to it (from the
   *  board read-model, RLS-scoped). 0/0 until goal_id is stamped on KV tasks. */
  boardProgress(goalId: string): Promise<{ done: number; total: number }>;
  /** PLATFORM-READ the metric's current value for the achievement axis — internal sources read LIVE
   *  off the goal rollup, 'manual' reads the latest recorded reading. null ⇒ unmeasured. NEVER sourced
   *  from a request body (the close path is the only caller). */
  readMetricValue(goalId: string, metric: GoalMetric): Promise<number | null>;
  /** Append a trusted metric reading (manual / connector). Returns the row, or null if the goal isn't
   *  in-workspace. The agent has NO path to this (no MCP tool) — readings are platform-recorded only. */
  recordReading(goalId: string, value: number, source: string, recordedByPrincipalId: string | null): Promise<MetricReading | null>;
  /** Spend attributed to the goal, in cents (sum of cost_event.cost_usd × 100, RLS-scoped). The boundary
   *  budget state is computed from this — reuses the per-goal cost spine, no new cost ledger. */
  goalSpendUsdCents(goalId: string): Promise<number>;
  /** Per-goal aggregates over the goal_id columns (cost/learnings/runs/approvals). One row per goal
   *  in the active workspace; zeros where nothing is linked yet. */
  rollups(): Promise<GoalRollup[]>;
  /** The RECURSIVE container rollup — the goal/project's OWN + all descendants' aggregates (subtree),
   *  via a recursive CTE over parent_goal_id (RLS-scoped). The "a project rolls up its children" read. */
  subtreeRollup(goalId: string): Promise<SubtreeRollup>;
  /** The HUB read (frame #f9): recent items per goal_id axis (the threaded windows) + the
   *  interleaved time-ordered progress feed. Empty arrays where nothing links yet. */
  hub(goalId: string): Promise<GoalHub>;
}
