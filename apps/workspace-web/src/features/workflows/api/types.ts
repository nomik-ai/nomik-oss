// Wire-shape types for the WS-WORKFLOWS HTTP surface. Mirrors the camelCase
// shape that WorkflowsController returns (NOT the snake_case DB column shape).
// Keep in sync with services/workspaces-api/src/modules/workflows/types.ts.

export type Durability = 'standard' | 'long_running'
export type TriggerKind = 'manual' | 'webhook' | 'schedule' | 'internal' | 'agent_invoked'
export type AuthorKind = 'agent' | 'human'

export type RunStatus =
  | 'pending'
  | 'running'
  | 'success'
  | 'failed'
  | 'gated'
  | 'timed_out'
  | 'budget_exceeded'
  | 'cancelled'
  | 'waiting' // parked on a durable long wait (wake_at); the scheduler resumes it

export type StepRunStatus = 'running' | 'success' | 'failed' | 'skipped' | 'gated'

export type StepKind =
  | 'connector_action'
  | 'agent_task'
  | 'board_task'
  | 'approval'
  | 'wait'
  | 'branch'
  | 'parallel'
  | 'sub_workflow'
  | 'transform'
  | 'knowledge_query'
  | 'knowledge_write'
  | 'emit_event'

export const STEP_KINDS: readonly StepKind[] = [
  'connector_action',
  'agent_task',
  'board_task',
  'approval',
  'wait',
  'branch',
  'parallel',
  'sub_workflow',
  'transform',
  'knowledge_query',
  'knowledge_write',
  'emit_event',
] as const

export interface WorkflowRow {
  id: string
  name: string
  description: string | null
  currentVersion: number
  /** The LIVE version. null = nothing approved yet → the workflow is INERT
   *  (never fires, can't be run) until a human promotes it. The card surfaces
   *  this so a scheduled-but-unapproved workflow doesn't look armed. */
  approvedVersion: number | null
  durability: Durability
  triggerKind: TriggerKind
  /** Raw trigger config; for `schedule` it carries `{ cron, timezone }`. */
  triggerConfig?: { cron?: string; timezone?: string } | null
  /** ISO time the scheduler will next fire a schedule trigger (null otherwise). */
  nextRunAt?: string | null
  /** Run history aggregates for the card; null when not loaded. */
  runStats?: {
    total: number
    success: number
    failed: number
    lastRunAt: string | null
    lastStatus: RunStatus | null
  } | null
  authorKind: AuthorKind
  authorId: string
  createdAt: string
  updatedAt: string
  archivedAt: string | null
}

export interface RunRow {
  id: string
  workspaceId: string
  workflowId: string
  version: number
  status: RunStatus
  triggerSource: string
  triggerPayload: unknown
  inputs: Record<string, unknown>
  outputs: Record<string, unknown> | null
  currentStepId: string | null
  costUsdCents: number
  startedAt: string
  completedAt: string | null
  error: { step_id?: string; message: string; stack?: string } | null
}

export interface StepRunRow {
  id: string
  workspaceId: string
  runId: string
  stepId: string
  attempt: number
  kind: string
  status: StepRunStatus
  inputs: unknown
  output: unknown
  error: { message: string; stack?: string } | null
  startedAt: string
  completedAt: string | null
  costUsdCents: number
}

// Loose spec shape — the canonical Zod definition lives in
// services/workspaces-api/src/modules/workflows/types.ts. We keep this loose
// (Record<string, unknown> children) so the UI can author + round-trip
// without bundling a copy of every step-kind schema; structural validation
// happens server-side on save.
export interface StepBase {
  id: string
  kind: StepKind
  name?: string
  when?: string
  on_error?: 'fail' | 'continue' | 'retry' | 'gate' | 'rollback'
  retry?: { attempts: number; backoff?: 'exponential' | 'fixed' }
  timeout?: string
  cost_budget_usd_cents?: number
  [extra: string]: unknown
}

export interface WorkflowSpec {
  id: string
  version?: number
  workspace_id?: string
  name: string
  description?: string
  author?: { kind: AuthorKind; id: string }
  durability: Durability
  visibility: 'private'
  trigger: { kind: TriggerKind } & Record<string, unknown>
  inputs: Record<string, unknown>
  steps: StepBase[]
  cost_budget_usd_cents?: number
  outputs?: Record<string, string>
}

export interface WorkflowDetail {
  workflow: WorkflowRow & { workspaceId: string; visibility: 'private' }
  spec: WorkflowSpec | null
}

export interface WorkflowVersionRow {
  workflowId: string
  version: number
  workspaceId: string
  spec: WorkflowSpec
  specHash: string
  createdBy: string
  createdAt: string
}

export interface CreateRunBody {
  workflowId: string
  inputs?: Record<string, unknown>
  triggerSource?: string
  triggerPayload?: unknown
}

// WS stream frame shapes — the server publishes these on
//   t.<ws>.workflows.<runId>.step.{started,completed,failed,gated}
//   t.<ws>.workflows.<runId>.completed
// The WS service wraps each frame with { type, phase?, subject, payload }.
export type RunEventFrame =
  | { type: 'connected'; runId: string; ts: string }
  | {
      type: 'step'
      phase: 'started' | 'completed' | 'failed' | 'gated'
      subject: string
      payload: {
        ts: string
        kind?: string
        attempt?: number
        output?: unknown
        error?: string
        durationMs?: number
        costUsdCents?: number
        willRetry?: boolean
        approvalId?: string
      }
    }
  | {
      type: 'run.completed'
      subject: string
      payload: {
        status: RunStatus
        outputs?: Record<string, unknown>
        totalCostUsdCents: number
        ts: string
      }
    }
