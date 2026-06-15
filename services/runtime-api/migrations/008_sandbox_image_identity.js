// 🟡 INFRASTRUCTURE LAYER — sandbox image identity column.
//
// Per AGENT-RUNTIME-IMAGE-VERSIONING.md §6.3: each sandbox carries the immutable
// runtime-image identity it was started on so the workspace-web agent profile
// can surface it live (and the drift surface can compare to the latest built
// image). JSONB so the five fields {semver, gitSha, builtAt, digest, ref} ride
// as one cohesive value; nullable because pre-migration sandboxes have no
// identity (they boot without it — the worker still self-reports when they
// next recreate, and runtime-api back-fills on the next inspect).
//
// Idempotent (IF NOT EXISTS).

exports.up = async function (db) {
  await db.query(`
    ALTER TABLE sandboxes
      ADD COLUMN IF NOT EXISTS image_identity JSONB;
  `);
};

exports.down = async function (db) {
  await db.query(`ALTER TABLE sandboxes DROP COLUMN IF EXISTS image_identity`);
};
