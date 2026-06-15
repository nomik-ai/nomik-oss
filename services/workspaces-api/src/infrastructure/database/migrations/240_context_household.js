// 240 — OWNER-CONFIRMED HOUSEHOLD: the addresses the owner has blessed as "this is me / my own side".
// The structural own-side rule (mail.isOwnerAddress: ≥2 shared name/local tokens + Gmail aliases) folds a
// compound-surname spouse + the owner's own aliases, but a single-surname-different-first-name spouse on a
// different provider shares only the surname (1 token) → not folded. This is the owner's correction: a
// confirmed household address is own-side everywhere (so it's never the counterpart). One row per address;
// FORCE-RLS, owner-curated.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.context_household (
      workspace_id            UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      email                   TEXT NOT NULL,
      created_by_principal_id UUID,
      created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (workspace_id, email)
    );

    ALTER TABLE workspace.context_household ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.context_household FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS context_household_ws_isolation ON workspace.context_household;
    CREATE POLICY context_household_ws_isolation ON workspace.context_household FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.context_household TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.context_household;`);
};
