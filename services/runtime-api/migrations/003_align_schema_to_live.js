// Adds the columns the repositories actually use (and that the live DB already has) to the
// base 001/002 tables, and relaxes the vestigial sandbox_sessions.configuration NOT NULL.
// ADD COLUMN IF NOT EXISTS + DROP NOT NULL are idempotent → a no-op on live, gap-fill on a
// fresh migrate. Additive only; `down` is intentionally a no-op (these columns hold live data).
// Raw SQL via the pg pool (db.query) — no knex.

exports.up = async function (db) {
  await db.query(`
    ALTER TABLE sandbox_sessions ADD COLUMN IF NOT EXISTS shell VARCHAR(255);
    ALTER TABLE sandbox_sessions ADD COLUMN IF NOT EXISTS working_directory VARCHAR(255);
    ALTER TABLE sandbox_sessions ADD COLUMN IF NOT EXISTS terminal_cols INTEGER;
    ALTER TABLE sandbox_sessions ADD COLUMN IF NOT EXISTS terminal_rows INTEGER;
    ALTER TABLE sandbox_sessions ADD COLUMN IF NOT EXISTS environment JSONB;
    ALTER TABLE sandbox_sessions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP;

    ALTER TABLE sandboxes ADD COLUMN IF NOT EXISTS workspace_path VARCHAR(255);
    ALTER TABLE sandboxes ADD COLUMN IF NOT EXISTS cpu_usage DOUBLE PRECISION;
    ALTER TABLE sandboxes ADD COLUMN IF NOT EXISTS memory_usage DOUBLE PRECISION;
    ALTER TABLE sandboxes ADD COLUMN IF NOT EXISTS network_rx BIGINT;
    ALTER TABLE sandboxes ADD COLUMN IF NOT EXISTS network_tx BIGINT;
    ALTER TABLE sandboxes ADD COLUMN IF NOT EXISTS disk_usage BIGINT;
    ALTER TABLE sandboxes ADD COLUMN IF NOT EXISTS metrics_timestamp TIMESTAMPTZ;

    ALTER TABLE sandbox_sessions ALTER COLUMN configuration DROP NOT NULL;
  `);
};

exports.down = async function () {
  // Intentionally a no-op: this migration only fills columns that hold live data.
};
