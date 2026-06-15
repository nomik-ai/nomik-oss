// 🟡 INFRASTRUCTURE — schedule-trigger firing state.
//
// GAP-1: schedule-trigger workflows ({trigger_kind:'schedule', cron}) were
// persisted but nothing ever fired them — no cron tick existed. WorkflowScheduler
// (modules/workflows/WorkflowScheduler.ts) closes that. It needs one piece of
// per-workflow state: when the next run is due.
//
// next_run_at semantics:
//   NULL          → uninitialized; the scheduler sets it forward on first sight
//                   WITHOUT firing (never replay missed past occurrences).
//   <= now()      → due; the scheduler fires a run, then advances it to the next
//                   cron occurrence. The advance is an atomic conditional UPDATE
//                   (next_run_at IS NOT DISTINCT FROM observed) → exactly one
//                   instance/tick wins, so a run fires once.
//
// Partial index keyed to the scheduler's exact predicate (schedule + active).

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workflow
      ADD COLUMN IF NOT EXISTS next_run_at TIMESTAMPTZ;

    CREATE INDEX IF NOT EXISTS idx_workflow_schedule_due
      ON workspace.workflow (next_run_at)
      WHERE trigger_kind = 'schedule' AND archived_at IS NULL;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_workflow_schedule_due;
    ALTER TABLE workspace.workflow DROP COLUMN IF EXISTS next_run_at;
  `);
};
