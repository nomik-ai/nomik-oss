// @migration-incompatible: BOARD-ON-RECORDS §1.A — DROPs workspace.board_task after the PG read-model became task records (object_type='task', mig 259); KV stays system-of-record, every reader was swapped in the same commit, and it is guarded against untwined rows. Intentional cutover — maintenance-window deploy (old code reading workspace.board_task cannot run against the new schema).
// Board-on-records Stage A CUTOVER (BOARD-ON-RECORDS-HANDOFF §1.A) — DROP workspace.board_task.
//
// The PG read-model for KV board tasks is TASK RECORDS now (object_type='task', managed; mig 259
// unique key; BoardTaskProjector + every reader swapped in the same commit). KV stays system-of-
// record; nothing else referenced this table (FE board reads runtime-api KV; the goal aggregates,
// board read API and activation funnel read task records).
//
// GUARD: refuses while a board_task row lacks a task-record twin — run
// scripts/migrate-board-tasks-to-records.ts first (or let the projector's durable AGENT_BOARD
// replay converge it). Fresh databases have zero rows and pass vacuously.

exports.up = async function (pool) {
  await pool.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM workspace.board_task bt
        WHERE NOT EXISTS (
          SELECT 1 FROM workspace.record r
          WHERE r.object_type = 'task' AND r.fields->>'task_id' = bt.task_id
        )
      ) THEN
        RAISE EXCEPTION 'board-on-records cutover: unmigrated workspace.board_task rows exist — run services/workspaces-api/scripts/migrate-board-tasks-to-records.ts first';
      END IF;
    END $$;
  `);
  await pool.query(`DROP TABLE workspace.board_task;`);
};

exports.down = async function () {
  // Irreversible-by-design (pre-prod clean cut): the read-model rows ARE task records; recreating the
  // legacy mirror table would resurrect a dual read-model. KV remains the system of record either way.
  throw new Error('260_board_task_on_records_cutover is irreversible — the board read-model lives on workspace.record');
};
