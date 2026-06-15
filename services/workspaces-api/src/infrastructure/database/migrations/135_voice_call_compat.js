// 🟡 INFRASTRUCTURE LAYER — WS5 voice PR1: minimal call record (back-compat).
//
// PR1 ships a slim `workspace.call` table so /v1/calls/* works before the PR2
// Channel-with-media migration. In PR2, migration 136_call_view_over_channel.js
// replaces this table with a VIEW over channel_media + channel_metadata,
// backfilling rows; /v1/calls/* keeps working.
//
// The app supplies `id` (a UUID minted at webhook/outbound time) — it is reused
// 1:1 as the channel_id at the PR2 backfill (D-VOICE-26). The
// UNIQUE (workspace_id, external_call_sid) is the idempotent upsert target the
// inbound webhook ON CONFLICT clause targets (a LiveKit room_started can be
// redelivered).
//
// FORCE RLS + workspace isolation. Grants mirror migration 114.

exports.up = async function (db) {
  return db.query(`
    CREATE TABLE IF NOT EXISTS workspace.call (
      id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id           UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      voice_number_id        UUID REFERENCES workspace.voice_number(id),
      direction              TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
      provider               TEXT NOT NULL,
      external_call_sid      TEXT NOT NULL,
      livekit_room           TEXT,
      from_number            TEXT,
      to_number              TEXT,
      status                 TEXT NOT NULL DEFAULT 'queued'
                             CHECK (status IN ('queued','ringing','active','completed','failed','no_answer')),
      assigned_agent_id      UUID,
      started_at             TIMESTAMPTZ,
      answered_at            TIMESTAMPTZ,
      ended_at               TIMESTAMPTZ,
      created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (workspace_id, external_call_sid)
    );

    CREATE INDEX IF NOT EXISTS call_workspace_started ON workspace.call (workspace_id, started_at DESC);

    ALTER TABLE workspace.call ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.call FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS call_isolation ON workspace.call;
    CREATE POLICY call_isolation ON workspace.call
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    DO $call_grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.call TO agentworkspace_app;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.call TO rls_tester;
      END IF;
    END
    $call_grants$;
  `);
};

exports.down = async function (db) {
  return db.query(`DROP TABLE IF EXISTS workspace.call;`);
};
