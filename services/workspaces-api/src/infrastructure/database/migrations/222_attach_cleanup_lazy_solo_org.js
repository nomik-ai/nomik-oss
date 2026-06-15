// 🟡 INFRASTRUCTURE LAYER — next-UX P5 (M4): close the LAZY-ORG lifecycle (completes mig 017's tipping-point).
//
// Every non-personal workspace auto-mints a solo-org (workspace.ensure_solo_org). Once promoted_at split
// LAZY vs ACTIVE (accounts-api mig 017), attaching a workspace AWAY from its solo-org to another org left
// the vacated solo-org dangling: empty (no workspaces) but still a "turn on" candidate in the org-home —
// a phantom. attach_workspace_to_org now tidies it: after the move, if the workspace's PRIOR org is empty
// AND still LAZY (never promoted), it was pure implicit scaffolding → drop it. A PROMOTED (active) org is
// the user's to keep and is NEVER auto-deleted, even when emptied (delete_org is the explicit path).
//
// Pure CREATE OR REPLACE of the mig-217 fn (the cleanup is the only behavior added; both gates unchanged).
// References identity.organization.promoted_at — present because accounts-api migrates BEFORE workspaces-api
// (check_function_bodies validates at CREATE). Additive + reversible (down restores the mig-217 body).

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION workspace.attach_workspace_to_org(
      p_workspace_id UUID, p_org_id UUID, p_caller_user UUID)
      RETURNS UUID
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = workspace, identity, pg_temp
    AS $fn$
    DECLARE
      v_owner_user UUID;
      v_kind       TEXT;
      v_old_org    UUID;
    BEGIN
      -- Gate 1: the caller must be an OWNER/ADMIN of the target org (a plain member can't pull workspaces in).
      IF NOT EXISTS (
        SELECT 1 FROM identity.organization_member m
          JOIN identity.principals p ON p.id = m.principal_id
         WHERE m.org_id = p_org_id AND p.user_id = p_caller_user AND p.type = 'human'
           AND m.role IN ('owner', 'admin')
      ) THEN
        RETURN NULL;
      END IF;

      -- Gate 2: the caller must OWN the workspace, and it must be a real (non-personal) workspace.
      -- Capture its CURRENT org so we can tidy it up after the move.
      SELECT owner_id, kind, org_id INTO v_owner_user, v_kind, v_old_org
        FROM workspace.workspaces WHERE id = p_workspace_id;
      IF NOT FOUND THEN RETURN NULL; END IF;
      IF v_kind = 'personal' THEN RETURN NULL; END IF;                 -- private homes are never org-grouped (§176)
      IF v_owner_user IS DISTINCT FROM p_caller_user THEN RETURN NULL; END IF;

      UPDATE workspace.workspaces SET org_id = p_org_id WHERE id = p_workspace_id;

      -- Tidy the vacated solo-org: if the workspace's PRIOR org is now empty AND still LAZY (never
      -- promoted), drop it so it doesn't linger as a phantom "turn on" candidate. A PROMOTED org is kept.
      IF v_old_org IS NOT NULL AND v_old_org IS DISTINCT FROM p_org_id THEN
        DELETE FROM identity.organization o
         WHERE o.id = v_old_org
           AND o.promoted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM workspace.workspaces w WHERE w.org_id = v_old_org);
      END IF;

      RETURN p_org_id;
    END
    $fn$;

    DO $grant$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT EXECUTE ON FUNCTION workspace.attach_workspace_to_org(UUID, UUID, UUID) TO agentworkspace_app;
      END IF;
    END
    $grant$;
  `);
};

exports.down = async function (pool) {
  // Restore the mig-217 body (gates only, no vacated-org tidy).
  return pool.query(`
    CREATE OR REPLACE FUNCTION workspace.attach_workspace_to_org(
      p_workspace_id UUID, p_org_id UUID, p_caller_user UUID)
      RETURNS UUID
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = workspace, identity, pg_temp
    AS $fn$
    DECLARE
      v_owner_user UUID;
      v_kind       TEXT;
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM identity.organization_member m
          JOIN identity.principals p ON p.id = m.principal_id
         WHERE m.org_id = p_org_id AND p.user_id = p_caller_user AND p.type = 'human'
           AND m.role IN ('owner', 'admin')
      ) THEN
        RETURN NULL;
      END IF;
      SELECT owner_id, kind INTO v_owner_user, v_kind
        FROM workspace.workspaces WHERE id = p_workspace_id;
      IF NOT FOUND THEN RETURN NULL; END IF;
      IF v_kind = 'personal' THEN RETURN NULL; END IF;
      IF v_owner_user IS DISTINCT FROM p_caller_user THEN RETURN NULL; END IF;
      UPDATE workspace.workspaces SET org_id = p_org_id WHERE id = p_workspace_id;
      RETURN p_org_id;
    END
    $fn$;
  `);
};
