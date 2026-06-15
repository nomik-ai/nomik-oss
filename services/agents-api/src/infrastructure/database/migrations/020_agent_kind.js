// 🟡 INFRASTRUCTURE LAYER — agents.kind enum (identity-collapse Phase 1).
//
// Replaces the quadruple-ontology Nomik detection
//   (1) agents.role='oracle' (schema layer)
//   (2) persona.oracleVersion truthy (runtime MCP gate)
//   (3) persona.name === 'oracle' (runtime MCP gate fallback)
//   (4) AGENT_TIER='oracle' env (engine tool-plane)
// with a single typed enum on agents.kind. Every layer that previously asked
// "is this Nomik?" now reads agents.kind = 'oracle'.
//
// Three kinds:
//   oracle       — the workspace capability oracle (was 'oracle'). One per
//                  workspace, schema-enforced via partial UNIQUE.
//   orchestrator — reserved for the structure-role exempt-from-standby tier
//                  (manager/lead/principal). NOT backfilled in Phase 1 — a
//                  later migration retires the structure-role regex by
//                  promoting matching agents to this kind.
//   specialist   — every other agent (the default IC).
//
// `role` is RETAINED as the operator-displayable label (free-text, e.g.
// "Workspace chief-of-staff"). `kind` is the type discriminator the platform
// reads. Two distinct concerns: identity-of-kind vs presentational-role.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE agents
      ADD COLUMN IF NOT EXISTS kind VARCHAR(16) NOT NULL DEFAULT 'specialist';

    ALTER TABLE agents DROP CONSTRAINT IF EXISTS valid_kind;
    ALTER TABLE agents ADD CONSTRAINT valid_kind
      CHECK (kind IN ('oracle', 'specialist', 'orchestrator'));

    UPDATE agents SET kind = 'oracle' WHERE role = 'oracle' AND kind <> 'oracle';

    DROP INDEX IF EXISTS uniq_agents_oracle_per_workspace;
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_agents_oracle_per_workspace
      ON agents (workspace_id)
      WHERE kind = 'oracle';

    CREATE INDEX IF NOT EXISTS idx_agents_kind ON agents(kind);
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS idx_agents_kind;
    DROP INDEX IF EXISTS uniq_agents_oracle_per_workspace;

    CREATE UNIQUE INDEX IF NOT EXISTS uniq_agents_oracle_per_workspace
      ON agents (workspace_id)
      WHERE role = 'oracle';

    ALTER TABLE agents DROP CONSTRAINT IF EXISTS valid_kind;
    ALTER TABLE agents DROP COLUMN IF EXISTS kind;
  `);
};
