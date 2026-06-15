// 🟡 INFRASTRUCTURE LAYER - WS-CONNECTORS Google Workspace inbound sync state.
//
// One row per (active google_workspace binding, resource). Holds the poll
// cursor that lets GoogleInboxPoller fetch only what changed since last tick,
// and doubles as the multi-replica distributed lock (last_polled_at gate, same
// idiom as notifications/DigestScheduler's digest_run claim) so two API
// replicas never double-poll a mailbox.
//
//   cursor            gmail = historyId · calendar = ISO updatedMin · drive = pageToken
//   watch_*           Phase 2b (Gmail Pub/Sub push) — channel id/resource/expiry
//   last_polled_at    claim gate (a replica wins the tick by advancing this)
//
// FORCE RLS keyed on app.current_workspace (D50 / same pattern as
// automation_rule 081 + workflow 120) so a misrouted poll can't read another
// tenant's cursor. Cascades on workspace + binding delete.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.google_workspace_sync (
      workspace_id      UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      binding_id        UUID NOT NULL REFERENCES workspace.connector_binding(id) ON DELETE CASCADE,
      resource          TEXT NOT NULL CHECK (resource IN ('gmail','calendar','drive')),
      cursor            TEXT,
      watch_channel_id  TEXT,
      watch_resource_id TEXT,
      watch_expiration  TIMESTAMPTZ,
      last_polled_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (binding_id, resource)
    );

    CREATE INDEX IF NOT EXISTS idx_gws_sync_ws
      ON workspace.google_workspace_sync (workspace_id);

    -- ── RLS — FORCE (D50: app role is NOSUPERUSER NOBYPASSRLS) ─────────────
    ALTER TABLE workspace.google_workspace_sync ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.google_workspace_sync FORCE  ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS google_workspace_sync_isolation ON workspace.google_workspace_sync;
    CREATE POLICY google_workspace_sync_isolation ON workspace.google_workspace_sync
      USING      (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    -- ── rls_tester GRANT (inline — pattern from 110/111/120) ──────────────
    DO $gws_grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.google_workspace_sync TO rls_tester';
      END IF;
    END
    $gws_grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS google_workspace_sync_isolation ON workspace.google_workspace_sync;
    DROP TABLE IF EXISTS workspace.google_workspace_sync;
  `);
};
