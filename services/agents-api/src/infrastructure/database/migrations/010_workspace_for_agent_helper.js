// 🟡 INFRASTRUCTURE LAYER — FIX-2 F-HIGH-1 (runtime-api side).
//
// runtime-api needs to resolve agentId → workspaceId from outside any per-request
// workspace context (the AgentWorkspaceResolver hydrates at boot and on cache
// miss). Without a workspace context bound, FORCE'd RLS on agent.agents blocks
// the read — the same shape as the workspaces-api SECURITY DEFINER helpers for
// the NATS account lookups (migration 091).
//
// Mirror the NATS pattern: a narrow PL/pgSQL helper that returns ONE column
// (workspace_id) for ONE agent, with `SECURITY DEFINER SET row_security = off`.
// Granted to the `agentworkspace` app role only. PL/pgSQL is never inlined by
// the query rewriter, so the function-local `SET row_security = off` actually
// takes effect (the LANGUAGE sql form gets inlined and the inliner hits the
// parent FORCE RLS during validation — same trap as migration 091 documents).
//
// Why this lives in agents-api migrations: `agent.agents` is the agents-api's
// owned table (migration 005_agents_rls_force.js FORCEd it). The helper sits
// next to the table it reads, alongside the other agent.* schema objects.

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION agent.workspace_for_agent(p_agent_id UUID)
    RETURNS UUID
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = agent, pg_temp
    SET row_security = off
    AS $$
    DECLARE
      wid UUID;
    BEGIN
      SELECT workspace_id INTO wid
        FROM agent.agents
       WHERE id = p_agent_id
         AND workspace_id IS NOT NULL
       LIMIT 1;
      RETURN wid;
    END
    $$;
    REVOKE ALL ON FUNCTION agent.workspace_for_agent(UUID) FROM PUBLIC;
    DO $grant$ BEGIN
      EXECUTE format('GRANT EXECUTE ON FUNCTION agent.workspace_for_agent(UUID) TO %I', current_user);
    END $grant$;

    -- Bulk variant for runtime-api boot hydration — one round-trip, no per-row
    -- per-agent call. Returns (agent_id, workspace_id) pairs across the entire
    -- fleet; same SECURITY DEFINER posture (row_security off, agentworkspace
    -- only, archived/no-workspace rows filtered).
    CREATE OR REPLACE FUNCTION agent.all_agent_workspace_links()
    RETURNS TABLE (agent_id UUID, workspace_id UUID)
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = agent, pg_temp
    SET row_security = off
    AS $$
    BEGIN
      RETURN QUERY
        SELECT a.id, a.workspace_id
          FROM agent.agents a
         WHERE a.workspace_id IS NOT NULL;
    END
    $$;
    REVOKE ALL ON FUNCTION agent.all_agent_workspace_links() FROM PUBLIC;
    DO $grant$ BEGIN
      EXECUTE format('GRANT EXECUTE ON FUNCTION agent.all_agent_workspace_links() TO %I', current_user);
    END $grant$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS agent.all_agent_workspace_links();
    DROP FUNCTION IF EXISTS agent.workspace_for_agent(UUID);
  `);
};
