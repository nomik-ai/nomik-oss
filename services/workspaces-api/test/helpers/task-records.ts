// Test helper — seed TASK RECORDS (the board PG read-model lives on the records plane: one
// workspace.record row per task, object_type='task', state → status; BOARD-ON-RECORDS Stage A).
// Provisions the managed `task` object_type with the ENGINE-generated schema first (the validation
// trigger enforces it), exactly like goal-records.ts.

import { fieldsToJsonSchema } from '../../src/modules/records/domain/fieldSchema';
import { TASK_FIELD_DEFS, TASK_OBJECT_TYPE_KEY, TASK_OBJECT_TYPE_LABEL, buildTaskFields } from '../../src/modules/board/domain/taskRecordType';

interface Queryable { query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> }

/** Idempotently provision the managed `task` object_type in a workspace (superuser client). */
export async function ensureTaskObjectType(su: Queryable, workspaceId: string): Promise<void> {
  await su.query(
    `INSERT INTO workspace.object_type (workspace_id, key, label, field_schema, fields, system, managed)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, true, true)
     ON CONFLICT (workspace_id, key) DO NOTHING`,
    [workspaceId, TASK_OBJECT_TYPE_KEY, TASK_OBJECT_TYPE_LABEL,
      JSON.stringify(fieldsToJsonSchema(TASK_FIELD_DEFS)), JSON.stringify(TASK_FIELD_DEFS)],
  );
}

/** Insert one task record (provisions the type first). Returns the record id. Timestamps default
 *  to now-ish via the column defaults; pass taskUpdatedAt for recency-ordered fixtures. */
export async function insertTaskRecord(su: Queryable, opts: {
  workspaceId: string; taskId: string; channelId?: string; title?: string; state?: string;
  goalId?: string | null; owners?: readonly string[]; createdBy?: string | null;
  taskUpdatedAt?: string | null; workflowRunId?: string | null;
}): Promise<string> {
  await ensureTaskObjectType(su, opts.workspaceId);
  const fields = buildTaskFields({
    taskId: opts.taskId,
    channelId: opts.channelId ?? 'general',
    title: opts.title ?? 'task',
    goalId: opts.goalId ?? null,
    owners: opts.owners ?? [],
    createdBy: opts.createdBy ?? null,
    taskUpdatedAt: opts.taskUpdatedAt ?? null,
    workflowRunId: opts.workflowRunId ?? null,
  });
  const r = await su.query(
    `INSERT INTO workspace.record (workspace_id, object_type, fields, status)
     VALUES ($1, $2, $3::jsonb, $4)
     ON CONFLICT ((fields->>'task_id')) WHERE object_type = '${TASK_OBJECT_TYPE_KEY}' DO UPDATE SET
       fields = EXCLUDED.fields, status = EXCLUDED.status, updated_at = now()
     RETURNING id`,
    [opts.workspaceId, TASK_OBJECT_TYPE_KEY, JSON.stringify(fields), opts.state ?? 'open'],
  );
  return r.rows[0].id as string;
}

/** Delete seeded task records by their KV task ids. */
export async function deleteTaskRecords(su: Queryable, taskIds: readonly string[]): Promise<void> {
  if (!taskIds.length) return;
  await su.query(
    `DELETE FROM workspace.record WHERE object_type = '${TASK_OBJECT_TYPE_KEY}' AND fields->>'task_id' = ANY($1)`,
    [taskIds as string[]],
  );
}
