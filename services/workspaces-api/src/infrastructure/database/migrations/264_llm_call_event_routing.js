// 🟡 INFRASTRUCTURE LAYER — 🧭 AUTO MODEL ROUTING (docs/specs/AUTO-MODEL-ROUTING.md).
//
// Adds workspace.llm_call_event.effort + route_reason so a per-turn auto-mode routing decision is
// HISTORICALLY AUDITABLE, not just live on the in-flight event + the per-message badge. With these:
//   - effort       → the reasoning effort the router chose for that call (low|medium|high|max).
//   - route_reason → the short decision string ("mode=auto score=5 tier=deep effort=max escalate:…").
// The model column already records the ROUTED model (the cost-by-model dashboard reads it raw), so
// these two complete the picture: which model AND how hard it thought AND why.
//
// Nullable, no default — pre-routing rows + pinned/fixed agents stay NULL. No index: low cardinality,
// grouping queries are infrequent, and the existing (workspace_id, ts) / provider indexes cover the
// dashboards. RLS-scoped via the existing llm_call_event_isolation policy (no policy change needed).
//
// Migration-runner note: dedup is by FILENAME (UNIQUE), so this `262_*` coexists with any other
// session's `262_*` (different suffix) — both apply; the numeric prefix only orders them.

exports.up = async function up(pool) {
  await pool.query(`
    ALTER TABLE workspace.llm_call_event
      ADD COLUMN IF NOT EXISTS effort TEXT,
      ADD COLUMN IF NOT EXISTS route_reason TEXT;

    COMMENT ON COLUMN workspace.llm_call_event.effort IS
      'AUTO MODEL ROUTING — reasoning effort the router chose for this call (low|medium|high|max). NULL on pinned/pre-routing rows. Worker/engine-injected, never model-set.';
    COMMENT ON COLUMN workspace.llm_call_event.route_reason IS
      'AUTO MODEL ROUTING — short decision string (mode/score/tier/effort/signals) for audit. NULL on pinned/pre-routing rows.';
  `);
};

exports.down = async function down(pool) {
  await pool.query(`
    ALTER TABLE workspace.llm_call_event
      DROP COLUMN IF EXISTS effort,
      DROP COLUMN IF EXISTS route_reason;
  `);
};
