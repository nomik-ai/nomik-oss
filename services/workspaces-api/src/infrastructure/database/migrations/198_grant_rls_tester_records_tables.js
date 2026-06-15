// GRANT hygiene — rls_tester needs SELECT/INSERT/UPDATE/DELETE on every FORCE-RLS tenant
// table so the cross-tenant RLS isolation gate (db-isolation job) can probe it as a
// least-privilege tenant role. The five B1 Records-plane tables landed without that grant
// when 196_records_plane created them (flagged by test:grants-hygiene): workspace.object_type,
// record, record_link, record_event, record_view.
//
// Four are UUID-PK (gen_random_uuid); record_event is GENERATED ALWAYS AS IDENTITY — identity
// sequences don't require a separate USAGE grant (unlike serial), so table grants suffice.
// Role-guarded + idempotent: rls_tester exists only in CI/test DBs, so this is a no-op in prod.
// Same shape as 195_grant_rls_tester_missing_tenant_tables.

exports.up = async function (pool) {
  return pool.query(`
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.object_type  TO rls_tester;
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.record       TO rls_tester;
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.record_link  TO rls_tester;
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.record_event TO rls_tester;
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.record_view  TO rls_tester;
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
        REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.object_type  FROM rls_tester;
        REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.record       FROM rls_tester;
        REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.record_link  FROM rls_tester;
        REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.record_event FROM rls_tester;
        REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.record_view  FROM rls_tester;
      END IF;
    END
    $grants$;
  `);
};
