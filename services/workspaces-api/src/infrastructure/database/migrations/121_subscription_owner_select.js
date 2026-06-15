// 🟡 INFRASTRUCTURE LAYER — fix `requireWorkspacesQuota` blind-spot.
//
// Bug discovered 2026-05-24: `requireWorkspacesQuota` runs at POST /v1/workspaces
// (a CREATE-workspace request — no workspace context is bound at this point).
// It needs to read every subscription the principal's existing workspaces hold
// to compute the best tier (free/pro/enterprise) for the quota ceiling.
//
// Migration 051 enabled FORCE ROW LEVEL SECURITY on billing.subscription with
// a single policy keyed to `app.current_workspace`. Since that GUC is empty at
// quota-check time, the LEFT JOIN to billing.subscription returns ZERO rows
// for EVERY user — so the quota gate always falls back to 'free' tier
// (max_workspaces=1). PAYING CUSTOMERS CANNOT EXCEED 1 WORKSPACE.
//
// Fix: add a SECOND select policy that admits the subscription row when the
// principal owns the workspace it belongs to. Uses `app.current_principal`
// which IS bound by asPrincipal middleware before requireWorkspacesQuota
// runs. The existing workspace-scoped policy stays for the in-workspace
// read paths (billing UI, webhook). Policies are OR'd so either condition
// admits the row.

exports.up = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS subscription_select_by_principal ON billing.subscription;
    CREATE POLICY subscription_select_by_principal ON billing.subscription FOR SELECT
      USING (
        EXISTS (
          SELECT 1 FROM workspace.workspace_members m
          WHERE m.workspace_id = billing.subscription.workspace_id
            AND m.principal_id::text = current_setting('app.current_principal', true)
            AND m.role = 'owner'
        )
      );
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS subscription_select_by_principal ON billing.subscription;
  `);
};
