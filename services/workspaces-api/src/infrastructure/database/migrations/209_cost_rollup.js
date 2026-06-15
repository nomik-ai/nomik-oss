// 🟡 INFRASTRUCTURE LAYER — next-UX P3: cost_rollup (IMPLEMENTATION-PLAN §95, wiring 07 §3.2).
//
// A pre-aggregated bucket-day rollup over cost_event for the FAST real-time-cost dashboard read.
// NOT redundant with getUsageRollup (which SUMs cost_event for the billing-exact path — that stays):
// this is the cockpit's hot aggregate keyed (workspace, day, agent, model, goal), so the dashboard
// never SUMs raw events on the hot read.
//
// SCHEMA NOTE: the wiring sketched PK(workspace_id, bucket_day, agent_id, model, goal_id), but goal_id
// is NULLABLE (unattributed cost) and a PK can't hold NULL. PG 17 `UNIQUE NULLS NOT DISTINCT` treats
// NULL goal_id rows as equal, so the incremental upsert's ON CONFLICT still dedups the unattributed
// bucket. agent_id/model are NOT NULL (mirroring cost_event).
//
// The incremental upsert (in recordEvent, guarded by insert.inserted so NATS redelivery never
// double-counts) is a separate increment on the billing-critical insert path. This migration lays the
// table + a one-time idempotent BACKFILL from cost_event so the rollup is correct on day one.
// Additive + idempotent + reversible.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.cost_rollup (
      workspace_id  UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      bucket_day    DATE NOT NULL,
      agent_id      UUID NOT NULL,            -- control-plane agents.id (cross-DB app-link, like cost_event)
      model         TEXT NOT NULL,
      goal_id       UUID,                     -- correlation (NULL = unattributed); no FK (denormalized rollup)
      cost_usd      NUMERIC(14,6) NOT NULL DEFAULT 0,
      tokens_in     BIGINT NOT NULL DEFAULT 0,
      tokens_out    BIGINT NOT NULL DEFAULT 0,
      turn_count    BIGINT NOT NULL DEFAULT 0,
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_cost_rollup_bucket
        UNIQUE NULLS NOT DISTINCT (workspace_id, bucket_day, agent_id, model, goal_id)
    );

    -- Dashboard reads filter (workspace, day-range) and group by agent/model/goal. The UNIQUE index
    -- already leads with (workspace_id, bucket_day); add a goal-leading partial for the per-goal cost.
    CREATE INDEX IF NOT EXISTS idx_cost_rollup_ws_goal ON workspace.cost_rollup(workspace_id, goal_id) WHERE goal_id IS NOT NULL;

    -- RLS — FORCEd, InitPlan-cached, fail-closed, uuid-cast (records-plane idiom, mig 196 §6.1).
    ALTER TABLE workspace.cost_rollup ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.cost_rollup FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS cost_rollup_ws_isolation ON workspace.cost_rollup;
    CREATE POLICY cost_rollup_ws_isolation ON workspace.cost_rollup FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    -- One-time idempotent backfill from the existing ledger (runs as the migration superuser, which
    -- sees every workspace; the per-workspace GROUP BY keeps buckets tenant-correct). Re-run-safe via
    -- ON CONFLICT DO NOTHING — a partial prior run leaves correct buckets that this skips.
    INSERT INTO workspace.cost_rollup (workspace_id, bucket_day, agent_id, model, goal_id, cost_usd, tokens_in, tokens_out, turn_count)
    SELECT workspace_id, date_trunc('day', ts)::date, agent_id, model, goal_id,
           SUM(cost_usd), SUM(tokens_input), SUM(tokens_output), COUNT(*)
    FROM workspace.cost_event
    GROUP BY workspace_id, date_trunc('day', ts)::date, agent_id, model, goal_id
    ON CONFLICT ON CONSTRAINT uq_cost_rollup_bucket DO NOTHING;

    -- rls_tester DML grant (db-isolation gate / test:grants-hygiene). Role-guarded, no-op in prod.
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.cost_rollup TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TABLE IF EXISTS workspace.cost_rollup;
  `);
};
