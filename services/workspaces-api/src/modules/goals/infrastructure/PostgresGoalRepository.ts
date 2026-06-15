// 🟡 INFRASTRUCTURE LAYER — Postgres goal repository, ON THE RECORDS PLANE (RECORDS-NOTION-GRADE-SPEC §6.7).
//
// Goals are STORED as records: one `workspace.record` row per goal (object_type='goal'), the goal's
// lifecycle in the generic `status` column, everything else in the `fields` JSONB (snake_case keys —
// domain/goalRecordType.ts is the single source of the shape). The GoalRepository interface, domain
// types, controller and routes are UNCHANGED — this is a storage move, not an API change. The goal id
// stays a uuid record id, so the goalId correlation spine (the goal_id columns on cost_event /
// workflow_run / action_approval / knowledge_item / goal_metric_reading) keeps the same values.
//
// All reads/writes run under the request's `app.current_workspace` GUC (set by workspaceContext
// middleware, or db.runInWorkspace in jobs/tests), so FORCEd RLS isolates every row by workspace.
// INSERTs stamp `workspace_id` from the GUC — unspoofable, RLS-native (the records-plane idiom). The
// WHERE `workspace_id = …` clauses are defense-in-depth on top of RLS.
//
// Every write also lands a record_event ('created'/'updated' with changed-keys + delta) IN THE SAME
// TRANSACTION — goals get the records timeline for free, same invariant as the generic record CRUD.
// The `goal` object_type is provisioned lazily per workspace on first create, through the records
// engine (DefineObjectTypeUseCase — the field_schema the DB validation trigger enforces is always
// generated, never hand-written).

import { Database, QueryResult } from '@nomik/platform';
import type { Logger } from 'winston';
import type { GoalRepository } from '../domain/GoalRepository';
import { ParentGoalNotFoundError, type Goal, type GoalHub, type GoalHubFeedItem, type GoalRollup, type GoalVerdict, type GoalMetric, type GoalBoundary, type GoalKind, type MetricReading, type SubtreeRollup, type CreateGoalInput, type UpdateGoalInput, type ListGoalsOptions, type GoalStatus } from '../domain/types';
import { GOAL_FIELD_DEFS, GOAL_OBJECT_TYPE_KEY, GOAL_OBJECT_TYPE_LABEL, buildGoalFields } from '../domain/goalRecordType';
import { normalizeActorRef, toFeedActor, type LegVia } from '../../../domain/actor';
import { resolvePrincipals } from '../../../infrastructure/repositories/principalActorResolver';
import { DefineObjectTypeUseCase } from '../../records/application/RecordUseCases';
import { PostgresRecordsRepository } from '../../records/infrastructure/PostgresRecordsRepository';
import { fieldDelta } from '../../records/domain/fieldDelta';

interface GoalDbRow {
  id: string;
  workspace_id: string;
  parent_goal_id: string | null;
  kind: GoalKind;
  title: string;
  detail: string | null;
  status: GoalStatus;
  charter: Record<string, unknown>;
  channel_id: string | null;
  metric: GoalMetric | null;
  boundary: GoalBoundary | null;
  verdict: GoalVerdict | null;
  closed_at: string | null;
  closed_by_principal_id: string | null;
  created_by_principal_id: string | null;
  created_at: string;
  updated_at: string;
}

const WS = `current_setting('app.current_workspace', true)::uuid`;

// The goal-shaped projection over a `record` row — the read twin of buildGoalFields. Key-absent
// reads as SQL NULL (nullable goal columns were null-stripped on write); kind/status/charter are
// COALESCEd to their old table defaults as defense-in-depth (the repo always writes them).
const COLS = `id, workspace_id,
  fields->>'parent_goal_id' AS parent_goal_id,
  COALESCE(fields->>'kind', 'goal') AS kind,
  fields->>'title' AS title,
  fields->>'detail' AS detail,
  COALESCE(status, 'proposed') AS status,
  COALESCE(fields->'charter', '{}'::jsonb) AS charter,
  fields->>'channel_id' AS channel_id,
  fields->'metric' AS metric,
  fields->'boundary' AS boundary,
  fields->'verdict' AS verdict,
  fields->>'closed_at' AS closed_at,
  fields->>'closed_by_principal_id' AS closed_by_principal_id,
  created_by_principal_id, created_at, updated_at`;

const EVENT_SQL =
  `INSERT INTO workspace.record_event (workspace_id, record_id, kind, actor_principal_id, payload)
   VALUES (${WS}, $1, $2, $3, $4::jsonb)`;

function mapRow(r: GoalDbRow): Goal {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    parentGoalId: r.parent_goal_id,
    kind: r.kind ?? 'goal',
    title: r.title,
    detail: r.detail,
    status: r.status,
    charter: r.charter ?? {},
    channelId: r.channel_id ?? null,
    metric: r.metric ?? null,
    boundary: r.boundary ?? null,
    verdict: r.verdict ?? null,
    closedAt: r.closed_at,
    closedByPrincipalId: r.closed_by_principal_id,
    createdByPrincipalId: r.created_by_principal_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class PostgresGoalRepository implements GoalRepository {
  private readonly defineType: DefineObjectTypeUseCase;

  constructor(private readonly db: Database, private readonly logger: Logger, defineType?: DefineObjectTypeUseCase) {
    // The records engine is goals' storage substrate — default-construct the define use-case over the
    // same Database unless a composition root injects one (keeps wireGoalsModule + tests one-liner).
    this.defineType = defineType ?? new DefineObjectTypeUseCase(new PostgresRecordsRepository(db, logger), logger);
  }

  /** Lazily provision the `goal` object_type in the ACTIVE workspace (idempotent; the records
   *  engine generates the field_schema the DB validation trigger enforces). */
  private async ensureGoalType(): Promise<void> {
    const r = await this.db.query(
      `SELECT 1 FROM workspace.object_type WHERE key = $1 AND workspace_id = ${WS}`,
      [GOAL_OBJECT_TYPE_KEY],
    );
    if ((r.rowCount ?? 0) > 0) return;
    await this.defineType.execute({
      key: GOAL_OBJECT_TYPE_KEY, label: GOAL_OBJECT_TYPE_LABEL,
      fields: [...GOAL_FIELD_DEFS], system: true,
      // §7.1 managed: this module is the only writer of goal rows — generic record create/update/
      // revoke and a generic redefine 403 at the records use-case layer (verdict stays close()-only).
      managed: true,
    });
  }

  async create(input: CreateGoalInput): Promise<Goal> {
    await this.ensureGoalType();
    const fields = buildGoalFields(input);
    // Row + its 'created' timeline event commit atomically (the records-plane invariant). The parent
    // guard runs INSIDE the same transaction: parent_goal_id is a JSONB key now (no FK backstop), so
    // checking and inserting in one snapshot closes the old check-then-insert race window.
    return this.db.transaction(async (client) => {
      // A goal sub-tree never crosses a workspace — only a parent visible in THIS workspace counts
      // (RLS-scoped; FK checks used to bypass RLS, which is why this was always an explicit guard).
      if (input.parentGoalId) {
        const parent = await client.query(
          `SELECT 1 FROM workspace.record WHERE id = $1 AND object_type = '${GOAL_OBJECT_TYPE_KEY}' AND workspace_id = ${WS}`,
          [input.parentGoalId],
        );
        if (parent.rowCount === 0) throw new ParentGoalNotFoundError(input.parentGoalId);
      }
      const r = await client.query<GoalDbRow>(
        `INSERT INTO workspace.record (workspace_id, object_type, fields, status, created_by_principal_id)
         VALUES (${WS}, '${GOAL_OBJECT_TYPE_KEY}', $1::jsonb, 'proposed', $2)
         RETURNING ${COLS}`,
        [JSON.stringify(fields), input.createdByPrincipalId],
      );
      const row = r.rows[0];
      await client.query(EVENT_SQL, [row.id, 'created', input.createdByPrincipalId, '{}']);
      return mapRow(row);
    });
  }

  async findById(id: string): Promise<Goal | null> {
    const r: QueryResult<GoalDbRow> = await this.db.query(
      `SELECT ${COLS} FROM workspace.record
       WHERE id = $1 AND object_type = '${GOAL_OBJECT_TYPE_KEY}' AND workspace_id = ${WS}`,
      [id],
    );
    return r.rowCount === 0 ? null : mapRow(r.rows[0]);
  }

  async list(opts: ListGoalsOptions): Promise<Goal[]> {
    const where: string[] = [`object_type = '${GOAL_OBJECT_TYPE_KEY}'`, `workspace_id = ${WS}`];
    const params: unknown[] = [];
    if (opts.status) {
      params.push(opts.status);
      where.push(`status = $${params.length}`);
    }
    if (opts.parentGoalId === null) {
      where.push(`fields->>'parent_goal_id' IS NULL`);
    } else if (opts.parentGoalId !== undefined) {
      params.push(opts.parentGoalId);
      where.push(`fields->>'parent_goal_id' = $${params.length}`);
    }
    if (opts.kind) {
      params.push(opts.kind);
      where.push(`COALESCE(fields->>'kind', 'goal') = $${params.length}`);
    }
    const r: QueryResult<GoalDbRow> = await this.db.query(
      `SELECT ${COLS} FROM workspace.record WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id`,
      params,
    );
    return r.rows.map(mapRow);
  }

  async update(id: string, input: UpdateGoalInput): Promise<Goal | null> {
    // Read-modify-write under FOR UPDATE: build the next fields JSONB in one place (null clears a key,
    // undefined leaves it — the closed schema's optional fields reject explicit nulls, so cleared keys
    // are REMOVED), then land the row + its 'updated' event (changed keys + before→after delta)
    // atomically. Serialized per record by the row lock.
    return this.db.transaction(async (client) => {
      const cur = await client.query<GoalDbRow & { fields: Record<string, unknown> }>(
        `SELECT ${COLS}, fields FROM workspace.record
         WHERE id = $1 AND object_type = '${GOAL_OBJECT_TYPE_KEY}' AND workspace_id = ${WS}
         FOR UPDATE`,
        [id],
      );
      if (cur.rowCount === 0) return null;
      const prev = cur.rows[0].fields ?? {};
      const fields: Record<string, unknown> = { ...prev };
      const setOrClear = (key: string, val: unknown): void => {
        if (val === null) delete fields[key];
        else fields[key] = val;
      };
      if (input.title !== undefined) fields.title = input.title;
      if (input.detail !== undefined) setOrClear('detail', input.detail);
      if (input.charter !== undefined) fields.charter = input.charter ?? {};
      // channelId: an id threads a channel; null unbinds; undefined leaves it as-is (the soft link).
      if (input.channelId !== undefined) setOrClear('channel_id', input.channelId);
      // metric / boundary: a validated object (re)binds; null clears; undefined leaves as-is.
      if (input.metric !== undefined) setOrClear('metric', input.metric);
      if (input.boundary !== undefined) setOrClear('boundary', input.boundary);
      if (input.status !== undefined) {
        // A status PATCH only ever sets a NON-terminal value (the controller rejects done/abandoned →
        // those go through close()). So changing status here means re-opening / lateral move → drop any
        // prior close record, so a re-opened goal never carries a stale verdict.
        delete fields.verdict;
        delete fields.closed_at;
        delete fields.closed_by_principal_id;
      }
      // Nothing to change → return the current row (idempotent no-op; no updated_at bump, no event).
      const { changed, delta } = fieldDelta(prev, fields);
      if (changed.length === 0 && input.status === undefined) return mapRow(cur.rows[0]);
      const r = await client.query<GoalDbRow>(
        `UPDATE workspace.record SET fields = $2::jsonb, status = $3, updated_at = now()
         WHERE id = $1 AND object_type = '${GOAL_OBJECT_TYPE_KEY}' AND workspace_id = ${WS}
         RETURNING ${COLS}`,
        [id, JSON.stringify(fields), input.status ?? cur.rows[0].status],
      );
      await client.query(EVENT_SQL, [id, 'updated', null, JSON.stringify({ changed, delta })]);
      return mapRow(r.rows[0]);
    });
  }

  async close(id: string, status: GoalStatus, verdict: GoalVerdict, closedByPrincipalId: string | null): Promise<Goal | null> {
    // Atomic close: the terminal status + the server-computed verdict + the close metadata land in one
    // UPDATE (single writer of the verdict key — the open PATCH can't reach it, §178), plus the
    // 'updated' timeline event in the same transaction. RLS-scoped by workspace.
    return this.db.transaction(async (client) => {
      const closePatch: Record<string, unknown> = {
        verdict,
        closed_at: new Date().toISOString(),
        ...(closedByPrincipalId == null ? {} : { closed_by_principal_id: closedByPrincipalId }),
      };
      const r = await client.query<GoalDbRow>(
        `UPDATE workspace.record
           SET status = $1,
               fields = (fields - 'closed_by_principal_id') || $2::jsonb,
               updated_at = now()
         WHERE id = $3 AND object_type = '${GOAL_OBJECT_TYPE_KEY}' AND workspace_id = ${WS}
         RETURNING ${COLS}`,
        [status, JSON.stringify(closePatch), id],
      );
      if (r.rowCount === 0) return null;
      await client.query(EVENT_SQL, [id, 'updated', closedByPrincipalId, JSON.stringify({ changed: Object.keys(closePatch), delta: {} })]);
      return mapRow(r.rows[0]);
    });
  }

  async boardProgress(goalId: string): Promise<{ done: number; total: number }> {
    // Board tasks are records now (object_type='task', state in the status column — Stage A). FORCE
    // RLS scopes to the active workspace; the promoted goal_id expression index serves the seek. 0/0
    // until the goal_id producer stamps KV tasks (the completion axis is dormant, like the rollup).
    const r: QueryResult<{ total: string; done: string }> = await this.db.query(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE status = 'done')::text AS done
         FROM workspace.record WHERE object_type = 'task' AND fields->>'goal_id' = $1`,
      [goalId],
    );
    return { total: parseInt(r.rows[0].total, 10), done: parseInt(r.rows[0].done, 10) };
  }

  // ── The achievement axis: PLATFORM-READ the metric value (never the request body, §178) ──────────
  // INTERNAL sources read LIVE off the same goal_id aggregates the rollup computes — unspoofable, RLS-
  // scoped, no connector infra; a count always returns a reading (0 is valid). 'manual' reads the LATEST
  // recorded reading (null until one exists ⇒ 'unmeasured'). The `source` is a validated enum, so each
  // branch is a FIXED query (no interpolation). This is the ONLY place the achievement value is sourced.
  async readMetricValue(goalId: string, metric: GoalMetric): Promise<number | null> {
    switch (metric.source) {
      case 'tasks_done':     return this.scalar(`SELECT count(*) FILTER (WHERE status = 'done') AS v FROM workspace.record WHERE object_type = 'task' AND fields->>'goal_id' = $1`, goalId);
      case 'tasks_total':    return this.scalar(`SELECT count(*) AS v FROM workspace.record WHERE object_type = 'task' AND fields->>'goal_id' = $1`, goalId);
      case 'cost_usd_cents': return this.scalar(`SELECT COALESCE(round(sum(cost_usd) * 100), 0) AS v FROM workspace.cost_event WHERE goal_id = $1`, goalId);
      case 'workflow_runs':  return this.scalar(`SELECT count(*) AS v FROM workspace.workflow_run WHERE goal_id = $1`, goalId);
      case 'approvals':      return this.scalar(`SELECT count(*) AS v FROM workspace.action_approval WHERE goal_id = $1`, goalId);
      case 'learnings':      return this.scalar(`SELECT count(*) AS v FROM workspace.knowledge_item WHERE goal_id = $1`, goalId);
      // 'manual' + 'connector' both read the LATEST recorded reading — a connector is just another
      // platform writer of the same readings table (its automation records; the agent never can).
      case 'manual':
      case 'connector':      return this.scalar(`SELECT value AS v FROM workspace.goal_metric_reading WHERE goal_id = $1 ORDER BY recorded_at DESC LIMIT 1`, goalId);
      default:               return null;
    }
  }

  // Single-number read under the bound RLS scope. NULL row / NULL value → null (unmeasured); a numeric
  // string (pg NUMERIC) → float. Defensive: only finite numbers pass.
  private async scalar(sql: string, goalId: string): Promise<number | null> {
    const r = await this.db.query<{ v: string | number | null }>(sql, [goalId]);
    if (r.rowCount === 0 || r.rows[0].v == null) return null;
    const n = typeof r.rows[0].v === 'number' ? r.rows[0].v : parseFloat(String(r.rows[0].v));
    return Number.isFinite(n) ? n : null;
  }

  async recordReading(goalId: string, value: number, source: string, recordedByPrincipalId: string | null): Promise<MetricReading | null> {
    // Guard the goal is in-workspace before inserting (a clean null lets the controller 404 instead of
    // surfacing a constraint error from the readings FK).
    const exists = await this.db.query(
      `SELECT 1 FROM workspace.record WHERE id = $1 AND object_type = '${GOAL_OBJECT_TYPE_KEY}' AND workspace_id = ${WS}`,
      [goalId],
    );
    if (exists.rowCount === 0) return null;
    const r = await this.db.query<{ id: string; goal_id: string; value: string | number; source: string; recorded_by_principal_id: string | null; recorded_at: string }>(
      `INSERT INTO workspace.goal_metric_reading (workspace_id, goal_id, value, source, recorded_by_principal_id)
       VALUES (${WS}, $1, $2, $3, $4)
       RETURNING id, goal_id, value, source, recorded_by_principal_id, recorded_at`,
      [goalId, value, source, recordedByPrincipalId],
    );
    const row = r.rows[0];
    return {
      id: row.id,
      goalId: row.goal_id,
      value: typeof row.value === 'number' ? row.value : parseFloat(String(row.value)),
      source: row.source,
      recordedByPrincipalId: row.recorded_by_principal_id,
      recordedAt: row.recorded_at,
    };
  }

  // Spend attributed to the goal in cents — the boundary budget axis. Same expression as the rollup's
  // cost column (round(sum(cost_usd) × 100)), RLS-scoped. 0 when nothing is linked.
  async goalSpendUsdCents(goalId: string): Promise<number> {
    const v = await this.scalar(`SELECT COALESCE(round(sum(cost_usd) * 100), 0) AS v FROM workspace.cost_event WHERE goal_id = $1`, goalId);
    return v ?? 0;
  }

  // The RECURSIVE container rollup — the goal/project's OWN + all descendants' aggregates. A recursive
  // CTE walks the parent_goal_id JSONB key down the subtree (every hop stays under FORCE RLS, so the
  // tree never crosses a workspace), then the per-goal goal_id columns are summed across the whole
  // subtree. goalCount=0 ⇒ the root isn't in-workspace (the controller 404s on findById first).
  async subtreeRollup(goalId: string): Promise<SubtreeRollup> {
    const r = await this.db.query<{ goal_count: string; cost_usd_cents: string; learnings: string; workflow_runs: string; approvals: string; tasks_total: string; tasks_done: string }>(
      `WITH RECURSIVE tree AS (
         SELECT id FROM workspace.record WHERE id = $1 AND object_type = '${GOAL_OBJECT_TYPE_KEY}' AND workspace_id = ${WS}
         UNION ALL
         SELECT g.id FROM workspace.record g JOIN tree t ON g.fields->>'parent_goal_id' = t.id::text
          WHERE g.object_type = '${GOAL_OBJECT_TYPE_KEY}'
       )
       SELECT
         (SELECT count(*) FROM tree)::text AS goal_count,
         COALESCE((SELECT round(sum(cost_usd) * 100) FROM workspace.cost_event   WHERE goal_id IN (SELECT id FROM tree)), 0)::text AS cost_usd_cents,
         (SELECT count(*) FROM workspace.knowledge_item  WHERE goal_id IN (SELECT id FROM tree))::text AS learnings,
         (SELECT count(*) FROM workspace.workflow_run    WHERE goal_id IN (SELECT id FROM tree))::text AS workflow_runs,
         (SELECT count(*) FROM workspace.action_approval WHERE goal_id IN (SELECT id FROM tree))::text AS approvals,
         (SELECT count(*) FROM workspace.record          WHERE object_type = 'task' AND fields->>'goal_id' IN (SELECT id::text FROM tree))::text AS tasks_total,
         (SELECT count(*) FROM workspace.record          WHERE object_type = 'task' AND fields->>'goal_id' IN (SELECT id::text FROM tree) AND status = 'done')::text AS tasks_done`,
      [goalId],
    );
    const row = r.rows[0];
    return {
      goalId,
      goalCount: parseInt(row.goal_count, 10),
      costUsdCents: parseInt(row.cost_usd_cents, 10),
      learnings: parseInt(row.learnings, 10),
      workflowRuns: parseInt(row.workflow_runs, 10),
      approvals: parseInt(row.approvals, 10),
      tasksDone: parseInt(row.tasks_done, 10),
      tasksTotal: parseInt(row.tasks_total, 10),
    };
  }

  async rollups(): Promise<GoalRollup[]> {
    // Correlated subqueries over the goal_id columns — each runs under the same RLS workspace scope as
    // the outer goal record, so the aggregates are tenant-isolated without extra predicates. Cost is
    // summed in cents (NUMERIC → integer) to avoid float drift. LEFT-degrades to zeros when nothing
    // links yet. Crew carries each member's NATIVE shape + `via` (owners are agent ids, the goal owner
    // a principal id) so the whole list resolves to {kind,label} in ONE batch read below.
    const r: QueryResult<{ goal_id: string; cost_usd_cents: string; learnings: string; workflow_runs: string; approvals: string; tasks_total: string; tasks_done: string; crew: Array<{ v: string; via: LegVia }> | null }> =
      await this.db.query(
        `SELECT
           g.id AS goal_id,
           COALESCE((SELECT round(sum(ce.cost_usd) * 100) FROM workspace.cost_event ce WHERE ce.goal_id = g.id), 0)::text AS cost_usd_cents,
           (SELECT count(*) FROM workspace.knowledge_item ki  WHERE ki.goal_id = g.id)::text AS learnings,
           (SELECT count(*) FROM workspace.workflow_run    wr WHERE wr.goal_id = g.id)::text AS workflow_runs,
           (SELECT count(*) FROM workspace.action_approval aa WHERE aa.goal_id = g.id)::text AS approvals,
           (SELECT count(*) FROM workspace.record          bt WHERE bt.object_type = 'task' AND bt.fields->>'goal_id' = g.id::text)::text AS tasks_total,
           (SELECT count(*) FROM workspace.record          bt WHERE bt.object_type = 'task' AND bt.fields->>'goal_id' = g.id::text AND bt.status = 'done')::text AS tasks_done,
           COALESCE((
             SELECT jsonb_agg(DISTINCT jsonb_build_object('v', value, 'via', via)) FROM (
               SELECT jsonb_array_elements_text(bt.fields->'owners') AS value, 'agent'::text AS via
                 FROM workspace.record bt WHERE bt.object_type = 'task' AND bt.fields->>'goal_id' = g.id::text AND jsonb_typeof(bt.fields->'owners') = 'array'
               UNION
               SELECT g.created_by_principal_id::text AS value, 'principal'::text AS via
             ) c WHERE value IS NOT NULL
           ), '[]'::jsonb) AS crew
         FROM workspace.record g
         WHERE g.object_type = '${GOAL_OBJECT_TYPE_KEY}' AND g.workspace_id = ${WS}`,
      );
    // One resolve pass over every goal's crew (the list card's ●/▢ marker source, frame 27).
    const crewRefsPerGoal = r.rows.map((row) => (row.crew ?? []).map((c) => normalizeActorRef(c.via, c.v)));
    const maps = await resolvePrincipals(this.db, crewRefsPerGoal.flat());
    return r.rows.map((row, i) => ({
      goalId: row.goal_id,
      costUsdCents: parseInt(row.cost_usd_cents, 10),
      learnings: parseInt(row.learnings, 10),
      workflowRuns: parseInt(row.workflow_runs, 10),
      approvals: parseInt(row.approvals, 10),
      tasksDone: parseInt(row.tasks_done, 10),
      tasksTotal: parseInt(row.tasks_total, 10),
      // Unresolvable crew (sentinel/removed) is dropped, not rendered as a phantom (matches hub()).
      crew: crewRefsPerGoal[i].map((ref) => toFeedActor(ref, maps)).filter((a) => a.kind !== 'system'),
    }));
  }

  async hub(goalId: string): Promise<GoalHub> {
    // Frame #f9 — the threaded windows: the recent rows per goal_id axis, each capped small (the
    // windows are a lens; each axis has its own full surface), plus ONE interleaved feed assembled
    // by UNION ALL and ordered by event time. Every leg runs under the same RLS workspace scope;
    // goal_id narrows to the goal. Four cheap indexed reads + one union — a single round-trip each.
    const WINDOW = 8;
    const FEED = 30;
    const [tasks, approvals, runs, learnings, feed, crew] = await Promise.all([
      this.db.query<{ task_id: string; title: string; state: string; channel_id: string; task_updated_at: string | null }>(
        // Task records (Stage A): state = status; task_updated_at is ISO text in fields (cast-safe —
        // trigger-validated); record.updated_at = the projector's write time (the old projected_at).
        `SELECT fields->>'task_id' AS task_id, fields->>'title' AS title, COALESCE(status, 'open') AS state,
                fields->>'channel_id' AS channel_id, fields->>'task_updated_at' AS task_updated_at
           FROM workspace.record WHERE object_type = 'task' AND fields->>'goal_id' = $1
           ORDER BY (status = 'done'), COALESCE((fields->>'task_updated_at')::timestamptz, updated_at) DESC
           LIMIT ${WINDOW}`,
        [goalId],
      ),
      this.db.query<{ id: string; summary: string | null; status: string; risk_category: string; created_at: string; decided_at: string | null }>(
        `SELECT id, action->>'summary' AS summary, status, risk_category, created_at, decided_at
           FROM workspace.action_approval WHERE goal_id = $1
           ORDER BY (status <> 'pending'), created_at DESC
           LIMIT ${WINDOW}`,
        [goalId],
      ),
      this.db.query<{ id: string; workflow_id: string; status: string; cost_usd_cents: string | null; started_at: string | null; completed_at: string | null }>(
        `SELECT id, workflow_id, status, cost_usd_cents::text, started_at, completed_at
           FROM workspace.workflow_run WHERE goal_id = $1
           ORDER BY COALESCE(started_at, completed_at) DESC NULLS LAST
           LIMIT ${WINDOW}`,
        [goalId],
      ),
      this.db.query<{ id: string; title: string; type: string; status: string; created_at: string }>(
        `SELECT id, title, type, status, created_at
           FROM workspace.knowledge_item WHERE goal_id = $1
           ORDER BY created_at DESC
           LIMIT ${WINDOW}`,
        [goalId],
      ),
      // frame 28 — the feed carries per-row cost on the agent lines that have one (workflow runs).
      // Cost is NULL for the other axes (no per-row cost in those tables); the FE shows it when present.
      // Each leg also surfaces its actor in its NATIVE shape (actor_raw) + how to read it (actor_via);
      // normalized + resolved below so the FE renders the ●/▢ marker from a kind, never a raw id.
      this.db.query<{ at: string; kind: GoalHubFeedItem['kind']; title: string; state: string; ref: string; cost: string | null; actor_raw: string | null; actor_via: LegVia }>(
        `SELECT * FROM (
           SELECT COALESCE((bt.fields->>'task_updated_at')::timestamptz, bt.updated_at) AS at, 'task'::text AS kind,
                  bt.fields->>'title' AS title, COALESCE(bt.status, 'open') AS state, bt.fields->>'task_id' AS ref, NULL::text AS cost,
                  bt.fields->>'created_by' AS actor_raw, 'agent'::text AS actor_via
             FROM workspace.record bt WHERE bt.object_type = 'task' AND bt.fields->>'goal_id' = $1
           UNION ALL
           SELECT COALESCE(aa.decided_at, aa.created_at) AS at, 'approval'::text AS kind,
                  COALESCE(aa.action->>'summary', 'approval') AS title, aa.status AS state, aa.id AS ref, NULL::text AS cost,
                  COALESCE(aa.approver_id, aa.requester_id) AS actor_raw, 'principal'::text AS actor_via
             FROM workspace.action_approval aa WHERE aa.goal_id = $1::uuid
           UNION ALL
           SELECT COALESCE(wr.completed_at, wr.started_at) AS at, 'run'::text AS kind,
                  'workflow run' AS title, wr.status AS state, wr.id::text AS ref, wr.cost_usd_cents::text AS cost,
                  wr.trigger_source AS actor_raw, 'trigger'::text AS actor_via
             FROM workspace.workflow_run wr WHERE wr.goal_id = $1::uuid
           UNION ALL
           SELECT ki.created_at AS at, 'learning'::text AS kind,
                  ki.title, ki.status AS state, ki.id::text AS ref, NULL::text AS cost,
                  COALESCE(ki.agent_id::text, ki.created_by_principal_id::text) AS actor_raw,
                  CASE WHEN ki.agent_id IS NOT NULL THEN 'agent' ELSE 'principal' END AS actor_via
             FROM workspace.knowledge_item ki WHERE ki.goal_id = $1::uuid
         ) ev
         WHERE at IS NOT NULL
         ORDER BY at DESC
         LIMIT ${FEED}`,
        [goalId],
      ),
      // Crew (frame 28) — the actors on the goal: distinct board-task owners (AGENT ids) ∪ the goal
      // owner (a PRINCIPAL id). The mixed shapes carry their `via` so they resolve uniformly below.
      this.db.query<{ value: string; via: LegVia }>(
        `SELECT DISTINCT value, via FROM (
           SELECT jsonb_array_elements_text(fields->'owners') AS value, 'agent'::text AS via
             FROM workspace.record WHERE object_type = 'task' AND fields->>'goal_id' = $1 AND jsonb_typeof(fields->'owners') = 'array'
           UNION
           SELECT created_by_principal_id::text AS value, 'principal'::text AS via
             FROM workspace.record WHERE id = $1::uuid AND object_type = '${GOAL_OBJECT_TYPE_KEY}'
         ) c WHERE value IS NOT NULL
         LIMIT 24`,
        [goalId],
      ),
    ]);
    // ── one resolve pass over every feed + crew actor (frame f10) ─────────────────────────────────
    // The legs store the actor four different ways; normalize to refs, resolve ALL of them in one
    // identity.principals read (RLS admits co-members of the bound workspace — agents included), then
    // map back. Crew rides the same batch so the round-trip count is unchanged at one extra read.
    const feedRefs = feed.rows.map((f) => normalizeActorRef(f.actor_via, f.actor_raw));
    const crewRefs = crew.rows.map((c) => normalizeActorRef(c.via, c.value));
    const maps = await resolvePrincipals(this.db, [...feedRefs, ...crewRefs]);
    // Crew has no legitimate system origin (no schedule/webhook owners), so a system-kind crew entry
    // is an unresolvable owner — drop it rather than render a phantom "Someone" on the roster.
    const crewActors = crewRefs.map((r) => toFeedActor(r, maps)).filter((a) => a.kind !== 'system');
    return {
      crew: crewActors,
      tasks: tasks.rows.map((t) => ({ taskId: t.task_id, title: t.title, state: t.state, channelId: t.channel_id, updatedAt: t.task_updated_at })),
      approvals: approvals.rows.map((a) => ({ id: a.id, summary: a.summary ?? 'approval', status: a.status, riskCategory: a.risk_category, createdAt: a.created_at, decidedAt: a.decided_at })),
      runs: runs.rows.map((w) => ({ id: w.id, workflowId: w.workflow_id, status: w.status, costUsdCents: parseInt(w.cost_usd_cents ?? '0', 10), startedAt: w.started_at, completedAt: w.completed_at })),
      learnings: learnings.rows.map((k) => ({ id: k.id, title: k.title, type: k.type, status: k.status, createdAt: k.created_at })),
      feed: feed.rows.map((f, i) => ({ at: f.at, kind: f.kind, title: f.title, state: f.state, ref: f.ref, cost: f.cost == null ? null : parseInt(f.cost, 10), actor: toFeedActor(feedRefs[i], maps) })),
    };
  }

}
