// 🟡 INFRASTRUCTURE LAYER — Email suppression list.
//
// When a recipient hard-bounces or files a spam complaint via the ESP webhook
// (Resend → POST /v1/internal/email/webhook), we record the address here so
// sendEmail() can refuse future sends without burning sender reputation. The
// table lives in the auth schema because suppressions are bound to user-facing
// email addresses (auth.users.email); workspaces-api also reads it (same DB).
//
// Primary key by email so the hot path (isSuppressed lookup before every send)
// is a single index probe. created_at is indexed for ops queries ("what hit
// the suppression list in the last hour?").

exports.up = async function (pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS auth.email_suppressions (
      email        TEXT PRIMARY KEY,
      reason       TEXT NOT NULL CHECK (reason IN ('bounce', 'complaint', 'manual')),
      bounce_type  TEXT CHECK (bounce_type IS NULL OR bounce_type IN ('permanent', 'transient')),
      source       TEXT,
      detail       TEXT,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_email_suppressions_created_desc
      ON auth.email_suppressions (created_at DESC);

    -- App role gets read+write so the webhook handler can upsert without
    -- needing the elevated migration role. Idempotent: GRANT is a no-op
    -- when the privilege is already held. D50 demotion will tighten the
    -- superuser → restricted-role boundary; these GRANTs stay valid.
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT SELECT, INSERT, UPDATE ON auth.email_suppressions TO agentworkspace_app;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  await pool.query(`
    DROP INDEX IF EXISTS auth.idx_email_suppressions_created_desc;
    DROP TABLE IF EXISTS auth.email_suppressions;
  `);
};
