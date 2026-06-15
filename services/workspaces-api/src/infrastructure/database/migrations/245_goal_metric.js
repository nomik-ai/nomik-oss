// 🟡 INFRASTRUCTURE LAYER — the goal METRIC: the declared destination + the platform-read achievement
// axis (D-GOAL-3 + D-GOAL-4). The completion axis (did we do the work?) already lights up from the
// board evidence; this lights up the ACHIEVEMENT axis (did it move the metric?) so the 2-D verdict's
// "success ≠ achievement" is real, not a permanent `× unmeasured`. Two halves:
//
//   1. `goal.metric` JSONB — the DECLARED destination: { key, label, target, comparator, source, unit,
//      baseline }. Optional (D-GOAL-3: a metric is NUDGED, never blocked; no metric ⇒ 'unmeasured', not
//      rejected). The DB floor only requires it to be an object; the shape is validated in the domain.
//
//   2. `goal_metric_reading` — append-only, platform-RECORDED readings for manual/connector-sourced
//      metrics. The close path READS the latest reading; it NEVER writes a value from the request body
//      (achievement stays platform-controlled — same server-only posture as the verdict / goal_id, §178).
//      INTERNAL-source metrics (tasks/cost/runs/approvals/learnings) need no row here — they read LIVE
//      off the same goal_id aggregates the rollup already computes (unspoofable, RLS-scoped).
//
// Additive + idempotent + reversible. No backfill (metric NULL everywhere; no readings).

exports.up = async function (pool) {
  return pool.query(`
    -- ── goal.metric — the declared destination (optional; the ALIGN gate fills it, reversibly) ──
    ALTER TABLE workspace.goal ADD COLUMN IF NOT EXISTS metric JSONB;
    ALTER TABLE workspace.goal DROP CONSTRAINT IF EXISTS goal_metric_is_object;
    ALTER TABLE workspace.goal ADD  CONSTRAINT goal_metric_is_object
      CHECK ( metric IS NULL OR jsonb_typeof(metric) = 'object' );

    -- ── goal_metric_reading — append-only platform readings (manual/connector sources) ──────────
    CREATE TABLE IF NOT EXISTS workspace.goal_metric_reading (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id  UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      -- the reading dies with its goal (it is meaningless without the metric definition it measures).
      goal_id       UUID NOT NULL REFERENCES workspace.goal(id) ON DELETE CASCADE,
      value         DOUBLE PRECISION NOT NULL,             -- metrics can be fractional (%, ms, $)
      source        TEXT NOT NULL,                         -- 'manual' | 'connector:<name>' (provenance)
      recorded_by_principal_id UUID,                       -- who recorded it (never client-spoofable)
      recorded_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- the close path reads the LATEST per goal → (ws, goal, recorded_at DESC) is the access path.
    CREATE INDEX IF NOT EXISTS idx_goal_metric_reading_goal
      ON workspace.goal_metric_reading(workspace_id, goal_id, recorded_at DESC);

    -- RLS — FORCEd, InitPlan-cached, fail-closed, uuid-cast (the goal-spine idiom, mig 207).
    ALTER TABLE workspace.goal_metric_reading ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.goal_metric_reading FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS goal_metric_reading_ws_isolation ON workspace.goal_metric_reading;
    CREATE POLICY goal_metric_reading_ws_isolation ON workspace.goal_metric_reading FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    -- rls_tester needs DML so the db-isolation gate can probe this FORCE-RLS tenant table as a least-
    -- privilege role (test:grants-hygiene). Role-guarded + idempotent — a no-op in prod (mig 207 shape).
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.goal_metric_reading TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TABLE IF EXISTS workspace.goal_metric_reading;
    ALTER TABLE workspace.goal DROP CONSTRAINT IF EXISTS goal_metric_is_object;
    ALTER TABLE workspace.goal DROP COLUMN IF EXISTS metric;
  `);
};
