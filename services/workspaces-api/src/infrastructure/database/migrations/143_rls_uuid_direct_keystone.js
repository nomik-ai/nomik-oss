// 🟡 INFRASTRUCTURE LAYER — UUID-direct rewrite of KEYSTONE RLS policies.
//
// Live PG audit (2026-05-28, deep-pass) found migration 140's `workspaces_select_membership`
// EXISTS subquery still seq-scans `workspace_members` because that table's OWN policies are
// text-cast — preventing the planner from using `uniq_workspace_principal (workspace_id,
// principal_id)`. Result: migration 140 delivers only ~50% of its planned win.
//
// This migration fixes the keystone: `workspace_members` (4 policies) + the remaining
// text-cast policies on `workspace.workspaces` (UPDATE, DELETE — the SELECT path was already
// fixed in mig 140). Rewriting these two tables unlocks the index path for every
// list-workspaces / get-membership query on the request hot path.
//
// The pattern: `(col)::text = current_setting('guc', true)` defeats the planner because
// text-casting a UUID-typed column produces an expression-typed predicate the index can't
// satisfy. `col = nullif(current_setting('guc', true), '')::uuid` keeps both sides UUID
// → indexable, with NULLIF guarding the unset-GUC case (would error on `''::uuid` otherwise).
//
// The remaining 79 text-cast policies (audit count 83 total - 4 in this migration) are a
// "scaling cliff" — invisible today (small tables), big when tenants grow. Tracked as a
// follow-up sweep migration; intentionally separated to keep this one tightly scoped to
// the hot path.

exports.up = async function (pool) {
  return pool.query(`
    -- ── workspace.workspace_members ─────────────────────────────────────────
    -- Affects every authenticated request that touches workspaces via EXISTS,
    -- every membership check, and the mig 140 _membership subquery.
    DROP POLICY IF EXISTS workspace_members_select ON workspace.workspace_members;
    DROP POLICY IF EXISTS workspace_members_insert ON workspace.workspace_members;
    DROP POLICY IF EXISTS workspace_members_update ON workspace.workspace_members;
    DROP POLICY IF EXISTS workspace_members_delete ON workspace.workspace_members;

    CREATE POLICY workspace_members_select ON workspace.workspace_members FOR SELECT
      USING (
        workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid
        OR principal_id = nullif(current_setting('app.current_principal', true), '')::uuid
      );

    CREATE POLICY workspace_members_insert ON workspace.workspace_members FOR INSERT
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);

    CREATE POLICY workspace_members_update ON workspace.workspace_members FOR UPDATE
      USING      (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid)
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);

    CREATE POLICY workspace_members_delete ON workspace.workspace_members FOR DELETE
      USING (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);

    -- ── workspace.workspaces (UPDATE + DELETE only — SELECT was fixed in mig 140) ──
    DROP POLICY IF EXISTS workspaces_update ON workspace.workspaces;
    DROP POLICY IF EXISTS workspaces_delete ON workspace.workspaces;

    CREATE POLICY workspaces_update ON workspace.workspaces FOR UPDATE
      USING      (id = nullif(current_setting('app.current_workspace', true), '')::uuid)
      WITH CHECK (id = nullif(current_setting('app.current_workspace', true), '')::uuid);

    CREATE POLICY workspaces_delete ON workspace.workspaces FOR DELETE
      USING (id = nullif(current_setting('app.current_workspace', true), '')::uuid);
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    -- Restore the prior text-cast policies (migrations 007 / 090 patterns).
    DROP POLICY IF EXISTS workspace_members_select ON workspace.workspace_members;
    DROP POLICY IF EXISTS workspace_members_insert ON workspace.workspace_members;
    DROP POLICY IF EXISTS workspace_members_update ON workspace.workspace_members;
    DROP POLICY IF EXISTS workspace_members_delete ON workspace.workspace_members;

    CREATE POLICY workspace_members_select ON workspace.workspace_members FOR SELECT
      USING (
        workspace_id::text = current_setting('app.current_workspace', true)
        OR principal_id::text = current_setting('app.current_principal', true)
      );
    CREATE POLICY workspace_members_insert ON workspace.workspace_members FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY workspace_members_update ON workspace.workspace_members FOR UPDATE
      USING      (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY workspace_members_delete ON workspace.workspace_members FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    DROP POLICY IF EXISTS workspaces_update ON workspace.workspaces;
    DROP POLICY IF EXISTS workspaces_delete ON workspace.workspaces;

    CREATE POLICY workspaces_update ON workspace.workspaces FOR UPDATE
      USING      (id::text = current_setting('app.current_workspace', true))
      WITH CHECK (id::text = current_setting('app.current_workspace', true));
    CREATE POLICY workspaces_delete ON workspace.workspaces FOR DELETE
      USING (id::text = current_setting('app.current_workspace', true));
  `);
};
