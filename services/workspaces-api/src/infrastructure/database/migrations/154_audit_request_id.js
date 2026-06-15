// 🟡 INFRASTRUCTURE LAYER — Add request_id to workspace.workspace_audit_log.
//
// Foundation for D-BO-22 + §5.9.7 cross-service request trace. The column is
// NULLable (existing rows have no id; future writes start populating as the
// audit emitters grow plumbing — emitter change is a separate follow-up per
// dispatch P1.7 "DO NOT thread the request_id into the existing audit
// emitters in this commit").
//
// FORCE RLS stays untouched: this is an additive ALTER on an existing table
// the RLS policy already covers (`workspace_audit_log_isolation` on workspace_id).
//
// Spec: docs/specs/BACKOFFICE.md §5.9.7 + D-BO-22.
// Dispatch: docs/specs/BACKOFFICE-P1.6-P1.9-DISPATCH.md §2 P1.7.

exports.up = async function (pool) {
  await pool.query(`
    ALTER TABLE workspace.workspace_audit_log
      ADD COLUMN IF NOT EXISTS request_id TEXT;

    CREATE INDEX IF NOT EXISTS idx_workspace_audit_log_request_id
      ON workspace.workspace_audit_log (request_id);
  `);
};

exports.down = async function (pool) {
  await pool.query(`
    DROP INDEX IF EXISTS workspace.idx_workspace_audit_log_request_id;
    ALTER TABLE workspace.workspace_audit_log DROP COLUMN IF EXISTS request_id;
  `);
};
