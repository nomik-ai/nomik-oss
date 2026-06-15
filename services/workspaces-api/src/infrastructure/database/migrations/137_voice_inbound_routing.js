// 🟡 INFRASTRUCTURE LAYER — WS5 voice PR1: inbound e164 → workspace routing (D-VOICE-31).
//
// LiveKit posts every project's calls to ONE project-level webhook URL
// (/v1/voice/livekit/webhook) with NO workspace context. The only tenant
// discriminator on the wire is the DIALED number (sip.trunkPhoneNumber → e164).
// This table is the e164 → (workspace, default agent, voice_number) routing
// index the receiver consults BEFORE any workspace is bound.
//
// 🔓 INTENTIONALLY NOT FORCE RLS — mirrors workspace.whatsapp_inbound_routing
// (migration 127). Every other voice table (voice_number, call) is workspace-RLS
// scoped, but this one is read on the inbound path where NO workspace context is
// bound yet — that's the whole point of the lookup. Reading workspace.voice_number
// (FORCE RLS) with a bare `WHERE e164 = $1` and no `app.current_workspace` GUC
// returns 0 rows under FORCE RLS, so the call could never be routed (the live
// blocker). The data here is non-secret routing metadata (an e164 is public; the
// workspace UUID already appears in URLs); the LiveKit-signed webhook still has to
// pass WebhookReceiver HMAC verification to be accepted. Writes happen during
// provision/release under a bound workspace context; reads happen context-free.
//
// Lifecycle: UPSERT when a voice number is provisioned (we always know the e164
// + owning workspace by then) or its default agent changes; DELETE on release.
// FK ON DELETE CASCADE on voice_number_id covers hard number/workspace deletion.

exports.up = async function (db) {
  return db.query(`
    CREATE TABLE IF NOT EXISTS workspace.voice_inbound_routing (
      e164             TEXT PRIMARY KEY,
      workspace_id     UUID NOT NULL,
      default_agent_id UUID,
      voice_number_id  UUID NOT NULL REFERENCES workspace.voice_number(id) ON DELETE CASCADE,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    -- Reverse lookup so release (delete-by-number) is a single index scan.
    CREATE INDEX IF NOT EXISTS idx_voice_routing_number
      ON workspace.voice_inbound_routing (voice_number_id);
    CREATE INDEX IF NOT EXISTS idx_voice_routing_ws
      ON workspace.voice_inbound_routing (workspace_id);

    -- The app role reads this context-free on the inbound path; grant it
    -- explicitly. (No RLS, so no rls_tester grant needed — there is nothing
    -- tenant-private to prove invisible here.)
    DO $voice_routing_grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.voice_inbound_routing TO agentworkspace_app';
      END IF;
    END
    $voice_routing_grants$;
  `);
};

exports.down = async function (db) {
  return db.query(`DROP TABLE IF EXISTS workspace.voice_inbound_routing;`);
};
