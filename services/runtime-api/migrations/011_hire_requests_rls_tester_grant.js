// 🟡 INFRASTRUCTURE LAYER — back-fill rls_tester GRANT on hire_requests.
//
// Migration 009 created sandbox.hire_requests with FORCE RLS + per-command
// workspace_id policies but didn't grant the rls_tester role table-level
// privileges. Per the test:grants-hygiene gate, this leaves the cross-tenant
// RLS isolation test (test:isolation) blind to the table — rls_tester gets
// "permission denied" before RLS even gets a chance to enforce the policy,
// so the negative-path coverage silently drops a table.
//
// Same shape as migration 007 (the backfill for sandboxes + sandbox_sessions).
// Idempotent + rls_tester-existence-guarded.

exports.up = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON sandbox.hire_requests TO rls_tester';
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'REVOKE ALL ON sandbox.hire_requests FROM rls_tester';
      END IF;
    END $$;
  `);
};
