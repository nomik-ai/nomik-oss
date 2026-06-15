// 🟡 INFRASTRUCTURE LAYER - WS-ISO PR3b: FORCE Row-Level Security on workspaces.
//
// Replaces the PR2 single ENABLEd-not-FORCEd policy with FORCEd per-command
// policies so isolation applies to the app's own (owner) role — real enforcement,
// not owner-bypass. Requires the service to run every request under a workspace/
// principal RLS context (workspaceContext / principalContext + the platform
// AsyncLocalStorage). Coordinated change: the workspaces-api code that sets the
// GUCs ships in the same PR.
//
// Policies (current_setting(...,true) -> NULL when unset = deny-by-default):
//   SELECT: the active workspace OR a workspace the current principal is a member of
//           (lets "list my workspaces" span memberships under principal context).
//   UPDATE: only the active workspace (membership already gated at the API).
//   INSERT: any authenticated principal may create a workspace (it becomes theirs;
//           the owner membership is recorded immediately after).
// workspace_members stays ENABLEd-not-FORCEd (authz infra the policies read).

exports.up = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS workspaces_isolation ON workspace.workspaces;

    CREATE POLICY workspaces_select ON workspace.workspaces FOR SELECT
      USING (
        id::text = current_setting('app.current_workspace', true)
        OR EXISTS (
          SELECT 1 FROM workspace.workspace_members m
          WHERE m.workspace_id = workspaces.id
            AND m.principal_id::text = current_setting('app.current_principal', true)
        )
      );

    CREATE POLICY workspaces_insert ON workspace.workspaces FOR INSERT
      WITH CHECK (current_setting('app.current_principal', true) <> '');

    CREATE POLICY workspaces_update ON workspace.workspaces FOR UPDATE
      USING (id::text = current_setting('app.current_workspace', true))
      WITH CHECK (id::text = current_setting('app.current_workspace', true));

    CREATE POLICY workspaces_delete ON workspace.workspaces FOR DELETE
      USING (id::text = current_setting('app.current_workspace', true));

    ALTER TABLE workspace.workspaces FORCE ROW LEVEL SECURITY;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspaces NO FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS workspaces_select ON workspace.workspaces;
    DROP POLICY IF EXISTS workspaces_insert ON workspace.workspaces;
    DROP POLICY IF EXISTS workspaces_update ON workspace.workspaces;
    DROP POLICY IF EXISTS workspaces_delete ON workspace.workspaces;
    CREATE POLICY workspaces_isolation ON workspace.workspaces
      USING (id::text = current_setting('app.current_workspace', true))
      WITH CHECK (id::text = current_setting('app.current_workspace', true));
  `);
};
