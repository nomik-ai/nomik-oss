// 🟡 INFRASTRUCTURE LAYER - Workspace Tables Migration
// Schema matches PostgresWorkspaceRepository (queries workspace.workspaces).

exports.up = async function(pool) {
  const query = `
    CREATE SCHEMA IF NOT EXISTS workspace;

    CREATE TABLE IF NOT EXISTS workspace.workspaces (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(255) NOT NULL,
      description TEXT,
      type VARCHAR(50) NOT NULL DEFAULT 'standard',
      status VARCHAR(50) NOT NULL DEFAULT 'active',
      owner_id UUID NOT NULL,
      settings JSONB NOT NULL DEFAULT '{}'::jsonb,
      visibility VARCHAR(20) NOT NULL DEFAULT 'private',
      is_archived BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_accessed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CONSTRAINT valid_workspace_name CHECK (length(name) >= 1 AND length(name) <= 255)
    );

    CREATE INDEX IF NOT EXISTS idx_workspaces_owner_id ON workspace.workspaces(owner_id);
    CREATE INDEX IF NOT EXISTS idx_workspaces_type ON workspace.workspaces(type);
    CREATE INDEX IF NOT EXISTS idx_workspaces_status ON workspace.workspaces(status);
    CREATE INDEX IF NOT EXISTS idx_workspaces_is_archived ON workspace.workspaces(is_archived);
    CREATE INDEX IF NOT EXISTS idx_workspaces_last_accessed_at ON workspace.workspaces(last_accessed_at);
  `;

  return pool.query(query);
};

exports.down = async function(pool) {
  return pool.query('DROP TABLE IF EXISTS workspace.workspaces');
};
