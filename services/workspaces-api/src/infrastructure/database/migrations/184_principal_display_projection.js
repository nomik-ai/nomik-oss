// 🟡 INFRASTRUCTURE LAYER — CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX).
//
// The connector decision-ledger + approval-card need to render WHO an agent acted on behalf of
// ("Alice Martin") and WHOSE binding it used — not raw identity.principals UUIDs. But the app role
// is NOBYPASSRLS (D50) and the principals_select RLS policy is the same chicken-and-egg mig 149
// hit: a ledger query can't freely read identity.principals.display_name. Rather than widen that
// table's grants (which would expose user_id / context_default / everything), expose a MINIMAL,
// read-only projection: id → display_name (+ type), and NOTHING else.
//
// Same SECURITY DEFINER + chown-to-postgres shape as mig 149/152/153 (the established identity-
// lookup-wrapper pattern). Exposes only the display name, so it is RLS-safe by construction — a
// caller can resolve a name it already has the id for (from an audit ctx row / an approval record),
// and learns nothing else. Granted to the app role; consumed by the audit ledger + approval surfaces.

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION identity.principal_display(p_ids uuid[])
    RETURNS TABLE (id uuid, display_name text, kind text)
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = identity, pg_temp
    AS $fn$
      SELECT id, display_name, type::text
        FROM identity.principals
       WHERE id = ANY(p_ids);
    $fn$;

    REVOKE ALL ON FUNCTION identity.principal_display(uuid[]) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION identity.principal_display(uuid[]) TO agentworkspace_app;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        BEGIN
          EXECUTE 'ALTER FUNCTION identity.principal_display(uuid[]) OWNER TO postgres';
          EXECUTE 'GRANT EXECUTE ON FUNCTION identity.principal_display(uuid[]) TO agentworkspace_app';
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE NOTICE 'migration 184: chown to postgres skipped (insufficient_privilege — CI''s D50 chown step or production bootstrap completes this)';
        END;
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS identity.principal_display(uuid[]);
  `);
};
