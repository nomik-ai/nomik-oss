// 🟡 INFRASTRUCTURE LAYER - WS-ISO PR3c: FORCE Row-Level Security on agents.
//
// Replaces PR2's ENABLEd-not-FORCEd single policy with FORCEd per-command policies on
// agent.agents (workspace_id keyed off app.current_workspace). The app's own role is
// now subject to RLS — real enforcement for in-tenant traffic. Coordinated change: the
// agents-api code that runs every request under workspaceContext (member of the active
// workspace, GUC bound to the connection) ships in the same commit.
//
// Policies (deny-by-default when current_workspace is unset):
//   SELECT/UPDATE/DELETE: workspace_id = active workspace.
//   INSERT: workspace_id = active workspace (the use case sets it from the request ctx).

exports.up = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS agents_workspace_isolation ON agents;

    CREATE POLICY agents_select ON agents FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    CREATE POLICY agents_insert ON agents FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    CREATE POLICY agents_update ON agents FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    CREATE POLICY agents_delete ON agents FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    ALTER TABLE agents FORCE ROW LEVEL SECURITY;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE agents NO FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS agents_select ON agents;
    DROP POLICY IF EXISTS agents_insert ON agents;
    DROP POLICY IF EXISTS agents_update ON agents;
    DROP POLICY IF EXISTS agents_delete ON agents;
    CREATE POLICY agents_workspace_isolation ON agents
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
  `);
};
