// 🟡 INFRASTRUCTURE LAYER — next-UX P5 (gap fix): org cross-workspace views must exclude ARCHIVED
// (soft-deleted) workspaces.
//
// Two related gaps in the org-home reads:
//   1. org_cost_rollup (mig 215) joined workspace.workspaces with no is_archived filter, so a
//      workspace the user "deleted" (soft-archive) still showed in the org spend roll-up and inflated
//      the totals — inconsistent with every other workspace list, which filters is_archived = false.
//   2. A lazy solo-org whose only workspace was hard-erased (GDPR) or archived became a permanent
//      "turn on" phantom on the org-home, because listPromotableForUser had no "has a live workspace"
//      filter. The FORCE-RLS fence hides workspace.workspaces from a direct accounts-api read, so the
//      promotable-list query can't EXISTS-check it itself — this adds a membership-gated SECDEF
//      predicate (the mig 215 / mig 029 pattern) that accounts-api can EXECUTE.
//
// org_id stays metadata only — read as a plain filter, never an RLS predicate. Additive + idempotent +
// reversible.

exports.up = async function (pool) {
  return pool.query(`
    -- (1) Cost roll-up: exclude archived workspaces (CREATE OR REPLACE — same signature as mig 215).
    CREATE OR REPLACE FUNCTION workspace.org_cost_rollup(p_org_id UUID, p_caller_user UUID)
      RETURNS TABLE(workspace_id UUID, workspace_name TEXT, cost_usd_cents BIGINT, tokens_in BIGINT, tokens_out BIGINT)
      LANGUAGE plpgsql
      STABLE
      SECURITY DEFINER
      SET search_path = workspace, identity, pg_temp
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
               COALESCE(round(sum(cr.cost_usd) * 100), 0)::bigint,
               COALESCE(sum(cr.tokens_in), 0)::bigint,
               COALESCE(sum(cr.tokens_out), 0)::bigint
          FROM workspace.workspaces w
          LEFT JOIN workspace.cost_rollup cr ON cr.workspace_id = w.id
         WHERE w.org_id = p_org_id AND w.is_archived = false   -- ← gap fix: drop soft-deleted workspaces
         GROUP BY w.id, w.name
         ORDER BY 3 DESC, w.name;
    END
    $fn$;

    -- (2) "Does this org still have a live (non-archived) workspace?" — membership-gated so it's safe to
    -- call from anywhere; returns false for a non-member or an org with zero live workspaces. Used by
    -- listPromotableForUser to hide dangling lazy solo-orgs (their workspace deleted/archived).
    CREATE OR REPLACE FUNCTION workspace.org_has_active_workspace(p_org_id UUID, p_caller_user UUID)
      RETURNS boolean
      LANGUAGE plpgsql
      STABLE
      SECURITY DEFINER
      SET search_path = workspace, identity, pg_temp
    AS $fn$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM identity.organization_member m
          JOIN identity.principals p ON p.id = m.principal_id
         WHERE m.org_id = p_org_id AND p.user_id = p_caller_user AND p.type = 'human'
      ) THEN
        RETURN false;
      END IF;
      RETURN EXISTS (
        SELECT 1 FROM workspace.workspaces w
         WHERE w.org_id = p_org_id AND w.is_archived = false
      );
    END
    $fn$;

    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT EXECUTE ON FUNCTION workspace.org_cost_rollup(UUID, UUID) TO agentworkspace_app;
        GRANT EXECUTE ON FUNCTION workspace.org_has_active_workspace(UUID, UUID) TO agentworkspace_app;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS workspace.org_has_active_workspace(UUID, UUID);
    -- restore the mig-215 cost roll-up (without the is_archived filter)
    CREATE OR REPLACE FUNCTION workspace.org_cost_rollup(p_org_id UUID, p_caller_user UUID)
      RETURNS TABLE(workspace_id UUID, workspace_name TEXT, cost_usd_cents BIGINT, tokens_in BIGINT, tokens_out BIGINT)
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = workspace, identity, pg_temp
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
               COALESCE(round(sum(cr.cost_usd) * 100), 0)::bigint,
               COALESCE(sum(cr.tokens_in), 0)::bigint,
               COALESCE(sum(cr.tokens_out), 0)::bigint
          FROM workspace.workspaces w
          LEFT JOIN workspace.cost_rollup cr ON cr.workspace_id = w.id
         WHERE w.org_id = p_org_id
         GROUP BY w.id, w.name
         ORDER BY 3 DESC, w.name;
    END
    $fn$;
  `);
};
