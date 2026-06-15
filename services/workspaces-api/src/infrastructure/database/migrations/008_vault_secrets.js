// 🟡 INFRASTRUCTURE LAYER - WS-ISO PR5: per-workspace encrypted credential vault.
//
// Ciphertext is stored at rest; the per-workspace bound AAD (workspaceId) means a row
// copied from workspace A to B is rejected at decrypt — defense in depth on top of
// FORCEd RLS. Same per-command policy shape as the other tenant-data tables.
// One value per (workspace_id, key_name).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.vault_secrets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      key_name VARCHAR(128) NOT NULL CHECK (length(key_name) >= 1),
      ciphertext TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_by_principal_id UUID REFERENCES identity.principals(id),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_by_principal_id UUID REFERENCES identity.principals(id),
      CONSTRAINT uniq_vault_workspace_key UNIQUE (workspace_id, key_name)
    );

    CREATE INDEX IF NOT EXISTS idx_vault_secrets_workspace ON workspace.vault_secrets(workspace_id);

    ALTER TABLE workspace.vault_secrets ENABLE ROW LEVEL SECURITY;

    CREATE POLICY vault_select ON workspace.vault_secrets FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY vault_insert ON workspace.vault_secrets FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY vault_update ON workspace.vault_secrets FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY vault_delete ON workspace.vault_secrets FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    ALTER TABLE workspace.vault_secrets FORCE ROW LEVEL SECURITY;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.vault_secrets;`);
};
