// 🟡 INFRASTRUCTURE LAYER - WS7 P1: fleet identity on agents.
//
// Closes WS7's data-model bullet (§4): `agents` becomes the source of truth
// for the per-workspace roster (replacing the static frontend `agentRoster.json`).
// Adds the four fields the Nomik + UI + fleet-lifecycle need to talk about
// an agent as a first-class workspace citizen:
//
//   role         — 'oracle' | 'lead' | 'member' | …  (Nomik is the
//                  always-on chief-of-staff; one per workspace, seeded by
//                  migration 018 on the workspaces-api side).
//   squad_id     — UUID FK to workspace.workspace_squads (added by
//                  workspaces-api migration 014). Same DB post-WS-ISO
//                  consolidation, so a real FK (not an app-link).
//   engine       — 'claude' | 'gemini' | 'codex' | …  (the SDK lane the
//                  worker runs on; was hardcoded via `cliType` in the
//                  request_agent path; now per-agent + queryable).
//   model        — 'claude-sonnet-4-6' | 'claude-haiku-4-5-…' | …  (no
//                  Opus per the cost policy; enforced upstream by the
//                  ModelPolicy in WS3 — this column just records what
//                  was picked).
//   persona      — JSONB; name/role/expertise/contactFor/instructions
//                  blob the worker reads. Replaces the synthesized blob
//                  the dead `hireAgent()` used to construct in-flight.
//
// Status now also admits `'resting'` (standby/wake — see `wake_agent` flow
// in NatsAgentMessagingGateway). The agent is on the roster but its
// runtime session is paused; `agent.wake` brings it back. This makes
// standby a first-class state queryable by the UI, not just runtime-side
// soft state.
//
// All additive + nullable so the migration is safe to run alongside the
// dead `hireAgent()` path while WS7 cuts that over.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE agents
      ADD COLUMN IF NOT EXISTS role     VARCHAR(32),
      ADD COLUMN IF NOT EXISTS squad_id UUID,
      ADD COLUMN IF NOT EXISTS engine   VARCHAR(32),
      ADD COLUMN IF NOT EXISTS model    VARCHAR(128),
      ADD COLUMN IF NOT EXISTS persona  JSONB NOT NULL DEFAULT '{}'::jsonb;

    -- 'resting' state for standby/wake. ALTER + re-add the CHECK so the
    -- expanded enum is enforced without dropping the column.
    ALTER TABLE agents DROP CONSTRAINT IF EXISTS valid_status;
    ALTER TABLE agents ADD CONSTRAINT valid_status
      CHECK (status IN ('active', 'paused', 'stopped', 'error', 'resting', 'retired'));

    -- role is free-form today (oracle|lead|member|…) — enforce a minimum
    -- length when set so callers can't insert empty strings, but stay open
    -- to new roles (squad system grows under the operator's control).
    ALTER TABLE agents DROP CONSTRAINT IF EXISTS valid_role;
    ALTER TABLE agents ADD CONSTRAINT valid_role
      CHECK (role IS NULL OR length(role) BETWEEN 1 AND 32);

    -- One oracle per workspace. The seed flow (workspaces-api migration 018)
    -- + the CreateWorkspaceUseCase auto-create hook both rely on this. Partial
    -- index, so non-oracle agents stay unconstrained.
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_agents_oracle_per_workspace
      ON agents (workspace_id)
      WHERE role = 'oracle';

    CREATE INDEX IF NOT EXISTS idx_agents_squad_id ON agents(squad_id);
    CREATE INDEX IF NOT EXISTS idx_agents_role     ON agents(role);
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS uniq_agents_oracle_per_workspace;
    DROP INDEX IF EXISTS idx_agents_squad_id;
    DROP INDEX IF EXISTS idx_agents_role;

    ALTER TABLE agents DROP CONSTRAINT IF EXISTS valid_role;
    ALTER TABLE agents DROP CONSTRAINT IF EXISTS valid_status;
    ALTER TABLE agents ADD CONSTRAINT valid_status
      CHECK (status IN ('active', 'paused', 'stopped', 'error'));

    ALTER TABLE agents
      DROP COLUMN IF EXISTS persona,
      DROP COLUMN IF EXISTS model,
      DROP COLUMN IF EXISTS engine,
      DROP COLUMN IF EXISTS squad_id,
      DROP COLUMN IF EXISTS role;
  `);
};
