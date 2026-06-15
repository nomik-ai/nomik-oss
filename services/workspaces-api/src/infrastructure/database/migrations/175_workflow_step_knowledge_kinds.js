// 🟡 INFRASTRUCTURE — extend workflow_step_run.kind for the knowledge step kinds.
//
// Migration 120 pinned workflow_step_run.kind to the original 10 step kinds via
// an inline CHECK. The Workflow engine now has two more first-class kinds —
// knowledge_query + knowledge_write (in-process knowledge-base read/write,
// symmetric with connector_action) — so the audit/replay step_run rows for those
// kinds need to pass the CHECK. Widen it to the full 12.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workflow_step_run DROP CONSTRAINT IF EXISTS workflow_step_run_kind_check;
    ALTER TABLE workspace.workflow_step_run ADD CONSTRAINT workflow_step_run_kind_check
      CHECK (kind IN (
        'connector_action','agent_task','board_task','approval','wait','branch',
        'parallel','sub_workflow','transform','emit_event',
        'knowledge_query','knowledge_write'
      ));
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workflow_step_run DROP CONSTRAINT IF EXISTS workflow_step_run_kind_check;
    ALTER TABLE workspace.workflow_step_run ADD CONSTRAINT workflow_step_run_kind_check
      CHECK (kind IN (
        'connector_action','agent_task','board_task','approval','wait','branch',
        'parallel','sub_workflow','transform','emit_event'
      ));
  `);
};
