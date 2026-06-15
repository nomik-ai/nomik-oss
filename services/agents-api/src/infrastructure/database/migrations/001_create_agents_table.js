// 🟡 INFRASTRUCTURE LAYER - Agents Table Migration
// Schema matches PostgresAgentRepository. config/tags are TEXT because the
// repository serializes them with JSON.stringify on write and JSON.parse on read.

exports.up = async function(pool) {
  const query = `
    CREATE TABLE IF NOT EXISTS agents (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(255) NOT NULL,
      description TEXT,
      type VARCHAR(50) NOT NULL DEFAULT 'task',
      status VARCHAR(50) NOT NULL DEFAULT 'active',
      priority VARCHAR(20) NOT NULL DEFAULT 'medium',
      owner_id UUID NOT NULL,
      config TEXT NOT NULL DEFAULT '{}',
      tags TEXT NOT NULL DEFAULT '[]',
      last_execution TIMESTAMP,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CONSTRAINT valid_name CHECK (length(name) >= 1 AND length(name) <= 255),
      CONSTRAINT valid_status CHECK (status IN ('active', 'paused', 'stopped', 'error')),
      CONSTRAINT valid_type CHECK (type IN ('task', 'assistant', 'automation', 'monitor')),
      CONSTRAINT valid_priority CHECK (priority IN ('low', 'medium', 'high', 'critical'))
    );

    CREATE INDEX IF NOT EXISTS idx_agents_owner_id ON agents(owner_id);
    CREATE INDEX IF NOT EXISTS idx_agents_status ON agents(status);
    CREATE INDEX IF NOT EXISTS idx_agents_type ON agents(type);
    CREATE INDEX IF NOT EXISTS idx_agents_created_at ON agents(created_at);
  `;

  return pool.query(query);
};

exports.down = async function(pool) {
  return pool.query('DROP TABLE IF EXISTS agents');
};
