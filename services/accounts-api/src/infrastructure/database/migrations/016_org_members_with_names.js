// 🟡 INFRASTRUCTURE LAYER — next-UX P5 (M4): org members WITH display names.
//
// The foundation (mig 015) lists members as { principal_id, role } only — the org-home FE then shows
// raw principal-id slices. This SECURITY DEFINER reader joins identity.organization_member →
// identity.principals for the display name. SECDEF (owner = superuser) because accounts-api runs as the
// D50 app role, which is RLS-subject on identity.principals (RLS keyed on app.current_principal, never
// set here) — so a plain join sees nothing. Gated on caller membership (a non-member sees nothing).
//
// 🔑 principals.display_name is VARCHAR but the OUT column is TEXT → cast ::text (strict result-type
// match, same trap as workspace.org_cost_rollup). Additive + idempotent + reversible.

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION identity.org_members(p_org_id UUID, p_caller_user UUID)
      RETURNS TABLE(principal_id UUID, role TEXT, display_name TEXT, created_at TIMESTAMPTZ)
      LANGUAGE plpgsql
      STABLE
      SECURITY DEFINER
      SET search_path = identity, pg_temp
    AS $fn$
    BEGIN
      -- Membership gate: only an org member sees the roster.
      IF NOT EXISTS (
        SELECT 1 FROM identity.organization_member m
          JOIN identity.principals p ON p.id = m.principal_id
         WHERE m.org_id = p_org_id AND p.user_id = p_caller_user AND p.type = 'human'
      ) THEN
        RETURN;
      END IF;

      RETURN QUERY
        SELECT m.principal_id, m.role, pr.display_name::text, m.created_at
          FROM identity.organization_member m
          JOIN identity.principals pr ON pr.id = m.principal_id
         WHERE m.org_id = p_org_id
         ORDER BY m.created_at, m.principal_id;
    END
    $fn$;

    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT EXECUTE ON FUNCTION identity.org_members(UUID, UUID) TO agentworkspace_app;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP FUNCTION IF EXISTS identity.org_members(UUID, UUID);`);
};
