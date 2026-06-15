// 🟡 INFRASTRUCTURE LAYER — extend identity.get_agent_principal_by_agent_id with `kind`.
//
// Identity-collapse Phase 1 sibling of agents-api mig 020 (which adds the
// agents.kind column). The SECDEF function in mig 152 returns (principal_id, role);
// consumers (AgentJwtMinter, RecreateAgentUseCase, StartAgentUseCase via repo)
// need `kind` so the JWT actor + sessionType derivation read the schema-canonical
// type discriminator instead of the operator-facing `role` label.
//
// CREATE OR REPLACE cannot change a function's return type — DROP + CREATE.
//
// Body-validation defer per [[feedback-migration-body-validation]]: this function
// references agent.agents.kind, which is added by agents-api mig 020. migrate-all.sh
// runs workspaces-api BEFORE agents-api, so on a fresh clone this migration runs
// when the column doesn't exist yet. SET LOCAL check_function_bodies = off lets the
// CREATE succeed; the body is validated at first call (by which time agents-api
// has caught up). Identical pattern to mig 152.

exports.up = async function (pool) {
  return pool.query(`
    SET LOCAL check_function_bodies = off;

    DROP FUNCTION IF EXISTS identity.get_agent_principal_by_agent_id(uuid);

    CREATE FUNCTION identity.get_agent_principal_by_agent_id(p_agent_id uuid)
    RETURNS TABLE (principal_id uuid, role text, kind text)
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = identity, agent, pg_temp
    AS $fn$
      SELECT p.id, a.role, a.kind
        FROM identity.principals p
        LEFT JOIN agent.agents a ON a.id = p.agent_id
       WHERE p.agent_id = p_agent_id AND p.type = 'agent'
       LIMIT 1;
    $fn$;

    REVOKE ALL ON FUNCTION identity.get_agent_principal_by_agent_id(uuid) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION identity.get_agent_principal_by_agent_id(uuid) TO agentworkspace_app;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        BEGIN
          EXECUTE 'ALTER FUNCTION identity.get_agent_principal_by_agent_id(uuid) OWNER TO postgres';
          EXECUTE 'GRANT EXECUTE ON FUNCTION identity.get_agent_principal_by_agent_id(uuid) TO agentworkspace_app';
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE NOTICE 'migration 156: chown to postgres skipped (insufficient_privilege)';
        END;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  // Revert to mig 152's signature (principal_id, role). The body again references
  // agent.agents.role/kind — defer body validation for the downgrade path too.
  return pool.query(`
    SET LOCAL check_function_bodies = off;

    DROP FUNCTION IF EXISTS identity.get_agent_principal_by_agent_id(uuid);

    CREATE FUNCTION identity.get_agent_principal_by_agent_id(p_agent_id uuid)
    RETURNS TABLE (principal_id uuid, role text)
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = identity, agent, pg_temp
    AS $fn$
      SELECT p.id, a.role
        FROM identity.principals p
        LEFT JOIN agent.agents a ON a.id = p.agent_id
       WHERE p.agent_id = p_agent_id AND p.type = 'agent'
       LIMIT 1;
    $fn$;

    REVOKE ALL ON FUNCTION identity.get_agent_principal_by_agent_id(uuid) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION identity.get_agent_principal_by_agent_id(uuid) TO agentworkspace_app;
  `);
};
