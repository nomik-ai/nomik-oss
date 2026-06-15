// 🟡 INFRASTRUCTURE LAYER - Users Table Migration (Raw SQL)

exports.up = async function(pool) {
  const query = `
    -- Create auth schema if it doesn't exist
    CREATE SCHEMA IF NOT EXISTS auth;

    CREATE TABLE IF NOT EXISTS auth.users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

      -- Authentication fields
      email VARCHAR(254) NOT NULL UNIQUE,
      password_hash TEXT,

      -- Profile fields (Pure State-of-the-Art 2026)
      display_name VARCHAR(50) NOT NULL, -- What user wants to be called
      full_name VARCHAR(100), -- Complete legal name (optional)
      role VARCHAR(20) DEFAULT 'user',
      avatar_url TEXT,

      -- GitHub integration
      github_id VARCHAR(255) UNIQUE,

      -- Status fields
      is_email_verified BOOLEAN DEFAULT false,
      is_active BOOLEAN DEFAULT true,

      -- Security fields
      login_attempts INTEGER DEFAULT 0,
      locked_until TIMESTAMP,

      -- Email verification / password reset (read by PostgresUserRepository)
      email_verification_token TEXT,
      email_verification_expires_at TIMESTAMP,
      password_reset_token TEXT,
      password_reset_expires_at TIMESTAMP,

      -- Arbitrary per-user metadata
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,

      -- Timestamps
      last_login_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

      -- Constraints (Pure State-of-the-Art 2026)
      CONSTRAINT valid_email CHECK (email ~ '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' AND length(email) <= 254),
      CONSTRAINT valid_display_name CHECK (length(display_name) >= 1 AND length(display_name) <= 50),
      CONSTRAINT valid_full_name CHECK (full_name IS NULL OR (length(full_name) >= 1 AND length(full_name) <= 100)),
      CONSTRAINT valid_role CHECK (role IN ('user', 'admin', 'moderator'))
    );

    -- Indexes for performance
    CREATE INDEX IF NOT EXISTS idx_users_email ON auth.users(email);
    CREATE INDEX IF NOT EXISTS idx_users_github_id ON auth.users(github_id);
    CREATE INDEX IF NOT EXISTS idx_users_is_active ON auth.users(is_active);
    CREATE INDEX IF NOT EXISTS idx_users_is_email_verified ON auth.users(is_email_verified);
    CREATE INDEX IF NOT EXISTS idx_users_role ON auth.users(role);
    CREATE INDEX IF NOT EXISTS idx_users_display_name ON auth.users(display_name);
    CREATE INDEX IF NOT EXISTS idx_users_full_name ON auth.users(full_name);
    CREATE INDEX IF NOT EXISTS idx_users_created_at ON auth.users(created_at);
  `;

  return pool.query(query);
};

exports.down = async function(pool) {
  return pool.query('DROP TABLE IF EXISTS auth.users; DROP SCHEMA IF EXISTS auth CASCADE;');
};