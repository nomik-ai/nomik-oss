// 🟡 INFRASTRUCTURE LAYER - per-user WIZARD RESUME STATE (DEEP-AUDIT-2026-06-15 §2.1).
//
// The onboarding wizard and the per-workspace Context-Genesis wizard persisted their
// step / progress / answers to localStorage ONLY. So a refresh or device switch lost the
// resume state, and — worse — the Genesis "confirm your worlds" privacy answers (q3 "protect
// evenings & weekends?", q4 "anything I should never touch?") were collected but NEVER reached
// the server, so they had zero durable effect.
//
// This holds the resume state server-side as a per-user JSONB MAP keyed by scope:
//   { "onboarding": {...}, "context-genesis:<workspaceId>": {...}, ... }
// One column serves the user's onboarding state AND every workspace's genesis state. Reads/writes
// go through /v1/me/wizard-state/:scope (owner-only by construction — the principal IS the caller).
//
// Human-only (mirrors locale_prefs / context_default): agents don't onboard. Additive + idempotent.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE identity.principals
      ADD COLUMN IF NOT EXISTS wizard_state JSONB;

    ALTER TABLE identity.principals
      DROP CONSTRAINT IF EXISTS wizard_state_human_only;
    ALTER TABLE identity.principals
      ADD CONSTRAINT wizard_state_human_only
        CHECK (wizard_state IS NULL OR type = 'human');
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE identity.principals
      DROP CONSTRAINT IF EXISTS wizard_state_human_only;
    ALTER TABLE identity.principals
      DROP COLUMN IF EXISTS wizard_state;
  `);
};
