// 🟡 INFRASTRUCTURE LAYER — next-UX P6 (P6-F): the suite resolver's FLAG axis as a real per-workspace
// table. The resolver computes state = FLAG ∧ ENTITLEMENT ∧ EDITION; FLAG was the static `ramped` descriptor
// — this lets a workspace OVERRIDE it: opt a workspace into a still-dark module (beta access), or flag a
// ramped module OFF for a workspace (kill switch). Absent row ⇒ the static default (fail-closed: no row,
// no context → no override → the module's baked `ramped`).
//
// FORCE RLS keyed on app.current_workspace (the billing.subscription shape) — the only path that can
// read/write a workspace's flags is one that has bound the workspace GUC (the suite read runs scoped). The
// resolver remains the authority; this just feeds its FLAG input. Idempotent + reversible.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.feature_flag (
      workspace_id UUID        NOT NULL,
      module_id    TEXT        NOT NULL,
      enabled      BOOLEAN     NOT NULL,
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (workspace_id, module_id)
    );

    ALTER TABLE workspace.feature_flag ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS feature_flag_select ON workspace.feature_flag;
    DROP POLICY IF EXISTS feature_flag_insert ON workspace.feature_flag;
    DROP POLICY IF EXISTS feature_flag_update ON workspace.feature_flag;
    DROP POLICY IF EXISTS feature_flag_delete ON workspace.feature_flag;
    CREATE POLICY feature_flag_select ON workspace.feature_flag FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY feature_flag_insert ON workspace.feature_flag FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY feature_flag_update ON workspace.feature_flag FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY feature_flag_delete ON workspace.feature_flag FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    ALTER TABLE workspace.feature_flag FORCE ROW LEVEL SECURITY;

    DO $grant$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.feature_flag TO agentworkspace_app;
      END IF;
    END
    $grant$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.feature_flag;`);
};
