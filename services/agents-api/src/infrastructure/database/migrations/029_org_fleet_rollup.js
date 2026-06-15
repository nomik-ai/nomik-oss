// 🟡 INFRASTRUCTURE LAYER — next-UX P5 (M4): the org-home FLEET roll-up reader (IMPLEMENTATION-PLAN §111).
//
// The org-home's second headline metric (alongside cost): "how many agents, per workspace, across the
// org?" A CROSS-WORKSPACE read the per-workspace FORCE RLS would hide. This SECURITY DEFINER function
// (owner = superuser → bypasses RLS, the org_cost_rollup pattern) does it, GATED ON ORG MEMBERSHIP.
//
// 🔑 It lives in an AGENTS-API migration, not workspaces-api: agent.agents is in the SAME DB
// (agentworkspace_auth, the `agent` schema — agents-api connects there via DB_SEARCH_PATH=agent, there
// is NO separate agentworkspace_agent DB), and agents-api migrates LAST (accounts → workspaces →
// agents), so all three referenced tables — agent.agents, workspace.workspaces, identity.organization_member
// — exist when check_function_bodies validates this body. accounts-api owns the route (it has USAGE on
// the agent schema + EXECUTEs the fn). org_id read as a plain filter, never an RLS predicate.
//
// Additive + idempotent + reversible.

exports.up = async (db) => {
  await db.query(`
    CREATE OR REPLACE FUNCTION agent.org_fleet_rollup(p_org_id UUID, p_caller_user UUID)
      RETURNS TABLE(workspace_id UUID, workspace_name TEXT, agent_count BIGINT, active_count BIGINT)
      LANGUAGE plpgsql
      STABLE
      SECURITY DEFINER
      SET search_path = agent, workspace, identity, pg_temp
    AS $fn$
    BEGIN
      -- Membership gate: only an org member sees the roll-up (else return nothing — no leak).
      IF NOT EXISTS (
        SELECT 1 FROM identity.organization_member m
          JOIN identity.principals p ON p.id = m.principal_id
         WHERE m.org_id = p_org_id AND p.user_id = p_caller_user AND p.type = 'human'
      ) THEN
        RETURN;
      END IF;

      -- Per-workspace agent counts across the org (LEFT JOIN → a workspace with no agents → 0).
      -- workspaces.name is VARCHAR; the OUT column is TEXT → cast ::text (strict result-type match).
      RETURN QUERY
        SELECT w.id, w.name::text,
               count(a.id)::bigint,
               count(a.id) FILTER (WHERE a.status = 'active')::bigint
          FROM workspace.workspaces w
          LEFT JOIN agent.agents a ON a.workspace_id = w.id
         WHERE w.org_id = p_org_id
         GROUP BY w.id, w.name
         ORDER BY count(a.id) DESC, w.name;
    END
    $fn$;

    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT EXECUTE ON FUNCTION agent.org_fleet_rollup(UUID, UUID) TO agentworkspace_app;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async (db) => {
  await db.query(`DROP FUNCTION IF EXISTS agent.org_fleet_rollup(UUID, UUID);`);
};
