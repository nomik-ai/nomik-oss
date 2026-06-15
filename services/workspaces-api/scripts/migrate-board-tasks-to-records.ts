#!/usr/bin/env tsx
// Board tasks → records DATA copy (BOARD-ON-RECORDS-HANDOFF Stage A.5).
//
// For every workspace with board_task rows: provision the managed `task` object_type through the
// records engine, then copy each row → a task record (object_type='task', state → status, the rest →
// fields JSONB per taskRecordType.ts; record timestamps from the task's own). ADDITIVE + IDEMPOTENT
// (skips task_ids that already have a record twin — e.g. ones the swapped projector already wrote, or
// a KV replay landed). Migration 260 guards on this having run before DROP TABLE workspace.board_task.
// Note: the projector's durable consumer replays the AGENT_BOARD stream (DeliverPolicy.All), so most
// environments converge without this script — it exists for rows older than the stream's 7d max_age.
//
//   cd services/workspaces-api && pnpm tsx scripts/migrate-board-tasks-to-records.ts

process.env.DATABASE_URL = process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import pg from 'pg';
import { Database } from '@nomik/platform';
import { PostgresRecordsRepository } from '../src/modules/records/infrastructure/PostgresRecordsRepository';
import { DefineObjectTypeUseCase } from '../src/modules/records/application/RecordUseCases';
import { TASK_FIELD_DEFS, TASK_OBJECT_TYPE_KEY, TASK_OBJECT_TYPE_LABEL } from '../src/modules/board/domain/taskRecordType';

const logger = { info: () => {}, warn: console.warn, error: console.error, debug: () => {} } as never;

async function main(): Promise<void> {
  const su = new pg.Client({ connectionString: SUPER });
  await su.connect();
  const db = new Database(undefined, logger);
  const define = new DefineObjectTypeUseCase(new PostgresRecordsRepository(db, logger), logger);
  try {
    const wss = (await su.query<{ workspace_id: string }>(`SELECT DISTINCT workspace_id FROM workspace.board_task`)).rows;
    console.log(`workspaces with board_task rows: ${wss.length}`);
    for (const { workspace_id } of wss) {
      await db.runInWorkspace({ workspaceId: workspace_id }, async () => {
        await define.execute({ key: TASK_OBJECT_TYPE_KEY, label: TASK_OBJECT_TYPE_LABEL, fields: [...TASK_FIELD_DEFS], system: true, managed: true });
      });
    }
    // Copy (superuser, trigger-validated): fields built null-stripped at the top level; timestamps map
    // task_created_at→created_at and task_updated_at→updated_at (projected_at as the fallback).
    const copied = await su.query(
      `INSERT INTO workspace.record (workspace_id, object_type, fields, status, created_at, updated_at)
       SELECT bt.workspace_id, '${TASK_OBJECT_TYPE_KEY}',
         jsonb_strip_nulls(jsonb_build_object(
           'title', bt.title, 'task_id', bt.task_id, 'channel_id', bt.channel_id,
           'goal_id', bt.goal_id::text, 'workflow_run_id', bt.workflow_run_id::text,
           'parent_task_id', bt.parent_task_id, 'priority', bt.priority, 'created_by', bt.created_by,
           'task_created_at', to_char(bt.task_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'task_updated_at', to_char(bt.task_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
         )) || jsonb_build_object('owners', COALESCE(bt.owners, '[]'::jsonb)),
         bt.state, COALESCE(bt.task_created_at, bt.projected_at), COALESCE(bt.task_updated_at, bt.projected_at)
       FROM workspace.board_task bt
       WHERE NOT EXISTS (
         SELECT 1 FROM workspace.record r
         WHERE r.object_type = '${TASK_OBJECT_TYPE_KEY}' AND r.fields->>'task_id' = bt.task_id
       )`,
    );
    console.log(`copied ${copied.rowCount} board_task rows → task records`);
    const verify = (await su.query<{ n: string }>(
      `SELECT count(*) AS n FROM workspace.board_task bt
       WHERE NOT EXISTS (SELECT 1 FROM workspace.record r WHERE r.object_type = '${TASK_OBJECT_TYPE_KEY}' AND r.fields->>'task_id' = bt.task_id)`,
    )).rows[0];
    console.log(`verify: board_task rows without a record twin = ${verify.n}`);
    if (Number(verify.n) !== 0) throw new Error('copy verification FAILED — do not run the cutover migration');
    console.log('OK — every board_task row has a task-record twin; safe to run migration 260');
  } finally {
    await su.end();
    await db.close();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
