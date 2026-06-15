// 🟡 INFRASTRUCTURE — SECURITY: authorize the caller inside workspace.add_human_member.
//
// Background (mig 153): add_human_member is a SECURITY DEFINER, `SET row_security = off`,
// WRITE-capable helper. It was created purely to dodge the principals_select RLS
// chicken-and-egg on the bootstrap membership INSERT — but it carried NO caller
// authorization of its own. The app role holds EXECUTE on it (it's a legitimate
// membership-write path: PostgresMembershipRepository.addHumanMember), so a compromised
// app-role connection could call `workspace.add_human_member(<any ws>, <any principal>, 'owner')`
// and silently grant itself (or anyone) OWNER on ANY workspace — full cross-tenant
// privilege escalation, RLS fully off inside the function body.
//
// Fix: gate the write on the bound caller principal (`app.current_principal` GUC — set by
// every workspace-scoped route via platform's workspaceContext middleware). The function
// now authorizes BEFORE writing:
//
//   1. p_role must be one of ('owner','admin','member') — reject anything else
//      (defense in depth on top of the table's valid_member_role CHECK; fails loud here
//      instead of as a constraint violation, and blocks a role string the CHECK might
//      later widen).
//   2. The caller (current_principal) must be EITHER:
//        (a) adding THEMSELVES (p_principal_id = current_principal) — the invite-accept
//            self-join path: InviteController.acceptInvite runs add_human_member with the
//            invitee's OWN email/principal under runInWorkspace({principalId: invitee}).
//            The invite TOKEN is the authorization there (verified in the controller), and
//            the invitee is not yet a member, so a membership check would wrongly reject it.
//        (b) an owner/admin member of p_workspace_id — the admin-add path:
//            MembershipController.addMember is `admin`-gated + `scoped`, binding
//            current_principal to an existing admin/owner of the workspace.
//      Anything else RAISEs insufficient_privilege.
//
// The membership lookup runs with row_security still off (we're inside the DEFINER body),
// so it reads workspace_members directly — but it GATES on the caller's own row, so it
// authorizes rather than bypasses. current_principal is read defensively: a missing/empty
// GUC means "no bound caller" → only the self-add branch (a) can ever match, and only when
// p_principal_id is non-null and equals the (empty) GUC — which it can't, so an unscoped
// caller is denied. (No legitimate path calls this without a bound principal.)
//
// Keeps: SECURITY DEFINER, SET search_path, SET row_security = off, the same RETURNS shape,
// the same ON CONFLICT upsert semantics, owner-chown-to-postgres, and the app-role EXECUTE
// grant. Idempotent CREATE OR REPLACE.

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
      v_caller uuid;
    BEGIN
      -- (1) Constrain the role to the valid set (fail loud, not as a deferred CHECK).
      IF p_role IS NULL OR p_role NOT IN ('owner', 'admin', 'member') THEN
        RAISE EXCEPTION 'add_human_member: invalid role %, must be owner|admin|member', p_role
          USING ERRCODE = 'check_violation';
      END IF;

      -- Bound caller principal (NULL/empty when no workspace context is bound).
      v_caller := NULLIF(current_setting('app.current_principal', true), '')::uuid;

      -- (2) Authorize: self-add (invite accept) OR caller is an owner/admin of the workspace.
      IF NOT (
        (v_caller IS NOT NULL AND v_caller = p_principal_id)
        OR EXISTS (
          SELECT 1 FROM workspace.workspace_members wm
           WHERE wm.workspace_id = p_workspace_id
             AND wm.principal_id = v_caller
             AND wm.role IN ('owner', 'admin')
        )
      ) THEN
        RAISE EXCEPTION 'add_human_member: caller % is not authorized to add members to workspace %', v_caller, p_workspace_id
          USING ERRCODE = 'insufficient_privilege';
      END IF;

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

    -- Re-assert owner=postgres so SET row_security = off actually engages under D50
    -- (a non-BYPASSRLS owner silently ignores it). Best-effort, same contract as mig 122/153.
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        BEGIN
          EXECUTE 'ALTER FUNCTION workspace.add_human_member(uuid, uuid, text) OWNER TO postgres';
          EXECUTE 'GRANT EXECUTE ON FUNCTION workspace.add_human_member(uuid, uuid, text) TO agentworkspace_app';
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE NOTICE 'migration 256: chown to postgres skipped (insufficient_privilege — CI''s D50 chown step or production bootstrap completes this)';
        END;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  // Revert to the mig-153 form (no caller authorization). Down is for rollback
  // symmetry only — we never want the un-authorized version on production.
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
  `);
};
