// 🟡 INFRASTRUCTURE — D50: close the last two RLS-off tenant tables.
//
// voice_inbound_routing + whatsapp_inbound_routing were deliberately left RLS-OFF
// because the INBOUND webhook path must resolve a workspace FROM a phone number
// BEFORE any auth/workspace context exists — a FORCE-RLS table returns 0 rows with
// no `app.current_workspace` GUC bound (see VoiceNumberRepository.resolveInboundRouting).
// Under the superuser app role that was moot; once the runtime connects as the
// non-superuser agentworkspace_app (D50 cutover), an RLS-off tenant table with a
// workspace_id is a cross-tenant LEAK (any unscoped read sees every workspace's
// phone→workspace routing).
//
// SOTA fix: turn RLS *on* (so every ordinary read/write is workspace-isolated) and
// expose the ONE legitimate pre-auth lookup through a narrow SECURITY DEFINER resolver.
// The function runs as its owner (the migration superuser) so it bypasses RLS for
// exactly that phone-number → routing lookup and nothing else; `SET search_path` pins
// it against search-path hijacking; only agentworkspace_app may EXECUTE it. The inbound
// controllers call the resolver instead of a raw global SELECT (see the paired code change).

const WS_GUC = `workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid`;

exports.up = async function (pool) {
  return pool.query(`
    -- 1. RLS on both routing tables (idempotent) ---------------------------------
    ALTER TABLE workspace.voice_inbound_routing    ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.voice_inbound_routing    FORCE  ROW LEVEL SECURITY;
    ALTER TABLE workspace.whatsapp_inbound_routing ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.whatsapp_inbound_routing FORCE  ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS voice_inbound_routing_ws    ON workspace.voice_inbound_routing;
    CREATE POLICY voice_inbound_routing_ws    ON workspace.voice_inbound_routing
      FOR ALL USING (${WS_GUC}) WITH CHECK (${WS_GUC});

    DROP POLICY IF EXISTS whatsapp_inbound_routing_ws ON workspace.whatsapp_inbound_routing;
    CREATE POLICY whatsapp_inbound_routing_ws ON workspace.whatsapp_inbound_routing
      FOR ALL USING (${WS_GUC}) WITH CHECK (${WS_GUC});

    -- 2. SECURITY DEFINER resolvers for the pre-auth inbound lookup ---------------
    -- Owned by the migration superuser → bypasses RLS for this one lookup only.
    -- STABLE (read-only), search_path pinned, EXECUTE granted only to the app role.
    CREATE OR REPLACE FUNCTION workspace.resolve_voice_routing(p_e164 text)
      RETURNS TABLE (workspace_id uuid, default_agent_id uuid, voice_number_id uuid)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = workspace, pg_temp
    AS $$
      SELECT workspace_id, default_agent_id, voice_number_id
        FROM workspace.voice_inbound_routing
       WHERE e164 = p_e164
    $$;

    CREATE OR REPLACE FUNCTION workspace.resolve_whatsapp_routing(p_phone_number_id text)
      RETURNS TABLE (workspace_id uuid, binding_id uuid)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = workspace, pg_temp
    AS $$
      SELECT workspace_id, binding_id
        FROM workspace.whatsapp_inbound_routing
       WHERE phone_number_id = p_phone_number_id
    $$;

    -- Lock down + hand EXECUTE to the app role only (revoke the implicit PUBLIC grant).
    REVOKE ALL ON FUNCTION workspace.resolve_voice_routing(text)    FROM PUBLIC;
    REVOKE ALL ON FUNCTION workspace.resolve_whatsapp_routing(text) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION workspace.resolve_voice_routing(text)    TO agentworkspace_app;
    GRANT EXECUTE ON FUNCTION workspace.resolve_whatsapp_routing(text) TO agentworkspace_app;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS workspace.resolve_voice_routing(text);
    DROP FUNCTION IF EXISTS workspace.resolve_whatsapp_routing(text);
    DROP POLICY IF EXISTS voice_inbound_routing_ws    ON workspace.voice_inbound_routing;
    DROP POLICY IF EXISTS whatsapp_inbound_routing_ws ON workspace.whatsapp_inbound_routing;
    ALTER TABLE workspace.voice_inbound_routing    NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE workspace.voice_inbound_routing    DISABLE  ROW LEVEL SECURITY;
    ALTER TABLE workspace.whatsapp_inbound_routing NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE workspace.whatsapp_inbound_routing DISABLE  ROW LEVEL SECURITY;
  `);
};
