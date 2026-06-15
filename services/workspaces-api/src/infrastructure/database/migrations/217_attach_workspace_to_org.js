// 🟡 INFRASTRUCTURE LAYER — next-UX P5 (M4): the org tipping-point WRITE — attach an existing workspace
// to a NAMED org (IMPLEMENTATION-PLAN §112). Completes the org vertical: createOrg used to make empty
// orgs you couldn't fill (org_id only ever pointed at the auto solo-org), so the org-home read "No
// workspaces in this organization yet" with no action. This is that action.
//
// A SECURITY DEFINER function (owner = superuser → crosses the per-workspace FORCE-RLS fence the way the
// org_cost_rollup reader does), so accounts-api — the D50 app role, RLS-subject, which owns the
// /v1/organizations route — can move workspace.workspaces.org_id. DOUBLE-GATED INSIDE the body so the
// definer rights can't be abused: the caller must (1) be an OWNER/ADMIN of the target org AND (2) OWN the
// workspace. A plain org member can't pull workspaces in; you can't move someone else's workspace. Lives
// HERE because check_function_bodies validates the body at CREATE time, so it must be created where both
// workspace.workspaces and identity.organization_member exist (accounts-api migrates first → both present).
//
// §176 invariant preserved: org_id stays METADATA ONLY — written as a plain column, never an RLS
// predicate; personal homes are never org-grouped. Returns the new org_id, or NULL when not authorized /
// not found (no leak — the caller can't distinguish "no such org" from "not your org"). Additive +
// idempotent + reversible.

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
      SELECT owner_id, kind INTO v_owner_user, v_kind
        FROM workspace.workspaces WHERE id = p_workspace_id;
      IF NOT FOUND THEN RETURN NULL; END IF;
      IF v_kind = 'personal' THEN RETURN NULL; END IF;                 -- private homes are never org-grouped (§176)
      IF v_owner_user IS DISTINCT FROM p_caller_user THEN RETURN NULL; END IF;

      UPDATE workspace.workspaces SET org_id = p_org_id WHERE id = p_workspace_id;
      RETURN p_org_id;
    END
    $fn$;

    -- Role-guarded EXECUTE grant (the app role exists only post-bootstrap; idempotent).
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
  return pool.query(`DROP FUNCTION IF EXISTS workspace.attach_workspace_to_org(UUID, UUID, UUID);`);
};
