// 🟢 DOMAIN LAYER — next-UX P2 (M2) goal entity + CRUD shapes (IMPLEMENTATION-PLAN §87).
//
// A goal is the unit of intent the work surface threads through (workflow_run / action_approval /
// cost_event / knowledge_item all carry an optional goal_id — migration 207). Recursive: a goal may
// refine a parent. `charter` is the ALIGN-gate objective + success criteria (free JSONB object).

import type { FeedActor } from '../../../domain/actor';
export type { FeedActor } from '../../../domain/actor';

export type GoalStatus = 'proposed' | 'active' | 'blocked' | 'done' | 'abandoned';

// D-GOAL-1 — one recursive table, two roles: a PROJECT is a goal node that contains other goals (the
// container that rolls up its subtree); a plain GOAL is a leaf/standalone. parentGoalId gives the tree.
export type GoalKind = 'goal' | 'project';
export const GOAL_KINDS: readonly GoalKind[] = ['goal', 'project'];

export const GOAL_STATUSES: readonly GoalStatus[] = ['proposed', 'active', 'blocked', 'done', 'abandoned'];

/** The two TERMINAL statuses — only reachable through the close path (so a 2-D verdict is recorded),
 *  never the open PATCH. */
export const TERMINAL_STATUSES: readonly GoalStatus[] = ['done', 'abandoned'];

// ── The 2-D verdict (frame #f9 anno 3) — recorded at close, SERVER-CONTROLLED ──────────────────────
// COMPLETION = did we do the work? (server-computed from the board evidence + the close decision).
// ACHIEVEMENT = did it move the metric? (PLATFORM-READ from connectors — never agent/client-asserted;
// 'unmeasured' when no metric is bound). The two are orthogonal: "shipped but no movement"
// (success × miss) is a first-class, blameless quadrant.
export type GoalCompletion = 'success' | 'partial' | 'missed';
export type GoalAchievement = 'hit' | 'miss' | 'unmeasured';

// ── The declared METRIC (the goal's destination) — drives the ACHIEVEMENT axis (D-GOAL-3 / D-GOAL-4) ──
// Optional: a metric is NUDGED, never blocked; a goal with none grades 'unmeasured', not rejected.
// `comparator` is the hit test (value <cmp> target). `source` is WHERE the platform reads the value —
// internal sources read LIVE off the goal rollup; 'manual' reads the latest recorded reading. The value
// is ALWAYS platform-read at close, never asserted by the client/agent (see domain/metric.ts).
export type MetricComparator = '>=' | '<=' | '==';
// internal sources read LIVE off the rollup; 'manual' reads the latest human-recorded reading;
// 'connector' reads the latest reading written by a bound connection (the same readings table — a
// connector is just another platform writer of readings, never the agent).
export type MetricSource = 'tasks_done' | 'tasks_total' | 'cost_usd_cents' | 'workflow_runs' | 'approvals' | 'learnings' | 'manual' | 'connector';

export interface GoalMetric {
  readonly key: string;
  readonly label: string;
  readonly target: number;
  readonly comparator: MetricComparator;
  readonly source: MetricSource;
  /** Display-only unit ('$', '%', 'ms', 'count'…). */
  readonly unit: string | null;
  /** The value at declaration — for the "moved the needle" delta on close. Not part of the hit test. */
  readonly baseline: number | null;
  /** For source 'connector' — the connection (binding id) that writes this metric's readings; null/absent
   *  otherwise. Provenance only: the value still comes from the latest recorded reading, never the agent. */
  readonly connectorId?: string | null;
}

// ── The declared BOUNDARY (the goal's guardrails) — D-GOAL-8 ────────────────────────────────────────
// The metric is the DESTINATION; the boundary is how far the fleet may go to reach it: a spend ceiling,
// a deadline, and a per-risk-class autonomy override. Every field optional + reversible; a breach is
// PAUSE-AND-ASK at the gate, never a guillotine. The live budget state is computed (not stored).
export interface GoalBoundary {
  readonly budgetUsdCents: number | null;
  /** Soft-warn threshold % of the budget (default 80 at evaluation). */
  readonly softPct: number | null;
  /** ISO timestamp the goal should land by. */
  readonly deadline: string | null;
  /** Per-risk-class gate-level override (e.g. { money: 'approval' }) — tightens the gate for this goal. */
  readonly autonomy: Record<string, string> | null;
}

/** The LIVE boundary state — computed from the per-goal spend + the clock, never stored. */
export interface BoundaryState {
  readonly budget: {
    readonly limitUsdCents: number;
    readonly spentUsdCents: number;
    readonly remainingUsdCents: number;
    readonly pct: number;
    readonly state: 'ok' | 'soft' | 'breach';
  } | null;
  readonly deadline: {
    readonly at: string;
    readonly state: 'ok' | 'due_soon' | 'overdue';
    readonly hoursRemaining: number;
  } | null;
  /** budget breach OR overdue → the pause-and-ask signal. */
  readonly breached: boolean;
}

/** The LIVE metric state — computed on GET from the platform-read value, never stored (BoundaryState's
 *  twin for the achievement axis). `value` is the number the platform reads RIGHT NOW (internal source →
 *  live off the work rows; manual → latest recorded reading; null → nothing to read yet); `achievement`
 *  is the grade close would record at this instant. null when the goal is unmeasured (no metric bound). */
export interface MetricState {
  readonly value: number | null;
  readonly achievement: GoalAchievement;
}

/** One platform-recorded metric reading (manual / connector source). Append-only; the close path reads
 *  the LATEST. Internal-source metrics never produce a row (they read live off the rollup). */
export interface MetricReading {
  readonly id: string;
  readonly goalId: string;
  readonly value: number;
  readonly source: string;
  readonly recordedByPrincipalId: string | null;
  readonly recordedAt: string;
}

export interface GoalVerdict {
  readonly completion: GoalCompletion;
  readonly achievement: GoalAchievement;
  /** The completion evidence: board tasks done / total attributed to the goal (0/0 until goal_id is
   *  stamped on KV tasks — completion then degrades to "trust the close decision"). */
  readonly shipped: { readonly done: number; readonly total: number };
  /** The achievement evidence — the read metric, or null when none is bound (dormant). */
  readonly metric: { readonly key: string; readonly label: string; readonly value: number } | null;
  /** An optional human close note — blameless context, feeds learnings. */
  readonly note: string | null;
}

export interface Goal {
  readonly id: string;
  readonly workspaceId: string;
  readonly parentGoalId: string | null;
  /** 'project' = a container that rolls up its sub-goals; 'goal' = a leaf/standalone (D-GOAL-1). */
  readonly kind: GoalKind;
  readonly title: string;
  readonly detail: string | null;
  readonly status: GoalStatus;
  readonly charter: Record<string, unknown>;
  /** The threaded discussion channel (the project↔channel 1:1 join, §3.2) — null when not threaded.
   *  A SOFT link: the channel lives in NATS KV (runtime-api), so this is an id, not a FK (mig 246). */
  readonly channelId: string | null;
  /** The declared destination — null when the goal is unmeasured (D-GOAL-3). */
  readonly metric: GoalMetric | null;
  /** The declared guardrails — null when the goal is unbounded (D-GOAL-8). */
  readonly boundary: GoalBoundary | null;
  /** The 2-D close verdict — null while the goal is open. */
  readonly verdict: GoalVerdict | null;
  readonly closedAt: string | null;
  readonly closedByPrincipalId: string | null;
  readonly createdByPrincipalId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The human's close decision — the ONLY client input to the close path. completion/achievement are
 *  derived server-side; the client never asserts the verdict. */
export interface CloseGoalInput {
  readonly outcome: 'done' | 'abandoned';
  readonly note?: string | null;
}

export interface CreateGoalInput {
  readonly title: string;
  readonly detail?: string | null;
  readonly parentGoalId?: string | null;
  /** 'project' to create a container; defaults to 'goal' (D-GOAL-1). */
  readonly kind?: GoalKind;
  readonly charter?: Record<string, unknown>;
  /** The declared destination (validated in the controller). Optional — D-GOAL-3. */
  readonly metric?: GoalMetric | null;
  /** The declared guardrails (validated in the controller). Optional — D-GOAL-8. */
  readonly boundary?: GoalBoundary | null;
  // Context-stamped from req.principal at the controller — NEVER client-set (§178).
  readonly createdByPrincipalId: string | null;
}

export interface UpdateGoalInput {
  readonly title?: string;
  readonly detail?: string | null;
  readonly status?: GoalStatus;
  readonly charter?: Record<string, unknown>;
  /** A channel id to thread (validated at the controller), or null to unbind. Omitted → left as-is. */
  readonly channelId?: string | null;
  /** A validated metric to (re)bind, or null to clear it. Omitted → left as-is. */
  readonly metric?: GoalMetric | null;
  /** A validated boundary to (re)bind, or null to clear it. Omitted → left as-is. */
  readonly boundary?: GoalBoundary | null;
}

export interface ListGoalsOptions {
  readonly status?: GoalStatus;
  // `parentGoalId: null` → top-level goals only; a value → that goal's sub-goals; omitted → all.
  readonly parentGoalId?: string | null;
  /** Filter by kind ('project' → containers only, 'goal' → leaves only; omitted → both). */
  readonly kind?: GoalKind;
}

/** The recursive container rollup — a project's OWN + all descendants' aggregates (the subtree). The
 *  per-goal GoalRollup is one node; this is the whole tree under a goal/project. */
export interface SubtreeRollup {
  readonly goalId: string;
  /** Goals in the subtree, including the root itself. */
  readonly goalCount: number;
  readonly costUsdCents: number;
  readonly learnings: number;
  readonly workflowRuns: number;
  readonly approvals: number;
  readonly tasksDone: number;
  readonly tasksTotal: number;
}

// Per-goal aggregates joined from the migration-207 goal_id columns (cost / learnings / runs /
// approvals). Frame #f9 card stats. Graceful-degrades to zeros until goal_id is stamped on the work
// rows. Board tasks (done/total) are KV system-of-record (P3 read-model) — absent here on purpose.
export interface GoalRollup {
  readonly goalId: string;
  readonly costUsdCents: number;
  readonly learnings: number;
  readonly workflowRuns: number;
  readonly approvals: number;
  // Board tasks attributed to the goal (from the board PG read-model, mig 208). tasksDone counts
  // state='done'. Zeros until the projector populates board_task + goal_id is stamped on KV tasks.
  readonly tasksDone: number;
  readonly tasksTotal: number;
  /** Crew on the goal (board-task owners ∪ goal owner), resolved server-side to {kind,label} — owners
   *  are agent ids, the goal owner a principal id, so the FE can't resolve them uniformly (frame f10). */
  readonly crew: ReadonlyArray<FeedActor>;
}

// ── The HUB read (frame #f9 — the threaded windows + the progress feed) ───────────────────────────
// One server-composed round-trip over the migration-207 goal_id columns: the recent items per axis
// (the windows THREAD the live rows — no copies) + one interleaved, time-ordered work feed. Window
// items are capped small (the windows are a lens, each axis has its own full surface).

export interface GoalHubTask {
  readonly taskId: string;
  readonly title: string;
  readonly state: string;
  readonly channelId: string;
  readonly updatedAt: string | null;
}

export interface GoalHubApproval {
  readonly id: string;
  readonly summary: string;
  readonly status: string;
  readonly riskCategory: string;
  readonly createdAt: string;
  readonly decidedAt: string | null;
}

export interface GoalHubRun {
  readonly id: string;
  readonly workflowId: string;
  readonly status: string;
  readonly costUsdCents: number;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface GoalHubLearning {
  readonly id: string;
  readonly title: string;
  readonly type: string;
  readonly status: string;
  readonly createdAt: string;
}

/** One interleaved human/agent work event — the goal's progress feed, newest first. */
export interface GoalHubFeedItem {
  readonly at: string;
  readonly kind: 'task' | 'approval' | 'run' | 'learning';
  readonly title: string;
  /** The current state word for the row ("done", "approved", "running", "active"). */
  readonly state: string;
  /** The source row's id — deep-link handle for the owning surface. */
  readonly ref: string;
  /** WHO acted — resolved server-side from identity.principals (the ●/▢ accountability marker). The
   *  four legs store the actor four different ways; never resolve raw on the client (frame f10). */
  readonly actor: FeedActor | null;
}

export interface GoalHub {
  /** The crew on the goal (board-task owners ∪ goal owner), resolved server-side to {kind,label} —
   *  owners are agent ids, the goal owner a principal id, so the FE can't resolve them uniformly. */
  readonly crew: ReadonlyArray<FeedActor>;
  readonly tasks: ReadonlyArray<GoalHubTask>;
  readonly approvals: ReadonlyArray<GoalHubApproval>;
  readonly runs: ReadonlyArray<GoalHubRun>;
  readonly learnings: ReadonlyArray<GoalHubLearning>;
  readonly feed: ReadonlyArray<GoalHubFeedItem>;
}

/** Thrown when a create names a parent that isn't visible in the active workspace (RLS-scoped).
 *  A goal sub-tree never crosses a workspace boundary. The controller maps this to 422. */
export class ParentGoalNotFoundError extends Error {
  constructor(parentGoalId: string) {
    super(`parent goal ${parentGoalId} not found in this workspace`);
    this.name = 'ParentGoalNotFoundError';
  }
}
