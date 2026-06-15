// 🟡 INFRASTRUCTURE LAYER — repoint team ownership FKs to identity.principals
//
// Migration 004 wired team.teams.owner_id and team.team_members.user_id to
// auth.users(id). Identity-unification (identity.principals) later made the
// principal the canonical actor id everywhere else — workspace_members, vault,
// member-context, knowledge, automation, cost-cap, killswitch all FK to
// identity.principals(id). The team controllers resolve the caller via
// principalContext → getPrincipalDisplay, which yields principal.id, but the
// team FKs still pointed at auth.users(id). Since a human's principal.id is a
// distinct uuid from their auth.users.id, EVERY createTeam FK-failed on every
// host (it only ever "worked" where a row happened to collide). This repoints
// the two team FKs to identity.principals(id), matching the platform convention.
//
// Backfill converts any legacy auth-user-id values to the matching principal id
// (idempotent — only rows whose value is an auth user id with a human principal
// and is not already a principal id). Guarded on pg_constraint so re-running is
// a no-op. Requires identity.principals (accounts-api migrates first).

exports.up = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      ALTER TABLE team.teams        DROP CONSTRAINT IF EXISTS fk_teams_owner;
      ALTER TABLE team.team_members DROP CONSTRAINT IF EXISTS fk_team_members_user;

      UPDATE team.teams t
         SET owner_id = p.id
        FROM identity.principals p
       WHERE p.user_id = t.owner_id
         AND p.type = 'human'
         AND NOT EXISTS (SELECT 1 FROM identity.principals pp WHERE pp.id = t.owner_id);

      UPDATE team.team_members m
         SET user_id = p.id
        FROM identity.principals p
       WHERE p.user_id = m.user_id
         AND p.type = 'human'
         AND NOT EXISTS (SELECT 1 FROM identity.principals pp WHERE pp.id = m.user_id);

      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_teams_owner') THEN
        ALTER TABLE team.teams
          ADD CONSTRAINT fk_teams_owner FOREIGN KEY (owner_id) REFERENCES identity.principals(id) ON DELETE CASCADE;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_team_members_user') THEN
        ALTER TABLE team.team_members
          ADD CONSTRAINT fk_team_members_user FOREIGN KEY (user_id) REFERENCES identity.principals(id) ON DELETE CASCADE;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      ALTER TABLE team.teams        DROP CONSTRAINT IF EXISTS fk_teams_owner;
      ALTER TABLE team.team_members DROP CONSTRAINT IF EXISTS fk_team_members_user;

      UPDATE team.teams t
         SET owner_id = p.user_id
        FROM identity.principals p
       WHERE p.id = t.owner_id AND p.type = 'human';

      UPDATE team.team_members m
         SET user_id = p.user_id
        FROM identity.principals p
       WHERE p.id = m.user_id AND p.type = 'human';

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
