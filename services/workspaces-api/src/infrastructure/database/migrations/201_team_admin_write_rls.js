// 🟡 INFRASTRUCTURE LAYER — admit team ADMINS to the team-write RLS set.
//
// Bug (caught by the teams HTTP smoke once it ran post-migration-138): the
// app layer has ALWAYS granted member mutations + team-metadata updates to
// `owner OR admin` (TeamController.addMember / updateMemberRole /
// removeMember / updateTeam all gate on callerRole owner|admin and the
// HTTP contract returns 403 only for everyone else), but migration 146
// (RLS phase A) wrote the DB policies owner-ONLY and 151 preserved that
// admit set verbatim while breaking the policy recursion. Net effect in
// prod: an admin passes the controller gate, then their UPDATE/DELETE
// matches 0 rows under the RLS USING clause → repo throws → 500 (or 404 on
// remove). Every admin mutation was dead; only owners could act.
//
// Fix: a `team.is_team_admin` SECURITY DEFINER helper (same recursion-break
// pattern + hardening as mig 151's is_team_owner/is_team_member) and widen:
//   • team_members_write → owner OR admin
//   • teams_update       → owner OR admin
// teams_delete stays owner-only (controller agrees: delete is owner-only).
// Owner-protection on member rows stays app-layer (repo guards
// `role <> 'owner'` on remove; controller refuses role='owner' grants).
//
// Admin = an ACTIVE team_members row with role='admin' — invited-but-not-
// accepted admins (user_id NULL / status='invited') do NOT count, matching
// PostgresTeamRepository.getMemberRole's `status = 'active'` predicate.

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION team.is_team_admin(p_team_id uuid, p_principal_id uuid)
    RETURNS boolean
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = team, pg_temp
    AS $fn$
      SELECT EXISTS (
        SELECT 1 FROM team.team_members
         WHERE team_id = p_team_id
           AND user_id = p_principal_id
           AND role = 'admin'
           AND status = 'active'
      );
    $fn$;

    REVOKE ALL ON FUNCTION team.is_team_admin(uuid, uuid) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION team.is_team_admin(uuid, uuid) TO agentworkspace_app;

    -- Same hardening as mig 148/149/150/151: SECURITY DEFINER helpers must be
    -- owned by a BYPASSRLS role (postgres) where present, or the DEFINER swap
    -- buys nothing under the D50 demoted app role. Best-effort like mig 151 —
    -- when the migration runner IS the demoted app role (CI's single-role
    -- setup), the chown raises insufficient_privilege and CI's dynamic
    -- D50-workaround step performs it instead.
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        BEGIN
          EXECUTE 'ALTER FUNCTION team.is_team_admin(uuid, uuid) OWNER TO postgres';
          EXECUTE 'GRANT EXECUTE ON FUNCTION team.is_team_admin(uuid, uuid) TO agentworkspace_app';
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE NOTICE 'migration 201: chown to postgres skipped (insufficient_privilege)';
        END;
      END IF;
    END $$;

    DROP POLICY IF EXISTS team_members_write ON team.team_members;
    CREATE POLICY team_members_write ON team.team_members FOR ALL
      USING (
        team.is_team_owner(team_id, NULLIF(current_setting('app.current_principal', true), '')::uuid)
        OR team.is_team_admin(team_id, NULLIF(current_setting('app.current_principal', true), '')::uuid)
      )
      WITH CHECK (
        team.is_team_owner(team_id, NULLIF(current_setting('app.current_principal', true), '')::uuid)
        OR team.is_team_admin(team_id, NULLIF(current_setting('app.current_principal', true), '')::uuid)
      );

    DROP POLICY IF EXISTS teams_update ON team.teams;
    CREATE POLICY teams_update ON team.teams FOR UPDATE
      USING (
        owner_id = NULLIF(current_setting('app.current_principal', true), '')::uuid
        OR team.is_team_admin(id, NULLIF(current_setting('app.current_principal', true), '')::uuid)
      )
      WITH CHECK (
        owner_id = NULLIF(current_setting('app.current_principal', true), '')::uuid
        OR team.is_team_admin(id, NULLIF(current_setting('app.current_principal', true), '')::uuid)
      );
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS team_members_write ON team.team_members;
    CREATE POLICY team_members_write ON team.team_members FOR ALL
      USING (team.is_team_owner(team_id, NULLIF(current_setting('app.current_principal', true), '')::uuid))
      WITH CHECK (team.is_team_owner(team_id, NULLIF(current_setting('app.current_principal', true), '')::uuid));

    DROP POLICY IF EXISTS teams_update ON team.teams;
    CREATE POLICY teams_update ON team.teams FOR UPDATE
      USING (owner_id = NULLIF(current_setting('app.current_principal', true), '')::uuid)
      WITH CHECK (owner_id = NULLIF(current_setting('app.current_principal', true), '')::uuid);

    DROP FUNCTION IF EXISTS team.is_team_admin(uuid, uuid);
  `);
};
