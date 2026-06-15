// GRANT-hygiene backfill — rls_tester on the four workspace tables created without it.
//
// The platform grants-hygiene gate (packages/platform test:grants-hygiene, run by CI db-isolation)
// requires every workspace-schema table to grant rls_tester SELECT/INSERT/UPDATE/DELETE so the RLS
// isolation canary can probe it. Four tables shipped without the grant block:
//   feature_flag (mig 220) · module_config (mig 221) · promoted_field (mig 250) ·
//   notification_action_grant (mig 252).
// A BACKFILL migration (same pattern as agents-api 011_backfill_rls_tester_grants) covers both
// fresh databases and the already-migrated dev/CI ones — editing the creating migrations would
// only reach fresh DBs. Conditional on the role existing (prod has no rls_tester); idempotent.

exports.up = async function (pool) {
  await pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.feature_flag TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.module_config TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.promoted_field TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.notification_action_grant TO rls_tester';
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  await pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.feature_flag FROM rls_tester';
        EXECUTE 'REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.module_config FROM rls_tester';
        EXECUTE 'REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.promoted_field FROM rls_tester';
        EXECUTE 'REVOKE SELECT, INSERT, UPDATE, DELETE ON workspace.notification_action_grant FROM rls_tester';
      END IF;
    END $$;
  `);
};
