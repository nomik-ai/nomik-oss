// 🟡 INFRASTRUCTURE LAYER — platform.request_log table (D-BO-28).
//
// Sibling of accounts-api/013, workspaces-api/155, runtime-api/013,
// backoffice-api/007. Idempotent (CREATE … IF NOT EXISTS) for the current
// shared-DB layout. See accounts-api/013_request_log.js for the layout note.
//
// Numbering: dispatch v0.4.1 suggested 005, but agents-api high-water at
// write-time was 018 (verified live). 019 is the next-available slot.
//
// Spec: docs/specs/BACKOFFICE.md §5.9.7 + D-BO-28.
// Dispatch: docs/specs/BACKOFFICE-P1.6-P1.9-DISPATCH.md §2 P1.8.

exports.up = async function (pool) {
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS platform;

    CREATE TABLE IF NOT EXISTS platform.request_log (
      id              BIGSERIAL PRIMARY KEY,
      request_id      TEXT NOT NULL,
      service         TEXT NOT NULL,
      route           TEXT,
      method          VARCHAR(8) NOT NULL,
      status          SMALLINT NOT NULL,
      duration_ms     INTEGER NOT NULL,
      principal_id    UUID,
      principal_type  VARCHAR(16),
      ip_address      INET NOT NULL,
      occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_request_log_request_id
      ON platform.request_log (request_id);
    CREATE INDEX IF NOT EXISTS idx_request_log_service_occurred
      ON platform.request_log (service, occurred_at DESC);
    CREATE INDEX IF NOT EXISTS idx_request_log_principal_occurred
      ON platform.request_log (principal_id, occurred_at DESC);

    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT USAGE ON SCHEMA platform TO agentworkspace_app;
        GRANT INSERT ON platform.request_log TO agentworkspace_app;
        GRANT USAGE ON SEQUENCE platform.request_log_id_seq TO agentworkspace_app;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  await pool.query(`
    DROP TABLE IF EXISTS platform.request_log;
    DROP SCHEMA IF EXISTS platform;
  `);
};
