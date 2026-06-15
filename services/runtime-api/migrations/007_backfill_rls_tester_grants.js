// 🟡 INFRASTRUCTURE LAYER — back-fill rls_tester GRANTs on the sandbox
// tables.
//
// Surfaced by packages/platform/test/grants-hygiene-test.mjs. Migrations
// 001/002/006 created and enabled FORCE RLS on sandbox.sandboxes +
// sandbox.sandbox_sessions, but never granted the rls_tester role
// table-level privileges. The cross-tenant RLS isolation gate
// (test:isolation) is therefore blind to these tables because rls_tester
// gets "permission denied" before RLS even decides allow/deny.
//
// Idempotent + rls_tester-existence-guarded.

exports.up = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON sandbox.sandboxes TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON sandbox.sandbox_sessions TO rls_tester';
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'REVOKE ALL ON sandbox.sandboxes FROM rls_tester';
        EXECUTE 'REVOKE ALL ON sandbox.sandbox_sessions FROM rls_tester';
      END IF;
    END $$;
  `);
};
