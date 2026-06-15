// next-UX P2 (M2) — FE mirror of the goal CRUD view (services/workspaces-api modules/goals).

export type GoalStatus = 'proposed' | 'active' | 'blocked' | 'done' | 'abandoned'
// 'project' = a container that rolls up its sub-goals; 'goal' = a leaf/standalone (D-GOAL-1).
export type GoalKind = 'goal' | 'project'

// The 2-D close verdict (frame #f9 anno 3) — server-computed, mirrors the workspaces-api shape.
export type GoalCompletion = 'success' | 'partial' | 'missed'
export type GoalAchievement = 'hit' | 'miss' | 'unmeasured'

export interface GoalVerdict {
  completion: GoalCompletion
  achievement: GoalAchievement
  shipped: { done: number; total: number }
  metric: { key: string; label: string; value: number } | null
  note: string | null
}

// The declared destination — drives the achievement axis (D-GOAL-3/4). Mirrors the workspaces-api shape.
// The achievement VALUE is always platform-read at close; the client only ever declares the definition.
export type MetricComparator = '>=' | '<=' | '=='
// internal sources read live off the rollup; 'manual' = a human-recorded reading; 'connector' = a bound
// connection's automation records the reading (the same readings table — never the agent).
export type MetricSource = 'tasks_done' | 'tasks_total' | 'cost_usd_cents' | 'workflow_runs' | 'approvals' | 'learnings' | 'manual' | 'connector'
export interface GoalMetric {
  key: string
  label: string
  target: number
  comparator: MetricComparator
  source: MetricSource
  unit: string | null
  baseline: number | null
  /** For source 'connector' — the connection (binding id) that writes this metric's readings; null/absent
   *  otherwise. Provenance only: the value still comes from the latest recorded reading. */
  connectorId?: string | null
}
// The declared guardrails (D-GOAL-8) — budget + deadline + per-risk-class autonomy override. Mirrors
// the workspaces-api shape. The LIVE state (below) is computed server-side, never stored.
export interface GoalBoundary {
  budgetUsdCents: number | null
  softPct: number | null
  deadline: string | null
  autonomy: Record<string, string> | null
}
export interface BoundaryState {
  budget: { limitUsdCents: number; spentUsdCents: number; remainingUsdCents: number; pct: number; state: 'ok' | 'soft' | 'breach' } | null
  deadline: { at: string; state: 'ok' | 'due_soon' | 'overdue'; hoursRemaining: number } | null
  /** budget breach OR overdue → the pause-and-ask signal. */
  breached: boolean
}
/** The LIVE metric state (BoundaryState's twin for the achievement axis) — computed server-side on GET,
 *  never stored. `value` is the platform-read number right now (null = nothing to read yet); `achievement`
 *  is the grade close would record at this instant. null when the goal has no metric bound. */
export interface MetricState {
  value: number | null
  achievement: GoalAchievement
}

/** A platform-recorded reading for a manual/connector-sourced metric (the close path reads the latest). */
export interface MetricReading {
  id: string
  goalId: string
  value: number
  source: string
  recordedByPrincipalId: string | null
  recordedAt: string
}

export interface Goal {
  id: string
  parentGoalId: string | null
  /** 'project' = container, 'goal' = leaf. Optional on the FE mirror (absent === 'goal'). */
  kind?: GoalKind
  title: string
  detail: string | null
  status: GoalStatus
  charter: Record<string, unknown>
  /** The threaded discussion channel (project↔channel 1:1) — null when not threaded. A soft link: the
   *  channel lives in NATS KV, so this is an id the FE resolves via useChannels. Optional on the FE
   *  mirror only so existing Goal fixtures stay valid (absent === null); the server always sends it. */
  channelId?: string | null
  /** The declared destination — null when the goal is unmeasured (D-GOAL-3). The server always sends
   *  this field; it is OPTIONAL on the FE mirror only so existing Goal fixtures stay valid (consumers
   *  treat absent === null). The authoritative (always-present) shape is workspaces-api's Goal. */
  metric?: GoalMetric | null
  /** The declared guardrails — null when unbounded (D-GOAL-8). Optional on the FE mirror (see metric). */
  boundary?: GoalBoundary | null
  /** The 2-D close verdict — null while the goal is open. */
  verdict: GoalVerdict | null
  closedAt: string | null
  createdByPrincipalId: string | null
  createdAt: string
  updatedAt: string
}

/** The human's close decision — the only client input. completion/achievement are server-derived. */
export interface CloseGoalInput {
  outcome: 'done' | 'abandoned'
  note?: string | null
}

export interface CreateGoalInput {
  title: string
  detail?: string | null
  parentGoalId?: string | null
  /** 'project' to create a container; defaults to 'goal'. */
  kind?: GoalKind
  charter?: Record<string, unknown>
  /** The declared destination (optional — D-GOAL-3). */
  metric?: GoalMetric | null
  /** The declared guardrails (optional — D-GOAL-8). */
  boundary?: GoalBoundary | null
}

export interface UpdateGoalInput {
  title?: string
  detail?: string | null
  status?: GoalStatus
  charter?: Record<string, unknown>
  /** A channel id to thread, or null to unbind. Omitted → left as-is. */
  channelId?: string | null
  /** A metric to (re)bind, or null to clear it. Omitted → left as-is. */
  metric?: GoalMetric | null
  /** A boundary to (re)bind, or null to clear it. Omitted → left as-is. */
  boundary?: GoalBoundary | null
}

// The recursive container rollup — a project's OWN + all descendants' aggregates (the subtree).
export interface SubtreeRollup {
  goalId: string
  goalCount: number
  costUsdCents: number
  learnings: number
  workflowRuns: number
  approvals: number
  tasksDone: number
  tasksTotal: number
}

// Per-goal card stats (frame #f9). Zeros until goal_id is stamped on the work rows.
export interface GoalRollup {
  goalId: string
  costUsdCents: number
  learnings: number
  workflowRuns: number
  approvals: number
  tasksDone: number
  tasksTotal: number
  /** Crew on the goal (board-task owners ∪ goal owner), resolved server-side to {kind,label}. */
  crew: FeedActor[]
}

// ── The HUB read (frame #f9) — mirrors the server's GoalHub shapes ──────────────────────────────
/** An actor resolved server-side from identity.principals (frame f10). `kind` drives the ●/▢/system
 *  accountability marker; the FE NEVER resolves the raw id (the four feed legs store it four ways,
 *  half of them as a principal id the client directory mislabels — the records-U3 trap). */
export interface FeedActor { kind: 'human' | 'agent' | 'system'; label: string; principalId?: string }
export interface GoalHubTask { taskId: string; title: string; state: string; channelId: string; updatedAt: string | null }
export interface GoalHubApproval { id: string; summary: string; status: string; riskCategory: string; createdAt: string; decidedAt: string | null }
export interface GoalHubRun { id: string; workflowId: string; status: string; costUsdCents: number; startedAt: string | null; completedAt: string | null }
export interface GoalHubLearning { id: string; title: string; type: string; status: string; createdAt: string }
export interface GoalHubFeedItem { at: string; kind: 'task' | 'approval' | 'run' | 'learning'; title: string; state: string; ref: string; cost?: number | null; actor: FeedActor | null }
export interface GoalHub {
  /** Crew on the goal (board-task owners ∪ goal owner), resolved server-side to {kind,label}. */
  crew: FeedActor[]
  tasks: GoalHubTask[]
  approvals: GoalHubApproval[]
  runs: GoalHubRun[]
  learnings: GoalHubLearning[]
  feed: GoalHubFeedItem[]
}
