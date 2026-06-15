// 244 — owner CORRECTION of "what they are to you": a per-email relation-role override. The structural
// classifier proposes personal|customer|vendor|contact|bulk from signals (deriveRelationRole); when the
// owner disagrees ("this 'vendor' is actually my customer"), THIS is the durable truth — one row per
// sender, the owner's verdict. The cockpit reads it on resolve and applies it over the structural value;
// future sweeps/projection can honor it too (the override beats the derivation, same as the domain-type
// lexicon in mig 238 — the precedent this mirrors exactly).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.context_relation_override (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id  UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      email         TEXT NOT NULL,                    -- the sender's email (lower-cased) = the key
      relation_role TEXT NOT NULL,                    -- personal|customer|vendor|contact|bulk
      created_by_principal_id UUID,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (workspace_id, email)                    -- one verdict per sender = the override key
    );
    CREATE INDEX IF NOT EXISTS idx_context_relation_override_ws ON workspace.context_relation_override(workspace_id);

    -- ── RLS — FORCEd, InitPlan-cached, fail-closed, uuid-cast (mirrors mig 238) ──
    ALTER TABLE workspace.context_relation_override ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.context_relation_override FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS context_relation_override_ws_isolation ON workspace.context_relation_override;
    CREATE POLICY context_relation_override_ws_isolation ON workspace.context_relation_override FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.context_relation_override TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.context_relation_override;`);
};
