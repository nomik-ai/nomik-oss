// 🟡 INFRASTRUCTURE LAYER — next-UX P6 (P6-D): module_config — the per-workspace INSTALLED registry. The
// suite resolver answers "can this workspace use module X?" (entitlement); this answers "has it ACTIVATED
// X?" (install). Separating the two gives the marketplace its Install / Open / Uninstall flow without any
// agent provisioning (operator's call: lean registry, no squad/connector machinery yet).
//
// A row's existence = installed; `status`/`config` leave room for a future state machine + per-module
// settings. FORCE RLS keyed on app.current_workspace (the feature_flag / billing.subscription shape) — only
// a workspace-bound caller can read/write its installs (the suite read + install routes run scoped).
// Idempotent + reversible.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.module_config (
      workspace_id UUID        NOT NULL,
      module_id    TEXT        NOT NULL,
      status       TEXT        NOT NULL DEFAULT 'installed',
      config       JSONB       NOT NULL DEFAULT '{}'::jsonb,
      installed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (workspace_id, module_id)
    );

    ALTER TABLE workspace.module_config ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS module_config_select ON workspace.module_config;
    DROP POLICY IF EXISTS module_config_insert ON workspace.module_config;
    DROP POLICY IF EXISTS module_config_update ON workspace.module_config;
    DROP POLICY IF EXISTS module_config_delete ON workspace.module_config;
    CREATE POLICY module_config_select ON workspace.module_config FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY module_config_insert ON workspace.module_config FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY module_config_update ON workspace.module_config FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY module_config_delete ON workspace.module_config FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    ALTER TABLE workspace.module_config FORCE ROW LEVEL SECURITY;

    DO $grant$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.module_config TO agentworkspace_app;
      END IF;
    END
    $grant$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.module_config;`);
};
