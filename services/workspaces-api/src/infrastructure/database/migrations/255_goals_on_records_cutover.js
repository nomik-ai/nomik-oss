// @migration-incompatible: RECORDS-NOTION-GRADE §6.7 — DROPs workspace.goal after goals moved to workspace.record (object_type='goal'); guarded against unmigrated rows, the five goal_id FKs are re-pointed in this same migration, and the repo swap lands in the same commit. Intentional storage cutover — maintenance-window deploy (old code reading workspace.goal cannot run against the new schema).
// Goals → records CUTOVER (RECORDS-NOTION-GRADE-SPEC §6.7 — the clean cut, no legacy).
//
// Goals are stored as records now (one workspace.record row per goal, object_type='goal' — see
// modules/goals/domain/goalRecordType.ts; the repository swap lands in the same commit). This
// migration finishes the storage move:
//
//   1. GUARD — refuses to run while unmigrated workspace.goal rows exist (the additive copy is
//      scripts/migrate-goals-to-records.ts; fresh databases have zero goals and pass vacuously).
//   2. RE-POINT the five goal_id FKs from workspace.goal → workspace.record, SAME delete semantics:
//      cost_event / knowledge_item / workflow_run / action_approval ON DELETE SET NULL (deleting a
//      goal unlinks the work it organized, never deletes it); goal_metric_reading ON DELETE CASCADE
//      (readings are goal-owned metric metadata). The goal_id VALUES are unchanged — the correlation
//      spine survives by construction (same uuids, new home table).
//   3. DROP workspace.goal. The old parent FK's subtree CASCADE is gone with it — the hierarchy is
//      the parent_goal_id JSONB key now (no FK; goals expose no delete surface, and a generic record
//      delete leaves children in place — locked by test/goal-spine-test.ts).
//
// goal_metric_reading itself stays AS-IS (append-only, keyed by the same goal uuid).

exports.up = async function (pool) {
  // 1 — fail loudly if the data copy hasn't run (any goal row without its record twin).
  await pool.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM workspace.goal g
        WHERE NOT EXISTS (SELECT 1 FROM workspace.record r WHERE r.id = g.id AND r.object_type = 'goal')
      ) THEN
        RAISE EXCEPTION 'goals→records cutover: unmigrated workspace.goal rows exist — run services/workspaces-api/scripts/migrate-goals-to-records.ts first';
      END IF;
    END $$;
  `);

  // 2 — re-point the goal_id FKs at workspace.record (same names, same delete semantics).
  await pool.query(`
    ALTER TABLE workspace.cost_event          DROP CONSTRAINT cost_event_goal_id_fkey;
    ALTER TABLE workspace.cost_event          ADD  CONSTRAINT cost_event_goal_id_fkey          FOREIGN KEY (goal_id) REFERENCES workspace.record(id) ON DELETE SET NULL;
    ALTER TABLE workspace.knowledge_item      DROP CONSTRAINT knowledge_item_goal_id_fkey;
    ALTER TABLE workspace.knowledge_item      ADD  CONSTRAINT knowledge_item_goal_id_fkey      FOREIGN KEY (goal_id) REFERENCES workspace.record(id) ON DELETE SET NULL;
    ALTER TABLE workspace.workflow_run        DROP CONSTRAINT workflow_run_goal_id_fkey;
    ALTER TABLE workspace.workflow_run        ADD  CONSTRAINT workflow_run_goal_id_fkey        FOREIGN KEY (goal_id) REFERENCES workspace.record(id) ON DELETE SET NULL;
    ALTER TABLE workspace.action_approval     DROP CONSTRAINT action_approval_goal_id_fkey;
    ALTER TABLE workspace.action_approval     ADD  CONSTRAINT action_approval_goal_id_fkey     FOREIGN KEY (goal_id) REFERENCES workspace.record(id) ON DELETE SET NULL;
    ALTER TABLE workspace.goal_metric_reading DROP CONSTRAINT goal_metric_reading_goal_id_fkey;
    ALTER TABLE workspace.goal_metric_reading ADD  CONSTRAINT goal_metric_reading_goal_id_fkey FOREIGN KEY (goal_id) REFERENCES workspace.record(id) ON DELETE CASCADE;
  `);

  // 3 — the clean cut.
  await pool.query(`DROP TABLE workspace.goal;`);
};

exports.down = async function () {
  // Irreversible-by-design (pre-prod clean cut): the goal table and its data model are gone; the
  // records rows ARE the goals. Recreating the legacy table would resurrect a dual store.
  throw new Error('255_goals_on_records_cutover is irreversible — goals live on workspace.record');
};
