// 🟡 INFRASTRUCTURE LAYER - WS4 Phase 1: per-workspace connector bindings.
//
// One row per workspace × connector kind (a workspace can connect Stripe AND
// Slack AND GitHub but only one binding per kind at a time — the partial
// unique index enforces that for non-revoked rows). The credential value
// itself NEVER lives in this table — `credentials_vault_ref` is the key_name
// in workspace.vault_secrets (PR5 vault, AES-256-GCM AAD-bound to
// workspace_id). The cleartext never appears in Postgres or in logs.
//
// Schema:
//   id                          UUID PK
//   workspace_id                UUID FK (RLS isolation key)
//   kind                        TEXT  (stripe|slack|github — typed at app layer)
//   status                      TEXT  (pending|active|revoked|broken)
//   credentials_vault_ref       TEXT  (NULL while status='pending'; the OAuth
//                                       callback writes it on success)
//   created_by_principal_id     UUID  (the human who initiated the connect)
//   created_at                  TIMESTAMPTZ
//
// RLS: ENABLE + FORCE on workspace_id (mirrors workspace.vault_secrets 008).
// Even the app's `agentworkspace` owner role is filtered when no context is
// bound — cross-tenant binding read/write is structurally impossible.
//
// Cascade: workspace deletion (GDPR erase) cascades the binding row (FK
// ON DELETE CASCADE). The vault row cascades the same way (PR5 migration
// 008), so secrets-removal and binding-removal stay coupled.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.connector_binding (
      id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id             UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      kind                     TEXT NOT NULL CHECK (kind IN ('stripe','slack','github')),
      status                   TEXT NOT NULL CHECK (status IN ('pending','active','revoked','broken')),
      credentials_vault_ref    TEXT,
      created_by_principal_id  UUID NOT NULL REFERENCES identity.principals(id),
      created_at               TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_connector_binding_ws
      ON workspace.connector_binding (workspace_id);
    CREATE INDEX IF NOT EXISTS idx_connector_binding_ws_kind
      ON workspace.connector_binding (workspace_id, kind);

    -- At most one ACTIVE binding per (workspace, kind). Revoked / broken /
    -- pending rows don't count so an operator can re-connect after a revoke
    -- without first deleting the historical row (audit trail preserved).
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_connector_binding_active
      ON workspace.connector_binding (workspace_id, kind) WHERE status = 'active';

    ALTER TABLE workspace.connector_binding ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.connector_binding FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS connector_binding_isolation ON workspace.connector_binding;
    CREATE POLICY connector_binding_isolation ON workspace.connector_binding
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    -- Grant the non-superuser rls_tester read/write so the cross-tenant test
    -- can prove invisibility (same pattern as cost_event / vault_secrets).
    DO $cb_grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.connector_binding TO rls_tester';
      END IF;
    END
    $cb_grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS connector_binding_isolation ON workspace.connector_binding;
    DROP TABLE IF EXISTS workspace.connector_binding;
  `);
};
