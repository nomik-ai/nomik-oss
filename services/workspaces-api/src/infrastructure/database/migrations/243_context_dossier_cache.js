// 243 — DOSSIER NARRATIVE CACHE (track B/C, SOTA cost/perf). Synthesizing a context's "where it stands +
// next move" is a frontier-model call; without a cache every dossier OPEN re-pays it. This caches the
// narrative per (workspace, context), keyed by a SIGNATURE of the assembled facts — so a re-open is a DB
// read, but the moment the underlying people/money/deadlines/documents/summaries change, the signature
// changes and the next open re-synthesizes. One row per (workspace, context); owner-scoped (FORCE-RLS).
// No raw bodies — only the model's short prose over already-projected facts (the privacy floor is upstream).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.context_dossier (
      workspace_id    UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      context_id      UUID NOT NULL REFERENCES workspace.context(id) ON DELETE CASCADE,
      signature       TEXT NOT NULL,                 -- hash of the assembled facts; mismatch ⇒ re-synthesize
      where_it_stands TEXT NOT NULL,
      next_move       TEXT NOT NULL,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (workspace_id, context_id)
    );

    ALTER TABLE workspace.context_dossier ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.context_dossier FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS context_dossier_ws_isolation ON workspace.context_dossier;
    CREATE POLICY context_dossier_ws_isolation ON workspace.context_dossier FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.context_dossier TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.context_dossier;`);
};
