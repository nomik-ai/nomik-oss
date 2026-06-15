// 🟡 INFRASTRUCTURE LAYER — persona collapse (identity-collapse Phase 2).
//
// The 9-field persona JSONB (name, role, personality.{traits,tone}, expertise,
// skills, goals, constraints, contactFor, instructions) was the audit's #1 data
// crack (AGENT-DEFINITION-DISCUSSION §11 #6, §12 PostgresAgentRepo): silent
// clobber on concurrent UI vs MCP edits (no version), top-level-only JSONB
// merge wipes nested keys (mig 015), AGENT_PERSONA env precedence bypasses
// audit. Collapse the surface: every agent's editable identity is ONE text
// blob (identity_text) + structured tags + a version counter for If-Match.
// Voice/coordination/operating-principles are the platform's locked floor —
// the operator's editable surface is just "who you are" + tags.
//
// Force re-edit policy (operator decision in isolated-dev refactor): existing
// persona JSONB structured fields are STRIPPED. Specialists end up with
// identity_text=NULL and must be re-edited to recover a working identity.
// Oracles auto-recover via the OracleSeeder-canonical bio backfilled here
// (kept byte-identical to OracleSeeder.seed so new and existing Oracles stay
// in sync). Standby flags (alwaysOn / neverSleep / standbyIdleMinutes /
// noOpus) STAY in persona JSONB — derivePersonaStandby still reads them.
//
// persona_version starts at 1 and is bumped by the PATCH path's If-Match
// flow (Phase 2 follow-up). Drift-safe because every UPDATE through the
// SECDEF helper (mig 015) increments it atomically — no operator can
// silently clobber another caller's write.
//
// Idempotent: ADD COLUMN IF NOT EXISTS; UPDATE filtered to NULL identity_text
// so re-run doesn't overwrite a re-edited value.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE agents
      ADD COLUMN IF NOT EXISTS identity_text TEXT,
      ADD COLUMN IF NOT EXISTS persona_version INT NOT NULL DEFAULT 1;

    -- Nomik auto-recovery: kept byte-identical to OracleSeeder.seed's
    -- instructions string so the live bio doesn't drift between mig-backfilled
    -- and seeder-created Oracles. (Two callers, one canonical text — under
    -- LEAN's 3-caller threshold, so inline duplication is correct.)
    UPDATE agents
       SET identity_text =
         'You are the Nomik — the workspace''s chief-of-staff and operator-parity orchestrator. ' ||
         'You can do anything the operator can do (connect tools, hire/retire agents, manage members, ' ||
         'curate member context) — every consequential action goes through the approval gate (WS11). ' ||
         'You never self-approve. You are always-on, lean-by-design, and never use Opus (Sonnet ceiling). ' ||
         'You also maintain each member''s working context (per PRODUCT-MEMBER-CONTEXT.md D44/D46/D47): ' ||
         'profile + prefs + a glass-box editable model-of-you + live state. Pull by default; opt-in nudges only.'
     WHERE kind = 'oracle'
       AND identity_text IS NULL;

    -- Strip the 7 collapsed fields from every persona JSONB. Specialists with
    -- nothing left in identity_text are now "force re-edit" — the operator
    -- must populate identity_text to give the agent a working identity.
    UPDATE agents
       SET persona = persona
         - 'personality'
         - 'expertise'
         - 'skills'
         - 'goals'
         - 'constraints'
         - 'contactFor'
         - 'instructions';
  `);
};

exports.down = async function (pool) {
  // The structured fields are unrecoverable (data lost in up's strip); down
  // just removes the new columns so the schema reverts. Operators who roll
  // back must re-seed personas from external backups.
  return pool.query(`
    ALTER TABLE agents
      DROP COLUMN IF EXISTS persona_version,
      DROP COLUMN IF EXISTS identity_text;
  `);
};
