// 🟡 INFRASTRUCTURE LAYER — next-UX P4 frame 22 (slice A3a): resolve an external agent's brain endpoint.
//
// When agents-api provisions a session for an engine='external' agent (StartAgentUseCase, A3b), it must
// hand runtime-api the brain's HTTPS endpoint (runtime-api is on a DIFFERENT db — sandbox_service — so it
// can't read the binding itself). The binding lives in `workspace.external_agent` (workspaces-api mig 211)
// under FORCE RLS; the agents-api app role has no direct SELECT on it. This SECURITY DEFINER function reads
// it cross-schema — exactly the org_fleet_rollup pattern (mig 029): owner = superuser → bypasses RLS, and
// the function GATES on an explicit workspace match so it can never leak another tenant's endpoint.
//
// Returns endpoint_url IFF the binding exists, is `active`, AND belongs to p_workspace — else NULL
// (the caller fails closed: no endpoint → no external session). A revoked/cross-workspace/absent binding
// is indistinguishable (all → NULL), so this never enumerates.
//
// 🔑 Lives in an AGENTS-API migration (not workspaces-api): workspace.external_agent is in the SAME db
// (agentworkspace_auth, the `workspace` schema), and agents-api migrates LAST (accounts → workspaces →
// agents), so the table exists when check_function_bodies validates this body. Keeps the binding-read
// in-lane — no cross-lane workspaces-api migration. Additive + idempotent + reversible.

exports.up = async (db) => {
  await db.query(`
    CREATE OR REPLACE FUNCTION agent.external_binding_endpoint(p_binding_id UUID, p_workspace UUID)
      RETURNS TEXT
      LANGUAGE plpgsql
      STABLE
      SECURITY DEFINER
      SET search_path = workspace, agent, pg_temp
    AS $fn$
    DECLARE
      v_url TEXT;
    BEGIN
      -- Workspace-gated read; status='active' excludes pending/revoked. NULL on any miss → caller fails closed.
      SELECT endpoint_url INTO v_url
        FROM workspace.external_agent
       WHERE id = p_binding_id
         AND workspace_id = p_workspace
         AND status = 'active';
      RETURN v_url;
    END
    $fn$;

    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT EXECUTE ON FUNCTION agent.external_binding_endpoint(UUID, UUID) TO agentworkspace_app;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async (db) => {
  await db.query(`DROP FUNCTION IF EXISTS agent.external_binding_endpoint(UUID, UUID);`);
};
