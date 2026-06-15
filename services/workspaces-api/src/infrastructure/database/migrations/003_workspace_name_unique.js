// Adds a per-owner unique workspace name. This makes the repository's
// WORKSPACE_NAME_EXISTS path reachable: a duplicate insert now raises Postgres
// 23505, which Database.mapDatabaseError (@nomik/platform) maps to DUPLICATE_KEY_ERROR,
// which PostgresWorkspaceRepository.create() turns into WORKSPACE_NAME_EXISTS.
// Idempotent (guarded by pg_constraint) and additive (no existing duplicates).

exports.up = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'uniq_workspace_owner_name'
      ) THEN
        ALTER TABLE workspace.workspaces
          ADD CONSTRAINT uniq_workspace_owner_name UNIQUE (owner_id, name);
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query('ALTER TABLE workspace.workspaces DROP CONSTRAINT IF EXISTS uniq_workspace_owner_name');
};
