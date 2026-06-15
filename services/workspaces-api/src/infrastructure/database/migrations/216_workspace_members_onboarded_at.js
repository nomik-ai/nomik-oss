// 🟡 INFRASTRUCTURE LAYER — next-UX gaps/12 A1 (ledger P1.4): the once-only arrival guard.
//
// `onboarded_at` stamps when a member's orientation LANDED (the member dismisses the
// starter-context card on first land, or a future Oracle stamp): the D46 starter card shows
// while NULL and never again after; re-logins never re-greet (the A0 emit sites are already
// naturally once — this is the durable backstop + the FE's visibility signal).
//
// Column on an already-RLS'd row (workspace_members FORCE RLS, mig 090) → no policy change.
// NULL default = every existing member reads as not-yet-oriented, which only means they see
// the starter card once — no behavior break. Reversible.

exports.up = async function up(pool) {
  await pool.query(`
    ALTER TABLE workspace.workspace_members ADD COLUMN IF NOT EXISTS onboarded_at TIMESTAMPTZ;
  `);
};

exports.down = async function down(pool) {
  await pool.query(`
    ALTER TABLE workspace.workspace_members DROP COLUMN IF EXISTS onboarded_at;
  `);
};
