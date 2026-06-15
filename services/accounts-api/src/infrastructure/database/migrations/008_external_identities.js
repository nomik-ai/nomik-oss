// 🟡 INFRASTRUCTURE LAYER — Linked external (OAuth/OIDC/SAML) identities.
//
// Per docs/specs/WS-SSO-V1-GOOGLE-GITHUB.md §5.1 — one row per (provider, sub)
// link. The composite UNIQUE on (provider, provider_subject) is the source of
// truth: a single Google sub maps to exactly one auth.users row across the
// deployment. user_id is FK→users.id with ON DELETE CASCADE so account delete
// cleans up linked identities (the audit log keeps anonymized history via
// ON DELETE SET NULL — migration 009).
//
// Backfills any existing auth.users.github_id into a row so callback-based
// signin via GitHub resolves pre-migration users without re-link. The
// users.github_id column stays NULLABLE in v1; drop in 010 after one release.
//
// raw_claims is debug-only (sanitized from /v1/auth/sso/identities response);
// IdP refresh/access tokens are never stored (D-SSO-V1-7).

exports.up = async function (pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS auth.external_identities (
      id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id          UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
      provider         VARCHAR(32) NOT NULL
                       CHECK (provider IN ('google','github')),
      provider_subject TEXT NOT NULL,
      email_at_link    TEXT,
      display_name     TEXT,
      avatar_url       TEXT,
      raw_claims       JSONB NOT NULL DEFAULT '{}'::jsonb,
      linked_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_login_at    TIMESTAMPTZ
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uq_external_identity_provider_subject
      ON auth.external_identities (provider, provider_subject);
    CREATE INDEX IF NOT EXISTS idx_external_identity_user
      ON auth.external_identities (user_id);

    -- GitHub backfill: pre-migration users carry github_id directly on the
    -- users row. Copy each into a row keyed (github, <id>) so the SSO callback
    -- resolves them via the same path as new signups. ON CONFLICT is a no-op
    -- guard for re-running the migration (idempotent).
    INSERT INTO auth.external_identities (user_id, provider, provider_subject, linked_at)
    SELECT id, 'github', github_id, created_at
      FROM auth.users
     WHERE github_id IS NOT NULL
    ON CONFLICT (provider, provider_subject) DO NOTHING;

    -- App role gets read+write so the SSO callback can resolve, insert, touch,
    -- and unlink rows without elevation. Same pattern as migration 006.
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON auth.external_identities TO agentworkspace_app;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  await pool.query(`
    DROP INDEX IF EXISTS auth.idx_external_identity_user;
    DROP INDEX IF EXISTS auth.uq_external_identity_provider_subject;
    DROP TABLE IF EXISTS auth.external_identities;
  `);
};
