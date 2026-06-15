// 🟡 INFRASTRUCTURE LAYER — the goal/PROJECT discriminator (D-GOAL-1). One recursive table does both
// jobs: a PROJECT is a goal node with kind='project' (a container that rolls up its children); a plain
// GOAL is kind='goal'. parent_goal_id (mig 207) already gives the tree — `kind` lets a container be
// recognised as one BEFORE it has children (an empty project), and lets the UI list projects vs goals.
//
// Additive + idempotent + reversible. Backfill is the DEFAULT: every existing row becomes kind='goal'.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.goal ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'goal'
      CHECK (kind IN ('goal', 'project'));
    -- the goals-home query filters projects vs goals; workspace_id-leading for the RLS predicate.
    CREATE INDEX IF NOT EXISTS idx_goal_ws_kind ON workspace.goal(workspace_id, kind);
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_goal_ws_kind;
    ALTER TABLE workspace.goal DROP COLUMN IF EXISTS kind;
  `);
};
