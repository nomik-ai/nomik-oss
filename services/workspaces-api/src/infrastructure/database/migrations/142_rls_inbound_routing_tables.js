// 🟡 INFRASTRUCTURE LAYER — enable + FORCE RLS on inbound-routing tables.
//
// Live PG audit (2026-05-28) found 5 tenant tables with RLS DISABLED. This migration
// fixes the 2 with a clean per-workspace pattern (workspace_id column, standard isolation):
//   - workspace.whatsapp_inbound_routing
//   - workspace.voice_inbound_routing
//
// The other 3 flagged tables (identity.principals, team.teams, team.team_members) are
// cross-workspace (principals are members of N workspaces; teams may or may not bind to
// a workspace — schema doesn't show a workspace_id FK). They need a deeper design pass
// + code-side changes to wrap their reads in a workspace context. Tracked separately;
// not in this migration to keep blast radius small.
//
// Pattern matches migration 007 (workspace.workspaces). FORCE so isolation applies to the
// app's owner role too — real enforcement, not owner-bypass. The platform middleware sets
// app.current_workspace per request, so policies filter automatically.

exports.up = async function (pool) {
  return pool.query(`
    -- ── workspace.whatsapp_inbound_routing ──────────────────────────────────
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

    -- ── workspace.voice_inbound_routing ─────────────────────────────────────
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
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS whatsapp_routing_select ON workspace.whatsapp_inbound_routing;
    DROP POLICY IF EXISTS whatsapp_routing_insert ON workspace.whatsapp_inbound_routing;
    DROP POLICY IF EXISTS whatsapp_routing_update ON workspace.whatsapp_inbound_routing;
    DROP POLICY IF EXISTS whatsapp_routing_delete ON workspace.whatsapp_inbound_routing;
    ALTER TABLE workspace.whatsapp_inbound_routing NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE workspace.whatsapp_inbound_routing DISABLE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS voice_routing_select ON workspace.voice_inbound_routing;
    DROP POLICY IF EXISTS voice_routing_insert ON workspace.voice_inbound_routing;
    DROP POLICY IF EXISTS voice_routing_update ON workspace.voice_inbound_routing;
    DROP POLICY IF EXISTS voice_routing_delete ON workspace.voice_inbound_routing;
    ALTER TABLE workspace.voice_inbound_routing NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE workspace.voice_inbound_routing DISABLE ROW LEVEL SECURITY;
  `);
};
