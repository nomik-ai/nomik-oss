// 🟡 INFRASTRUCTURE LAYER — UUID-direct rewrite of agent-schema RLS policies (P0-2 sweep).
//
// Companion to workspaces-api migration 143 (keystone) + 144 (workspaces-api sweep).
// Rewrites the agent schema's text-cast policies to use UUID-direct comparison so the
// planner can use UUID indexes on workspace_id (idx_agents_workspace_id, etc).
//
// Affected:
//   - agent.agents (4 policies: SELECT, INSERT, UPDATE, DELETE)
//   - agent.persona_change_log (2 policies: SELECT, INSERT)
//
// Pattern: `(col)::text = current_setting('guc', true)` → `col = nullif(current_setting('guc', true), '')::uuid`.

exports.up = async function (pool) {
  return pool.query(`
    -- ── agent.agents ────────────────────────────────────────────────────────
    DROP POLICY IF EXISTS agents_select ON agent.agents;
    DROP POLICY IF EXISTS agents_insert ON agent.agents;
    DROP POLICY IF EXISTS agents_update ON agent.agents;
    DROP POLICY IF EXISTS agents_delete ON agent.agents;

    CREATE POLICY agents_select ON agent.agents FOR SELECT
      USING (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY agents_insert ON agent.agents FOR INSERT
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY agents_update ON agent.agents FOR UPDATE
      USING      (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid)
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY agents_delete ON agent.agents FOR DELETE
      USING (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);

    -- ── agent.persona_change_log ────────────────────────────────────────────
    DROP POLICY IF EXISTS persona_change_log_select ON agent.persona_change_log;
    DROP POLICY IF EXISTS persona_change_log_insert ON agent.persona_change_log;

    CREATE POLICY persona_change_log_select ON agent.persona_change_log FOR SELECT
      USING (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
    CREATE POLICY persona_change_log_insert ON agent.persona_change_log FOR INSERT
      WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid);
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS agents_select ON agent.agents;
    DROP POLICY IF EXISTS agents_insert ON agent.agents;
    DROP POLICY IF EXISTS agents_update ON agent.agents;
    DROP POLICY IF EXISTS agents_delete ON agent.agents;

    CREATE POLICY agents_select ON agent.agents FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY agents_insert ON agent.agents FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY agents_update ON agent.agents FOR UPDATE
      USING      (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY agents_delete ON agent.agents FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    DROP POLICY IF EXISTS persona_change_log_select ON agent.persona_change_log;
    DROP POLICY IF EXISTS persona_change_log_insert ON agent.persona_change_log;

    CREATE POLICY persona_change_log_select ON agent.persona_change_log FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY persona_change_log_insert ON agent.persona_change_log FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
  `);
};
