// 🟡 INFRASTRUCTURE LAYER — FIX-2 P0-5: SECURITY DEFINER helpers must opt out
// of FORCEd RLS so the runtime-api WorkspaceNatsPool can resolve a workspace's
// NATS account WITHOUT first binding `app.current_workspace`.
//
// Symptom: every NATS-backed read in runtime-api 500'd ("Workspace … has no
// NATS account on file") because `workspace.nats_account_seed_cipher_by_workspace(
// $wsId)` returned NULL — the parent `workspace.workspaces` table has
// `relforcerowsecurity = true`, and a SECURITY DEFINER SQL function does NOT
// bypass FORCEd RLS on its body's reads. Migrations 030/031 declared the
// helpers as LANGUAGE sql; the Postgres query rewriter INLINES SQL functions
// at call time so the parent table's RLS is checked at the call site, ignoring
// any function-local `SET row_security = off`. (Repro: the inlined query
// errors with `query would be affected by row-level security policy for
// table "workspaces"` / CONTEXT `during startup` — the inliner's eager
// validation step.)
//
// Fix: drop and recreate the three helpers as LANGUAGE plpgsql. PL/pgSQL
// functions are NEVER inlined; their function-local SET clauses apply at
// every call. The body still does ONE column-narrow lookup, still filters
// out archived workspaces, still grants EXECUTE only to the agentworkspace
// app role (not PUBLIC). The encrypted seed is AAD-bound to the workspaceId
// (PR5 vault), so a cross-tenant ciphertext read decrypts to nothing —
// defense in depth on top of the narrow grants.
//
// Repro that this migration closes (probed live during FIX-2 validation):
//   SET app.current_workspace = '';
//   SELECT length(workspace.nats_account_seed_cipher_by_workspace('<wsId>'));
//   -- before: ERROR query would be affected by RLS (the inlined-SQL form)
//   -- after:  112  (the cipher length — plpgsql + SET row_security = off)
//
// Per WS-ISO-NATS-ACCOUNTS §Phase 2b (resolver-side cross-tenant lookup) +
// cross-app integration F5 fix-direction (`SET row_security = off` on these
// SECURITY DEFINER helpers).

exports.up = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS workspace.nats_account_seed_cipher_by_workspace(UUID);
    CREATE FUNCTION workspace.nats_account_seed_cipher_by_workspace(p_workspace_id UUID)
    RETURNS TEXT
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = workspace, pg_temp
    SET row_security = off
    AS $$
    DECLARE
      ct TEXT;
    BEGIN
      SELECT nats_account_seed_ciphertext INTO ct
        FROM workspace.workspaces
       WHERE id = p_workspace_id
         AND is_archived = false
         AND nats_account_seed_ciphertext IS NOT NULL
       LIMIT 1;
      RETURN ct;
    END
    $$;
    REVOKE ALL ON FUNCTION workspace.nats_account_seed_cipher_by_workspace(UUID) FROM PUBLIC;
    DO $grant$ BEGIN
      EXECUTE format('GRANT EXECUTE ON FUNCTION workspace.nats_account_seed_cipher_by_workspace(UUID) TO %I', current_user);
    END $grant$;

    DROP FUNCTION IF EXISTS workspace.nats_account_pubkey_by_workspace(UUID);
    CREATE FUNCTION workspace.nats_account_pubkey_by_workspace(p_workspace_id UUID)
    RETURNS TEXT
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = workspace, pg_temp
    SET row_security = off
    AS $$
    DECLARE
      pk TEXT;
    BEGIN
      SELECT nats_account_public_key INTO pk
        FROM workspace.workspaces
       WHERE id = p_workspace_id
         AND is_archived = false
         AND nats_account_public_key IS NOT NULL
       LIMIT 1;
      RETURN pk;
    END
    $$;
    REVOKE ALL ON FUNCTION workspace.nats_account_pubkey_by_workspace(UUID) FROM PUBLIC;
    DO $grant$ BEGIN
      EXECUTE format('GRANT EXECUTE ON FUNCTION workspace.nats_account_pubkey_by_workspace(UUID) TO %I', current_user);
    END $grant$;

    -- Migration 030 also defined workspace.nats_account_jwt_by_pubkey(TEXT) for
    -- the resolver endpoint. Apply the same fix there — the NATS broker calls it
    -- without any workspace context (it has the pubkey, not the workspaceId).
    DROP FUNCTION IF EXISTS workspace.nats_account_jwt_by_pubkey(TEXT);
    CREATE FUNCTION workspace.nats_account_jwt_by_pubkey(p_pubkey TEXT)
    RETURNS TEXT
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = workspace, pg_temp
    SET row_security = off
    AS $$
    DECLARE
      j TEXT;
    BEGIN
      SELECT nats_account_jwt INTO j
        FROM workspace.workspaces
       WHERE nats_account_public_key = p_pubkey
         AND is_archived = false
         AND nats_account_jwt IS NOT NULL
       LIMIT 1;
      RETURN j;
    END
    $$;
    REVOKE ALL ON FUNCTION workspace.nats_account_jwt_by_pubkey(TEXT) FROM PUBLIC;
    DO $grant$ BEGIN
      EXECUTE format('GRANT EXECUTE ON FUNCTION workspace.nats_account_jwt_by_pubkey(TEXT) TO %I', current_user);
    END $grant$;
  `);
};

exports.down = async function (pool) {
  // Revert to the migration-030/031 SQL-language form. The helpers will be
  // inlined again and silently return NULL outside a workspace-bound session.
  return pool.query(`
    DROP FUNCTION IF EXISTS workspace.nats_account_seed_cipher_by_workspace(UUID);
    CREATE FUNCTION workspace.nats_account_seed_cipher_by_workspace(p_workspace_id UUID)
    RETURNS TEXT
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = workspace, pg_temp
    AS $$
      SELECT nats_account_seed_ciphertext FROM workspace.workspaces
        WHERE id = p_workspace_id
          AND is_archived = false
          AND nats_account_seed_ciphertext IS NOT NULL
        LIMIT 1;
    $$;

    DROP FUNCTION IF EXISTS workspace.nats_account_pubkey_by_workspace(UUID);
    CREATE FUNCTION workspace.nats_account_pubkey_by_workspace(p_workspace_id UUID)
    RETURNS TEXT
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = workspace, pg_temp
    AS $$
      SELECT nats_account_public_key FROM workspace.workspaces
        WHERE id = p_workspace_id
          AND is_archived = false
          AND nats_account_public_key IS NOT NULL
        LIMIT 1;
    $$;

    DROP FUNCTION IF EXISTS workspace.nats_account_jwt_by_pubkey(TEXT);
    CREATE FUNCTION workspace.nats_account_jwt_by_pubkey(p_pubkey TEXT)
    RETURNS TEXT
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = workspace, pg_temp
    AS $$
      SELECT nats_account_jwt FROM workspace.workspaces
        WHERE nats_account_public_key = p_pubkey
          AND is_archived = false
          AND nats_account_jwt IS NOT NULL
        LIMIT 1;
    $$;
  `);
};
