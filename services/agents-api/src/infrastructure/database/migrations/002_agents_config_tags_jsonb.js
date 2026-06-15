// Converts agents.config / agents.tags from TEXT to JSONB. The repo already
// stores valid JSON in them (JSON.stringify on write), so the cast is safe; all
// existing rows were verified to cast cleanly. Idempotent: guarded on data_type,
// so re-running (or running against an already-JSONB DB) is a no-op.

exports.up = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF (SELECT data_type FROM information_schema.columns
          WHERE table_name = 'agents' AND column_name = 'config') = 'text' THEN
        ALTER TABLE agents ALTER COLUMN config DROP DEFAULT;
        ALTER TABLE agents ALTER COLUMN config TYPE jsonb USING config::jsonb;
        ALTER TABLE agents ALTER COLUMN config SET DEFAULT '{}'::jsonb;
      END IF;
      IF (SELECT data_type FROM information_schema.columns
          WHERE table_name = 'agents' AND column_name = 'tags') = 'text' THEN
        ALTER TABLE agents ALTER COLUMN tags DROP DEFAULT;
        ALTER TABLE agents ALTER COLUMN tags TYPE jsonb USING tags::jsonb;
        ALTER TABLE agents ALTER COLUMN tags SET DEFAULT '[]'::jsonb;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE agents ALTER COLUMN config TYPE text USING config::text;
    ALTER TABLE agents ALTER COLUMN config SET DEFAULT '{}';
    ALTER TABLE agents ALTER COLUMN tags TYPE text USING tags::text;
    ALTER TABLE agents ALTER COLUMN tags SET DEFAULT '[]';
  `);
};
