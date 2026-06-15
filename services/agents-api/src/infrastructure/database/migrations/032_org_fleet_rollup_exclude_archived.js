// 🟡 INFRASTRUCTURE LAYER — next-UX P5 (gap fix): the org-home FLEET roll-up must exclude ARCHIVED
// (soft-deleted) workspaces — the symmetric fix to workspaces-api mig 227 for org_cost_rollup.
//
// org.org_fleet_rollup (mig 029) joined workspace.workspaces with no is_archived filter, so a workspace
// the user "deleted" still appeared in the org-home "Agents by workspace" list and its agents inflated
// the org agent counts — inconsistent with every other workspace list (all filter is_archived = false).
//
// CREATE OR REPLACE with the same signature; org_id stays metadata only. Additive + idempotent + reversible.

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
      IF NOT EXISTS (
        SELECT 1 FROM identity.organization_member m
          JOIN identity.principals p ON p.id = m.principal_id
         WHERE m.org_id = p_org_id AND p.user_id = p_caller_user AND p.type = 'human'
      ) THEN
        RETURN;
      END IF;

      RETURN QUERY
        SELECT w.id, w.name::text,
               count(a.id)::bigint,
               count(a.id) FILTER (WHERE a.status = 'active')::bigint
          FROM workspace.workspaces w
          LEFT JOIN agent.agents a ON a.workspace_id = w.id
         WHERE w.org_id = p_org_id AND w.is_archived = false   -- ← gap fix: drop soft-deleted workspaces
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
  // restore the mig-029 body (without the is_archived filter)
  await db.query(`
    CREATE OR REPLACE FUNCTION agent.org_fleet_rollup(p_org_id UUID, p_caller_user UUID)
      RETURNS TABLE(workspace_id UUID, workspace_name TEXT, agent_count BIGINT, active_count BIGINT)
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = agent, workspace, identity, pg_temp
    AS $fn$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM identity.organization_member m
          JOIN identity.principals p ON p.id = m.principal_id
         WHERE m.org_id = p_org_id AND p.user_id = p_caller_user AND p.type = 'human'
      ) THEN
        RETURN;
      END IF;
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
  `);
};
