// WS-ISO PR2: Row-Level Security on the runtime's tenant tables.
//
// After consolidation the runtime shares agentworkspace_auth (search_path='sandbox').
// sandboxes + sandbox_sessions already carry workspace_id (migration 004); this
// keys RLS off app.current_workspace (D6). ENABLEd not FORCEd — the owning role
// keeps visibility so the live runtime is unaffected; PR3 forces it + wires the
// per-request context. No FKs added: stale dev sandboxes reference agents that may
// not exist post-consolidation, so workspace_id + RLS carry isolation here.
// current_setting(..., true) -> NULL when unset = deny-by-default. Idempotent.

exports.up = async function (db) {
  await db.query(`
    ALTER TABLE sandboxes ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS sandboxes_isolation ON sandboxes;
    CREATE POLICY sandboxes_isolation ON sandboxes
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    ALTER TABLE sandbox_sessions ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS sandbox_sessions_isolation ON sandbox_sessions;
    CREATE POLICY sandbox_sessions_isolation ON sandbox_sessions
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
  `);
};

exports.down = async function (db) {
  await db.query(`
    DROP POLICY IF EXISTS sandboxes_isolation ON sandboxes;
    ALTER TABLE sandboxes DISABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS sandbox_sessions_isolation ON sandbox_sessions;
    ALTER TABLE sandbox_sessions DISABLE ROW LEVEL SECURITY;
  `);
};
