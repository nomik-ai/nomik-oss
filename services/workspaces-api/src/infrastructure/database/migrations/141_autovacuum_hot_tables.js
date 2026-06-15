// 🟡 INFRASTRUCTURE LAYER — lower autovacuum_analyze_scale_factor on hot tables.
//
// Live PG audit (2026-05-28) found planner statistics completely stale on hot tables
// (n_mod_since_analyze=23-83, analyze_count=0, autoanalyze=0) because PG's default
// `autovacuum_analyze_scale_factor=0.1` requires 10% of n_live_tup modifications to
// trip the analyzer. With <500 rows per tenant table (dev) or <10k rows (early-stage
// prod) we almost never cross the threshold — the planner makes decisions on ZERO
// statistics, which shows up as `Planning: Buffers: shared hit=256-297` even for
// trivial queries (catalog probes to decide without stats).
//
// 0.05 (5%) + the existing 50-row floor (`autovacuum_analyze_threshold=50`) keeps
// stats fresh after far fewer mutations without burning CPU on barely-changed tables.
// Tables chosen are the ones on the request hot path (audit Finding P1-5):
//   - sandbox.sandbox_sessions  (listAgents fan-out, every 250ms on chat burst)
//   - auth.sessions             (every authenticated request)
//   - identity.principals       (every auth + every workspace member lookup)
//   - workspace.cost_event      (every NATS cost.recorded ingest)
//   - workspace.workspace_members (every RLS EXISTS — see migration 140)
//   - agent.agents              (every agent CRUD + every roster query)
//   - workspace.workspaces      (every authenticated request via RLS)

const HOT_TABLES = [
  'sandbox.sandbox_sessions',
  'auth.sessions',
  'identity.principals',
  'workspace.cost_event',
  'workspace.workspace_members',
  'agent.agents',
  'workspace.workspaces',
];

exports.up = async function (pool) {
  for (const t of HOT_TABLES) {
    // IF NOT EXISTS makes this idempotent; ALTER TABLE ... SET (...) replaces prior values.
    // We don't ALTER tables that don't exist (e.g. a service hasn't applied its own
    // migrations yet) — wrap each in a DO block that no-ops on missing-table.
    await pool.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.tables
          WHERE table_schema || '.' || table_name = '${t}'
        ) THEN
          ALTER TABLE ${t} SET (autovacuum_analyze_scale_factor = 0.05);
        END IF;
      END $$;
    `);
  }
};

exports.down = async function (pool) {
  for (const t of HOT_TABLES) {
    await pool.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.tables
          WHERE table_schema || '.' || table_name = '${t}'
        ) THEN
          ALTER TABLE ${t} RESET (autovacuum_analyze_scale_factor);
        END IF;
      END $$;
    `);
  }
};
