// Base sandboxes table. Idempotent (CREATE TABLE / INDEX IF NOT EXISTS) so it is a
// safe no-op against the live DB and reproduces the live schema on a fresh migrate.
// Raw SQL via the pg pool (db.query) — no knex.

exports.up = async function (db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS sandboxes (
      id UUID PRIMARY KEY,
      agent_id UUID NOT NULL,
      container_id VARCHAR(255),
      status VARCHAR(255) NOT NULL,
      configuration JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_activity TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS sandboxes_agent_id_index ON sandboxes (agent_id);
    CREATE INDEX IF NOT EXISTS sandboxes_status_index ON sandboxes (status);
    CREATE INDEX IF NOT EXISTS sandboxes_container_id_index ON sandboxes (container_id);
  `);
};

exports.down = async function (db) {
  await db.query('DROP TABLE IF EXISTS sandboxes');
};
