// WS-ISO PR3d: FORCE Row-Level Security on the runtime's tenant tables.
//
// Replaces PR2's ENABLEd-not-FORCEd single policy on sandbox.sandboxes and
// sandbox_sessions with FORCEd per-command policies keyed off workspace_id =
// app.current_workspace. The runtime now runs every session/sandbox request under
// workspaceContext (X-Workspace-Id header, gated by requireRole('member')) — its
// own role is subject to RLS, real enforcement for in-tenant traffic.
//
// Policies (deny-by-default when current_workspace is unset):
//   SELECT/UPDATE/DELETE: workspace_id = active workspace.
//   INSERT: workspace_id = active workspace (the request ctx sets it).

exports.up = async function (db) {
  await db.query(`
    DROP POLICY IF EXISTS sandboxes_isolation ON sandboxes;
    DROP POLICY IF EXISTS sandbox_sessions_isolation ON sandbox_sessions;

    CREATE POLICY sandboxes_select ON sandboxes FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY sandboxes_insert ON sandboxes FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY sandboxes_update ON sandboxes FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY sandboxes_delete ON sandboxes FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    CREATE POLICY sandbox_sessions_select ON sandbox_sessions FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY sandbox_sessions_insert ON sandbox_sessions FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY sandbox_sessions_update ON sandbox_sessions FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY sandbox_sessions_delete ON sandbox_sessions FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    ALTER TABLE sandboxes FORCE ROW LEVEL SECURITY;
    ALTER TABLE sandbox_sessions FORCE ROW LEVEL SECURITY;
  `);
};

exports.down = async function (db) {
  await db.query(`
    ALTER TABLE sandboxes NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE sandbox_sessions NO FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS sandboxes_select ON sandboxes;
    DROP POLICY IF EXISTS sandboxes_insert ON sandboxes;
    DROP POLICY IF EXISTS sandboxes_update ON sandboxes;
    DROP POLICY IF EXISTS sandboxes_delete ON sandboxes;
    DROP POLICY IF EXISTS sandbox_sessions_select ON sandbox_sessions;
    DROP POLICY IF EXISTS sandbox_sessions_insert ON sandbox_sessions;
    DROP POLICY IF EXISTS sandbox_sessions_update ON sandbox_sessions;
    DROP POLICY IF EXISTS sandbox_sessions_delete ON sandbox_sessions;
  `);
};
