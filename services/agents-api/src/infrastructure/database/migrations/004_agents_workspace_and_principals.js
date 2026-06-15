// 🟡 INFRASTRUCTURE LAYER - WS-ISO PR2: workspace-scope agents + principals + RLS.
//
// Runs only after DB consolidation — agents now share the agentworkspace_auth DB
// (search_path='agent'), so the cross-entity refs to workspace.workspaces and
// identity.principals are real and same-DB. This migration:
//   1. adds agents.workspace_id (+ defensive backfill from the owner's first
//      workspace) and the FK agent.agents.workspace_id -> workspace.workspaces,
//   2. mints an agent principal per agent (D8) and closes the deferred
//      identity.principals.agent_id FK from PR1,
//   3. enables Row-Level Security keyed off app.current_workspace (D6).
// RLS is ENABLEd, not FORCEd: the owning service role still sees its rows so the
// app keeps working; PR3 forces it + runs every request under withWorkspace().
// Migrate order is accounts -> workspaces -> agents -> runtime so workspaces +
// principals exist when this runs. Additive + idempotent.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS workspace_id UUID;

    UPDATE agents a
    SET workspace_id = (
      SELECT w.id FROM workspace.workspaces w
      WHERE w.owner_id = a.owner_id
      ORDER BY w.created_at ASC
      LIMIT 1
    )
    WHERE a.workspace_id IS NULL;

    CREATE INDEX IF NOT EXISTS idx_agents_workspace_id ON agents(workspace_id);

    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_agents_workspace') THEN
        ALTER TABLE agents
          ADD CONSTRAINT fk_agents_workspace
          FOREIGN KEY (workspace_id) REFERENCES workspace.workspaces(id) ON DELETE CASCADE;
      END IF;
    END $$;

    INSERT INTO identity.principals (type, agent_id, display_name)
    SELECT 'agent', a.id, a.name
    FROM agents a
    WHERE NOT EXISTS (
      SELECT 1 FROM identity.principals p WHERE p.agent_id = a.id
    );

    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_principals_agent') THEN
        ALTER TABLE identity.principals
          ADD CONSTRAINT fk_principals_agent
          FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE;
      END IF;
    END $$;

    ALTER TABLE agents ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS agents_workspace_isolation ON agents;
    CREATE POLICY agents_workspace_isolation ON agents
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS agents_workspace_isolation ON agents;
    ALTER TABLE agents DISABLE ROW LEVEL SECURITY;
    ALTER TABLE identity.principals DROP CONSTRAINT IF EXISTS fk_principals_agent;
    ALTER TABLE agents DROP CONSTRAINT IF EXISTS fk_agents_workspace;
    ALTER TABLE agents DROP COLUMN IF EXISTS workspace_id;
  `);
};
