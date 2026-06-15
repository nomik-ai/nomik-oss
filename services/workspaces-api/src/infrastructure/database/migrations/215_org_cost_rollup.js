// 🟡 INFRASTRUCTURE LAYER — next-UX P5 (M4): the org-home COST roll-up reader (IMPLEMENTATION-PLAN §111).
//
// The org-home dashboard answers "what is this org spending, by workspace?" — a CROSS-WORKSPACE read
// that the per-workspace FORCE-RLS fence would otherwise hide (the app role sees only the current
// workspace). This SECURITY DEFINER function (owner = superuser → bypasses RLS, the member-directory
// mig-204 pattern) does it, gated by ORG MEMBERSHIP: it returns rows only when the caller is a member
// of the org. accounts-api owns the org-home route (`GET /v1/organizations/:id/cost`) and EXECUTEs this
// function (it has USAGE on the workspace schema); the function lives HERE because check_function_bodies
// validates the body at CREATE time, so it must be created where workspace.cost_rollup exists — and
// identity.organization_member too (accounts-api migrates first, so both are present).
//
// org_id stays metadata only — this reads it as a plain filter, never as an RLS predicate. Additive +
// idempotent + reversible.

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION workspace.org_cost_rollup(p_org_id UUID, p_caller_user UUID)
      RETURNS TABLE(workspace_id UUID, workspace_name TEXT, cost_usd_cents BIGINT, tokens_in BIGINT, tokens_out BIGINT)
      LANGUAGE plpgsql
      STABLE
      SECURITY DEFINER
      SET search_path = workspace, identity, pg_temp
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

      -- Per-workspace spend across the org's workspaces (LEFT JOIN → a workspace with no cost → 0).
      -- cost in CENTS (cost_usd is NUMERIC; ×100 + round → integer, no float drift — like the goal rollup).
      RETURN QUERY
        SELECT w.id, w.name::text,   -- workspaces.name is VARCHAR; the OUT column is TEXT → cast to match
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

    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT EXECUTE ON FUNCTION workspace.org_cost_rollup(UUID, UUID) TO agentworkspace_app;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP FUNCTION IF EXISTS workspace.org_cost_rollup(UUID, UUID);`);
};
