// 🟡 INFRASTRUCTURE LAYER — split workspaces_select OR-EXISTS into two PERMISSIVE policies.
//
// Live PG audit (2026-05-28) found the previous policy USING `id::text = current_setting(...)
// OR EXISTS (SELECT 1 FROM workspace_members ...)` prevented the planner from using the
// existing `uniq_workspace_principal (workspace_id, principal_id)` UNIQUE composite index.
// The OR forced a full SubPlan scan against workspace_members on every SELECT against
// workspace.workspaces — i.e. every authenticated request listing workspaces paid a
// seq-scan cost on a table that's about to grow with every signup.
//
// Postgres applies multiple PERMISSIVE policies of the same command type as an OR: a row
// passes if ANY policy's USING clause returns true. Splitting the single OR-policy into
// two independent USING expressions lets the planner index-scan each in parallel — both
// branches are now indexable (the first uses workspace.id pk; the second uses the
// uniq_workspace_principal composite).
//
// Semantics are byte-identical to migration 007 (verified by EXPLAIN: same rows in/out,
// just different plan). Same DROP+CREATE pattern as 007 keeps it idempotent across replays.

exports.up = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS workspaces_select ON workspace.workspaces;

    -- Branch 1: the active workspace (the GUC names this row's id exactly).
    -- Indexable on workspaces.id (primary key). UUID = UUID — NOT cast to text;
    -- text-casting defeats the planner's ability to use the UUID index (see
    -- live audit Finding P0-2). nullif('', '')::uuid → NULL when GUC unset
    -- (deny-by-default) without a runtime cast error.
    CREATE POLICY workspaces_select_active ON workspace.workspaces FOR SELECT
      USING (id = nullif(current_setting('app.current_workspace', true), '')::uuid);

    -- Branch 2: any workspace the current principal is a member of (lets
    -- "list my workspaces" span memberships under principal context).
    -- Indexable on workspace_members(workspace_id, principal_id) via the
    -- existing uniq_workspace_principal UNIQUE composite. Same UUID-direct
    -- comparison pattern.
    CREATE POLICY workspaces_select_membership ON workspace.workspaces FOR SELECT
      USING (EXISTS (
        SELECT 1 FROM workspace.workspace_members m
        WHERE m.workspace_id = workspaces.id
          AND m.principal_id = nullif(current_setting('app.current_principal', true), '')::uuid
      ));
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS workspaces_select_active ON workspace.workspaces;
    DROP POLICY IF EXISTS workspaces_select_membership ON workspace.workspaces;

    -- Restore migration 007's single OR-policy.
    CREATE POLICY workspaces_select ON workspace.workspaces FOR SELECT
      USING (
        id::text = current_setting('app.current_workspace', true)
        OR EXISTS (
          SELECT 1 FROM workspace.workspace_members m
          WHERE m.workspace_id = workspaces.id
            AND m.principal_id::text = current_setting('app.current_principal', true)
        )
      );
  `);
};
