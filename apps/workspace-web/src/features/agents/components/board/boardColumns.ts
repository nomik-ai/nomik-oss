import type { Task, TaskState, WorkflowStageState } from '../../types'

// Board column metadata — single source for both the board kanban and the
// task-dialog state-select. Adding a TaskState = add a row here.
export const BOARD_COLUMNS: { state: TaskState; label: string; dot: string }[] = [
  { state: 'open',         label: 'Open',         dot: 'bg-muted-foreground/60' },
  { state: 'claimed',      label: 'Claimed',      dot: 'bg-primary' },
  { state: 'in_progress',  label: 'In progress',  dot: 'bg-warning' },
  { state: 'in_review',    label: 'In review',    dot: 'bg-signature' },
  { state: 'blocked',      label: 'Blocked',      dot: 'bg-negative' },
  { state: 'done',         label: 'Done',         dot: 'bg-positive' },
]

export const PRIORITY_COLOR: Record<Task['priority'], string> = {
  high: 'text-negative',
  medium: 'text-warning',
  low: 'text-muted-foreground',
}

export const STAGE_DOT: Record<WorkflowStageState, string> = {
  pending: 'bg-muted-foreground/30',
  active: 'bg-warning animate-pulse',
  done: 'bg-positive',
}
