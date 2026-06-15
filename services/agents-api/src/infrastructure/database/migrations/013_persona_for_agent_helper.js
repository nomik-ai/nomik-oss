// 🟡 INFRASTRUCTURE LAYER — backend persona fetch (D-PERS-1..3 of AGENT-RUNTIME-REFERENCE.md §17).
//
// Each agent container's render-persona stage fetches THIS agent's persona from agents-api at
// boot via workspaces-api (the worker's already-trusted endpoint, AGENT_API_TOKEN). That makes
// agents-api the SINGLE SOURCE OF TRUTH (D-PERS-1) and stops the env-injected AGENT_PERSONA from
// being the only delivery (which froze persona at session-create — a console UI edit didn't
// reach the running worker until recreate).
//
// Same SECURITY DEFINER posture as the sibling helpers (workspace_for_agent, personas_for_workspace):
// PL/pgSQL with PERFORM set_config('app.current_workspace', ...) so FORCE RLS lets the read through.
// Granted to the agentworkspace app role only.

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
      p JSONB;
    BEGIN
      -- Resolve workspace_id via the sibling helper — it has row_security=off in its proconfig
      -- which works for the PK-lookup shape but DOES NOT generalize (see personas_for_workspace,
      -- which had to PERFORM set_config to satisfy FORCE RLS on a policy-column predicate).
      wid := agent.workspace_for_agent(p_agent_id);
      IF wid IS NULL THEN
        RETURN NULL;
      END IF;
      -- With workspace_id known, satisfy the RLS policy (workspace_id = current_setting(...))
      -- locally so the persona read goes through naturally.
      PERFORM set_config('app.current_workspace', wid::text, true);
      SELECT COALESCE(persona, '{}'::jsonb) INTO p FROM agent.agents WHERE id = p_agent_id;
      RETURN p;
    END
    $$;
    REVOKE ALL ON FUNCTION agent.persona_for_agent(UUID) FROM PUBLIC;
    DO $grant$ BEGIN
      EXECUTE format('GRANT EXECUTE ON FUNCTION agent.persona_for_agent(UUID) TO %I', current_user);
    END $grant$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS agent.persona_for_agent(UUID);
  `);
};
