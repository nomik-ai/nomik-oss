// 🟡 INFRASTRUCTURE LAYER — UUID-direct rewrite of sandbox-schema RLS policies (P0-2 sweep).
//
// Companion to workspaces-api migrations 143 + 144 + agents-api 018. Rewrites the sandbox
// schema's text-cast policies so the planner can use UUID indexes — most importantly
// idx_sandbox_sessions_workspace_created (which migration 010 added precisely for the
// listAgents() hot path; today the policy's text-cast prevents the planner from picking it).
//
// Affected:
//   - sandbox.sandbox_sessions (4 policies)
//   - sandbox.sandboxes        (4 policies)
//   - sandbox.hire_requests    (4 policies)
//
// Pattern: `(workspace_id)::text = current_setting('app.current_workspace', true)`
//        → `workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid`

exports.up = async function (pool) {
  return pool.query(`
    -- ── sandbox.sandbox_sessions ────────────────────────────────────────────
    -- Per-listAgents() hot path. Today's text-cast prevents the planner from using
    -- idx_sandbox_sessions_workspace_created (composite (workspace_id, created_at)).
    DROP POLICY IF EXISTS sandbox_sessions_select ON sandbox.sandbox_sessions;
    DROP POLICY IF EXISTS sandbox_sessions_insert ON sandbox.sandbox_sessions;
    DROP POLICY IF EXISTS sandbox_sessions_update ON sandbox.sandbox_sessions;
    DROP POLICY IF EXISTS sandbox_sessions_delete ON sandbox.sandbox_sessions;

    CREATE POLICY sandbox_sessions_select ON sandbox.sandbox_sessions FOR SELECT
      USING (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY sandbox_sessions_insert ON sandbox.sandbox_sessions FOR INSERT
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY sandbox_sessions_update ON sandbox.sandbox_sessions FOR UPDATE
      USING      (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid)
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY sandbox_sessions_delete ON sandbox.sandbox_sessions FOR DELETE
      USING (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);

    -- ── sandbox.sandboxes ───────────────────────────────────────────────────
    DROP POLICY IF EXISTS sandboxes_select ON sandbox.sandboxes;
    DROP POLICY IF EXISTS sandboxes_insert ON sandbox.sandboxes;
    DROP POLICY IF EXISTS sandboxes_update ON sandbox.sandboxes;
    DROP POLICY IF EXISTS sandboxes_delete ON sandbox.sandboxes;

    CREATE POLICY sandboxes_select ON sandbox.sandboxes FOR SELECT
      USING (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY sandboxes_insert ON sandbox.sandboxes FOR INSERT
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY sandboxes_update ON sandbox.sandboxes FOR UPDATE
      USING      (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid)
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY sandboxes_delete ON sandbox.sandboxes FOR DELETE
      USING (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);

    -- ── sandbox.hire_requests ───────────────────────────────────────────────
    DROP POLICY IF EXISTS hire_requests_select ON sandbox.hire_requests;
    DROP POLICY IF EXISTS hire_requests_insert ON sandbox.hire_requests;
    DROP POLICY IF EXISTS hire_requests_update ON sandbox.hire_requests;
    DROP POLICY IF EXISTS hire_requests_delete ON sandbox.hire_requests;

    CREATE POLICY hire_requests_select ON sandbox.hire_requests FOR SELECT
      USING (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY hire_requests_insert ON sandbox.hire_requests FOR INSERT
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY hire_requests_update ON sandbox.hire_requests FOR UPDATE
      USING      (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid)
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY hire_requests_delete ON sandbox.hire_requests FOR DELETE
      USING (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    -- Restore text-cast policies for all 12.
    DROP POLICY IF EXISTS sandbox_sessions_select ON sandbox.sandbox_sessions;
    DROP POLICY IF EXISTS sandbox_sessions_insert ON sandbox.sandbox_sessions;
    DROP POLICY IF EXISTS sandbox_sessions_update ON sandbox.sandbox_sessions;
    DROP POLICY IF EXISTS sandbox_sessions_delete ON sandbox.sandbox_sessions;
    CREATE POLICY sandbox_sessions_select ON sandbox.sandbox_sessions FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY sandbox_sessions_insert ON sandbox.sandbox_sessions FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY sandbox_sessions_update ON sandbox.sandbox_sessions FOR UPDATE
      USING      (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY sandbox_sessions_delete ON sandbox.sandbox_sessions FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    DROP POLICY IF EXISTS sandboxes_select ON sandbox.sandboxes;
    DROP POLICY IF EXISTS sandboxes_insert ON sandbox.sandboxes;
    DROP POLICY IF EXISTS sandboxes_update ON sandbox.sandboxes;
    DROP POLICY IF EXISTS sandboxes_delete ON sandbox.sandboxes;
    CREATE POLICY sandboxes_select ON sandbox.sandboxes FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY sandboxes_insert ON sandbox.sandboxes FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY sandboxes_update ON sandbox.sandboxes FOR UPDATE
      USING      (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY sandboxes_delete ON sandbox.sandboxes FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    DROP POLICY IF EXISTS hire_requests_select ON sandbox.hire_requests;
    DROP POLICY IF EXISTS hire_requests_insert ON sandbox.hire_requests;
    DROP POLICY IF EXISTS hire_requests_update ON sandbox.hire_requests;
    DROP POLICY IF EXISTS hire_requests_delete ON sandbox.hire_requests;
    CREATE POLICY hire_requests_select ON sandbox.hire_requests FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY hire_requests_insert ON sandbox.hire_requests FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY hire_requests_update ON sandbox.hire_requests FOR UPDATE
      USING      (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY hire_requests_delete ON sandbox.hire_requests FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));
  `);
};
