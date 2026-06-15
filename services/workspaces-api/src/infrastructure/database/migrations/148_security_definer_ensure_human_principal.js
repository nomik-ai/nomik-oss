// 🟡 INFRASTRUCTURE LAYER — SECURITY DEFINER wrapper for ensureHumanPrincipal.
//
// Unblocks the regression introduced by mig 146 + D50 ordering: mig 146
// ENABLE'd RLS on identity.principals under the (now-incorrect) assumption
// that the app role owns the table and bypasses RLS. D50 (commit edc779be)
// had already demoted `agentworkspace_app` to NOSUPERUSER NOBYPASSRLS days
// earlier, and the table owner is `agentworkspace` — not the app role.
// Effect: `packages/platform/src/authz/index.ts:ensureHumanPrincipal` is
// the chokepoint that ESTABLISHES the principal id, so when its idempotent
// upsert's `ON CONFLICT DO UPDATE` clause runs, `app.current_principal` is
// unset → `principals_update USING (id = current_principal)` denies → every
// workspaces-api GET /v1/workspaces (and many other paths) 500s.
//
// Fix: a SECURITY DEFINER PL/pgSQL function owned by `agentworkspace` (the
// table owner + a superuser) that runs the upsert under definer privileges,
// bypassing RLS. The JS layer calls this in place of the inline SQL.
//
// This is the first of the 7 SECURITY DEFINER wrappers mig 146's comment
// flagged as prerequisite for Phase B (FORCE RLS on principals). The other
// 6 sites (upgradeAuth × 2, AgentJwtMinter, OracleSeeder, PrincipalRepository
// × 4) remain for a follow-up sweep — but ensureHumanPrincipal is the only
// one on the workspace-list hot path, so this single wrapper is enough to
// unblock the live regression.
//
// CI/prod hardening (mirrors mig 122): when a `postgres` role exists, chown
// the function to it so the SECURITY DEFINER context bypasses RLS even when
// the CI migration runner is the demoted app role. On dev (`postgres` role
// absent), the function stays owned by `agentworkspace` and that's fine —
// dev migrations run as `agentworkspace` (SUPERUSER, per scripts/migrate-all.sh
// `SUPERUSER_URL`), so SECURITY DEFINER works out of the box.

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION identity.ensure_human_principal(p_user_id uuid)
    RETURNS uuid
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = identity, auth, pg_temp
    AS $fn$
      INSERT INTO identity.principals (type, user_id, display_name)
      SELECT 'human', u.id, u.display_name FROM auth.users u WHERE u.id = p_user_id
      ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
      RETURNING id;
    $fn$;

    REVOKE ALL ON FUNCTION identity.ensure_human_principal(uuid) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION identity.ensure_human_principal(uuid) TO agentworkspace_app;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        BEGIN
          EXECUTE 'ALTER FUNCTION identity.ensure_human_principal(uuid) OWNER TO postgres';
          EXECUTE 'GRANT EXECUTE ON FUNCTION identity.ensure_human_principal(uuid) TO agentworkspace_app';
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE NOTICE 'migration 148: chown to postgres skipped (insufficient_privilege — CI''s D50 chown step or production bootstrap completes this)';
        END;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS identity.ensure_human_principal(uuid);
  `);
};
