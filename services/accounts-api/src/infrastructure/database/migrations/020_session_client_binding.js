// 🟡 INFRASTRUCTURE LAYER — bind a refresh-token session to the CLIENT that
// minted it (BROWSER-EXTENSION-RELAY §5, RFC 9700 client-binding).
//
// Before this column auth.sessions was account-scoped only: a refresh family had
// no record of which flow created it, so an extension-issued refresh token and a
// web-cookie refresh token were INTERCHANGEABLE at the rotation layer — a stolen
// extension RT could rotate as the web client and vice-versa. `client_id` pins
// each session to its origin ('web_bff' for the first-party cookie flow,
// 'browser_extension' for the OAuth public client); JwtTokenService.refreshTokens
// rejects (and revokes the family, same as reuse) any refresh whose presenting
// client doesn't match the stamp.
//
// CLEAN CUT (pre-prod, no legacy contract): the column is NOT NULL. The ADD
// carries a transient DEFAULT of the canonical web/BFF client id so any
// pre-existing rows backfill to 'web_bff' (the only flow that minted sessions
// before the extension OAuth grant existed) and the NOT NULL holds atomically;
// the DEFAULT is then DROPPED so every NEW row must stamp its client_id
// explicitly — there is no nullable / silent-default path in the running code.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE auth.sessions
      ADD COLUMN IF NOT EXISTS client_id TEXT NOT NULL DEFAULT 'web_bff';

    -- Drop the transient default: new rows MUST set client_id explicitly
    -- (mint-time stamp), no silent fallback.
    ALTER TABLE auth.sessions
      ALTER COLUMN client_id DROP DEFAULT;

    -- Refresh rotation reads (refresh_token_hash, client_id) together; the
    -- existing refresh_token_hash index already covers the lookup, so no new
    -- index is needed (client_id is a low-cardinality equality check on a row
    -- already pinned by the unique-ish token hash).
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE auth.sessions
      DROP COLUMN IF EXISTS client_id;
  `);
};
