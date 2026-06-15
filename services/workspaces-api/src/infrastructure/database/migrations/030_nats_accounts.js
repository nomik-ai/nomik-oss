// 🟡 INFRASTRUCTURE LAYER - WS-ISO PR4 P3 phase 2: per-workspace NATS account.
//
// Every workspace is its own NATS account (the broker-level tenant boundary).
// At workspace-create the lifecycle hook mints an account JWT signed by the
// deployment operator (operator seed in env, never in DB), stores:
//   nats_account_public_key  TEXT     — the account NKey id ("A…"); the resolver lookup key.
//   nats_account_jwt         TEXT     — the signed account JWT (served by the workspaces-api
//                                       resolver endpoint to the NATS server on demand).
//   nats_account_seed        TEXT     — the account NKey seed ("SA…"); used by runtime-api
//                                       to mint per-principal user JWTs at session create.
//                                       Stored encrypted (vault crypto, AAD-bound to workspaceId)
//                                       since possession of the seed = ability to mint any user
//                                       in this account.
//
// Idempotent; backfills nothing (per user direction "I don't care about existing seeds, move
// forward") — pre-existing workspaces simply have NULLs and won't have NATS accounts until
// a future explicit mint pass. New workspaces always get accounts at create-time.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspaces
      ADD COLUMN IF NOT EXISTS nats_account_public_key TEXT,
      ADD COLUMN IF NOT EXISTS nats_account_jwt TEXT,
      ADD COLUMN IF NOT EXISTS nats_account_seed_ciphertext TEXT;

    -- Resolver-side lookup (NATS server fetches the JWT by pubkey on every account
    -- introspection; index it).
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_nats_account_pubkey
      ON workspace.workspaces(nats_account_public_key)
      WHERE nats_account_public_key IS NOT NULL;

    -- The resolver endpoint must look up accounts cross-tenant (the NATS server has
    -- no workspace context — it asks "is this account JWT valid?" by pubkey alone).
    -- FORCEd RLS on workspace.workspaces would block that; a SECURITY DEFINER
    -- function owned by the superuser bypasses RLS for this one narrow surface
    -- (returns only the JWT, which is public-by-design — it's a signed claim the
    -- NATS server is going to admit). Bound tightly so callers can't pivot:
    -- single column, single arg, plain pubkey lookup, no row metadata exposed.
    CREATE OR REPLACE FUNCTION workspace.nats_account_jwt_by_pubkey(p_pubkey TEXT)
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

    -- Strip default PUBLIC EXECUTE; explicit grants below. We grant to
    -- current_user (the role running migrations = the app role) rather than
    -- hardcoding a name: local dev provisions it as 'agentworkspace', CI
    -- provisions it as 'agentworkspace_app'. Per the universal-service-
    -- architecture standard the app role is always the migrator, so
    -- current_user is the right anchor.
    REVOKE ALL ON FUNCTION workspace.nats_account_jwt_by_pubkey(TEXT) FROM PUBLIC;
    DO $grant$ BEGIN
      EXECUTE format('GRANT EXECUTE ON FUNCTION workspace.nats_account_jwt_by_pubkey(TEXT) TO %I', current_user);
    END $grant$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS workspace.nats_account_jwt_by_pubkey(TEXT);
    DROP INDEX IF EXISTS workspace.idx_workspaces_nats_account_pubkey;
    ALTER TABLE workspace.workspaces
      DROP COLUMN IF EXISTS nats_account_public_key,
      DROP COLUMN IF EXISTS nats_account_jwt,
      DROP COLUMN IF EXISTS nats_account_seed_ciphertext;
  `);
};
