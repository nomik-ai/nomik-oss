// 🟡 INFRASTRUCTURE LAYER — back-fill rls_tester GRANTs on the WS8
// notification tables.
//
// Migration 054 created `workspace.notification` and `workspace.notification_pref`
// with ENABLE + FORCE ROW LEVEL SECURITY and SELECT/INSERT/UPDATE/DELETE
// policies — but did NOT grant the rls_tester role table-level privileges.
// Without those grants the cross-tenant RLS isolation gate (test:isolation)
// can't probe the notification tables (the role gets "permission denied"
// before RLS even decides allow/deny), so the negative-path coverage went
// quiet on these two tables for ~6 months.
//
// Mirrors the rls_tester-grant pattern from migrations 070/080/081/103.
// Idempotent: GRANT is replayable; rls_tester check guards against the
// minimal local-bootstrap path where the role doesn't exist.
//
// Locked by packages/platform/test/grants-hygiene-test.mjs (test:grants-hygiene).

exports.up = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.notification TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.notification_pref TO rls_tester';
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'REVOKE ALL ON workspace.notification FROM rls_tester';
        EXECUTE 'REVOKE ALL ON workspace.notification_pref FROM rls_tester';
      END IF;
    END $$;
  `);
};
