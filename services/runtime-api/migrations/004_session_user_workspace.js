// Phase 2 (interconnectivity): attach control-plane ownership to runtime resources.
// Adds nullable user_id + workspace_id to sandbox_sessions + sandboxes so every session/
// sandbox is attributable to (user, workspace) — the data-model groundwork the per-user/
// workspace isolation masterpiece builds on. Nullable during the auth-migration window
// (populated once callers send a JWT). ADD COLUMN IF NOT EXISTS = idempotent + additive.
// Raw SQL via the pg pool (db.query) — no knex, matching the unified migration runner.

exports.up = async function (db) {
  await db.query(`
    ALTER TABLE sandbox_sessions ADD COLUMN IF NOT EXISTS user_id UUID;
    ALTER TABLE sandbox_sessions ADD COLUMN IF NOT EXISTS workspace_id UUID;
    ALTER TABLE sandboxes ADD COLUMN IF NOT EXISTS user_id UUID;
    ALTER TABLE sandboxes ADD COLUMN IF NOT EXISTS workspace_id UUID;
    CREATE INDEX IF NOT EXISTS idx_sandbox_sessions_user_id ON sandbox_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sandbox_sessions_workspace_id ON sandbox_sessions(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_sandboxes_user_id ON sandboxes(user_id);
    CREATE INDEX IF NOT EXISTS idx_sandboxes_workspace_id ON sandboxes(workspace_id);
  `);
};

exports.down = async function (db) {
  await db.query(`
    ALTER TABLE sandbox_sessions DROP COLUMN IF EXISTS user_id;
    ALTER TABLE sandbox_sessions DROP COLUMN IF EXISTS workspace_id;
    ALTER TABLE sandboxes DROP COLUMN IF EXISTS user_id;
    ALTER TABLE sandboxes DROP COLUMN IF EXISTS workspace_id;
  `);
};
