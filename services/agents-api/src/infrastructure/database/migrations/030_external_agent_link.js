// 🟡 INFRASTRUCTURE LAYER — next-UX P4 (frame 22 / Surface 4): link an agent to its external brain.
//
// An agent's "brain" can live OUTSIDE the sandbox: an external_agent binding (workspace.external_agent,
// workspaces-api mig 211 — endpoint_url + granted_tools, FORCE-RLS, SSRF-guarded at bind) holds where the
// brain is + the reach it was granted. These two NULLABLE columns let a normal agent.agents row point at
// that binding (external_binding_id) and pin the tool surface it may call (granted_tools — a snapshot of the
// binding's grant at create-time, enforced in-sandbox at the connector gate). Both are NULL for every
// in-sandbox agent; the engine:'external' create projection (CreateAgentUseCase, slice A1) sets them.
//
// NO FK on external_binding_id — same loose-coupling posture as squad_id (mig 006): the binding lives in the
// `workspace` schema (same DB), agents-api migrates LAST so it exists, but coupling agent lifecycle to a
// cross-schema row's deletion is undesirable; the create path verifies the binding is live + same-workspace.
// Additive + idempotent + reversible. No backfill (no external agents exist yet).

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE agents
      ADD COLUMN IF NOT EXISTS external_binding_id UUID,
      ADD COLUMN IF NOT EXISTS granted_tools JSONB;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE agents
      DROP COLUMN IF EXISTS granted_tools,
      DROP COLUMN IF EXISTS external_binding_id;
  `);
};
