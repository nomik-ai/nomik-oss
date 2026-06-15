// 🟡 INFRASTRUCTURE LAYER — next-UX P3 (M2/M3): the board PG read-model (IMPLEMENTATION-PLAN §95,
// wiring 04-work.md N5). OPERATOR DECISION 2026-06-06: KV stays SYSTEM-OF-RECORD; this is an
// eventually-consistent QUERYABLE MIRROR, never a writer.
//
// The board lives in NATS JetStream KV (AGENT_TASKS, last-writer-wins) and emits the full task on
// `t.<ws>.agents.board.task.updated` (Board.ts:57) after every create/update. KV can't do the
// joins/aggregations the Goals home + HUB need (cost/learnings/tasks per goal). A durable projector
// consumer (a later increment, modeled on CostConsumer) upserts each event into this table — OFF the
// hot path; the KV write never waits on PG. Idempotent (last-writer-wins by task_updated_at).
//
// LOSSY BY DESIGN: log[] / artifacts[] / acceptanceCriteria[] stay canonical in KV — this read-model
// carries only what queries need (state/owners/goal_id/workflow_run_id/scope). `goal_id` is a plain
// column, NOT a FK: it mirrors the KV task's context-stamped goalId, and a read-model must never fail
// its upsert on goal-row ordering races; the rollup LEFT-JOINs goal, and a stale id simply doesn't
// match. Additive + idempotent + reversible.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.board_task (
      task_id          TEXT PRIMARY KEY,                 -- "t-<uuid>" — the KV last-writer-wins key
      workspace_id     UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      channel_id       TEXT NOT NULL,                    -- the board scope: global | grp.* | dm.*
      goal_id          UUID,                             -- correlation (NULL until Task.goalId stamped); no FK (read-model)
      workflow_run_id  UUID,                             -- D-WF-7 back-reference
      parent_task_id   TEXT,                             -- in-board decomposition (epic → children)
      title            TEXT NOT NULL,
      -- state mirrored verbatim from KV (open|claimed|in_progress|in_review|done|blocked). No CHECK —
      -- KV is the system-of-record + validator; the read-model must mirror faithfully. Rollup queries
      -- filter state = 'done', robust to any unexpected value.
      state            TEXT NOT NULL,
      priority         TEXT,
      owners           JSONB NOT NULL DEFAULT '[]',      -- accountable agents (array)
      created_by       TEXT,
      task_created_at  TIMESTAMPTZ,                      -- the KV task's createdAt
      task_updated_at  TIMESTAMPTZ,                      -- KV updatedAt — the projector's last-writer-wins guard
      projected_at     TIMESTAMPTZ NOT NULL DEFAULT now() -- when the projector last upserted this row
    );

    -- workspace_id-leading indexes (RLS predicate rides the leading col). The goal rollup + HUB board
    -- pane filter (workspace_id, goal_id); the board-by-scope view filters (workspace_id, channel_id).
    CREATE INDEX IF NOT EXISTS idx_board_task_ws_goal    ON workspace.board_task(workspace_id, goal_id) WHERE goal_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_board_task_ws_channel ON workspace.board_task(workspace_id, channel_id);
    CREATE INDEX IF NOT EXISTS idx_board_task_ws_state   ON workspace.board_task(workspace_id, state);

    -- RLS — FORCEd, InitPlan-cached, fail-closed, uuid-cast (records-plane idiom, mig 196 §6.1).
    ALTER TABLE workspace.board_task ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.board_task FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS board_task_ws_isolation ON workspace.board_task;
    CREATE POLICY board_task_ws_isolation ON workspace.board_task FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    -- rls_tester DML grant (db-isolation gate / test:grants-hygiene). Role-guarded, no-op in prod.
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.board_task TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TABLE IF EXISTS workspace.board_task;
  `);
};
