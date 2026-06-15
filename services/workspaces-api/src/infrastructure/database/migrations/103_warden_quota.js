// 🟡 INFRASTRUCTURE LAYER — WS-ORACLE: per-workspace Nomik token quota.
//
// One row per workspace. Counts tokens consumed by Nomik (Nomik-hosted
// Sonnet 4.6) over a calendar period. Backs the upsell + the hard cap that
// stops Nomik chat when the workspace blows past 2× the soft cap.
//
// Quota tier (D60):
//   free plan: soft 1M tok/mo  · hard 2M tok/mo  (≈$10 Nomik cost at full burn)
//   paid plan: soft 10M tok/mo · hard 20M tok/mo (≈$45 covered by per-seat $)
//
// The trigger on workspace.workspaces fires this row's creation on every new
// workspace at the free-tier defaults; WS9 plan-tier-sync updates soft/hard
// on subscription upgrade (no usage reset — existing tokens_used preserved).
//
// Period reset is a separate cron job (cron/oracleQuotaReset.ts in the
// workspaces-api service) that runs monthly on each workspace's anniversary
// day-of-month — rotates period_start/period_end + zeros tokens_used.
//
// fleet_status (migration 102) gates fleet sessions on LLM connectors;
// oracle_quota gates Nomik sessions on token budget. Two orthogonal gates,
// both driving the same UX shape (412/429 with a connect/upgrade deep link).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.oracle_quota (
      workspace_id     UUID PRIMARY KEY
        REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      period_start     TIMESTAMPTZ NOT NULL DEFAULT now(),
      period_end       TIMESTAMPTZ NOT NULL DEFAULT (now() + INTERVAL '1 month'),
      tokens_used      BIGINT NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
      -- Free tier defaults (D60). Updated by WS9 plan-tier-sync to paid values
      -- on upgrade. Hard cap = 2× soft (defense-in-depth against runaway burn).
      soft_cap         BIGINT NOT NULL DEFAULT 1000000 CHECK (soft_cap > 0),
      hard_cap         BIGINT NOT NULL DEFAULT 2000000 CHECK (hard_cap >= soft_cap),
      -- Soft-cap warning idempotency: WS8 fires "you're at 90%" once per period.
      -- NULL means no warning fired in the current period.
      last_warning_at  TIMESTAMPTZ
    );

    -- RLS — every read/write must be inside a workspaceContext to see its own
    -- row. The recompute path uses SECURITY DEFINER (migration 102 pattern) so
    -- it can update the row from a trigger; runtime + console paths go through
    -- the RLS policy.
    ALTER TABLE workspace.oracle_quota ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.oracle_quota FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS oracle_quota_select ON workspace.oracle_quota;
    CREATE POLICY oracle_quota_select ON workspace.oracle_quota FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    DROP POLICY IF EXISTS oracle_quota_insert ON workspace.oracle_quota;
    CREATE POLICY oracle_quota_insert ON workspace.oracle_quota FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    DROP POLICY IF EXISTS oracle_quota_update ON workspace.oracle_quota;
    CREATE POLICY oracle_quota_update ON workspace.oracle_quota FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    -- rls_tester grant (mirrors cost_event + connector_binding) so cross-tenant
    -- negative tests can prove invisibility under a least-privilege role.
    DO $wq_grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.oracle_quota TO rls_tester';
      END IF;
    END
    $wq_grants$;

    -- Auto-create a quota row whenever a workspace is created. Free-tier
    -- defaults are baked in via column DEFAULTs; WS9 updates them on plan
    -- upgrade. SECURITY DEFINER so the trigger fires regardless of which
    -- principal's RLS context is bound at workspace-create time.
    CREATE OR REPLACE FUNCTION workspace.seed_oracle_quota()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, public, workspace
    AS $seed$
    BEGIN
      INSERT INTO workspace.oracle_quota (workspace_id)
        VALUES (NEW.id)
        ON CONFLICT (workspace_id) DO NOTHING;
      RETURN NEW;
    END
    $seed$;

    DROP TRIGGER IF EXISTS workspaces_seed_oracle_quota ON workspace.workspaces;
    CREATE TRIGGER workspaces_seed_oracle_quota
      AFTER INSERT ON workspace.workspaces
      FOR EACH ROW EXECUTE FUNCTION workspace.seed_oracle_quota();

    -- Backfill existing workspaces (they exist before this migration and need
    -- their quota row materialised). ON CONFLICT keeps it idempotent.
    INSERT INTO workspace.oracle_quota (workspace_id)
      SELECT id FROM workspace.workspaces
      ON CONFLICT (workspace_id) DO NOTHING;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TRIGGER IF EXISTS workspaces_seed_oracle_quota ON workspace.workspaces;
    DROP FUNCTION IF EXISTS workspace.seed_oracle_quota();
    DROP TABLE IF EXISTS workspace.oracle_quota;
  `);
};
