// 🟡 INFRASTRUCTURE LAYER - WS-ISO PR6: RS256 keyring for JWKS + rotation.
//
// Today access tokens are signed with one static keypair loaded from env at boot
// (JWT_PRIVATE_KEY + JWT_PUBLIC_KEY); rotating means a config push + a restart of
// every verifier. Production-grade rotation needs:
//
//   • Multiple keys live simultaneously — at least one ACTIVE (signs) and one or
//     more PREVIOUS (still valid for verify during rollover).
//   • Each token carries a `kid` (key id) in its JWS header pointing at exactly
//     which key signed it; verifiers fetch the matching public key by kid from a
//     well-known JWKS endpoint.
//   • Key material is sensitive — the private PEM is stored, but encrypted at
//     rest by PR5 vault crypto (AAD = the kid so a row moved between rows fails
//     to decrypt). The public PEM is non-secret.
//
// Status lifecycle: active → previous → retired. Mutations of `status` (rotation)
// are done by a future admin endpoint; this migration is just the schema.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS auth.jwt_keys (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      kid TEXT NOT NULL UNIQUE,                       -- key id stamped in every JWS header
      algorithm TEXT NOT NULL DEFAULT 'RS256',
      public_key TEXT NOT NULL,                       -- PEM, non-secret, served by JWKS endpoint
      private_key_ciphertext TEXT NOT NULL,           -- PEM, encrypted via PR5 vault (AAD = kid)
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'previous', 'retired')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      rotated_in_at TIMESTAMPTZ,                      -- when this key became 'active'
      retired_at TIMESTAMPTZ                          -- when it left 'previous' for 'retired'
    );

    -- At most ONE active key at any time; partial unique index enforces it.
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_jwt_keys_one_active
      ON auth.jwt_keys((1)) WHERE status = 'active';

    -- JWKS endpoint queries "every non-retired key" — index for hot reads.
    CREATE INDEX IF NOT EXISTS idx_jwt_keys_status_not_retired
      ON auth.jwt_keys(status) WHERE status <> 'retired';
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS auth.idx_jwt_keys_status_not_retired;
    DROP INDEX IF EXISTS auth.uniq_jwt_keys_one_active;
    DROP TABLE IF EXISTS auth.jwt_keys;
  `);
};
