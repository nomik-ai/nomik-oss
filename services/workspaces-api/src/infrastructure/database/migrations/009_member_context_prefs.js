// 🟡 INFRASTRUCTURE LAYER - WS-ISO / D45: per-workspace member context prefs.
//
// The cognitive-prefs facet of a human's working context (PRODUCT-MEMBER-CONTEXT.md
// §2 "Preferences" + §8 D45). Per-workspace + hard-isolated (D13) — under the
// existing workspace_members_isolation RLS policy this column is reachable only when
// app.current_workspace matches the row. The principal's
// identity.principals.context_default is seeded into this column AT WRITE TIME at
// membership-add (see PostgresMembershipRepository.addHumanMember + workspace-create
// owner-insert), so no DB trigger and no cross-workspace read at lookup time.
//
// JSONB shape is enforced at the application layer (mirrors workspace.workspaces.settings):
//   { detail_level, altitude, modality, quiet_hours[], focus_windows[],
//     autonomy_dial, nudges_opt_in }
// Detail in PRODUCT-MEMBER-CONTEXT.md §2/§3/§4 (D14 autonomy dial · D44 nudge opt-in).
//
// NOT NULL DEFAULT '{}'::jsonb — resolved at write time, no NULL-vs-{} fallback
// branching at read. An empty object means "use system defaults for every key".
//
// Additive + idempotent (re-runs land the same shape).

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspace_members
      ADD COLUMN IF NOT EXISTS context_prefs JSONB NOT NULL DEFAULT '{}'::jsonb;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspace_members
      DROP COLUMN IF EXISTS context_prefs;
  `);
};
