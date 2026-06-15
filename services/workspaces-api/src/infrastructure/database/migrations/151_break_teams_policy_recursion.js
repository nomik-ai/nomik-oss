// 🟡 INFRASTRUCTURE LAYER — break the team.teams ↔ team.team_members RLS
// policy recursion that mig 146 introduced.
//
// Bug: each of teams_select and team_members_select subquery into the OTHER
// table, whose SELECT policy subqueries back. PG's rewriter detects the cycle
// and raises 42P17 "infinite recursion detected in policy for relation
// teams" on any operation that triggers a SELECT — including
// `INSERT INTO team.teams ... RETURNING id` (the controller's create path).
//
//   teams_select       USING (owner_id = pid OR id IN (
//                                SELECT team_id FROM team_members
//                                 WHERE user_id = pid))
//   team_members_select USING (user_id = pid OR team_id IN (
//                                SELECT id FROM teams
//                                 WHERE owner_id = pid))
//   team_members_write  USING (team_id IN (
//                                SELECT id FROM teams
//                                 WHERE owner_id = pid))
//
// Live symptom: POST /v1/teams 500 ("Failed to create team") — observed in
// seed-qa.mjs output (2 team failures per run).
//
// Fix: introduce two SECURITY DEFINER lookup functions that read each table
// without going through RLS. Rewrite the three policies to call the helper
// instead of the cross-table subquery. The cycle is broken at the function
// boundary (DEFINER context skips the dependent table's policy evaluation).
//
// Semantics preserved exactly: same admit set, same write set. The helpers
// are LANGUAGE sql + STABLE so PG can inline / cache them across rows.
//
// Same hardening as mig 148/149/150: chown to `postgres` when present.

exports.up = async function (pool) {
  return pool.query(`
    -- ── Drop the cyclic policies FIRST so PG can plan the helper function
    --    bodies below without entering the recursion (LANGUAGE sql functions
    --    are parsed + planned at CREATE time; the planner consults RLS, so
    --    creating the helper while the cyclic policies are still active
    --    raises 42P17). The functions are SECURITY DEFINER + STABLE, so they
    --    bypass RLS at call time once installed.
    DROP POLICY IF EXISTS teams_select        ON team.teams;
    DROP POLICY IF EXISTS team_members_select ON team.team_members;
    DROP POLICY IF EXISTS team_members_write  ON team.team_members;

    -- ── Helpers (SECURITY DEFINER, break the policy cycle) ──────────────────
    CREATE OR REPLACE FUNCTION team.is_team_member(p_team_id uuid, p_principal_id uuid)
    RETURNS boolean
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = team, pg_temp
    AS $fn$
      SELECT EXISTS (
        SELECT 1 FROM team.team_members
         WHERE team_id = p_team_id AND user_id = p_principal_id
      );
    $fn$;

    CREATE OR REPLACE FUNCTION team.is_team_owner(p_team_id uuid, p_principal_id uuid)
    RETURNS boolean
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = team, pg_temp
    AS $fn$
      SELECT EXISTS (
        SELECT 1 FROM team.teams
         WHERE id = p_team_id AND owner_id = p_principal_id
      );
    $fn$;

    REVOKE ALL ON FUNCTION team.is_team_member(uuid, uuid) FROM PUBLIC;
    REVOKE ALL ON FUNCTION team.is_team_owner(uuid, uuid)  FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION team.is_team_member(uuid, uuid) TO agentworkspace_app;
    GRANT EXECUTE ON FUNCTION team.is_team_owner(uuid, uuid)  TO agentworkspace_app;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        BEGIN
          EXECUTE 'ALTER FUNCTION team.is_team_member(uuid, uuid) OWNER TO postgres';
          EXECUTE 'ALTER FUNCTION team.is_team_owner(uuid, uuid)  OWNER TO postgres';
          EXECUTE 'GRANT EXECUTE ON FUNCTION team.is_team_member(uuid, uuid) TO agentworkspace_app';
          EXECUTE 'GRANT EXECUTE ON FUNCTION team.is_team_owner(uuid, uuid)  TO agentworkspace_app';
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE NOTICE 'migration 151: chown to postgres skipped (insufficient_privilege)';
        END;
      END IF;
    END $$;

    -- ── Install the cycle-free policies that use the helpers ──────────────
    CREATE POLICY teams_select ON team.teams FOR SELECT
      USING (
        owner_id = (NULLIF(current_setting('app.current_principal', true), ''))::uuid
        OR team.is_team_member(id, (NULLIF(current_setting('app.current_principal', true), ''))::uuid)
      );

    CREATE POLICY team_members_select ON team.team_members FOR SELECT
      USING (
        user_id = (NULLIF(current_setting('app.current_principal', true), ''))::uuid
        OR team.is_team_owner(team_id, (NULLIF(current_setting('app.current_principal', true), ''))::uuid)
      );

    CREATE POLICY team_members_write ON team.team_members FOR ALL
      USING (
        team.is_team_owner(team_id, (NULLIF(current_setting('app.current_principal', true), ''))::uuid)
      )
      WITH CHECK (
        team.is_team_owner(team_id, (NULLIF(current_setting('app.current_principal', true), ''))::uuid)
      );
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS teams_select        ON team.teams;
    DROP POLICY IF EXISTS team_members_select ON team.team_members;
    DROP POLICY IF EXISTS team_members_write  ON team.team_members;

    -- Restore the cyclic policies from mig 146 (down path; rarely used)
    CREATE POLICY teams_select ON team.teams FOR SELECT
      USING (
        owner_id = (NULLIF(current_setting('app.current_principal', true), ''))::uuid
        OR id IN (
          SELECT team_id FROM team.team_members
           WHERE user_id = (NULLIF(current_setting('app.current_principal', true), ''))::uuid
        )
      );
    CREATE POLICY team_members_select ON team.team_members FOR SELECT
      USING (
        user_id = (NULLIF(current_setting('app.current_principal', true), ''))::uuid
        OR team_id IN (
          SELECT id FROM team.teams
           WHERE owner_id = (NULLIF(current_setting('app.current_principal', true), ''))::uuid
        )
      );
    CREATE POLICY team_members_write ON team.team_members FOR ALL
      USING (
        team_id IN (
          SELECT id FROM team.teams
           WHERE owner_id = (NULLIF(current_setting('app.current_principal', true), ''))::uuid
        )
      )
      WITH CHECK (
        team_id IN (
          SELECT id FROM team.teams
           WHERE owner_id = (NULLIF(current_setting('app.current_principal', true), ''))::uuid
        )
      );

    DROP FUNCTION IF EXISTS team.is_team_owner(uuid, uuid);
    DROP FUNCTION IF EXISTS team.is_team_member(uuid, uuid);
  `);
};
