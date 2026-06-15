// 🟡 INFRASTRUCTURE LAYER — second back-fill of rls_tester GRANTs.
//
// test:grants-hygiene running on a fresh DB surfaced 4 more tenant tables
// whose original migrations never added the conditional rls_tester GRANT:
//
//   - workspace.workspaces      (001_create_workspace_tables.js — pre-pattern)
//   - workspace.workspace_members (005_create_workspace_members.js — pre-pattern)
//   - workspace.vault_secrets    (008_vault_secrets.js — pre-pattern)
//   - workspace.connector_audit_log (112_connector_audit_log_and_routing.js —
//                                    has SELECT+INSERT for rls_tester, missing
//                                    UPDATE+DELETE that the hygiene gate
//                                    requires for full negative-path testing)
//
// Same pattern as migration 111. Idempotent + rls_tester-existence-guarded.
// Fresh CI: applies. Existing envs: no-op if already granted.

exports.up = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workspaces TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workspace_members TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.vault_secrets TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.connector_audit_log TO rls_tester';
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'REVOKE ALL ON workspace.workspaces FROM rls_tester';
        EXECUTE 'REVOKE ALL ON workspace.workspace_members FROM rls_tester';
        EXECUTE 'REVOKE ALL ON workspace.vault_secrets FROM rls_tester';
        EXECUTE 'REVOKE ALL ON workspace.connector_audit_log FROM rls_tester';
      END IF;
    END $$;
  `);
};
