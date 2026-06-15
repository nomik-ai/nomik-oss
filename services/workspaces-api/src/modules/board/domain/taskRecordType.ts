// 🟢 DOMAIN LAYER — the `task` object_type on the RECORDS plane (BOARD-ON-RECORDS-HANDOFF Stage A).
//
// Board tasks' PG READ-MODEL is stored as records: one `workspace.record` row per task
// (object_type='task'), the task's lifecycle (`state`) in the generic `status` column, everything
// else in `fields` JSONB. KV (runtime-api Board.ts) stays system-of-record — the BoardTaskProjector
// mirrors `t.<ws>.agents.board.task.updated` events into these rows, exactly as it mirrored them
// into the dropped `workspace.board_task` table (mig 208 → cut in mig 260).
//
// Contract notes (the goals idioms, §6.7):
// - snake_case keys, closed schema: nullable keys are OMITTED on write, never `key: null`.
// - `task_id` is the KV id (TEXT, `t-…`) — the task's identity key, NEVER the record id (record.id is
//   a fresh uuid). Uniqueness per type is the mig-259 partial UNIQUE expression index, which is also
//   the projector's ON CONFLICT arbiter.
// - `task_updated_at` lives IN fields (ISO text) — the projector's last-writer-wins key and the
//   readers' recency column; record.updated_at stays records-plane bookkeeping (now() on write).
// - task_id/channel_id/goal_id are `filterable` → DefineObjectTypeUseCase auto-builds the three
//   per-type btree expression indexes the readers (goal aggregates, board read API) seek on.
// - `managed: true` — the records API renders tasks read-only; the board (KV → projector) owns writes.

import type { FieldDef } from '../../records/domain/fieldSchema';

export const TASK_OBJECT_TYPE_KEY = 'task';
export const TASK_OBJECT_TYPE_LABEL = 'Task';

export const TASK_FIELD_DEFS: readonly FieldDef[] = [
  { key: 'title', type: 'text', label: 'Title', required: true },
  { key: 'task_id', type: 'text', label: 'Task id', required: true, filterable: true },
  { key: 'channel_id', type: 'text', label: 'Channel', required: true, filterable: true },
  { key: 'goal_id', type: 'text', label: 'Goal', filterable: true },
  { key: 'workflow_run_id', type: 'text', label: 'Workflow run' },
  { key: 'parent_task_id', type: 'text', label: 'Parent task' },
  { key: 'priority', type: 'text', label: 'Priority' },
  { key: 'owners', type: 'json', label: 'Owners' },
  { key: 'created_by', type: 'text', label: 'Created by' },
  { key: 'task_created_at', type: 'text', label: 'Created (task)' },
  { key: 'task_updated_at', type: 'text', label: 'Updated (task)' },
  // B0 (lossless mirror) — the rest of the canonical KV Task. The task LOG deliberately stays out:
  // the record_event timeline is the records-side history; the KV log dies with KV in Stage B.
  { key: 'details', type: 'long_text', label: 'Details' },
  { key: 'acceptance_criteria', type: 'json', label: 'Acceptance criteria' },
  { key: 'depends_on', type: 'json', label: 'Depends on' }, // KV task ids; becomes record_link in Stage B
  { key: 'reviewers', type: 'json', label: 'Reviewers' },
  { key: 'artifacts', type: 'json', label: 'Artifacts' },   // canonical /workspace/projects/… paths
];

/** The sentinel key the projector's version-aware ensure checks: a stored `task` def missing it
 *  predates B0 → re-define (add-only evolution; the closed schema would reject new keys otherwise). */
export const TASK_TYPE_SENTINEL_KEY = 'details';

/** Build the `fields` JSONB for a task record from a projected event's values: required keys always
 *  present, nullable keys omitted (closed schema rejects explicit nulls). `owners` is always an array. */
export function buildTaskFields(t: {
  taskId: string; channelId: string; title: string; goalId?: string | null; workflowRunId?: string | null;
  parentTaskId?: string | null; priority?: string | null; owners?: readonly string[] | null;
  createdBy?: string | null; taskCreatedAt?: string | null; taskUpdatedAt?: string | null;
  details?: string | null; acceptanceCriteria?: readonly string[] | null;
  dependsOn?: readonly string[] | null; reviewers?: readonly string[] | null; artifacts?: readonly string[] | null;
}): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    title: t.title,
    task_id: t.taskId,
    channel_id: t.channelId,
    owners: Array.isArray(t.owners) ? t.owners : [],
  };
  if (t.goalId != null) fields.goal_id = t.goalId;
  if (t.workflowRunId != null) fields.workflow_run_id = t.workflowRunId;
  if (t.parentTaskId != null) fields.parent_task_id = t.parentTaskId;
  if (t.priority != null) fields.priority = t.priority;
  if (t.createdBy != null) fields.created_by = t.createdBy;
  if (t.taskCreatedAt != null) fields.task_created_at = t.taskCreatedAt;
  if (t.taskUpdatedAt != null) fields.task_updated_at = t.taskUpdatedAt;
  // B0 lossless mirror — non-empty values only (lean fields; readers treat absent as empty).
  if (typeof t.details === 'string' && t.details.length > 0) fields.details = t.details;
  if (Array.isArray(t.acceptanceCriteria) && t.acceptanceCriteria.length > 0) fields.acceptance_criteria = t.acceptanceCriteria;
  if (Array.isArray(t.dependsOn) && t.dependsOn.length > 0) fields.depends_on = t.dependsOn;
  if (Array.isArray(t.reviewers) && t.reviewers.length > 0) fields.reviewers = t.reviewers;
  if (Array.isArray(t.artifacts) && t.artifacts.length > 0) fields.artifacts = t.artifacts;
  return fields;
}
