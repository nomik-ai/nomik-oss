// 🟡 INFRASTRUCTURE LAYER — SSO event audit log.
//
// Per docs/specs/WS-SSO-V1-GOOGLE-GITHUB.md §5.2. One row per signin / signup /
// link / unlink / callback_error. `user_id` is ON DELETE SET NULL so the audit
// trail survives account deletion (compliance + retroactive incident review)
// even after the user's external_identities rows go away via CASCADE.

exports.up = async function (pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS auth.sso_audit_log (
      id          BIGSERIAL PRIMARY KEY,
      user_id     UUID REFERENCES auth.users(id) ON DELETE SET NULL,
      provider    VARCHAR(32),
      kind        VARCHAR(32) NOT NULL
                  CHECK (kind IN ('signin','signup','link','unlink','callback_error')),
      ip_address  INET,
      user_agent  TEXT,
      detail      JSONB NOT NULL DEFAULT '{}'::jsonb,
      occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_sso_audit_user_time
      ON auth.sso_audit_log (user_id, occurred_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sso_audit_kind_time
      ON auth.sso_audit_log (kind, occurred_at DESC);

    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        -- App role INSERTS on every callback; SELECT for the future Admin
        -- panel surface (deferred to v1.1). No UPDATE/DELETE — audit rows
        -- are append-only.
        GRANT SELECT, INSERT ON auth.sso_audit_log TO agentworkspace_app;
        GRANT USAGE ON SEQUENCE auth.sso_audit_log_id_seq TO agentworkspace_app;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  await pool.query(`
    DROP INDEX IF EXISTS auth.idx_sso_audit_kind_time;
    DROP INDEX IF EXISTS auth.idx_sso_audit_user_time;
    DROP TABLE IF EXISTS auth.sso_audit_log;
  `);
};
