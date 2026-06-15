// 🟡 INFRASTRUCTURE LAYER — next-UX P1 (spaces): one personal space per owner.
//
// Backstops the idempotent POST /v1/workspaces/personal ensure endpoint: a rapid re-login race that
// fires two ensures must NOT create two personal spaces. The partial unique index makes a second
// personal workspace for the same owner_id structurally impossible (the second INSERT fails the
// unique constraint → the ensure endpoint treats it as "already exists" and returns the first).
//
// Depends on 199 (the `kind` column). Personal-only — team/org spaces are unaffected (a user may own
// many team workspaces). Additive + idempotent + reversible.

exports.up = async function (pool) {
  return pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_personal_per_owner
      ON workspace.workspaces(owner_id)
      WHERE kind = 'personal';
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_workspaces_personal_per_owner;
  `);
};
