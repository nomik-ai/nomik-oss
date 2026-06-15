// 🟡 INFRASTRUCTURE LAYER — platform.request_log table (D-BO-28).
//
// One structured row per completed HTTP request. The shared `@nomik/platform`
// requestLogger writes here on response-end (opt-in via the new `store`
// option — see P1.6/P1.8 dispatch). Backoffice reads across these tables to
// stitch a cross-service request trace in §5.9.7.
//
// Layout note (transient, until services split DBs): accounts-api +
// workspaces-api + agents-api + runtime-api all share `agentworkspace_auth`
// today (per scripts/migrate-all.sh db_for_service). All four migrations
// CREATE TABLE IF NOT EXISTS — the first one wins, the next three no-op.
// The `service` column distinguishes rows. When the DBs split, each service's
// migration produces its own physical table without code changes.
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
