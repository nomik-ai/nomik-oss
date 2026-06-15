// 🟡 INFRASTRUCTURE LAYER — back-fill missing rls_tester GRANTs on
// workspace.automation_execution (UPDATE + DELETE).
//
// Surfaced by packages/platform/test/grants-hygiene-test.mjs. The table got
// SELECT + INSERT but missed UPDATE + DELETE — the cross-tenant RLS
// isolation gate (test:isolation) couldn't probe write paths there.
//
// Idempotent + rls_tester-existence-guarded.

exports.up = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT UPDATE, DELETE ON workspace.automation_execution TO rls_tester';
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'REVOKE UPDATE, DELETE ON workspace.automation_execution FROM rls_tester';
      END IF;
    END $$;
  `);
};
