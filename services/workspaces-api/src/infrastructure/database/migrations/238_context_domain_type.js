// 238 — the DICTIONARY-KILLER cache: a typed verdict PER DOMAIN, learned once and reused across the
// thousands of mails that domain sent. This is how the system gets off static word-lexicons for bank /
// health / legal / saas: the deterministic signals (TLD/headers/pattern) and the model (DeepSeek, once per
// unknown domain) write a PROPOSED verdict here; the owner's confirm makes it CONFIRMED (the per-user
// learned lexicon). The structural classifier reads this FIRST; the word list is only cold-start fallback.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.context_domain_type (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id  UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      domain        TEXT NOT NULL,                    -- the email domain (lower-cased)
      type          TEXT NOT NULL,                    -- bank|health|legal|school|government|saas|consumer|unknown
      confidence    REAL NOT NULL DEFAULT 0.5,
      source        TEXT NOT NULL DEFAULT 'model',    -- tld|pattern|word|model|owner (the evidence)
      status        TEXT NOT NULL DEFAULT 'proposed', -- proposed | confirmed | dismissed (RD2)
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (workspace_id, domain)                   -- one verdict per domain = the cache key
    );
    CREATE INDEX IF NOT EXISTS idx_context_domain_type_ws ON workspace.context_domain_type(workspace_id, status);

    -- ── RLS — FORCEd, InitPlan-cached, fail-closed, uuid-cast (mirrors mig 236) ──
    ALTER TABLE workspace.context_domain_type ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.context_domain_type FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS context_domain_type_ws_isolation ON workspace.context_domain_type;
    CREATE POLICY context_domain_type_ws_isolation ON workspace.context_domain_type FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.context_domain_type TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.context_domain_type;`);
};
