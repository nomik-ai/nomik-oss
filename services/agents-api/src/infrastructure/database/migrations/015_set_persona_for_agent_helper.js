// 🟡 INFRASTRUCTURE LAYER — persona-write SECURITY DEFINER helper + audit log.
//
// Backs D-PERS-6/7 (conversational + UI persona editing) and D-PERS-4 (hot-reload). Workspaces-api
// owns the PATCH endpoint the console UI + squad-MCP persona_update tool call; the endpoint goes
// through this helper so the write satisfies FORCE RLS the same way the read helpers do (PERFORM
// set_config app.current_workspace inside the function).
//
// Two surfaces:
//   1. agent.set_persona_for_agent(p_agent_id, p_patch JSONB, p_replace BOOLEAN DEFAULT FALSE)
//      → merge-write (`persona || patch`) by default; full replace when p_replace=true.
//      Returns the resulting persona JSONB. Returns NULL if the agent doesn't exist.
//   2. agent.persona_change_log — append-only audit of every persona write (actor, agentId, op,
//      patch, before, after). The workspaces-api endpoint writes a row per PATCH.

exports.up = async function (pool) {
  return pool.query(`
    -- Append-only audit log. Bound to FORCE RLS the same way agents is (workspace_id-scoped).
    CREATE TABLE IF NOT EXISTS agent.persona_change_log (
      id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL,
      agent_id     UUID NOT NULL REFERENCES agent.agents(id) ON DELETE CASCADE,
      actor_kind   TEXT NOT NULL,           -- 'principal' (UI) | 'agent' (squad-MCP persona_update)
      actor_id     UUID NOT NULL,           -- principalId or agentId
      op           TEXT NOT NULL,           -- 'merge' | 'replace'
      patch        JSONB NOT NULL,          -- what was passed in
      before       JSONB,                   -- snapshot before write
      after        JSONB,                   -- snapshot after write
      reason       TEXT,                    -- operator-supplied or "conversational: <agent reason>"
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS persona_change_log_agent_idx ON agent.persona_change_log(agent_id, created_at DESC);

    ALTER TABLE agent.persona_change_log ENABLE ROW LEVEL SECURITY;
    ALTER TABLE agent.persona_change_log FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS persona_change_log_select ON agent.persona_change_log;
    CREATE POLICY persona_change_log_select ON agent.persona_change_log FOR SELECT
      USING ((workspace_id)::text = current_setting('app.current_workspace', true));
    DROP POLICY IF EXISTS persona_change_log_insert ON agent.persona_change_log;
    CREATE POLICY persona_change_log_insert ON agent.persona_change_log FOR INSERT
      WITH CHECK ((workspace_id)::text = current_setting('app.current_workspace', true));
    DO $grant$ BEGIN
      EXECUTE format('GRANT SELECT, INSERT ON TABLE agent.persona_change_log TO %I', current_user);
    END $grant$;

    -- Persona-merge helper. Same FORCE-RLS workaround as the read helpers — resolve workspace
    -- via agent.workspace_for_agent first, then set app.current_workspace so the UPDATE goes
    -- through the policy. SECURITY DEFINER + app-role only.
    CREATE OR REPLACE FUNCTION agent.set_persona_for_agent(
      p_agent_id UUID,
      p_patch JSONB,
      p_replace BOOLEAN DEFAULT FALSE
    )
    RETURNS JSONB
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = agent, pg_temp
    AS $$
    DECLARE
      wid UUID;
      result JSONB;
    BEGIN
      wid := agent.workspace_for_agent(p_agent_id);
      IF wid IS NULL THEN
        RETURN NULL;
      END IF;
      PERFORM set_config('app.current_workspace', wid::text, true);
      IF p_replace THEN
        UPDATE agent.agents SET persona = COALESCE(p_patch, '{}'::jsonb), updated_at = now()
         WHERE id = p_agent_id
         RETURNING persona INTO result;
      ELSE
        UPDATE agent.agents SET persona = COALESCE(persona, '{}'::jsonb) || COALESCE(p_patch, '{}'::jsonb), updated_at = now()
         WHERE id = p_agent_id
         RETURNING persona INTO result;
      END IF;
      RETURN result;
    END
    $$;
    REVOKE ALL ON FUNCTION agent.set_persona_for_agent(UUID, JSONB, BOOLEAN) FROM PUBLIC;
    DO $grant$ BEGIN
      EXECUTE format('GRANT EXECUTE ON FUNCTION agent.set_persona_for_agent(UUID, JSONB, BOOLEAN) TO %I', current_user);
    END $grant$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS agent.set_persona_for_agent(UUID, JSONB, BOOLEAN);
    DROP TABLE IF EXISTS agent.persona_change_log;
  `);
};
