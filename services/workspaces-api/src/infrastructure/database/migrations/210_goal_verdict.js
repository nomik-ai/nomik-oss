// 🟡 INFRASTRUCTURE LAYER — next-UX P3 (M3): the goal OUTCOME LOOP — a 2-D verdict on close.
//
// Frame #f9 anno 3: closing a goal records a 2-D verdict — COMPLETION (did we do it?) × ACHIEVEMENT
// (did the metric move? — read from connectors). "Shipped but no movement" is a first-class, blameless
// quadrant that feeds learnings. Three additive columns on workspace.goal:
//
//   verdict                 JSONB  — { completion, achievement, shipped:{done,total}, metric, note }.
//                                     NULL until the goal is closed. Writable ONLY via the close path
//                                     (workspaces-api GoalController.closeGoal) — never the open PATCH —
//                                     because `achievement` is PLATFORM-READ, never agent/client-asserted
//                                     (§178, same server-control posture as goal_id / approved_version).
//   closed_at               TIMESTAMPTZ — when it was closed.
//   closed_by_principal_id  UUID        — who closed it (stamped from req.principal, never client-set).
//
// Additive + idempotent + reversible. No backfill (open goals have verdict = NULL). Inherits the
// table's FORCE RLS (no new policy). No index — verdict is rendered, never filtered on.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.goal ADD COLUMN IF NOT EXISTS verdict                JSONB;
    ALTER TABLE workspace.goal ADD COLUMN IF NOT EXISTS closed_at              TIMESTAMPTZ;
    ALTER TABLE workspace.goal ADD COLUMN IF NOT EXISTS closed_by_principal_id UUID;

    -- The verdict, when present, is a JSON object (the close record). Mirrors goal_charter_is_object.
    ALTER TABLE workspace.goal DROP CONSTRAINT IF EXISTS goal_verdict_is_object;
    ALTER TABLE workspace.goal ADD  CONSTRAINT goal_verdict_is_object
      CHECK ( verdict IS NULL OR jsonb_typeof(verdict) = 'object' );
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.goal DROP CONSTRAINT IF EXISTS goal_verdict_is_object;
    ALTER TABLE workspace.goal DROP COLUMN IF EXISTS closed_by_principal_id;
    ALTER TABLE workspace.goal DROP COLUMN IF EXISTS closed_at;
    ALTER TABLE workspace.goal DROP COLUMN IF EXISTS verdict;
  `);
};
