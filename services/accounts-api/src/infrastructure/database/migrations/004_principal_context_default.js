// 🟡 INFRASTRUCTURE LAYER - WS-ISO PR? / D45: personal context default on principals.
//
// The optional cognitive-prefs default a human carries into NEW workspaces (D45 in
// PRODUCT-MEMBER-CONTEXT.md §2/§8). Per-workspace prefs still live on
// workspace.workspace_members.context_prefs and remain hard-isolated per workspace
// (D13); this column is a convenience seed copied at membership-add time only — it
// never lets one workspace read another's state.
//
// Human-only floor (D4/D16, governance §5 "the Nomik's model of a human serves only
// that human's focus"): the CHECK forbids agents from carrying a context default.
// Agents' working context is token-shaped and assembled by the agent itself; this
// column exists purely for attention-shaped human prefs. NULL means "no personal
// default set" — fall back to system defaults / role-derived altitude.
//
// Additive + idempotent.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE identity.principals
      ADD COLUMN IF NOT EXISTS context_default JSONB;

    ALTER TABLE identity.principals
      DROP CONSTRAINT IF EXISTS context_default_human_only;
    ALTER TABLE identity.principals
      ADD CONSTRAINT context_default_human_only
        CHECK (context_default IS NULL OR type = 'human');
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE identity.principals
      DROP CONSTRAINT IF EXISTS context_default_human_only;
    ALTER TABLE identity.principals
      DROP COLUMN IF EXISTS context_default;
  `);
};
