// 🟡 INFRASTRUCTURE LAYER — SECURITY DEFINER wrapper for getHumanPrincipalByUserId.
//
// Sibling of mig 148. Same root cause (mig 146 + D50 left identity.principals
// readers stranded), different chokepoint: requireRole calls
// `packages/platform/src/authz/index.ts:getHumanPrincipalByUserId` BEFORE
// workspaceContext binds app.current_principal — and the principals_select
// policy is a pure chicken-and-egg: it filters rows by
// `id = current_principal`, so the query that's trying to LEARN the principal
// id can never match. As app role (NOBYPASSRLS post-D50) the SELECT returns
// 0 rows → requireRole returns 403 NOT_A_MEMBER on every human request.
//
// Symptom in the wild: 403 storm on GET /v1/agents (and any other route gated
// by requireRole(member)). Workspace-list survived only because mig 148
// wrapped the writer; the reader was the next domino.
//
// Same hardening as mig 148: chown to `postgres` when present so SECURITY
// DEFINER context bypasses RLS even when the migration runner is the demoted
// app role (CI/prod); on dev the function stays owned by `agentworkspace`
// (SUPERUSER per scripts/migrate-all.sh SUPERUSER_URL) and that's fine.

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION identity.get_human_principal_by_user_id(p_user_id uuid)
    RETURNS uuid
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = identity, pg_temp
    AS $fn$
      SELECT id FROM identity.principals
       WHERE user_id = p_user_id AND type = 'human'
       LIMIT 1;
    $fn$;

    REVOKE ALL ON FUNCTION identity.get_human_principal_by_user_id(uuid) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION identity.get_human_principal_by_user_id(uuid) TO agentworkspace_app;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        BEGIN
          EXECUTE 'ALTER FUNCTION identity.get_human_principal_by_user_id(uuid) OWNER TO postgres';
          EXECUTE 'GRANT EXECUTE ON FUNCTION identity.get_human_principal_by_user_id(uuid) TO agentworkspace_app';
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE NOTICE 'migration 149: chown to postgres skipped (insufficient_privilege — CI''s D50 chown step or production bootstrap completes this)';
        END;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS identity.get_human_principal_by_user_id(uuid);
  `);
};
