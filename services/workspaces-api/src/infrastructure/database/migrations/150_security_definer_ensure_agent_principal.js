// 🟡 INFRASTRUCTURE LAYER — SECURITY DEFINER wrapper for the agent-principal upsert.
//
// Sibling of mig 148 (human path) + mig 149 (human read path). Closes the
// chokepoint mig 148's comment listed as "OracleSeeder" — the agent half of
// the identity.principals upsert.
//
// Bug class: PG applies the UPDATE-policy USING clause to the new row when
// `INSERT ... ON CONFLICT DO NOTHING` is used, regardless of whether a
// conflict actually exists. principals_update USING is `id = current_principal`
// — for an agent-principal INSERT, `id` is the new agent's principal id, and
// `current_principal` is the human creator's id — they cannot match. PG
// rejects with "new row violates row-level security policy for table
// principals" at ExecWithCheckOptions even when DO NOTHING would have skipped
// the row anyway. The app role (NOBYPASSRLS post-D50) hits this on every
// OracleSeeder.seed() call → POST /v1/workspaces 500s, no workspaces seed.
//
// Fix mirrors mig 148: a SECURITY DEFINER PL/pgSQL function that performs the
// idempotent upsert under definer privileges. The AFTER-INSERT trigger
// (principal_workspace_member_mirror_trigger) inherits the DEFINER context
// for its workspace_members write, so the workspace-GUC-bound caller chain
// still works end-to-end.
//
// Same hardening as mig 148/149: chown to `postgres` when present.

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION identity.ensure_agent_principal(
      p_agent_id uuid,
      p_display_name text
    )
    RETURNS uuid
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = identity, pg_temp
    AS $fn$
      INSERT INTO identity.principals (type, agent_id, display_name)
      VALUES ('agent', p_agent_id, p_display_name)
      ON CONFLICT (agent_id) WHERE agent_id IS NOT NULL DO NOTHING
      RETURNING id;
    $fn$;

    REVOKE ALL ON FUNCTION identity.ensure_agent_principal(uuid, text) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION identity.ensure_agent_principal(uuid, text) TO agentworkspace_app;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        BEGIN
          EXECUTE 'ALTER FUNCTION identity.ensure_agent_principal(uuid, text) OWNER TO postgres';
          EXECUTE 'GRANT EXECUTE ON FUNCTION identity.ensure_agent_principal(uuid, text) TO agentworkspace_app';
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE NOTICE 'migration 150: chown to postgres skipped (insufficient_privilege — CI''s D50 chown step or production bootstrap completes this)';
        END;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS identity.ensure_agent_principal(uuid, text);
  `);
};
