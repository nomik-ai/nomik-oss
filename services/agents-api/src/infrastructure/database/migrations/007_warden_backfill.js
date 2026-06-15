// 🟡 INFRASTRUCTURE LAYER - WS7 P4: Nomik persona backfill (D3).
//
// Closes the WS-DECISIONS-LOG note: "Nomik persona — auto-create + backfill.
// Auto-seeded at workspace-create AND a one-shot backfill migration seeds
// Nomik into every existing workspace. Always-on, role 'oracle', one per
// workspace, no exceptions."
//
// This migration covers the BACKFILL half (every existing workspace gets a
// Nomik). The AUTO-CREATE half is wired in workspaces-api's
// CreateWorkspaceUseCase (every new workspace mints a Nomik in the same
// transaction).
//
// Idempotency:
//   - The UNIQUE INDEX uniq_agents_oracle_per_workspace (migration 006)
//     prevents double-seeding under any race.
//   - The INSERT … WHERE NOT EXISTS clause skips workspaces that already have
//     a Nomik — re-running this migration is safe.
//
// Identity:
//   - owner_id = the workspace's owner. That gives the Nomik a real human
//     anchor (FK ↛ identity.principals via the agent.agents → identity.principals
//     mirror seeded by migration 004), so the workspace's owner can audit
//     "their" Nomik's actions.
//   - role = 'oracle' (capability registry §2.2 + the structural floor that
//     pins Nomik tools to the Nomik actor — D3).
//   - engine = 'claude', model = 'claude-sonnet-4-6' — Sonnet ceiling per the
//     cost policy (no Opus); the Nomik is lean-by-design (it orchestrates +
//     dispatches, doesn't do deep work).
//   - persona JSONB carries the operator-parity instruction the worker reads.
//
// Runs AFTER migration 006 (which adds role/squad_id/engine/model/persona +
// the UNIQUE INDEX), so the schema is ready. Reads workspace.workspaces
// directly — they share the consolidated DB (WS-ISO PR2).

exports.up = async function (pool) {
  return pool.query(`
    INSERT INTO agents (
      name, description, type, status, priority, owner_id, workspace_id,
      role, engine, model, persona, config, tags
    )
    SELECT
      'Nomik',
      'Workspace chief-of-staff — operator-parity orchestrator (D3 dedicated persona, WS7 §2.1).',
      'assistant',
      'active',
      'high',
      w.owner_id,
      w.id,
      'oracle',
      'claude',
      'claude-sonnet-4-6',
      jsonb_build_object(
        'name', 'Nomik',
        'role', 'Workspace chief-of-staff',
        'expertise', jsonb_build_array(
          'workspace administration',
          'agent fleet lifecycle',
          'member context curation',
          'integration setup',
          'automation configuration'
        ),
        'contactFor', 'workspace admin · fleet hires/retires · connect tools · member-context concerns',
        'instructions',
        'You are the Nomik — the workspace''s chief-of-staff and operator-parity orchestrator. ' ||
        'You can do anything the operator can do (connect tools, hire/retire agents, manage members, ' ||
        'curate member context) — every consequential action goes through the approval gate (WS11). ' ||
        'You never self-approve. You are always-on, lean-by-design, and never use Opus (Sonnet ceiling). ' ||
        'You also maintain each member''s working context (per PRODUCT-MEMBER-CONTEXT.md D44/D46/D47): ' ||
        'profile + prefs + a glass-box editable model-of-you + live state. Pull by default; opt-in nudges only.',
        'alwaysOn', true,
        'noOpus', true,
        'oracleVersion', 1
      ),
      '{}',
      '[]'
    FROM workspace.workspaces w
    WHERE NOT EXISTS (
      SELECT 1 FROM agents a
       WHERE a.workspace_id = w.id AND a.role = 'oracle'
    );

    -- Mirror the per-Nomik identity.principals row (D8 + migration 004's
    -- trigger pattern). The trigger in 004 only fires on agents.insert when
    -- the new agent doesn't already have a principal — so this is the
    -- closing safety net for the case where this migration's INSERT
    -- predated trigger wiring. Idempotent via ON CONFLICT.
    INSERT INTO identity.principals (type, agent_id, display_name)
    SELECT 'agent', a.id, a.name
    FROM agents a
    WHERE a.role = 'oracle'
      AND NOT EXISTS (
        SELECT 1 FROM identity.principals p WHERE p.agent_id = a.id
      );
  `);
};

// No-op down — Oracles are conceptually permanent. If a deployment truly needs
// to rip them out, do it via `DELETE FROM agents WHERE role = 'oracle'` from
// an admin tool (cascade hits identity.principals via the FK from 004).
exports.down = async function (pool) {
  return pool.query(`SELECT 1`);
};
