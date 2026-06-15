// 🟡 INFRASTRUCTURE LAYER — fold `tags` into agent.persona_for_agent for peer
// routing (identity-collapse Phase 3).
//
// Mig 022 folded identity_text + persona_version + kind into the persona JSON.
// Phase 3's ChannelService.matchExperts now scores peers on role + identity_text
// + tags (replacing the dropped p.expertise / p.contactFor fields from mig 021).
// tags lives in a separate column (jsonb array). Fold it into the persona JSON
// so the worker's persona-fetch picks it up with zero route or registry-blob
// changes — matchExperts reads it from roster.personaOf via the AGENT_REGISTRY
// sync chain.

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION agent.persona_for_agent(p_agent_id UUID)
    RETURNS JSONB
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = agent, pg_temp
    AS $$
    DECLARE
      wid    UUID;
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
               'identity_text',   identity_text,
               'persona_version', persona_version,
               'kind',            kind,
               'tags',            COALESCE(tags, '[]'::jsonb)
             )
      INTO result
      FROM agent.agents
      WHERE id = p_agent_id;
      RETURN result;
    END
    $$;
  `);
};

exports.down = async function (pool) {
  // Revert to mig 022 shape (no tags fold). Functionally compatible —
  // matchExperts just stops scoring on tags.
  return pool.query(`
    CREATE OR REPLACE FUNCTION agent.persona_for_agent(p_agent_id UUID)
    RETURNS JSONB
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = agent, pg_temp
    AS $$
    DECLARE
      wid    UUID;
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
               'identity_text',   identity_text,
               'persona_version', persona_version,
               'kind',            kind
             )
      INTO result
      FROM agent.agents
      WHERE id = p_agent_id;
      RETURN result;
    END
    $$;
  `);
};
