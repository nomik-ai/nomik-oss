// 🟡 INFRASTRUCTURE LAYER — refresh-token families + reuse-detection + absolute cap.
// docs/specs/SESSION-MANAGEMENT.md §6.1 (G-SM-2, G-SM-20). RFC 9700: rotation
// alone is insufficient — a refresh token belongs to a FAMILY; replay of an
// already-rotated token (outside a short grace window) means theft → revoke the
// whole family. `rotated_at` marks rotation-revoked rows (vs logout-revoked) so
// only true reuse trips the kill-switch. `absolute_expires_at` is carried across
// rotations so a continuously-refreshed session can't slide forever.

exports.up = async function (pool) {
  const query = `
    ALTER TABLE auth.sessions
      ADD COLUMN IF NOT EXISTS family_id UUID NOT NULL DEFAULT gen_random_uuid(),
      ADD COLUMN IF NOT EXISTS rotated_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS absolute_expires_at TIMESTAMPTZ;

    -- Backfill the absolute cap for any pre-existing rows so refresh logic has a
    -- value to compare against (their own expires_at is a safe default).
    UPDATE auth.sessions SET absolute_expires_at = expires_at WHERE absolute_expires_at IS NULL;

    CREATE INDEX IF NOT EXISTS idx_sessions_family_id ON auth.sessions(family_id);
  `;
  return pool.query(query);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS auth.idx_sessions_family_id;
    ALTER TABLE auth.sessions
      DROP COLUMN IF EXISTS family_id,
      DROP COLUMN IF EXISTS rotated_at,
      DROP COLUMN IF EXISTS absolute_expires_at;
  `);
};
