// 🟡 INFRASTRUCTURE LAYER — SECURITY DEFINER wrapper for adding the FIRST membership
// row for a human principal in a workspace.
//
// Sibling of mig 149/150/152 (the principals-RLS family) and mig 090 (FORCE-RLS
// on workspace_members).
//
// Bug class: `PostgresMembershipRepository.addHumanMember` writes via
//   INSERT INTO workspace.workspace_members ...
//   SELECT $1, $2, $3, COALESCE(p.context_default, '{}'::jsonb)
//     FROM identity.principals p WHERE p.id = $2
//   ON CONFLICT ... RETURNING id, (xmax = 0) AS created
//
// The SELECT subquery goes through `principals_select` RLS, whose policy is
// (id = current_principal) OR (current_principal is a co-member of any
// workspace this principal is in). For a brand-new member being added to a
// workspace by the operator: the new principal is neither the current
// principal nor (yet) a co-member of any of the operator's workspaces, so
// the subselect returns 0 rows → INSERT writes nothing → `r.rows[0]` is
// undefined → the repo throws "Cannot read properties of undefined (reading
// 'created')" → 500 to the caller. Adding self (owner-creating-workspace)
// works because that path matches `id = current_principal`; adding the
// SECOND member is what trips this.
//
// Fix: this SECDEF wrapper reads the principal's context_default + performs
// the INSERT under definer privileges, bypassing principals_select for the
// bootstrap write that creates the very row that makes the principal visible
// as a co-member to the operator on subsequent reads. Same shape as mig 150
// (ensure_agent_principal), mig 149 (get_human_principal_by_user_id), and
// mig 152 (get_agent_principal_by_agent_id).
//
// Closes docs/incidents/INCIDENT-2026-05-29-MEMBER-ADD-AFTER-PENDING-INVITE-500.md.

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION workspace.add_human_member(
      p_workspace_id uuid,
      p_principal_id uuid,
      p_role text
    ) RETURNS TABLE (member_id uuid, created boolean)
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = workspace, identity, pg_temp
    SET row_security = off
    AS $fn$
    DECLARE
      v_ctx jsonb;
      v_id uuid;
      v_new boolean;
    BEGIN
      SELECT COALESCE(context_default, '{}'::jsonb) INTO v_ctx
        FROM identity.principals WHERE id = p_principal_id;

      INSERT INTO workspace.workspace_members (workspace_id, principal_id, role, context_prefs)
      VALUES (p_workspace_id, p_principal_id, p_role, COALESCE(v_ctx, '{}'::jsonb))
      ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role
      RETURNING workspace_members.id, (xmax = 0)
      INTO v_id, v_new;

      RETURN QUERY SELECT v_id, v_new;
    END
    $fn$;

    REVOKE ALL ON FUNCTION workspace.add_human_member(uuid, uuid, text) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION workspace.add_human_member(uuid, uuid, text) TO agentworkspace_app;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        BEGIN
          EXECUTE 'ALTER FUNCTION workspace.add_human_member(uuid, uuid, text) OWNER TO postgres';
          EXECUTE 'GRANT EXECUTE ON FUNCTION workspace.add_human_member(uuid, uuid, text) TO agentworkspace_app';
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE NOTICE 'migration 153: chown to postgres skipped (insufficient_privilege — CI''s D50 chown step or production bootstrap completes this)';
        END;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS workspace.add_human_member(uuid, uuid, text);
  `);
};
