// 🟡 INFRASTRUCTURE LAYER - WS-ISO: unified principal model (D8).
//
// One `identity.principals` row per actor — human OR agent — so authorization
// (`can(principal, primitive, ctx)`) and audit have a single subject type. Humans
// link to auth.users (real FK, same DB); agents link to the agents table by id
// (agent_id FK is added once agents are consolidated into this DB — WS-ISO PR2).
// accounts-api owns the identity schema bootstrap (it migrates first). Additive +
// idempotent; backfills one human principal per existing user.

exports.up = async function (pool) {
  return pool.query(`
    CREATE SCHEMA IF NOT EXISTS identity;

    CREATE TABLE IF NOT EXISTS identity.principals (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      type VARCHAR(10) NOT NULL,
      user_id UUID UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
      agent_id UUID,
      display_name VARCHAR(255),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

      CONSTRAINT valid_principal_type CHECK (type IN ('human', 'agent')),
      CONSTRAINT principal_ref CHECK (
        (type = 'human' AND user_id IS NOT NULL AND agent_id IS NULL) OR
        (type = 'agent'  AND agent_id IS NOT NULL AND user_id IS NULL)
      )
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uniq_principal_agent
      ON identity.principals(agent_id) WHERE agent_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_principals_type ON identity.principals(type);

    INSERT INTO identity.principals (type, user_id, display_name)
    SELECT 'human', u.id, u.display_name
    FROM auth.users u
    WHERE NOT EXISTS (
      SELECT 1 FROM identity.principals p WHERE p.user_id = u.id
    );
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS identity.principals; DROP SCHEMA IF EXISTS identity CASCADE;`);
};
