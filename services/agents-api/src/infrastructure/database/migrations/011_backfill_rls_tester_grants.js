// 🟡 INFRASTRUCTURE LAYER — back-fill rls_tester GRANTs on agent.agents.
//
// Surfaced by packages/platform/test/grants-hygiene-test.mjs. Migration
// 001 created the table; migration 005 enabled FORCE RLS. The
// GRANT-to-rls_tester pattern wasn't established until later and was
// never back-filled to this table — so the cross-tenant RLS isolation
// gate (test:isolation) is blind to agent.agents because rls_tester gets
// "permission denied" before RLS even runs.
//
// Idempotent + rls_tester-existence-guarded.

exports.up = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON agent.agents TO rls_tester';
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'REVOKE ALL ON agent.agents FROM rls_tester';
      END IF;
    END $$;
  `);
};
