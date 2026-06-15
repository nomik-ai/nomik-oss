// 🟡 INFRASTRUCTURE LAYER — next-UX P5 (M4): the create-path solo-org hook (completes §110 linking).
//
// mig 212 added workspace.ensure_solo_org(workspace_id) (a PLAIN function the migration backfill calls
// as the superuser). This adds the SECURITY DEFINER wrapper the CREATE-WORKSPACE path needs: the use
// case runs as the D50 app role (agentworkspace_app, RLS-subject), so it can't read identity.principals
// or update workspace.workspaces under RLS — but it can EXECUTE this wrapper, which runs as the
// superuser owner (bypasses RLS) and FIRST verifies the caller actually OWNS the workspace (so the app
// role can only solo-org a workspace it created), then delegates to ensure_solo_org. Returns the
// org_id, or NULL when the caller isn't the owner.
//
// Additive + idempotent + reversible.

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION workspace.ensure_solo_org_for_caller(p_workspace_id UUID, p_caller_user UUID)
      RETURNS UUID
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = workspace, identity, pg_temp
    AS $fn$
    BEGIN
      -- Only the workspace OWNER may trigger its solo org (the create-path caller IS the owner). This
      -- is what makes the SECURITY DEFINER wrapper safe to expose to the app role.
      IF NOT EXISTS (SELECT 1 FROM workspace.workspaces WHERE id = p_workspace_id AND owner_id = p_caller_user) THEN
        RETURN NULL;
      END IF;
      RETURN workspace.ensure_solo_org(p_workspace_id);  -- runs in the SECDEF (superuser) context → bypasses RLS
    END
    $fn$;

    -- Role-guarded EXECUTE grant (the role exists only post-bootstrap; idempotent).
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT EXECUTE ON FUNCTION workspace.ensure_solo_org_for_caller(UUID, UUID) TO agentworkspace_app;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP FUNCTION IF EXISTS workspace.ensure_solo_org_for_caller(UUID, UUID);`);
};
