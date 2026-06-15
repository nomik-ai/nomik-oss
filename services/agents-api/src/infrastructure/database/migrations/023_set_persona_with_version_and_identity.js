// 🟡 INFRASTRUCTURE LAYER — extend agent.set_persona_for_agent for If-Match + identity_text
// (identity-collapse Phase 2b write path).
//
// Mig 015 wrote the persona JSONB only. Phase 2a added identity_text + persona_version
// columns (mig 021). Phase 2b makes the PATCH path atomically:
//   1. Validate the caller's If-Match against current persona_version (optional —
//      legacy callers pass NULL to opt out; future callers SHOULD send it to catch
//      silent concurrent clobbers between UI saves and conversational persona_update).
//   2. Optionally update identity_text (a separate column from persona JSONB).
//   3. Bump persona_version atomically with the patch, so the next reader sees
//      the new ETag and a subsequent If-Match against the OLD version fails fast.
//
// Drop + CREATE because we're changing the function signature. callers in
// services/workspaces-api/src/presentation/routes/agentRuntimeRoutes.ts and
// agent-runtime/mcp-agent-server (via the HTTP PATCH) are updated in this same commit.
//
// Body-validation note: this function references agent.agents.identity_text +
// persona_version (columns added by mig 021 in the same service). Same-service
// migration order is sequential (021 → 023), so SET LOCAL check_function_bodies = off
// is NOT required here.

exports.up = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS agent.set_persona_for_agent(UUID, JSONB, BOOLEAN);

    CREATE FUNCTION agent.set_persona_for_agent(
      p_agent_id           UUID,
      p_patch              JSONB,
      p_replace            BOOLEAN DEFAULT FALSE,
      p_identity_text      TEXT    DEFAULT NULL,
      p_set_identity_text  BOOLEAN DEFAULT FALSE,
      p_expected_version   INT     DEFAULT NULL
    )
    RETURNS JSONB
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = agent, pg_temp
    AS $$
    DECLARE
      wid              UUID;
      current_version  INT;
      result_persona   JSONB;
      result_identity  TEXT;
      result_version   INT;
    BEGIN
      wid := agent.workspace_for_agent(p_agent_id);
      IF wid IS NULL THEN
        RETURN NULL;
      END IF;
      PERFORM set_config('app.current_workspace', wid::text, true);

      -- Optimistic-concurrency If-Match. NULL = no check (legacy caller).
      IF p_expected_version IS NOT NULL THEN
        SELECT persona_version INTO current_version
          FROM agent.agents WHERE id = p_agent_id;
        IF current_version IS NULL THEN
          RETURN NULL;
        END IF;
        IF current_version <> p_expected_version THEN
          -- 40001 (serialization_failure) — the standard "version conflict" signal
          -- the route catches and surfaces as 412 Precondition Failed.
          RAISE EXCEPTION 'persona_version_mismatch: expected % current %',
            p_expected_version, current_version USING ERRCODE = '40001';
        END IF;
      END IF;

      -- Patch persona JSONB + optionally identity_text + bump persona_version atomically.
      IF p_replace THEN
        UPDATE agent.agents SET
          persona         = COALESCE(p_patch, '{}'::jsonb),
          identity_text   = CASE WHEN p_set_identity_text THEN p_identity_text ELSE identity_text END,
          persona_version = persona_version + 1,
          updated_at      = now()
         WHERE id = p_agent_id
         RETURNING persona, identity_text, persona_version
           INTO result_persona, result_identity, result_version;
      ELSE
        UPDATE agent.agents SET
          persona         = COALESCE(persona, '{}'::jsonb) || COALESCE(p_patch, '{}'::jsonb),
          identity_text   = CASE WHEN p_set_identity_text THEN p_identity_text ELSE identity_text END,
          persona_version = persona_version + 1,
          updated_at      = now()
         WHERE id = p_agent_id
         RETURNING persona, identity_text, persona_version
           INTO result_persona, result_identity, result_version;
      END IF;

      -- Mirror the read-side fold from mig 022 so the response carries the new
      -- identity_text + persona_version + kind in one round-trip — saves the
      -- caller a follow-up persona_for_agent call.
      RETURN COALESCE(result_persona, '{}'::jsonb)
        || jsonb_build_object(
             'identity_text',   result_identity,
             'persona_version', result_version,
             'kind',            (SELECT kind FROM agent.agents WHERE id = p_agent_id)
           );
    END
    $$;
    REVOKE ALL ON FUNCTION agent.set_persona_for_agent(UUID, JSONB, BOOLEAN, TEXT, BOOLEAN, INT) FROM PUBLIC;
    DO $grant$ BEGIN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION agent.set_persona_for_agent(UUID, JSONB, BOOLEAN, TEXT, BOOLEAN, INT) TO %I',
        current_user
      );
    END $grant$;
  `);
};

exports.down = async function (pool) {
  // Revert to mig 015's 3-arg signature for back-compat with any rolled-back caller.
  return pool.query(`
    DROP FUNCTION IF EXISTS agent.set_persona_for_agent(UUID, JSONB, BOOLEAN, TEXT, BOOLEAN, INT);

    CREATE OR REPLACE FUNCTION agent.set_persona_for_agent(
      p_agent_id UUID,
      p_patch JSONB,
      p_replace BOOLEAN DEFAULT FALSE
    )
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
      IF wid IS NULL THEN RETURN NULL; END IF;
      PERFORM set_config('app.current_workspace', wid::text, true);
      IF p_replace THEN
        UPDATE agent.agents SET persona = COALESCE(p_patch, '{}'::jsonb), updated_at = now()
         WHERE id = p_agent_id RETURNING persona INTO result;
      ELSE
        UPDATE agent.agents SET persona = COALESCE(persona, '{}'::jsonb) || COALESCE(p_patch, '{}'::jsonb), updated_at = now()
         WHERE id = p_agent_id RETURNING persona INTO result;
      END IF;
      RETURN result;
    END
    $$;
  `);
};
