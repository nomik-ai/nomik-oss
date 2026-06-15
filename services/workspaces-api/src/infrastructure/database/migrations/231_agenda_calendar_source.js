// 🟡 INFRASTRUCTURE LAYER — Agenda surface A0 (AGENDA-SURFACE.md §2.2).
//
// `workspace.calendar_source` — per-binding, per-calendar sync registration: which calendars
// under a connected binding are mirrored, the provider-neutral incremental cursor, and the
// sync health. The calendar analogue of `workspace.google_workspace_sync` (mig 126), but
// provider-neutral (Google syncToken/updatedMin · Graph deltaLink · CalDAV sync-token) so it
// subsumes Google + Microsoft + CalDAV. Written by the CalendarSyncPoller (A1); the A0
// read-model does not depend on it (it only reads calendar_event).
//
// Additive + idempotent + reversible.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.calendar_source (
      id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id         UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      binding_id           UUID NOT NULL REFERENCES workspace.connector_binding(id) ON DELETE CASCADE,
      provider             TEXT NOT NULL
                             CHECK (provider IN ('google_workspace','microsoft_365','caldav')),
      provider_calendar_id TEXT NOT NULL,
      display_name         TEXT,
      color                TEXT,                                  -- mapped to a T5 token in the UI, never raw hex
      selected             BOOLEAN NOT NULL DEFAULT true,         -- user chose to mirror this calendar
      writable             BOOLEAN NOT NULL DEFAULT false,        -- ACL role allows writes
      detail_scope         BOOLEAN NOT NULL DEFAULT true,         -- false = free/busy-only (no detail scope granted)
      sync_cursor          TEXT,                                  -- Google syncToken/updatedMin · Graph deltaLink · CalDAV sync-token
      watch_channel_id     TEXT,                                  -- push subscription (A5)
      watch_expiration     TIMESTAMPTZ,
      last_polled_at       TIMESTAMPTZ,                           -- distributed-lock claim (multi-replica)
      sync_status          TEXT NOT NULL DEFAULT 'ok'
                             CHECK (sync_status IN ('ok','delayed','paused','broken','reauth_required')),
      created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (binding_id, provider_calendar_id)
    );

    CREATE INDEX IF NOT EXISTS idx_calendar_source_ws      ON workspace.calendar_source (workspace_id, selected);
    CREATE INDEX IF NOT EXISTS idx_calendar_source_binding ON workspace.calendar_source (workspace_id, binding_id);

    ALTER TABLE workspace.calendar_source ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.calendar_source FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS calendar_source_ws_isolation ON workspace.calendar_source;
    CREATE POLICY calendar_source_ws_isolation ON workspace.calendar_source FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.calendar_source TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.calendar_source;`);
};
