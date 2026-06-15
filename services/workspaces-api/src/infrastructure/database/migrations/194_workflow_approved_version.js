// 🟡 INFRASTRUCTURE — workflow approval gate (governance workstream).
//
// Closes the documented governance gap (docs/specs/primitives/02-workflow.md §0,
// WorkflowsController.proposeWorkflow): repo.update bumped current_version
// IMMEDIATELY and every trigger (schedule/webhook/internal) + manual run pinned
// to current_version — so an agent's revision went LIVE the instant it was
// proposed, with no human approval. The card.workflow_diff "Approve" only gated
// a one-off manual run; triggered runs never saw it.
//
// The fix is a pending-version + promote-on-approve mechanism with a SINGLE new
// pointer:
//
//   current_version   → latest AUTHORED version (max workflow_version.version).
//                       Still bumped on every create/update.
//   approved_version  → the LIVE version. Every trigger + manual run pins THIS,
//                       not current_version. NULL = nothing approved yet (inert:
//                       never fires, cannot be manually run). The workflow row's
//                       denormalized trigger_kind/trigger_config reflect the
//                       APPROVED version; a gated edit leaves them untouched, so
//                       the prior live spec keeps running until a human promotes.
//
// A propose-only agent's edit lands as a new (current_version) version row but
// leaves approved_version where it is → inert until promoted. An author holding
// workflows.write (oracle/admin) auto-promotes (approved_version = current).
//
// Backfill: every EXISTING workflow is live as-authored today, so its
// current_version IS its approved version — set it so nothing goes dark on deploy.
//
// The scheduler's partial index gains `approved_version IS NOT NULL` so it only
// scans armed, approved schedule workflows (matches the new due-query predicate).

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workflow
      ADD COLUMN IF NOT EXISTS approved_version INTEGER;

    -- Backfill: existing workflows are already live → current_version is approved.
    UPDATE workspace.workflow
       SET approved_version = current_version
     WHERE approved_version IS NULL;

    -- Re-key the scheduler's due index to the new predicate (only approved,
    -- non-archived schedule workflows can fire).
    DROP INDEX IF EXISTS workspace.idx_workflow_schedule_due;
    CREATE INDEX IF NOT EXISTS idx_workflow_schedule_due
      ON workspace.workflow (next_run_at)
      WHERE trigger_kind = 'schedule' AND archived_at IS NULL AND approved_version IS NOT NULL;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_workflow_schedule_due;
    CREATE INDEX IF NOT EXISTS idx_workflow_schedule_due
      ON workspace.workflow (next_run_at)
      WHERE trigger_kind = 'schedule' AND archived_at IS NULL;
    ALTER TABLE workspace.workflow DROP COLUMN IF EXISTS approved_version;
  `);
};
