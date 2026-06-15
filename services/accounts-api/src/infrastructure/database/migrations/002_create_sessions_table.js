// 🟡 INFRASTRUCTURE LAYER - Sessions Table Migration (JWT Session Management)
// Schema matches PostgresSessionRepository (hashed access/refresh tokens at rest).

exports.up = async function(pool) {
  const query = `
    CREATE TABLE IF NOT EXISTS auth.sessions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

      -- User reference
      user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,

      -- SHA-256 hashes of the access + refresh tokens (never the raw token)
      token_hash TEXT NOT NULL,
      refresh_token_hash TEXT NOT NULL,
      expires_at TIMESTAMP NOT NULL,

      -- Device / request information for security auditing
      ip_address TEXT,
      user_agent TEXT,
      device_fingerprint TEXT,

      -- Session status
      is_revoked BOOLEAN NOT NULL DEFAULT false,

      -- Timestamps
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_used_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    -- Indexes for performance (lookups happen by hashed token)
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON auth.sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON auth.sessions(token_hash);
    CREATE INDEX IF NOT EXISTS idx_sessions_refresh_token_hash ON auth.sessions(refresh_token_hash);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON auth.sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_sessions_is_revoked ON auth.sessions(is_revoked);
  `;

  return pool.query(query);
};

exports.down = async function(pool) {
  return pool.query('DROP TABLE IF EXISTS auth.sessions');
};
