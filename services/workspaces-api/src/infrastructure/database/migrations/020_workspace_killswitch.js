// 🟡 INFRASTRUCTURE LAYER - WS-ISO G23: workspace kill-switch (runaway-agent halt).
//
// A per-workspace pause flag — owner-only — that stops every agent-initiating route
// in its tracks (423 Locked). Used to halt a misbehaving fleet without tearing the
// workspace down. Adds three columns to workspace.workspaces:
//   killswitch_at               TIMESTAMPTZ — non-null = paused; the timestamp doubles as audit "when".
//   killswitch_by_principal_id  UUID FK identity.principals — who flipped it (audit + reverse on owner change).
//   killswitch_reason           TEXT — optional free-form reason for incident review.
// Idempotent + additive; reads stay under the workspace's FORCEd RLS context (the
// active workspace is the one whose flag is read).

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspaces
      ADD COLUMN IF NOT EXISTS killswitch_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS killswitch_by_principal_id UUID REFERENCES identity.principals(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS killswitch_reason TEXT;
    CREATE INDEX IF NOT EXISTS idx_workspaces_killswitch ON workspace.workspaces(killswitch_at) WHERE killswitch_at IS NOT NULL;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspaces
      DROP COLUMN IF EXISTS killswitch_at,
      DROP COLUMN IF EXISTS killswitch_by_principal_id,
      DROP COLUMN IF EXISTS killswitch_reason;
  `);
};
