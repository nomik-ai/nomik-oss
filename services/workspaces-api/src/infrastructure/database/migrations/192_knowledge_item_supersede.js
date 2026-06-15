// 🟢 WS6 / SOTA §4.3 S2 — write-time dedup/consolidation (SUPERSEDE band).
//
// F12 already SKIPs a near-identical write (NOOP). S2 adds the SUPERSEDE band: a new write that is a
// near-dup but an UPDATED version of an existing active row replaces it — the new row goes live and
// the old is soft-deleted as an audit trail (Mem0 ADD/UPDATE/SUPERSEDE/NOOP ladder). This stops the
// append-only store-rot that lets near-duplicates pile up and game the hit-count ranking.
//
//   status += 'superseded'  — a third terminal state alongside 'retired'. Every read path already
//                             filters status='active', so a superseded row is invisible to
//                             search/list/recall with ZERO read-side change (same mechanism as retired).
//   superseded_at / _by     — when, and by which new row, this one was replaced (audit lineage).
//
// Additive + idempotent; the widened CHECK accepts all existing rows ('active'/'retired').

exports.up = async function up(pool) {
  await pool.query(`
    ALTER TABLE workspace.knowledge_item
      ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS superseded_by UUID;

    ALTER TABLE workspace.knowledge_item DROP CONSTRAINT IF EXISTS valid_knowledge_status;
    ALTER TABLE workspace.knowledge_item
      ADD CONSTRAINT valid_knowledge_status CHECK (status IN ('active', 'retired', 'superseded'));
  `);
};

exports.down = async function down(pool) {
  await pool.query(`
    -- Revert any superseded rows to retired before narrowing the constraint (so the CHECK holds).
    UPDATE workspace.knowledge_item SET status = 'retired' WHERE status = 'superseded';
    ALTER TABLE workspace.knowledge_item DROP CONSTRAINT IF EXISTS valid_knowledge_status;
    ALTER TABLE workspace.knowledge_item
      ADD CONSTRAINT valid_knowledge_status CHECK (status IN ('active', 'retired'));
    ALTER TABLE workspace.knowledge_item
      DROP COLUMN IF EXISTS superseded_by,
      DROP COLUMN IF EXISTS superseded_at;
  `);
};
