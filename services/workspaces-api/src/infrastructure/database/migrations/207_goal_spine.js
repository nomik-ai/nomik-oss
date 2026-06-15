// 🟡 INFRASTRUCTURE LAYER — next-UX P2 (M2): the GOAL SPINE (IMPLEMENTATION-PLAN.md §87).
//
// A goal is the unit of intent the whole work surface threads through: workflow runs, approvals,
// cost, and learned knowledge all carry an optional `goal_id` so "what is this FOR / what did it
// cost / what did we learn" answers per-goal. Two halves:
//
//   1. `workspace.goal` — the spine. Recursive (parent_goal_id ⇒ sub-goals), workspace-isolated
//      under FORCE RLS (same InitPlan-cached, fail-closed, uuid-cast idiom as the records plane,
//      mig 196). `charter` JSONB holds the ALIGN-gate objective + success criteria.
//
//   2. `goal_id` — a SOFT foreign key on the four work tables (workflow_run, action_approval,
//      cost_event, knowledge_item). `ON DELETE SET NULL`: removing a goal must NEVER cascade away
//      the work/cost/knowledge it organized — those rows simply unlink (the history stays; only the
//      grouping is dropped). `goal_id` is CONTEXT-STAMPED, never agent-set (§178) — enforced in the
//      write paths in later increments; this migration only lays the columns.
//
// Additive + idempotent + reversible. No data backfill (goal_id starts NULL everywhere).

exports.up = async function (pool) {
  return pool.query(`
    -- ── workspace.goal — the recursive spine ──────────────────────────────────
    CREATE TABLE IF NOT EXISTS workspace.goal (
      id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id   UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      -- Sub-goals: a goal may refine a parent. CASCADE so deleting a parent removes its sub-tree
      -- (the sub-goals); the SOFT goal_id links on the work tables still degrade to NULL, never cascade.
      parent_goal_id UUID REFERENCES workspace.goal(id) ON DELETE CASCADE,
      title          TEXT NOT NULL,
      detail         TEXT,
      status         TEXT NOT NULL DEFAULT 'proposed'
                       CHECK (status IN ('proposed','active','blocked','done','abandoned')),
      -- The ALIGN-gate charter (objective, success criteria, constraints). JSONB so the gate UI can
      -- evolve its shape without a migration; the DB floor only requires it to be an object.
      charter        JSONB NOT NULL DEFAULT '{}',
      created_by_principal_id UUID,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT goal_charter_is_object CHECK ( jsonb_typeof(charter) = 'object' )
    );

    -- workspace_id-leading indexes — the RLS predicate rides the leading column.
    CREATE INDEX IF NOT EXISTS idx_goal_ws_status ON workspace.goal(workspace_id, status);
    CREATE INDEX IF NOT EXISTS idx_goal_ws_parent ON workspace.goal(workspace_id, parent_goal_id);

    -- RLS — FORCEd, InitPlan-cached, fail-closed, uuid-cast (records-plane idiom, mig 196 §6.1).
    ALTER TABLE workspace.goal ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.goal FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS goal_ws_isolation ON workspace.goal;
    CREATE POLICY goal_ws_isolation ON workspace.goal FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    -- ── goal_id spine — soft-FK on the four work tables (ON DELETE SET NULL) ──
    ALTER TABLE workspace.workflow_run    ADD COLUMN IF NOT EXISTS goal_id UUID REFERENCES workspace.goal(id) ON DELETE SET NULL;
    ALTER TABLE workspace.action_approval ADD COLUMN IF NOT EXISTS goal_id UUID REFERENCES workspace.goal(id) ON DELETE SET NULL;
    ALTER TABLE workspace.cost_event      ADD COLUMN IF NOT EXISTS goal_id UUID REFERENCES workspace.goal(id) ON DELETE SET NULL;
    ALTER TABLE workspace.knowledge_item  ADD COLUMN IF NOT EXISTS goal_id UUID REFERENCES workspace.goal(id) ON DELETE SET NULL;

    -- Partial indexes — the goal HUB / cost-by-goal queries filter goal_id IS NOT NULL.
    CREATE INDEX IF NOT EXISTS idx_workflow_run_goal    ON workspace.workflow_run(goal_id)    WHERE goal_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_action_approval_goal ON workspace.action_approval(goal_id) WHERE goal_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_cost_event_goal      ON workspace.cost_event(goal_id)      WHERE goal_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_knowledge_item_goal  ON workspace.knowledge_item(goal_id)  WHERE goal_id IS NOT NULL;

    -- rls_tester needs DML on the new FORCE-RLS tenant table so the db-isolation gate can probe it
    -- as a least-privilege tenant role (test:grants-hygiene). Role-guarded + idempotent — rls_tester
    -- exists only in CI/test DBs, so this is a no-op in prod. Same shape as mig 198.
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.goal TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.knowledge_item  DROP COLUMN IF EXISTS goal_id;
    ALTER TABLE workspace.cost_event      DROP COLUMN IF EXISTS goal_id;
    ALTER TABLE workspace.action_approval DROP COLUMN IF EXISTS goal_id;
    ALTER TABLE workspace.workflow_run    DROP COLUMN IF EXISTS goal_id;
    DROP TABLE IF EXISTS workspace.goal;
  `);
};
