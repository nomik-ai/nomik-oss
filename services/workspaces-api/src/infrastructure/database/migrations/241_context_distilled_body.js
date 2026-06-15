// 241 — DISTILLED-CONTENT STORE (track H): read-once, reuse-everywhere. Reading a body is the most
// expensive + intrusive thing the scan does; this caches the DISTILLED signal (quoted history kept, but
// boilerplate/HTML stripped) of the few high-value threads so every downstream reader (re-comprehend, the
// engagement dossier, the daily sweep) reads a DB row, not a fresh Gmail fetch + re-strip. It HONORS the
// never-warehouse-bodies floor (§7.2): owner-only (FORCE-RLS), DISTILLED not raw, and EXPIRABLE (TTL +
// purge-on-revoke). One row per (workspace, message); sensitive bodies are never cached (facts-only).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.context_distilled_body (
      workspace_id UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      message_id   TEXT NOT NULL,
      distilled    TEXT NOT NULL,                 -- the signal (quoted history kept, boilerplate/HTML stripped)
      expires_at   TIMESTAMPTZ NOT NULL,          -- TTL — the cache is expirable, never a permanent warehouse
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (workspace_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_context_distilled_body_expiry ON workspace.context_distilled_body (expires_at);

    ALTER TABLE workspace.context_distilled_body ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.context_distilled_body FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS context_distilled_body_ws_isolation ON workspace.context_distilled_body;
    CREATE POLICY context_distilled_body_ws_isolation ON workspace.context_distilled_body FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.context_distilled_body TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.context_distilled_body;`);
};
