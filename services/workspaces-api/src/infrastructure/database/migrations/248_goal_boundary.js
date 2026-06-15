// 🟡 INFRASTRUCTURE LAYER — the goal BOUNDARY: the declared guardrails (D-GOAL-8). The metric is the
// goal's DESTINATION; the boundary is how far the fleet may go to reach it — a spend ceiling, a
// deadline, and a per-risk-class autonomy override. Together they complete the thesis: "declare a
// DESTINATION and a BOUNDARY, and a self-organizing org drives toward it inside that boundary."
//
//   `goal.boundary` JSONB — { budgetUsdCents, softPct, deadline, autonomy:{<riskClass>:<gateLevel>} }.
//   Optional + reversible (D-GOAL-8: a breach is PAUSE-AND-ASK, not a guillotine — enforced at the gate,
//   never by deleting work). The DB floor only requires it to be an object; the shape is validated in the
//   domain (domain/boundary.ts). The LIVE budget state is computed from the per-goal cost sum the rollup
//   already produces — no new cost ledger, no new cap table.
//
// Additive + idempotent + reversible. No backfill (boundary NULL everywhere).

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.goal ADD COLUMN IF NOT EXISTS boundary JSONB;
    ALTER TABLE workspace.goal DROP CONSTRAINT IF EXISTS goal_boundary_is_object;
    ALTER TABLE workspace.goal ADD  CONSTRAINT goal_boundary_is_object
      CHECK ( boundary IS NULL OR jsonb_typeof(boundary) = 'object' );
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.goal DROP CONSTRAINT IF EXISTS goal_boundary_is_object;
    ALTER TABLE workspace.goal DROP COLUMN IF EXISTS boundary;
  `);
};
