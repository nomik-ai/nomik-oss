// 🟡 INFRASTRUCTURE LAYER - WS-ISO PR4 P3 phase 2b: cross-tenant NATS account lookups.
//
// Migration 030 added the per-workspace account columns + a SECURITY DEFINER helper
// for the resolver endpoint (JWT lookup by pubkey). Phase 2b's runtime-api pool also
// needs the encrypted account seed and pubkey lookup KEYED BY WORKSPACE ID — the
// host-side pool has no per-request workspace context when it bootstraps a
// connection, so it can't run under FORCEd RLS the way request-path code does.
//
// Both helpers are narrow:
//   - return ONE column each (no row-shape exposure),
//   - filter out archived workspaces,
//   - granted to `agentworkspace` only (not PUBLIC).
//
// The seed is encrypted (PR5 vault, AAD-bound to workspaceId), so reading the
// ciphertext cross-tenant is useless without the matching AAD on decrypt — defense
// in depth on top of the granted access.

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION workspace.nats_account_seed_cipher_by_workspace(p_workspace_id UUID)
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
    REVOKE ALL ON FUNCTION workspace.nats_account_seed_cipher_by_workspace(UUID) FROM PUBLIC;
    DO $grant$ BEGIN
      EXECUTE format('GRANT EXECUTE ON FUNCTION workspace.nats_account_seed_cipher_by_workspace(UUID) TO %I', current_user);
    END $grant$;

    CREATE OR REPLACE FUNCTION workspace.nats_account_pubkey_by_workspace(p_workspace_id UUID)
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
    REVOKE ALL ON FUNCTION workspace.nats_account_pubkey_by_workspace(UUID) FROM PUBLIC;
    DO $grant$ BEGIN
      EXECUTE format('GRANT EXECUTE ON FUNCTION workspace.nats_account_pubkey_by_workspace(UUID) TO %I', current_user);
    END $grant$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS workspace.nats_account_pubkey_by_workspace(UUID);
    DROP FUNCTION IF EXISTS workspace.nats_account_seed_cipher_by_workspace(UUID);
  `);
};
