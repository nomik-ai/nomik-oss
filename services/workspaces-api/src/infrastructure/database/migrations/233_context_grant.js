// 🟡 INFRASTRUCTURE — F5/F6 Context Model: ContextGrant storage + revoke=quarantine (§5, §10.4-b).
//
// A ContextGrant is a context-scoped, attenuable, revocable Mandate: "this scope (a workspace · an
// agent · a sub-agent) may be aware of, and act within, THESE contexts, capped on every awareness
// dial, until it expires or is revoked." The projection (F3) reads an agent's effective grants to
// build its scope. A sub-agent's grant carries `parent_grant_id` — its dials are ⊆ the parent's
// (delegation attenuation, enforced in the platform model + asserted at write).
//
// §10.4-b revoke = quarantine + flag (NOT silent purge): revoking a grant stops future reads
// instantly (live view), and knowledge/memory derived under the revoked contexts is FLAGGED
// (`knowledge_item.quarantined_at`) for an explicit owner "purge now" — honest over silent.
//
// FORCE-RLS isolates every grant on app.current_workspace (the same tenant fence as the graph).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.context_grant (
      id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id        UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      from_principal_id   UUID,                        -- DC1: the human granter
      to_scope_kind       TEXT NOT NULL CHECK (to_scope_kind IN ('workspace','agent','sub-agent')),
      to_scope_id         UUID NOT NULL,               -- the workspace / agent / sub-agent receiving it
      parent_grant_id     UUID REFERENCES workspace.context_grant(id) ON DELETE SET NULL, -- attenuation lineage
      context_ids         JSONB NOT NULL DEFAULT '[]', -- the granted Contexts (breadth)
      depth_ceiling       TEXT NOT NULL DEFAULT 'items'      CHECK (depth_ceiling       IN ('coarse','entities','items','facts')),
      sensitivity_ceiling TEXT NOT NULL DEFAULT 'financial'  CHECK (sensitivity_ceiling IN ('normal','financial','personal','sensitive')),
      action_coupling     TEXT NOT NULL DEFAULT 'read-only'  CHECK (action_coupling     IN ('read-only','draft','act')),
      expires_at          TIMESTAMPTZ,                 -- null = never
      revoked             BOOLEAN NOT NULL DEFAULT false,
      revoked_at          TIMESTAMPTZ,
      created_by_principal_id UUID,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- "effective grants for a scope" — the projection's hot read; partial on the live set.
    CREATE INDEX IF NOT EXISTS idx_context_grant_scope
      ON workspace.context_grant(workspace_id, to_scope_id) WHERE revoked = false;
    CREATE INDEX IF NOT EXISTS idx_context_grant_parent ON workspace.context_grant(workspace_id, parent_grant_id);

    -- §10.4-b — revoke flags derived knowledge for "purge now" (quarantine, not silent delete).
    ALTER TABLE workspace.knowledge_item
      ADD COLUMN IF NOT EXISTS quarantined_at TIMESTAMPTZ;

    -- ── RLS — FORCEd, InitPlan-cached, fail-closed, uuid-cast (mirrors mig 196/228/229) ──
    ALTER TABLE workspace.context_grant ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.context_grant FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS context_grant_ws_isolation ON workspace.context_grant;
    CREATE POLICY context_grant_ws_isolation ON workspace.context_grant FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    -- ── GRANT hygiene — rls_tester probes every FORCE-RLS tenant table (test:grants-hygiene). ──
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.context_grant TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TABLE IF EXISTS workspace.context_grant;
    ALTER TABLE workspace.knowledge_item DROP COLUMN IF EXISTS quarantined_at;
  `);
};
