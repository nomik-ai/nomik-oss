// 🟡 INFRASTRUCTURE LAYER — WS5 voice PR1: per-workspace Do-Not-Call list.
//
// Outbound calls (CallController.place + the PlaceOutboundCall use case) check
// this table before placing a call (TCPA / consent gating, §1.1.2). One row
// per (workspace, e164); UNIQUE so the upsert path is idempotent.
//
// FORCE RLS + workspace isolation. Grants mirror migration 114.

exports.up = async function (db) {
  return db.query(`
    CREATE TABLE IF NOT EXISTS workspace.voice_dnc (
      id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id    UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      e164            TEXT NOT NULL,
      reason          TEXT,
      added_by        UUID,
      added_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (workspace_id, e164)
    );

    ALTER TABLE workspace.voice_dnc ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.voice_dnc FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS voice_dnc_isolation ON workspace.voice_dnc;
    CREATE POLICY voice_dnc_isolation ON workspace.voice_dnc
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    DO $voice_dnc_grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.voice_dnc TO agentworkspace_app;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.voice_dnc TO rls_tester;
      END IF;
    END
    $voice_dnc_grants$;
  `);
};

exports.down = async function (db) {
  return db.query(`DROP TABLE IF EXISTS workspace.voice_dnc;`);
};
