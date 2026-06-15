// 🟡 INFRASTRUCTURE LAYER — next-UX P5 (M4): the org LIFECYCLE close — detach a workspace from an org,
// and delete an org outright (IMPLEMENTATION-PLAN §112). Completes the symmetry: create/attach now have
// their inverses. Both are SECURITY DEFINER fns (same family as attach_workspace_to_org / org_cost_rollup)
// so accounts-api — the D50 app role, RLS-subject — can move workspaces.org_id across the per-workspace
// FORCE-RLS fence; gated INSIDE the body so definer rights can't be abused. They live HERE because
// check_function_bodies validates against schema at CREATE, so they must be created where BOTH
// workspace.workspaces and identity.organization exist (accounts-api migrates first → both present).
//
// `org_id = NULL` is a normal state (new workspaces aren't auto-linked yet — mig 212 leaves that "a later
// slice"), so detaching to NULL leaves no cruft; delete nulls every member workspace first (org_id is ON
// DELETE RESTRICT) then drops the org (organization_member cascades). §176 preserved: org_id is written as
// plain metadata, never an RLS predicate. Additive + idempotent + reversible.

exports.up = async function (pool) {
  return pool.query(`
    -- Detach: move a workspace OUT of an org (back to ungrouped / org_id NULL). Double-gated: caller is an
    -- OWNER/ADMIN of the org AND OWNS the workspace AND the workspace is currently in THIS org. Else false.
    CREATE OR REPLACE FUNCTION workspace.detach_workspace_from_org(
      p_workspace_id UUID, p_org_id UUID, p_caller_user UUID)
      RETURNS BOOLEAN
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = workspace, identity, pg_temp
    AS $fn$
    DECLARE
      v_owner_user UUID;
      v_org        UUID;
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM identity.organization_member m
          JOIN identity.principals p ON p.id = m.principal_id
         WHERE m.org_id = p_org_id AND p.user_id = p_caller_user AND p.type = 'human'
           AND m.role IN ('owner', 'admin')
      ) THEN
        RETURN false;
      END IF;
      SELECT owner_id, org_id INTO v_owner_user, v_org FROM workspace.workspaces WHERE id = p_workspace_id;
      IF NOT FOUND THEN RETURN false; END IF;
      IF v_owner_user IS DISTINCT FROM p_caller_user THEN RETURN false; END IF;  -- only the workspace owner
      IF v_org IS DISTINCT FROM p_org_id THEN RETURN false; END IF;             -- not in this org → nothing to do
      UPDATE workspace.workspaces SET org_id = NULL WHERE id = p_workspace_id;
      RETURN true;
    END
    $fn$;

    -- Delete an org. OWNER-only (destructive — stricter than rename/attach, which are owner/admin). Ungroups
    -- every member workspace first (org_id is ON DELETE RESTRICT), then drops the org (members cascade).
    CREATE OR REPLACE FUNCTION workspace.delete_org(p_org_id UUID, p_caller_user UUID)
      RETURNS BOOLEAN
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = workspace, identity, pg_temp
    AS $fn$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM identity.organization_member m
          JOIN identity.principals p ON p.id = m.principal_id
         WHERE m.org_id = p_org_id AND p.user_id = p_caller_user AND p.type = 'human'
           AND m.role = 'owner'
      ) THEN
        RETURN false;
      END IF;
      UPDATE workspace.workspaces SET org_id = NULL WHERE org_id = p_org_id;  -- clear the RESTRICT refs
      DELETE FROM identity.organization WHERE id = p_org_id;                  -- members cascade
      RETURN true;
    END
    $fn$;

    DO $grant$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT EXECUTE ON FUNCTION workspace.detach_workspace_from_org(UUID, UUID, UUID) TO agentworkspace_app;
        GRANT EXECUTE ON FUNCTION workspace.delete_org(UUID, UUID) TO agentworkspace_app;
      END IF;
    END
    $grant$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS workspace.detach_workspace_from_org(UUID, UUID, UUID);
    DROP FUNCTION IF EXISTS workspace.delete_org(UUID, UUID);
  `);
};
