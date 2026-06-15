// 🟡 INFRASTRUCTURE LAYER — harmonize 2 outlier policies to the canonical NULLIF pattern.
//
// Deep correctness audit (2026-05-28, R2) found 2 RLS policies use the form
// `col = (current_setting('app.current_workspace', true))::uuid` (no NULLIF guard).
// When the GUC is unset, `current_setting(...)` returns '' which `::uuid` cannot parse —
// throws `invalid input syntax for type uuid: ""`. Other policies use the canonical
// `col = nullif(current_setting(...), '')::uuid` which yields NULL → row excluded.
//
// Affected:
//   - workspace.automation_execution (automation_execution_workspace_isolation)
//   - workspace.connector_audit_log (connector_audit_log_workspace_isolation)
//
// In practice the app always sets the GUC before reads (via setWorkspaceContext / RLS
// middleware), so the error path is rarely hit. But it's an inconsistency that costs
// nothing to fix and prevents an "error vs deny" surprise on an unset-GUC code path.

const WS_PRED = `workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid`;

exports.up = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS automation_execution_workspace_isolation ON workspace.automation_execution;
    CREATE POLICY automation_execution_workspace_isolation ON workspace.automation_execution FOR ALL
      USING (${WS_PRED}) WITH CHECK (${WS_PRED});

    DROP POLICY IF EXISTS connector_audit_log_workspace_isolation ON workspace.connector_audit_log;
    CREATE POLICY connector_audit_log_workspace_isolation ON workspace.connector_audit_log FOR ALL
      USING (${WS_PRED}) WITH CHECK (${WS_PRED});
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS automation_execution_workspace_isolation ON workspace.automation_execution;
    CREATE POLICY automation_execution_workspace_isolation ON workspace.automation_execution FOR ALL
      USING      (workspace_id = (current_setting('app.current_workspace', true))::uuid)
      WITH CHECK (workspace_id = (current_setting('app.current_workspace', true))::uuid);

    DROP POLICY IF EXISTS connector_audit_log_workspace_isolation ON workspace.connector_audit_log;
    CREATE POLICY connector_audit_log_workspace_isolation ON workspace.connector_audit_log FOR ALL
      USING      (workspace_id = (current_setting('app.current_workspace', true))::uuid)
      WITH CHECK (workspace_id = (current_setting('app.current_workspace', true))::uuid);
  `);
};
