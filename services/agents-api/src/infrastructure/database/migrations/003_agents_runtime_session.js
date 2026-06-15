// 🟡 INFRASTRUCTURE LAYER - WS1 Phase 3: link a control-plane agent to its live runtime session.
// Additive + idempotent. runtime_session_id is the runtime-api session UUID; runtime_container_id is
// the Docker container id (hex, not a UUID). Both are logical cross-DB refs (sandbox_service owns the
// session row) → app-set, never an FK.

exports.up = async function(pool) {
  return pool.query(`
    ALTER TABLE agents
      ADD COLUMN IF NOT EXISTS runtime_session_id UUID,
      ADD COLUMN IF NOT EXISTS runtime_container_id TEXT;
  `);
};

exports.down = async function(pool) {
  return pool.query(`
    ALTER TABLE agents
      DROP COLUMN IF EXISTS runtime_session_id,
      DROP COLUMN IF EXISTS runtime_container_id;
  `);
};
