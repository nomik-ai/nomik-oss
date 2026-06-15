// 🟡 INFRASTRUCTURE LAYER — count DeepSeek toward fleet readiness.
//
// `workspace.recompute_fleet_status` (migration 102) flips a workspace between
// 'dormant' and 'active' based on whether any ACTIVE LLM connector binding
// exists. Its kind list was ('anthropic','openai','google') and never learned
// about the DeepSeek connector — so a workspace whose ONLY LLM connector is
// DeepSeek stayed 'dormant' forever, and runtime-api's fleet gate 412'd every
// agent ("This workspace has no active LLM provider connection"). That's the
// "agent created but can't come online" symptom.
//
// Fix: CREATE OR REPLACE the function with 'deepseek' added to the kind list,
// then re-run it across all workspaces so any DeepSeek-only workspace flips to
// 'active' immediately. Idempotent; only the kind list changed vs migration 102.

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION workspace.recompute_fleet_status(p_workspace_id UUID)
    RETURNS VOID
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, public, workspace
    AS $recompute$
    DECLARE
      has_llm BOOLEAN;
    BEGIN
      SELECT EXISTS (
        SELECT 1 FROM workspace.connector_binding
         WHERE workspace_id = p_workspace_id
           AND kind IN ('anthropic','openai','google','deepseek')
           AND status = 'active'
      ) INTO has_llm;

      UPDATE workspace.workspaces
         SET fleet_status = CASE WHEN has_llm THEN 'active' ELSE 'dormant' END
       WHERE id = p_workspace_id;
    END
    $recompute$;

    -- Re-evaluate every workspace so existing DeepSeek-only workspaces flip to 'active'.
    SELECT workspace.recompute_fleet_status(id) FROM workspace.workspaces;
  `);
};

exports.down = async function (pool) {
  // Revert to the migration-102 kind list (without deepseek).
  return pool.query(`
    CREATE OR REPLACE FUNCTION workspace.recompute_fleet_status(p_workspace_id UUID)
    RETURNS VOID
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, public, workspace
    AS $recompute$
    DECLARE
      has_llm BOOLEAN;
    BEGIN
      SELECT EXISTS (
        SELECT 1 FROM workspace.connector_binding
         WHERE workspace_id = p_workspace_id
           AND kind IN ('anthropic','openai','google')
           AND status = 'active'
      ) INTO has_llm;

      UPDATE workspace.workspaces
         SET fleet_status = CASE WHEN has_llm THEN 'active' ELSE 'dormant' END
       WHERE id = p_workspace_id;
    END
    $recompute$;

    SELECT workspace.recompute_fleet_status(id) FROM workspace.workspaces;
  `);
};
