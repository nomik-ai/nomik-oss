// Base sandbox_sessions table. Idempotent (CREATE TABLE / INDEX IF NOT EXISTS) so it is
// a safe no-op against the live DB and reproduces the live schema on a fresh migrate.
// `configuration` is created NOT NULL here and relaxed to nullable in 003 (the session
// repo never writes it). Raw SQL via the pg pool (db.query) — no knex.

exports.up = async function (db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS sandbox_sessions (
      id UUID PRIMARY KEY,
      sandbox_id UUID NOT NULL,
      agent_id UUID NOT NULL,
      status VARCHAR(255) NOT NULL,
      configuration JSONB NOT NULL,
      container_id VARCHAR(255),
      pty_id VARCHAR(255),
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_activity TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      connection_count INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS sandbox_sessions_sandbox_id_index ON sandbox_sessions (sandbox_id);
    CREATE INDEX IF NOT EXISTS sandbox_sessions_agent_id_index ON sandbox_sessions (agent_id);
    CREATE INDEX IF NOT EXISTS sandbox_sessions_status_index ON sandbox_sessions (status);
    CREATE INDEX IF NOT EXISTS sandbox_sessions_container_id_index ON sandbox_sessions (container_id);
    CREATE INDEX IF NOT EXISTS sandbox_sessions_agent_id_status_index ON sandbox_sessions (agent_id, status);
  `);
};

exports.down = async function (db) {
  await db.query('DROP TABLE IF EXISTS sandbox_sessions');
};
