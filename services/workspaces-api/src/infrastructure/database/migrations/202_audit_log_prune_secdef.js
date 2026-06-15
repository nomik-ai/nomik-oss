// 🟡 INFRASTRUCTURE — D50 follow-up: SECURITY DEFINER prune helper for the
// connector_audit_log retention worker (Tier 4).
//
// Bug (caught by test:connectors:audit-retention once it ran post-D50): the
// worker's system-wide batched DELETE ran as the demoted app role via an
// unscoped client. Pre-D50 that fell through to the app role's table grant;
// post-D50 FORCE RLS + no `app.current_workspace` GUC means the USING
// predicate matches nothing — the prune silently deleted 0 rows forever and
// audit rows accumulate unbounded. auditRetention.ts's own header predicted
// exactly this ("The future D50 demotion will tighten this").
//
// Fix: move the batched delete inside a SECURITY DEFINER function owned by a
// BYPASSRLS role (postgres) — the same recursion/visibility pattern as
// mig 151/201's team helpers. The prune stays trustable-code-only: the
// function takes only (retention_days, batch_limit), no caller-supplied
// predicates, and is EXECUTE-granted to the app role alone.

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION workspace.prune_connector_audit_log(p_retention_days int, p_batch_limit int)
    RETURNS int
    LANGUAGE sql
    VOLATILE
    SECURITY DEFINER
    SET search_path = workspace, pg_temp
    AS $fn$
      WITH victims AS (
        SELECT id
          FROM workspace.connector_audit_log
         WHERE delivered_at < (now() - make_interval(days => p_retention_days))
         ORDER BY id ASC
         LIMIT p_batch_limit
      ), del AS (
        DELETE FROM workspace.connector_audit_log a
         USING victims v
         WHERE a.id = v.id
         RETURNING a.id
      )
      SELECT count(*)::int FROM del;
    $fn$;

    REVOKE ALL ON FUNCTION workspace.prune_connector_audit_log(int, int) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION workspace.prune_connector_audit_log(int, int) TO agentworkspace_app;

    -- Same hardening as mig 151/201: SECURITY DEFINER must be owned by a
    -- BYPASSRLS role (postgres) where present, or the DEFINER swap buys
    -- nothing under the D50 demoted app role. Best-effort — when the
    -- migration runner IS the demoted app role (CI's single-role setup),
    -- the chown raises insufficient_privilege and CI's dynamic
    -- D50-workaround step performs it instead.
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        BEGIN
          EXECUTE 'ALTER FUNCTION workspace.prune_connector_audit_log(int, int) OWNER TO postgres';
          EXECUTE 'GRANT EXECUTE ON FUNCTION workspace.prune_connector_audit_log(int, int) TO agentworkspace_app';
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE NOTICE 'migration 202: chown to postgres skipped (insufficient_privilege)';
        END;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS workspace.prune_connector_audit_log(int, int);
  `);
};
