// 🟡 INFRASTRUCTURE LAYER - WS-ISO / D45 follow-up: tighten context_prefs.
//
// Migration 009 originally landed `context_prefs JSONB` nullable. Resolved-at-write
// (D45 + D46 seed at membership-add) means a NULL state has no meaning, so the column
// is tightened to NOT NULL DEFAULT '{}'::jsonb. 009 was edited in lockstep to land
// the final shape on fresh DBs; this migration brings any DB that already ran the
// old 009 into the same shape. Idempotent — re-running on a fresh DB is a no-op.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspace_members
      ALTER COLUMN context_prefs SET DEFAULT '{}'::jsonb;
    UPDATE workspace.workspace_members
      SET context_prefs = '{}'::jsonb WHERE context_prefs IS NULL;
    ALTER TABLE workspace.workspace_members
      ALTER COLUMN context_prefs SET NOT NULL;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspace_members
      ALTER COLUMN context_prefs DROP NOT NULL;
    ALTER TABLE workspace.workspace_members
      ALTER COLUMN context_prefs DROP DEFAULT;
  `);
};
