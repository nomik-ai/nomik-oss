// 🟡 INFRASTRUCTURE LAYER — back-fill rls_tester GRANTs on agent.persona_change_log.
//
// Surfaced by packages/platform/test/grants-hygiene-test.mjs. The table was
// added without GRANTs to rls_tester, so the cross-tenant RLS isolation gate
// (test:isolation) couldn't probe it — RLS coverage went silent.
//
// Same pattern + rationale as 011_backfill_rls_tester_grants.js. Idempotent
// + rls_tester-existence-guarded so it's a no-op in environments without
// the test role.

exports.up = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON agent.persona_change_log TO rls_tester';
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'REVOKE ALL ON agent.persona_change_log FROM rls_tester';
      END IF;
    END $$;
  `);
};
