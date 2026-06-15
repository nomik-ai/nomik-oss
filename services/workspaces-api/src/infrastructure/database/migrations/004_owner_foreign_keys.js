// 🟡 INFRASTRUCTURE LAYER - Ownership foreign keys (intra-DB integrity)
//
// workspace.* and team.* live in the SAME database as auth.* (agentworkspace_auth), so
// owner/user references CAN be real FKs. Adds the convention-only links as enforced FKs —
// integrity groundwork the per-user/workspace isolation masterpiece relies on. Idempotent
// (guarded on pg_constraint); verified 0 orphan rows live before adding. ON DELETE CASCADE
// matches the existing auth.sessions/team_members FKs. Requires auth.users (accounts-api
// migrates first in scripts/migrate-all.sh).

exports.up = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_workspaces_owner') THEN
        ALTER TABLE workspace.workspaces
          ADD CONSTRAINT fk_workspaces_owner FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_teams_owner') THEN
        ALTER TABLE team.teams
          ADD CONSTRAINT fk_teams_owner FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_team_members_user') THEN
        ALTER TABLE team.team_members
          ADD CONSTRAINT fk_team_members_user FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspaces DROP CONSTRAINT IF EXISTS fk_workspaces_owner;
    ALTER TABLE team.teams DROP CONSTRAINT IF EXISTS fk_teams_owner;
    ALTER TABLE team.team_members DROP CONSTRAINT IF EXISTS fk_team_members_user;
  `);
};
