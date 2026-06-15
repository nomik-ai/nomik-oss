// 🟡 INFRASTRUCTURE — durable long_running waits (close gap F, duration path).
//
// A `wait` step longer than ~1 min used to block the dispatch consumer in-process
// (lost on restart; risks JetStream redelivery past ack_wait). This adds the
// substrate for SUSPENDING a long duration-wait: the run is parked with
// status='waiting' + a `wake_at`, the dispatch message is acked, and the workflow
// scheduler re-dispatches the run when wake_at passes — so a 48h wait survives a
// workspaces-api restart and resumes exactly where it parked.
//
//   wake_at  — when the parked run becomes due (NULL unless status='waiting').
//   status   — add 'waiting' to the CHECK (the 9th, non-terminal, resumable state).
//   index    — idx_workflow_run_due_wait drives the sweeper's "due now" scan.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workflow_run ADD COLUMN IF NOT EXISTS wake_at TIMESTAMPTZ;

    ALTER TABLE workspace.workflow_run DROP CONSTRAINT IF EXISTS workflow_run_status_check;
    ALTER TABLE workspace.workflow_run ADD CONSTRAINT workflow_run_status_check
      CHECK (status IN (
        'pending','running','success','failed','gated',
        'timed_out','budget_exceeded','cancelled','waiting'
      ));

    CREATE INDEX IF NOT EXISTS idx_workflow_run_due_wait
      ON workspace.workflow_run (wake_at) WHERE status = 'waiting';
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS idx_workflow_run_due_wait;
    ALTER TABLE workspace.workflow_run DROP CONSTRAINT IF EXISTS workflow_run_status_check;
    ALTER TABLE workspace.workflow_run ADD CONSTRAINT workflow_run_status_check
      CHECK (status IN (
        'pending','running','success','failed','gated',
        'timed_out','budget_exceeded','cancelled'
      ));
    ALTER TABLE workspace.workflow_run DROP COLUMN IF EXISTS wake_at;
  `);
};
