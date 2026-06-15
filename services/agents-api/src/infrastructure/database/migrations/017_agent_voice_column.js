// 🟡 INFRASTRUCTURE LAYER - WS5 voice (D-VOICE-24): every worker has a voice.
//
// Per-agent voice config lives HERE, on agents-api's `agents` table (the source
// of truth for the per-workspace roster — see migration 006), NOT on the
// workspaces-api side. The original WS5 PR1 migration 130 wrongly did
// `ALTER TABLE workspace.agents ADD COLUMN voice` and failed against real PG
// (workspace.agents doesn't exist — agents are owned by this service). This is
// the correct home, next to `engine` / `model` / `persona`.
//
//   enabled=true  → the worker speaks (gets a TTS track) when added to a room
//   enabled=false → joins as a SILENT observer (reads transcript, runs tools,
//                   posts text; no TTS track, cannot hold the floor)
//   voice_id=null → the voice-worker falls back to the workspace default voice
//                   until an operator assigns a distinct one
//
// Additive + NOT NULL with a default so existing roster rows become voice-enabled
// automatically (the toggleable default per §2.0). Column inherits the table's
// existing grants/RLS — no grant change needed (mirrors migration 006).

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE agents
      ADD COLUMN IF NOT EXISTS voice JSONB NOT NULL
        DEFAULT '{"enabled": true, "provider": "cartesia", "voice_id": null, "language": "en", "avatar": null}';
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE agents DROP COLUMN IF EXISTS voice;
  `);
};
