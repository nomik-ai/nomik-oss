// GRANT hygiene — rls_tester needs SELECT/INSERT/UPDATE/DELETE on every FORCE-RLS tenant
// table so the cross-tenant RLS isolation gate (db-isolation job) can probe it as a
// least-privilege tenant role. Six tables landed without that grant when they were created
// (flagged by scripts test:grants-hygiene): workspace.action_grant (158), tool_event (160),
// llm_call_event (161), recipes (171), grant_debit + grant_dispatch (179).
//
// All six are UUID-PK (gen_random_uuid) so no sequence grants are needed. Role-guarded +
// idempotent: rls_tester exists only in CI/test DBs, so this is a no-op in prod.

exports.up = async function (pool) {
  return pool.query(`
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.action_grant   TO rls_tester;
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.grant_debit    TO rls_tester;
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.grant_dispatch TO rls_tester;
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.llm_call_event TO rls_tester;
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.recipes        TO rls_tester;
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.tool_event     TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.action_grant   FROM rls_tester;
        REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.grant_debit    FROM rls_tester;
        REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.grant_dispatch FROM rls_tester;
        REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.llm_call_event FROM rls_tester;
        REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.recipes        FROM rls_tester;
        REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.tool_event     FROM rls_tester;
      END IF;
    END
    $grants$;
  `);
};
