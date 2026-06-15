// 🟡 INFRASTRUCTURE LAYER - Team Tables Migration
// Teams live in the control plane (workspaces-api), separate `team` schema.

exports.up = async function(pool) {
  const query = `
    CREATE SCHEMA IF NOT EXISTS team;

    CREATE TABLE IF NOT EXISTS team.teams (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(255) NOT NULL,
      description TEXT,
      owner_id UUID NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CONSTRAINT valid_team_name CHECK (length(name) >= 1 AND length(name) <= 255)
    );

    CREATE TABLE IF NOT EXISTS team.team_members (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      team_id UUID NOT NULL REFERENCES team.teams(id) ON DELETE CASCADE,
      user_id UUID,
      email TEXT NOT NULL,
      role VARCHAR(20) NOT NULL DEFAULT 'member',
      status VARCHAR(20) NOT NULL DEFAULT 'active',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CONSTRAINT valid_member_role CHECK (role IN ('owner', 'admin', 'member')),
      CONSTRAINT valid_member_status CHECK (status IN ('active', 'invited')),
      CONSTRAINT uniq_team_email UNIQUE (team_id, email)
    );

    CREATE INDEX IF NOT EXISTS idx_teams_owner_id ON team.teams(owner_id);
    CREATE INDEX IF NOT EXISTS idx_team_members_team_id ON team.team_members(team_id);
    CREATE INDEX IF NOT EXISTS idx_team_members_user_id ON team.team_members(user_id);
  `;

  return pool.query(query);
};

exports.down = async function(pool) {
  return pool.query('DROP TABLE IF EXISTS team.team_members; DROP TABLE IF EXISTS team.teams;');
};
