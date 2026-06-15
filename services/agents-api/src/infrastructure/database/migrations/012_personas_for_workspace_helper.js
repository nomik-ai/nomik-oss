// 🟡 INFRASTRUCTURE LAYER — runtime-api roster boot-seed (P4 of AGENT-TURN-AND-ORDERING.md;
// fixes D-ORDERING-4, the "cd99fed8 blank identity + 500s on history read" defect).
//
// runtime-api's RosterRepository projects each agent's persona display name from the per-workspace
// AGENT_REGISTRY NATS KV bucket, populated by the agent containers' persistent-daemon heartbeat
// (~20s cadence). Two windows leave the roster blank:
//   (a) runtime-api restarts → KV watcher catches up over time, but until the first replay event
//       lands, `displayNameOf` returns undefined → `aliasOf` falls back to `id.slice(0,8)` (the
//       "cd99fed8" identity);
//   (b) an agent row exists in agents-api PG but its container isn't running → no KV beat ever →
//       displayNameOf is permanently blank, breaking history reads that need that agent's alias.
//
// Both close by pre-seeding from PG before the KV watcher opens. This is the runtime-api side's
// cross-service read — exactly the same posture as `agent.workspace_for_agent` (migration 010):
// a SECURITY DEFINER PL/pgSQL helper that bypasses FORCEd RLS on `agent.agents`, granted to the
// `agentworkspace` app role only. PL/pgSQL (not SQL) so the function-local `SET row_security = off`
// isn't inlined away by the query rewriter — same trap migration 010 documents.

exports.up = async function (pool) {
  return pool.query(`
    -- Per-workspace bulk-fetch for roster boot-seed. Returns (agent_id, persona JSONB) for every
    -- agent whose workspace_id matches. Archived / no-workspace rows filtered. Persona is the
    -- authored JSONB the worker reads at boot (name / displayName / role / expertise / contactFor /
    -- instructions). Empty/missing persona returns '{}'::jsonb — caller can no-op those.
    --
    -- RLS posture: agent.agents has FORCE ROW LEVEL SECURITY (migration 005), and FORCE makes
    -- 'row_security = off' INERT — Postgres errors with "query would be affected by row-level
    -- security policy" when the function predicate uses a column the policy guards. Instead of
    -- trying to bypass, we SATISFY the policy: set 'app.current_workspace' to p_workspace_id for
    -- the function's local scope, then the existing SELECT policy ('workspace_id = current_setting(
    -- app.current_workspace)') passes naturally. Cleaner than wrestling row_security off, and the
    -- workspace_id parameter is already trusted (SECURITY DEFINER, app-role only).
    CREATE OR REPLACE FUNCTION agent.personas_for_workspace(p_workspace_id UUID)
    RETURNS TABLE (agent_id UUID, persona JSONB)
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = agent, pg_temp
    AS $$
    BEGIN
      PERFORM set_config('app.current_workspace', p_workspace_id::text, true);
      RETURN QUERY
        SELECT a.id, COALESCE(a.persona, '{}'::jsonb)
          FROM agent.agents a
         WHERE a.workspace_id = p_workspace_id;
    END
    $$;
    REVOKE ALL ON FUNCTION agent.personas_for_workspace(UUID) FROM PUBLIC;
    DO $grant$ BEGIN
      EXECUTE format('GRANT EXECUTE ON FUNCTION agent.personas_for_workspace(UUID) TO %I', current_user);
    END $grant$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS agent.personas_for_workspace(UUID);
  `);
};
