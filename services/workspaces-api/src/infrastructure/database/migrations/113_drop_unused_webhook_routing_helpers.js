// @migration-incompatible: historical — landed pre-P5.4 gate; DROP COLUMN routing_metadata was safe because no shipped code read it.
// 🟡 INFRASTRUCTURE — Drop dead schema introduced by migration 112.
//
// Migration 112 shipped 3 SECURITY DEFINER functions + a routing_metadata
// JSONB column + GIN index for a payload-routed receiver path that ended
// up NOT being the one we implemented (the receiver URL carries
// :workspaceId so workspaceContext + RLS solve the lookup chicken-and-egg
// without bypassing RLS). This migration removes them — clean state going
// forward, and a future payload-routed receiver can re-introduce the
// helpers with shapes specific to that use case.
//
// Safe to drop:
//   - workspace.webhook_lookup_binding(UUID, TEXT)
//   - workspace.webhook_lookup_binding_by_metadata(TEXT, TEXT, TEXT)
//   - workspace.webhook_lookup_secret(UUID, TEXT)
//   - workspace.connector_binding.routing_metadata column + GIN index
//
// Kept (still used):
//   - workspace.connector_audit_log table + its RLS policy + indexes
//   - All other 112 surface area

exports.up = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.connector_binding_routing_metadata_gin;
    ALTER TABLE workspace.connector_binding DROP COLUMN IF EXISTS routing_metadata;
    DROP FUNCTION IF EXISTS workspace.webhook_lookup_binding(UUID, TEXT);
    DROP FUNCTION IF EXISTS workspace.webhook_lookup_binding_by_metadata(TEXT, TEXT, TEXT);
    DROP FUNCTION IF EXISTS workspace.webhook_lookup_secret(UUID, TEXT);
  `);
};

exports.down = async function (pool) {
  // Re-apply the 112 helpers verbatim so `down` rolls back to a working
  // state. If a future migration re-introduces them with a different
  // shape, that migration's down can supersede.
  return pool.query(`
    ALTER TABLE workspace.connector_binding
      ADD COLUMN IF NOT EXISTS routing_metadata JSONB NOT NULL DEFAULT '{}'::jsonb;
    CREATE INDEX IF NOT EXISTS connector_binding_routing_metadata_gin
      ON workspace.connector_binding USING gin (routing_metadata);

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
