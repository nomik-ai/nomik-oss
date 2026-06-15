// 🟡 INFRASTRUCTURE LAYER — FIX-2 P0-1: FORCE Row-Level Security on workspace_members.
//
// Migration 007_workspace_rls_force.js intentionally kept workspace_members at
// ENABLEd-not-FORCEd because the workspaces_select policy reads it via an EXISTS
// subquery under principal context (no current_workspace set), and the old
// per-workspace-only members policy would have blocked that subquery once
// owner-role bypass was removed. The compromise broke the seat-count quota:
// the app role owns workspace_members and bypassed RLS on every SELECT, so
// `SELECT count(*) FROM workspace.workspace_members` returned the GLOBAL count
// across every workspace (= max_seats permanently exceeded on the free tier;
// see docs/qa-reports/api/workspaces-api.md P0-1 and cross-app F4).
//
// Fix:
//   1. Replace the single per-command policy with FOUR per-command policies.
//      SELECT relaxes to allow EITHER (a) the active workspace OR (b) the
//      caller's own principal_id under principal-context-only reads — so the
//      workspaces_select EXISTS subquery still resolves the "list my workspaces"
//      branch even under FORCE.
//      INSERT/UPDATE/DELETE stay strictly workspace-scoped — writes only
//      target the active workspace, never the principal's other memberships.
//   2. FORCE ROW LEVEL SECURITY so the app's owner role is now subject to RLS
//      and the seat-count query is naturally per-workspace.
//
// Per WS-ISO-identity-tenancy-isolation §3 (FORCE RLS contract) + D6 (one PG +
// RLS) + D7 (multi-owner workspace membership) + D8 (unified principal model:
// every authz decision goes through can(); no owner-role bypass).
//
// Migration 042_workspace_autonomy.js demonstrates the same DROP+CREATE pattern.

exports.up = async function (pool) {
  return pool.query(`
    -- Replace the PR2 catch-all policy with per-command policies. The new SELECT
    -- branch supports both contexts the application sets: workspaceContext (the
    -- hot path) and principalContext (the "list my workspaces" / membership
    -- enumeration path that workspaces_select reads via EXISTS).
    DROP POLICY IF EXISTS workspace_members_isolation ON workspace.workspace_members;
    DROP POLICY IF EXISTS workspace_members_select   ON workspace.workspace_members;
    DROP POLICY IF EXISTS workspace_members_insert   ON workspace.workspace_members;
    DROP POLICY IF EXISTS workspace_members_update   ON workspace.workspace_members;
    DROP POLICY IF EXISTS workspace_members_delete   ON workspace.workspace_members;

    CREATE POLICY workspace_members_select ON workspace.workspace_members FOR SELECT
      USING (
        workspace_id::text = current_setting('app.current_workspace', true)
        OR principal_id::text = current_setting('app.current_principal', true)
      );

    CREATE POLICY workspace_members_insert ON workspace.workspace_members FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    CREATE POLICY workspace_members_update ON workspace.workspace_members FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    CREATE POLICY workspace_members_delete ON workspace.workspace_members FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    ALTER TABLE workspace.workspace_members FORCE ROW LEVEL SECURITY;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspace_members NO FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS workspace_members_select ON workspace.workspace_members;
    DROP POLICY IF EXISTS workspace_members_insert ON workspace.workspace_members;
    DROP POLICY IF EXISTS workspace_members_update ON workspace.workspace_members;
    DROP POLICY IF EXISTS workspace_members_delete ON workspace.workspace_members;
    CREATE POLICY workspace_members_isolation ON workspace.workspace_members
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
  `);
};
