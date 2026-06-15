// 🟡 INFRASTRUCTURE LAYER — Postgres board read-model repository (next-UX P3).
// BOARD-ON-RECORDS Stage A: the read-model is TASK RECORDS (workspace.record, object_type='task';
// state = the generic status column, the rest in fields — domain/taskRecordType.ts). Every query
// runs under app.current_workspace (FORCEd RLS); the WHERE workspace_id is defense-in-depth.

import { Database, QueryResult } from '@nomik/platform';
import type { Logger } from 'winston';
import type { BoardRepository } from '../domain/BoardRepository';
import type { BoardTaskView, ListBoardTasksOptions } from '../domain/types';
import { normalizeActorRef, toFeedActor } from '../../../domain/actor';
import { resolvePrincipals } from '../../../infrastructure/repositories/principalActorResolver';

const WS = `current_setting('app.current_workspace', true)::uuid`;

// The task-shaped projection over a record row — the read twin of buildTaskFields. owners comes back
// parsed (jsonb → JS array); absent keys read as SQL NULL.
const TASK_COLS = `
  fields->>'task_id' AS task_id,
  fields->>'channel_id' AS channel_id,
  fields->>'goal_id' AS goal_id,
  fields->>'workflow_run_id' AS workflow_run_id,
  fields->>'parent_task_id' AS parent_task_id,
  fields->>'title' AS title,
  COALESCE(status, 'open') AS state,
  fields->>'priority' AS priority,
  COALESCE(fields->'owners', '[]'::jsonb) AS owners,
  fields->>'created_by' AS created_by,
  fields->>'task_created_at' AS task_created_at,
  fields->>'task_updated_at' AS task_updated_at`;

interface BoardTaskDbRow {
  task_id: string;
  channel_id: string;
  goal_id: string | null;
  workflow_run_id: string | null;
  parent_task_id: string | null;
  title: string;
  state: string;
  priority: string | null;
  owners: string[] | null;
  created_by: string | null;
  task_created_at: string | null;
  task_updated_at: string | null;
}

export class PostgresBoardRepository implements BoardRepository {
  constructor(private readonly db: Database, private readonly logger: Logger) {}

  async listTasks(opts: ListBoardTasksOptions): Promise<BoardTaskView[]> {
    const where: string[] = [`object_type = 'task'`, `workspace_id = ${WS}`];
    const params: unknown[] = [];
    if (opts.goalId === null) {
      where.push(`fields->>'goal_id' IS NULL`);
    } else if (opts.goalId !== undefined) {
      params.push(opts.goalId);
      where.push(`fields->>'goal_id' = $${params.length}`);
    }
    if (opts.channelId) { params.push(opts.channelId); where.push(`fields->>'channel_id' = $${params.length}`); }
    if (opts.state) { params.push(opts.state); where.push(`status = $${params.length}`); }
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
    params.push(limit);
    const r: QueryResult<BoardTaskDbRow> = await this.db.query(
      // task_updated_at is trigger-validated ISO text (or absent) → the ::timestamptz cast is safe.
      `SELECT ${TASK_COLS}
       FROM workspace.record
       WHERE ${where.join(' AND ')}
       ORDER BY (fields->>'task_updated_at')::timestamptz DESC NULLS LAST, fields->>'task_id'
       LIMIT $${params.length}`,
      params,
    );
    // Resolve owners (agent ids) → {kind,label} server-side so a removed/external owner absent from the
    // client roster reads as its agent, not a mislabelled "Member" (the records-U3 trap). One batch read
    // over every task's owners + creator; the raw `owners` ids stay for logic (counts/empty checks).
    const crewRefsPerTask = r.rows.map((row) => (Array.isArray(row.owners) ? row.owners : []).map((id) => normalizeActorRef('agent', id)));
    const creatorRefPerTask = r.rows.map((row) => (row.created_by ? normalizeActorRef('agent', row.created_by) : null));
    const creatorRefs = creatorRefPerTask.filter((x): x is ReturnType<typeof normalizeActorRef> => x !== null);
    const maps = await resolvePrincipals(this.db, [...crewRefsPerTask.flat(), ...creatorRefs]);
    return r.rows.map((row, i) => {
      const ref = creatorRefPerTask[i];
      const creator = ref ? toFeedActor(ref, maps) : null;
      return {
        taskId: row.task_id,
        channelId: row.channel_id,
        goalId: row.goal_id,
        workflowRunId: row.workflow_run_id,
        parentTaskId: row.parent_task_id,
        title: row.title,
        state: row.state,
        priority: row.priority,
        owners: Array.isArray(row.owners) ? row.owners : [],
        crew: crewRefsPerTask[i].map((r2) => toFeedActor(r2, maps)).filter((a) => a.kind !== 'system'),
        createdBy: row.created_by,
        creator: creator && creator.kind !== 'system' ? creator : null,
        createdAt: row.task_created_at,
        updatedAt: row.task_updated_at,
      };
    });
  }
}
