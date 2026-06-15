// 🟡 INFRASTRUCTURE — WS-CONNECTORS Phase E: inbound webhook audit log +
// connector_binding.routing_metadata for payload-routed workspace lookup.
//
// Per handoff §6C:
//   - workspace.connector_audit_log : per-inbound-event row (workspace_id +
//     binding_id + kind + source + outcome + event_class + provider_event_id
//     + delivered_at). RLS-scoped to workspace.
//   - workspace.connector_binding.routing_metadata : JSONB column the
//     operator populates with provider-specific identifiers (slack_team_id,
//     github_installation_id, stripe_account_id, etc.) so payload-routed
//     webhooks can find the right binding without a per-kind lookup table.
//
// Both are additive — no breaking changes to existing rows.

exports.up = async function (pool) {
  return pool.query(`
    -- Audit log: per-inbound-event row.
    CREATE TABLE IF NOT EXISTS workspace.connector_audit_log (
      id BIGSERIAL PRIMARY KEY,
      workspace_id UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      binding_id UUID NOT NULL REFERENCES workspace.connector_binding(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('webhook', 'manual', 'sync')),
      outcome TEXT NOT NULL CHECK (outcome IN ('delivered', 'signature_invalid', 'classify_error', 'publish_failed')),
      event_class TEXT CHECK (event_class IN ('approval', 'mention', 'threshold', 'routine')),
      provider_event_id TEXT,
      delivered_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- One row per workspace, queried by binding for the Triggers tab.
    CREATE INDEX IF NOT EXISTS connector_audit_log_workspace_binding_idx
      ON workspace.connector_audit_log (workspace_id, binding_id, delivered_at DESC);

    -- Provider event id is the dedup key for at-least-once webhooks; partial
    -- unique to allow null (some providers don't send a stable id).
    CREATE UNIQUE INDEX IF NOT EXISTS connector_audit_log_provider_event_uniq
      ON workspace.connector_audit_log (workspace_id, binding_id, provider_event_id)
      WHERE provider_event_id IS NOT NULL;

    ALTER TABLE workspace.connector_audit_log ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.connector_audit_log FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS connector_audit_log_workspace_isolation ON workspace.connector_audit_log;
    -- USING for SELECT/UPDATE/DELETE, WITH CHECK for INSERT — both must
    -- pass for receiver INSERTs to land. GUC name matches the platform's
    -- workspaceContext + acquireScopedClient ('app.current_workspace').
    CREATE POLICY connector_audit_log_workspace_isolation
      ON workspace.connector_audit_log
      USING (workspace_id = (current_setting('app.current_workspace', true))::uuid)
      WITH CHECK (workspace_id = (current_setting('app.current_workspace', true))::uuid);

    -- The audit log is INSERT-from-receiver / SELECT-from-console; grant both.
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT SELECT, INSERT ON workspace.connector_audit_log TO agentworkspace_app;
        GRANT USAGE, SELECT ON SEQUENCE workspace.connector_audit_log_id_seq TO agentworkspace_app;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT ON workspace.connector_audit_log TO rls_tester;
        GRANT USAGE, SELECT ON SEQUENCE workspace.connector_audit_log_id_seq TO rls_tester;
      END IF;
    END
    $grants$;

    -- Per-binding payload routing metadata. Operator populates these fields
    -- when they register the provider's webhook with us (e.g. when GitHub
    -- gives them an installation id; we store it here so payload-routed
    -- webhooks can find the right binding).
    ALTER TABLE workspace.connector_binding
      ADD COLUMN IF NOT EXISTS routing_metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

    -- GIN index for fast lookups by the per-kind identifier field.
    CREATE INDEX IF NOT EXISTS connector_binding_routing_metadata_gin
      ON workspace.connector_binding USING gin (routing_metadata);

    -- SECURITY DEFINER helpers so the unauthenticated inbound-webhook route
    -- can resolve workspace_id + signing-secret-ciphertext from a bare
    -- bindingId. Without these the receiver hits a chicken-and-egg with the
    -- FORCEd RLS policy on connector_binding (it requires
    -- app.current_workspace_id, which the receiver doesn't have until AFTER
    -- it's resolved the workspace).
    --
    -- Each function is narrow + returns minimal data; the receiver still
    -- has to fetch the signing secret separately + verify the signature
    -- before doing anything meaningful with the workspace_id.
    CREATE OR REPLACE FUNCTION workspace.webhook_lookup_binding(
      p_binding_id UUID,
      p_kind TEXT
    ) RETURNS TABLE (id UUID, workspace_id UUID)
    LANGUAGE sql SECURITY DEFINER STABLE AS $fn$
      SELECT cb.id, cb.workspace_id
        FROM workspace.connector_binding cb
       WHERE cb.id = p_binding_id
         AND cb.kind = p_kind
         AND cb.status = 'active'
       LIMIT 1
    $fn$;

    CREATE OR REPLACE FUNCTION workspace.webhook_lookup_binding_by_metadata(
      p_kind TEXT,
      p_field TEXT,
      p_value TEXT
    ) RETURNS TABLE (id UUID, workspace_id UUID)
    LANGUAGE sql SECURITY DEFINER STABLE AS $fn$
      SELECT cb.id, cb.workspace_id
        FROM workspace.connector_binding cb
       WHERE cb.kind = p_kind
         AND cb.status = 'active'
         AND cb.routing_metadata ->> p_field = p_value
       LIMIT 1
    $fn$;

    CREATE OR REPLACE FUNCTION workspace.webhook_lookup_secret(
      p_workspace_id UUID,
      p_key_name TEXT
    ) RETURNS TABLE (ciphertext TEXT)
    LANGUAGE sql SECURITY DEFINER STABLE AS $fn$
      SELECT vs.ciphertext::text
        FROM workspace.vault_secrets vs
       WHERE vs.workspace_id = p_workspace_id
         AND vs.key_name = p_key_name
       LIMIT 1
    $fn$;

    DO $fn_grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT EXECUTE ON FUNCTION workspace.webhook_lookup_binding(UUID, TEXT) TO agentworkspace_app;
        GRANT EXECUTE ON FUNCTION workspace.webhook_lookup_binding_by_metadata(TEXT, TEXT, TEXT) TO agentworkspace_app;
        GRANT EXECUTE ON FUNCTION workspace.webhook_lookup_secret(UUID, TEXT) TO agentworkspace_app;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT EXECUTE ON FUNCTION workspace.webhook_lookup_binding(UUID, TEXT) TO rls_tester;
        GRANT EXECUTE ON FUNCTION workspace.webhook_lookup_binding_by_metadata(TEXT, TEXT, TEXT) TO rls_tester;
        GRANT EXECUTE ON FUNCTION workspace.webhook_lookup_secret(UUID, TEXT) TO rls_tester;
      END IF;
    END
    $fn_grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS workspace.webhook_lookup_binding(UUID, TEXT);
    DROP FUNCTION IF EXISTS workspace.webhook_lookup_binding_by_metadata(TEXT, TEXT, TEXT);
    DROP FUNCTION IF EXISTS workspace.webhook_lookup_secret(UUID, TEXT);
    DROP TABLE IF EXISTS workspace.connector_audit_log;
    ALTER TABLE workspace.connector_binding DROP COLUMN IF EXISTS routing_metadata;
  `);
};
