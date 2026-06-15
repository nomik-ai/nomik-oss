// 🟡 INFRASTRUCTURE LAYER — WS5 voice PR1: provisioned phone numbers.
//
// One row per workspace-owned phone number. The inbound webhook classifier
// (LiveKitWebhookController) resolves an incoming call to a workspace + agent
// by SELECTing this table on the DIALED number (sip.trunkPhoneNumber → e164).
// Each number carries its own LiveKit inbound trunk id (external_id) AND a
// per-workspace outbound carrier trunk id (outbound_trunk_id) so outbound
// caller-ID never leaks across tenants (§2.9 / D-VOICE-10).
//
// FORCE RLS + workspace isolation policy like every other workspace table.
// Grants mirror the automation_execution pattern (migration 114): the app
// role SELECT/INSERT/UPDATEs under a scoped client; rls_tester proves the
// policy is invisible cross-tenant.
//
// NOTE (D-VOICE-24): the per-agent `voice` JSONB ("every worker has a voice")
// does NOT belong here — the `agents` table is owned by agents-api (DB
// `agentworkspace_agent`), not workspaces-api's `workspace` schema. It must ship
// as an agents-api migration. PR1's call flow does not need it (default_agent_id
// is a plain UUID; voice config defaults at dispatch). Tracked as a follow-up.

exports.up = async function (db) {
  return db.query(`
    CREATE TABLE IF NOT EXISTS workspace.voice_number (
      id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id             UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      connector_binding_id     UUID NOT NULL REFERENCES workspace.connector_binding(id),
      e164                     TEXT NOT NULL,
      label                    TEXT,
      default_agent_id         UUID,
      provider                 TEXT NOT NULL CHECK (provider IN ('livekit','twilio','telnyx')),
      external_id              TEXT NOT NULL,
      outbound_trunk_id        TEXT,
      capabilities             JSONB NOT NULL DEFAULT '{"voice":true,"sms":false,"mms":false}',
      inbound_routing          JSONB NOT NULL DEFAULT '{"mode":"agent"}',
      status                   TEXT NOT NULL DEFAULT 'active'
                               CHECK (status IN ('active','suspended','released')),
      created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      released_at              TIMESTAMPTZ,
      UNIQUE (workspace_id, e164)
    );

    CREATE INDEX IF NOT EXISTS voice_number_workspace_idx
      ON workspace.voice_number (workspace_id) WHERE status = 'active';

    ALTER TABLE workspace.voice_number ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.voice_number FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS voice_number_isolation ON workspace.voice_number;
    CREATE POLICY voice_number_isolation ON workspace.voice_number
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    DO $voice_number_grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.voice_number TO agentworkspace_app;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.voice_number TO rls_tester;
      END IF;
    END
    $voice_number_grants$;
  `);
};

exports.down = async function (db) {
  return db.query(`
    DROP TABLE IF EXISTS workspace.voice_number;
  `);
};
