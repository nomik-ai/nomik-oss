// 🟡 INFRASTRUCTURE LAYER — next-UX P1 (spaces, frame 06): the cross-space members directory.
//
// WHY A SECURITY DEFINER FUNCTION. The directory aggregates ACROSS the caller's workspaces. The
// `workspace_members_select` policy (migration 143) admits only `workspace_id = current_workspace
// OR principal_id = current_principal`, so under principalContext alone a normal query sees ONLY the
// caller's own membership rows — other members of the caller's workspaces are RLS-hidden when no
// single workspace is bound. This function is the deliberate, audited RLS-bypass (the same idiom as
// add_human_member / mig 153): it runs as its owner (postgres ⇒ bypasses FORCE RLS) and enforces the
// scope ITSELF — it returns ONLY members of the caller's NON-personal workspaces.
//
// THE PRIVACY INVARIANT (frame 06 anno 2 — "a lock, not a link"). `has_private_space` is a BOOLEAN.
// The personal workspace's id NEVER leaves this function: it's excluded from `shared_spaces` (kind <>
// 'personal') and the EXISTS check returns a bool, not the row. A member can SEE that a peer has a
// private home; no one can ever reach it. The isolation test + the RLS canary back this.
//
// Humans only — the directory is a people surface; the Role/Private columns are human concepts.
// Additive (a function + grant) — no table/RLS-policy change. Reversible (DROP FUNCTION).

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION workspace.member_directory(caller_principal uuid)
    RETURNS TABLE (
      principal_id uuid,
      member_type text,
      display_name text,
      email text,
      shared_spaces jsonb,
      has_private_space boolean
    )
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = workspace, identity, auth, pg_temp
    AS $fn$
      WITH caller_spaces AS (
        -- The caller's NON-personal (team/org) workspaces. The private home is never a directory scope.
        SELECT m.workspace_id
        FROM workspace.workspace_members m
        JOIN workspace.workspaces w ON w.id = m.workspace_id
        WHERE m.principal_id = caller_principal AND w.kind <> 'personal'
      ),
      dir AS (
        -- Every member of those shared spaces (incl. the caller), with the per-space role.
        SELECT
          them.principal_id,
          jsonb_agg(
            jsonb_build_object('workspaceId', w.id, 'name', w.name, 'role', them.role)
            ORDER BY w.name
          ) AS shared_spaces
        FROM workspace.workspace_members them
        JOIN workspace.workspaces w ON w.id = them.workspace_id
        WHERE them.workspace_id IN (SELECT workspace_id FROM caller_spaces)
        GROUP BY them.principal_id
      )
      SELECT
        p.id AS principal_id,
        p.type AS member_type,
        COALESCE(p.display_name, u.display_name) AS display_name,
        u.email,
        d.shared_spaces,
        -- BOOLEAN ONLY — the personal workspace id never leaves this function (a lock, not a link).
        (p.user_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM workspace.workspaces pw
          WHERE pw.owner_id = p.user_id AND pw.kind = 'personal'
        )) AS has_private_space
      FROM dir d
      JOIN identity.principals p ON p.id = d.principal_id
      LEFT JOIN auth.users u ON u.id = p.user_id
      WHERE p.type = 'human'
      ORDER BY display_name NULLS LAST, p.id;
    $fn$;

    REVOKE ALL ON FUNCTION workspace.member_directory(uuid) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION workspace.member_directory(uuid) TO agentworkspace_app;

    -- SECURITY DEFINER runs as the function OWNER, so the owner must be a role that bypasses FORCE
    -- RLS. The migration role (agentworkspace, superuser) chowns to postgres — matches mig 153's
    -- idiom; the EXCEPTION arm covers a least-privileged migration role where CI's D50 chown step (or
    -- the production bootstrap) completes the ownership transfer.
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        BEGIN
          EXECUTE 'ALTER FUNCTION workspace.member_directory(uuid) OWNER TO postgres';
          EXECUTE 'GRANT EXECUTE ON FUNCTION workspace.member_directory(uuid) TO agentworkspace_app';
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE NOTICE 'migration 206: chown to postgres skipped (insufficient_privilege — D50 chown step / bootstrap completes this)';
        END;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS workspace.member_directory(uuid);
  `);
};
