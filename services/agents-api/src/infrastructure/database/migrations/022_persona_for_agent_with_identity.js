// 🟡 INFRASTRUCTURE LAYER — fold identity_text + persona_version into
// agent.persona_for_agent (identity-collapse Phase 2 read path).
//
// Mig 021 added the identity_text + persona_version columns. The SECDEF
// helper in mig 013 returned just `persona` JSONB; consumers (the worker's
// render-persona + the GET /v1/.../persona route) need the new columns too.
// Re-CREATE the helper to fold them INTO the returned JSON object — the
// route's response shape (`{data:{agentId, persona}}`) stays unchanged;
// `persona.identity_text` + `persona.persona_version` become first-class
// keys the worker reads at boot.
//
// This is a READ-side projection. WRITES still go through set_persona_for_agent
// (mig 015) which only touches the persona JSONB column — identity_text/
// persona_version writes are the Phase 2b PATCH path (separate commit).

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION agent.persona_for_agent(p_agent_id UUID)
    RETURNS JSONB
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = agent, pg_temp
    AS $$
    DECLARE
      wid UUID;
      result JSONB;
    BEGIN
      wid := agent.workspace_for_agent(p_agent_id);
      IF wid IS NULL THEN
        RETURN NULL;
      END IF;
      PERFORM set_config('app.current_workspace', wid::text, true);
      SELECT
        COALESCE(persona, '{}'::jsonb)
          || jsonb_build_object(
               'identity_text', identity_text,
               'persona_version', persona_version,
               'kind', kind
             )
      INTO result
      FROM agent.agents
      WHERE id = p_agent_id;
      RETURN result;
    END
    $$;
    REVOKE ALL ON FUNCTION agent.persona_for_agent(UUID) FROM PUBLIC;
    DO $grant$ BEGIN
      EXECUTE format('GRANT EXECUTE ON FUNCTION agent.persona_for_agent(UUID) TO %I', current_user);
    END $grant$;
  `);
};

exports.down = async function (pool) {
  // Revert to the mig 013 shape (persona JSONB only) so older consumers that
  // don't tolerate the extra keys still work after downgrade.
  return pool.query(`
    CREATE OR REPLACE FUNCTION agent.persona_for_agent(p_agent_id UUID)
    RETURNS JSONB
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = agent, pg_temp
    AS $$
    DECLARE
      wid UUID;
      p JSONB;
    BEGIN
      wid := agent.workspace_for_agent(p_agent_id);
      IF wid IS NULL THEN
        RETURN NULL;
      END IF;
      PERFORM set_config('app.current_workspace', wid::text, true);
      SELECT COALESCE(persona, '{}'::jsonb) INTO p FROM agent.agents WHERE id = p_agent_id;
      RETURN p;
    END
    $$;
  `);
};
