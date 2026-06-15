// Test helper — seed GOAL RECORDS (goals live on the records plane: one workspace.record row,
// object_type='goal'; RECORDS-NOTION-GRADE-SPEC §6.7). The validation trigger enforces the
// object_type's field_schema on every insert, so seeding a goal needs the type provisioned first —
// provisioned here with the ENGINE-generated schema (fieldsToJsonSchema over GOAL_FIELD_DEFS, the
// same artifact DefineObjectTypeUseCase writes), never hand-written JSON Schema.

import { fieldsToJsonSchema } from '../../src/modules/records/domain/fieldSchema';
import { GOAL_FIELD_DEFS, GOAL_OBJECT_TYPE_KEY, GOAL_OBJECT_TYPE_LABEL } from '../../src/modules/goals/domain/goalRecordType';

/** Anything that can run parameterized SQL — pg.Client and @nomik/platform's Database both fit. */
interface Queryable { query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> }

/** Idempotently provision the `goal` object_type in a workspace (superuser client; trigger floor). */
export async function ensureGoalObjectType(su: Queryable, workspaceId: string): Promise<void> {
  await su.query(
    `INSERT INTO workspace.object_type (workspace_id, key, label, field_schema, fields, system, managed)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, true, true)
     ON CONFLICT (workspace_id, key) DO NOTHING`,
    [workspaceId, GOAL_OBJECT_TYPE_KEY, GOAL_OBJECT_TYPE_LABEL,
      JSON.stringify(fieldsToJsonSchema(GOAL_FIELD_DEFS)), JSON.stringify(GOAL_FIELD_DEFS)],
  );
}

/** Insert one goal record (provisions the type first). Returns the record id. */
export async function insertGoalRecord(su: Queryable, opts: {
  id?: string; workspaceId: string; title: string; status?: string;
  parentGoalId?: string | null; kind?: 'goal' | 'project';
}): Promise<string> {
  await ensureGoalObjectType(su, opts.workspaceId);
  const fields: Record<string, unknown> = { title: opts.title, kind: opts.kind ?? 'goal', charter: {} };
  if (opts.parentGoalId) fields.parent_goal_id = opts.parentGoalId;
  const r = await su.query(
    `INSERT INTO workspace.record (id, workspace_id, object_type, fields, status)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4::jsonb, $5)
     RETURNING id`,
    [opts.id ?? null, opts.workspaceId, GOAL_OBJECT_TYPE_KEY, JSON.stringify(fields), opts.status ?? 'proposed'],
  );
  return r.rows[0].id as string;
}
