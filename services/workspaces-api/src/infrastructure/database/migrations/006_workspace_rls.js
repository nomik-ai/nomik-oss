// 🟡 INFRASTRUCTURE LAYER - WS-ISO PR2: Row-Level Security on workspace + members.
//
// Keys isolation off app.current_workspace (D6): the workspace row itself by id,
// its membership rows by workspace_id. ENABLEd not FORCEd — the owning service
// role keeps full visibility so the running app is unaffected; PR3 forces it and
// runs every request under withWorkspace(). current_setting(..., true) returns
// NULL when unset, so a missing context matches no rows (deny-by-default).
// Idempotent (DROP POLICY IF EXISTS before CREATE).

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspaces ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS workspaces_isolation ON workspace.workspaces;
    CREATE POLICY workspaces_isolation ON workspace.workspaces
      USING (id::text = current_setting('app.current_workspace', true))
      WITH CHECK (id::text = current_setting('app.current_workspace', true));

    ALTER TABLE workspace.workspace_members ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS workspace_members_isolation ON workspace.workspace_members;
    CREATE POLICY workspace_members_isolation ON workspace.workspace_members
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS workspaces_isolation ON workspace.workspaces;
    ALTER TABLE workspace.workspaces DISABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS workspace_members_isolation ON workspace.workspace_members;
    ALTER TABLE workspace.workspace_members DISABLE ROW LEVEL SECURITY;
  `);
};
