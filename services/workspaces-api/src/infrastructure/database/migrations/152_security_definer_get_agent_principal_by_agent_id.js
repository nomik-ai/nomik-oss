// 🟡 INFRASTRUCTURE LAYER — SECURITY DEFINER wrapper for the agent-principal lookup
// by agent_id.
//
// Sibling of mig 149 (human read path) and mig 150 (agent write path). Closes
// the LAST chokepoint of the principals-RLS family for the agent-token mint
// flow.
//
// Bug class: `identity.principals` has RLS enabled with `principals_select`
// policy filtering by `(id = current_principal) OR shared-workspace-membership`.
// `runtime-api/src/infrastructure/auth/AgentJwtMinter.resolveAgentPrincipal`
// runs at session-create from a background-mint path with NO operator/principal
// context — `app.current_principal` is unset, so the OR-clause matches nothing
// and the SELECT returns 0 rows for every agent. The minter logs
// "[agent-jwt] no identity.principals row for agent — skipping AGENT_API_TOKEN
// injection" and returns null. Container boots with AGENT_API_TOKEN='', squad
// MCP's index.cjs precondition `if (!AGENT_API_TOKEN) throw` dies immediately,
// mcpServerAsTools retries 3× and gives up. Worker registry never gets the ~30
// squad tools (send_message, board_*, memory_*/knowledge_*/retro, connector_binding_list, workflow_*,
// request_agent, form_group, etc.); session_init reports `tools: 26` (built-ins
// + skills + codegraph + server tools) instead of ~75. Operator observation:
// `tool_search` (BM25) returns no platform tools — accurately,
// because they're absent from the registry. The Anthropic API contract
// (defer_loading + tool_search) works fine; the deferred set is empty because
// upstream registration failed.
//
// Fix mirrors mig 149: a SECURITY DEFINER PL/pgSQL function performs the lookup
// under definer privileges, bypassing RLS for the read path that exists exactly
// to LEARN the principal id.
//
// Same hardening as mig 148/149/150: chown to `postgres` when present.

exports.up = async function (pool) {
  return pool.query(`
    -- Defer body validation so this migration can run before agents-api
    -- 004 (workspace_id FK) + 006 (role column) — fresh-clone full-reset
    -- orders accounts → workspaces → agents → runtime, but this function's
    -- body references agent.agents.role. Off-by-create lets the CREATE
    -- succeed; the body is validated at first call (when agents-api has
    -- caught up). Tightened back to default after the CREATE.
    SET LOCAL check_function_bodies = off;

    CREATE OR REPLACE FUNCTION identity.get_agent_principal_by_agent_id(p_agent_id uuid)
    RETURNS TABLE (principal_id uuid, role text)
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = identity, agent, pg_temp
    AS $fn$
      SELECT p.id, a.role
        FROM identity.principals p
        LEFT JOIN agent.agents a ON a.id = p.agent_id
       WHERE p.agent_id = p_agent_id AND p.type = 'agent'
       LIMIT 1;
    $fn$;

    REVOKE ALL ON FUNCTION identity.get_agent_principal_by_agent_id(uuid) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION identity.get_agent_principal_by_agent_id(uuid) TO agentworkspace_app;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        BEGIN
          EXECUTE 'ALTER FUNCTION identity.get_agent_principal_by_agent_id(uuid) OWNER TO postgres';
          EXECUTE 'GRANT EXECUTE ON FUNCTION identity.get_agent_principal_by_agent_id(uuid) TO agentworkspace_app';
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE NOTICE 'migration 152: chown to postgres skipped (insufficient_privilege — CI''s D50 chown step or production bootstrap completes this)';
        END;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS identity.get_agent_principal_by_agent_id(uuid);
  `);
};
