// 🟡 INFRASTRUCTURE LAYER — V-03: revert migration 142's FORCE RLS on the two
// inbound-routing index tables.
//
// Migration 142 ("RLS audit" sweep) ENABLE+FORCE'd RLS with a
// current_workspace-keyed policy on workspace.voice_inbound_routing and
// workspace.whatsapp_inbound_routing. But those tables are NON-RLS BY DESIGN
// (migrations 137 / 127): the inbound resolution path reads them with NO
// workspace context bound — the dialed e164 / phone_number_id IS the
// discriminator, resolved BEFORE any workspace is known. Under the D50-demoted
// `agentworkspace_app` role (NOSUPERUSER NOBYPASSRLS), the policy's
// `current_setting('app.current_workspace', true)` is NULL on that path, so
// `workspace_id = NULL` matches 0 rows → EVERY inbound call and EVERY inbound
// WhatsApp message silently dead-ends. The table's own creator documented this
// exact failure as "the live blocker"; 142 reintroduced it.
//
// Defense for these tables is NOT RLS (they can't bind a workspace they don't
// yet know) — it is: writes run under a bound workspace context (provision flow)
// and the cross-tenant e164 hijack is closed at the app layer (V-06 guarded
// upsert). So we restore the intended non-RLS posture.

exports.up = async function (pool) {
  return pool.query(`
    -- ── workspace.voice_inbound_routing — restore non-RLS (migration 137 design) ──
    DROP POLICY IF EXISTS voice_routing_select ON workspace.voice_inbound_routing;
    DROP POLICY IF EXISTS voice_routing_insert ON workspace.voice_inbound_routing;
    DROP POLICY IF EXISTS voice_routing_update ON workspace.voice_inbound_routing;
    DROP POLICY IF EXISTS voice_routing_delete ON workspace.voice_inbound_routing;
    ALTER TABLE workspace.voice_inbound_routing NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE workspace.voice_inbound_routing DISABLE ROW LEVEL SECURITY;

    -- ── workspace.whatsapp_inbound_routing — restore non-RLS (migration 127 design) ──
    DROP POLICY IF EXISTS whatsapp_routing_select ON workspace.whatsapp_inbound_routing;
    DROP POLICY IF EXISTS whatsapp_routing_insert ON workspace.whatsapp_inbound_routing;
    DROP POLICY IF EXISTS whatsapp_routing_update ON workspace.whatsapp_inbound_routing;
    DROP POLICY IF EXISTS whatsapp_routing_delete ON workspace.whatsapp_inbound_routing;
    ALTER TABLE workspace.whatsapp_inbound_routing NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE workspace.whatsapp_inbound_routing DISABLE ROW LEVEL SECURITY;
  `);
};

exports.down = async function (pool) {
  // Reverse = re-apply migration 142's FORCE-RLS posture. WARNING: doing so
  // RE-BREAKS context-free inbound resolution (the reason this migration exists).
  // Provided for strict reversibility only; prefer fix-forward.
  return pool.query(`
    ALTER TABLE workspace.voice_inbound_routing ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.voice_inbound_routing FORCE  ROW LEVEL SECURITY;
    CREATE POLICY voice_routing_select ON workspace.voice_inbound_routing FOR SELECT
      USING (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY voice_routing_insert ON workspace.voice_inbound_routing FOR INSERT
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY voice_routing_update ON workspace.voice_inbound_routing FOR UPDATE
      USING      (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid)
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY voice_routing_delete ON workspace.voice_inbound_routing FOR DELETE
      USING (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);

    ALTER TABLE workspace.whatsapp_inbound_routing ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.whatsapp_inbound_routing FORCE  ROW LEVEL SECURITY;
    CREATE POLICY whatsapp_routing_select ON workspace.whatsapp_inbound_routing FOR SELECT
      USING (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY whatsapp_routing_insert ON workspace.whatsapp_inbound_routing FOR INSERT
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY whatsapp_routing_update ON workspace.whatsapp_inbound_routing FOR UPDATE
      USING      (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid)
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY whatsapp_routing_delete ON workspace.whatsapp_inbound_routing FOR DELETE
      USING (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
  `);
};
