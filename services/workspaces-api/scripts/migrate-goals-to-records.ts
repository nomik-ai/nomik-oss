#!/usr/bin/env tsx
// Goals → records DATA migration (RECORDS-NOTION-GRADE-SPEC §6.7, step 1 of the cutover).
//
// For every workspace that has goals: provision the `goal` object_type through the REAL records
// engine (DefineObjectTypeUseCase under the app role + workspace GUC — never hand-written JSON
// Schema), then copy every `workspace.goal` row → a `workspace.record` row (object_type='goal',
// SAME id, status → record.status, the rest → fields JSONB, timestamps preserved) plus a
// 'created' timeline event stamped at the goal's original created_at. `goal_metric_reading`
// stays as-is — it's append-only metric metadata keyed by the same goal uuid.
//
// ADDITIVE + IDEMPOTENT: ON CONFLICT (id) DO NOTHING on the copy, NOT EXISTS on the event; the
// old table keeps serving until the repository swap + migration 255 (which guards on this copy
// having run). Verifies counts + a full column-by-column round-trip before exiting 0.
//
//   cd services/workspaces-api && pnpm tsx scripts/migrate-goals-to-records.ts

process.env.DATABASE_URL = process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import pg from 'pg';
import { Database } from '@nomik/platform';
import { PostgresRecordsRepository } from '../src/modules/records/infrastructure/PostgresRecordsRepository';
import { DefineObjectTypeUseCase } from '../src/modules/records/application/RecordUseCases';
import { GOAL_FIELD_DEFS, GOAL_OBJECT_TYPE_KEY, GOAL_OBJECT_TYPE_LABEL } from '../src/modules/goals/domain/goalRecordType';

const logger = { info: () => {}, warn: console.warn, error: console.error, debug: () => {} } as never;

// The fields JSONB built FROM the goal row's columns — the SQL twin of buildGoalFields + close():
// scalar keys null-stripped (the closed schema's optional fields reject explicit nulls), the JSONB
// columns concatenated only when present so nested nulls inside charter/metric/boundary/verdict
// survive verbatim (jsonb_strip_nulls would eat them). closed_at serializes to the same
// ISO-8601 UTC ms format the repository writes (Date.toISOString()).
const GOAL_FIELDS_SQL = `
  jsonb_strip_nulls(jsonb_build_object(
    'title', g.title,
    'kind', g.kind,
    'detail', g.detail,
    'parent_goal_id', g.parent_goal_id::text,
    'channel_id', g.channel_id,
    'closed_at', to_char(g.closed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'closed_by_principal_id', g.closed_by_principal_id::text
  ))
  || jsonb_build_object('charter', g.charter)
  || CASE WHEN g.metric   IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('metric',   g.metric)   END
  || CASE WHEN g.boundary IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('boundary', g.boundary) END
  || CASE WHEN g.verdict  IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('verdict',  g.verdict)  END`;

async function main(): Promise<void> {
  const su = new pg.Client({ connectionString: SUPER });
  await su.connect();
  const db = new Database(undefined, logger);
  const define = new DefineObjectTypeUseCase(new PostgresRecordsRepository(db, logger), logger);

  try {
    const wss = (await su.query<{ workspace_id: string }>(
      `SELECT DISTINCT workspace_id FROM workspace.goal`,
    )).rows.map((r) => r.workspace_id);
    console.log(`workspaces with goals: ${wss.length}`);

    // A user-defined (non-system) `goal` object_type would be overwritten by the provision —
    // refuse loudly instead of clobbering a tenant's own type.
    const clash = await su.query(
      `SELECT workspace_id FROM workspace.object_type WHERE key = $1 AND system = false`,
      [GOAL_OBJECT_TYPE_KEY],
    );
    if (clash.rowCount && clash.rowCount > 0) {
      throw new Error(`non-system '${GOAL_OBJECT_TYPE_KEY}' object_type already exists in workspace(s) ${clash.rows.map((r) => r.workspace_id).join(', ')} — resolve before migrating`);
    }

    // 1 — provision the object_type per workspace, through the records engine (app role + GUC).
    for (const wsId of wss) {
      await db.runInWorkspace({ workspaceId: wsId }, async () => {
        await define.execute({
          key: GOAL_OBJECT_TYPE_KEY, label: GOAL_OBJECT_TYPE_LABEL,
          fields: [...GOAL_FIELD_DEFS], system: true, managed: true,
        });
      });
      console.log(`provisioned object_type '${GOAL_OBJECT_TYPE_KEY}' in workspace ${wsId}`);
    }

    // 2 — copy rows (superuser: cross-workspace in one statement; the validation trigger still fires).
    const copied = await su.query(
      `INSERT INTO workspace.record (id, workspace_id, object_type, fields, status, created_by_principal_id, created_at, updated_at)
       SELECT g.id, g.workspace_id, '${GOAL_OBJECT_TYPE_KEY}', ${GOAL_FIELDS_SQL},
              g.status, g.created_by_principal_id, g.created_at, g.updated_at
       FROM workspace.goal g
       ON CONFLICT (id) DO NOTHING`,
    );
    console.log(`copied ${copied.rowCount} goal rows → workspace.record`);

    // 3 — a 'created' timeline event per copied goal, stamped at the ORIGINAL created_at.
    const events = await su.query(
      `INSERT INTO workspace.record_event (workspace_id, record_id, kind, actor_principal_id, payload, at)
       SELECT g.workspace_id, g.id, 'created', g.created_by_principal_id, '{}'::jsonb, g.created_at
       FROM workspace.goal g
       WHERE NOT EXISTS (SELECT 1 FROM workspace.record_event e WHERE e.record_id = g.id AND e.kind = 'created')`,
    );
    console.log(`backfilled ${events.rowCount} 'created' timeline events`);

    // 4 — VERIFY: every goal has a record twin, and every column round-trips exactly.
    const counts = (await su.query<{ goals: string; recs: string }>(
      `SELECT (SELECT count(*) FROM workspace.goal) AS goals,
              (SELECT count(*) FROM workspace.record WHERE object_type = '${GOAL_OBJECT_TYPE_KEY}') AS recs`,
    )).rows[0];
    const mismatches = (await su.query<{ n: string }>(
      `SELECT count(*) AS n
       FROM workspace.goal g
       LEFT JOIN workspace.record r ON r.id = g.id AND r.object_type = '${GOAL_OBJECT_TYPE_KEY}'
       WHERE r.id IS NULL
          OR r.workspace_id            IS DISTINCT FROM g.workspace_id
          OR r.status                  IS DISTINCT FROM g.status
          OR r.created_by_principal_id IS DISTINCT FROM g.created_by_principal_id
          OR r.created_at              IS DISTINCT FROM g.created_at
          OR r.updated_at              IS DISTINCT FROM g.updated_at
          OR r.fields->>'title'                          IS DISTINCT FROM g.title
          OR COALESCE(r.fields->>'kind', 'goal')         IS DISTINCT FROM g.kind
          OR r.fields->>'detail'                         IS DISTINCT FROM g.detail
          OR (r.fields->>'parent_goal_id')::uuid         IS DISTINCT FROM g.parent_goal_id
          OR r.fields->>'channel_id'                     IS DISTINCT FROM g.channel_id
          OR (r.fields->>'closed_by_principal_id')::uuid IS DISTINCT FROM g.closed_by_principal_id
          -- closed_at lives as an ISO-8601 ms string now (Date.toISOString() precision) — compare at ms,
          -- the same idiom as the records CAS compare (µs beyond ms are deliberately dropped).
          OR (r.fields->>'closed_at')::timestamptz       IS DISTINCT FROM date_trunc('milliseconds', g.closed_at)
          OR COALESCE(r.fields->'charter', '{}'::jsonb)  IS DISTINCT FROM g.charter
          OR r.fields->'metric'                          IS DISTINCT FROM g.metric
          OR r.fields->'boundary'                        IS DISTINCT FROM g.boundary
          OR r.fields->'verdict'                         IS DISTINCT FROM g.verdict`,
    )).rows[0];
    console.log(`verify: goals=${counts.goals} goal-records=${counts.recs} mismatched-rows=${mismatches.n}`);
    if (Number(mismatches.n) !== 0 || Number(counts.recs) < Number(counts.goals)) {
      throw new Error('round-trip verification FAILED — do not proceed to the cutover migration');
    }
    console.log('OK — every goal row round-trips; safe to switch the repository + run the cutover migration');
  } finally {
    await su.end();
    await db.close();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
