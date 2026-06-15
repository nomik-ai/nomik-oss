// 🟡 INFRASTRUCTURE LAYER - TOOL-ECONOMICS Phase 0 — cost_event analytics-v1 extensions.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §10 Phase 0 + §0.9 maximum-fidelity payload schema.
//
// Adds 22 nullable columns to workspace.cost_event so the per-turn rollup carries everything
// needed for backoffice analytics WITHOUT a join against tool_event / llm_call_event for the
// common dashboard queries. All NULL on historical rows; populated by the worker emit path
// from values ALREADY in scope (no new computation on the hot path — §0.5 invariant).
//
// What each group enables:
//   - run_id                — joins to tool_event + llm_call_event via run_id
//   - cache_hit_rate        — turnMetricsFromUsage(usage).cacheHitRate, already computed
//   - latency_ms / ttft_ms  — yielded today on turn_result, just not stored
//   - bytes_{catalog,history,system,turn}
//                           — FIRST call of the turn (per resolved ASK 2026-05-31)
//                             measured via Buffer.byteLength(JSON.stringify(...)) at
//                             claude.engine.ts:540-548 when iter === 0
//   - turn rollups          — counts already tracked in the engine; fast dashboard reads
//                             without per-event SUM
//   - ceremony_ratio        — output ceremony (tool_use blocks) vs reasoning (text)
//   - assembly_context_pct  — lastContextPct (agent-worker.ts:483) at turn start
//   - prompt_sha            — ORACLE_PROMPT_LOCKED_SHA256 at turn time (correlate SHA bumps
//                             with metric regressions in panels)
//   - tools_catalog_sha     — sha256 of projected catalog at first call (cache effectiveness
//                             correlation when catalog changes)
//   - runtime_image_sha     — agent runtime image identity ("did the deploy regress us?")
//   - agent_role/tier       — classification splits in panels
//   - turn_interrupted      — barge-in flag
//   - history_repaired_*    — anthropicHistoryGuard outcomes (D-HEAL-15)
//   - budget_note_emitted   — D-HEAL-12 context-pressure signal
//
// All columns nullable so historical rows + non-claude engines stay valid. The repo and
// GetAgentCostFeed aggregates are extended in the same Phase 0 commit; the AggregatesHeader
// tile + per-column CostEventsPanel cells light up automatically once the worker starts
// populating.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.cost_event
      -- Phase 0 base 8 — join key + turn-level perf/cost rollup
      ADD COLUMN IF NOT EXISTS run_id          UUID,
      ADD COLUMN IF NOT EXISTS cache_hit_rate  NUMERIC(5,4),
      ADD COLUMN IF NOT EXISTS latency_ms      INTEGER,
      ADD COLUMN IF NOT EXISTS ttft_ms         INTEGER,
      ADD COLUMN IF NOT EXISTS bytes_catalog   INTEGER,
      ADD COLUMN IF NOT EXISTS bytes_history   INTEGER,
      ADD COLUMN IF NOT EXISTS bytes_system    INTEGER,
      ADD COLUMN IF NOT EXISTS bytes_turn      INTEGER,

      -- §0.9 deep-dive: turn-level rollups (fast dashboard without per-event aggregation)
      ADD COLUMN IF NOT EXISTS tool_calls_count    INTEGER,
      ADD COLUMN IF NOT EXISTS llm_calls_count     INTEGER,
      ADD COLUMN IF NOT EXISTS api_calls_count     INTEGER,
      ADD COLUMN IF NOT EXISTS tool_errors_count   INTEGER,
      ADD COLUMN IF NOT EXISTS retries_count       INTEGER,
      ADD COLUMN IF NOT EXISTS iter_count          INTEGER,

      -- §0.9 context economics — THE deep-dive cost/cache surface
      ADD COLUMN IF NOT EXISTS ceremony_ratio       NUMERIC(5,4),
      ADD COLUMN IF NOT EXISTS assembly_context_pct NUMERIC(5,4),
      ADD COLUMN IF NOT EXISTS prompt_sha           TEXT,
      ADD COLUMN IF NOT EXISTS tools_catalog_sha    TEXT,

      -- §0.9 runtime provenance — correlate regressions with builds
      ADD COLUMN IF NOT EXISTS runtime_image_sha    TEXT,

      -- §0.9 agent classification at turn time
      ADD COLUMN IF NOT EXISTS agent_role           TEXT,
      ADD COLUMN IF NOT EXISTS agent_tier           TEXT,

      -- §0.9 health signals
      ADD COLUMN IF NOT EXISTS turn_interrupted        BOOLEAN,
      ADD COLUMN IF NOT EXISTS history_repaired_count  SMALLINT,
      ADD COLUMN IF NOT EXISTS budget_note_emitted     BOOLEAN;

    -- Partial index — only rows that have a run_id (post-Phase-0 turns) participate.
    -- Powers the join key for tool_event + llm_call_event lookup by run.
    CREATE INDEX IF NOT EXISTS idx_cost_event_run
      ON workspace.cost_event (run_id)
      WHERE run_id IS NOT NULL;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_cost_event_run;
    ALTER TABLE workspace.cost_event
      DROP COLUMN IF EXISTS run_id,
      DROP COLUMN IF EXISTS cache_hit_rate,
      DROP COLUMN IF EXISTS latency_ms,
      DROP COLUMN IF EXISTS ttft_ms,
      DROP COLUMN IF EXISTS bytes_catalog,
      DROP COLUMN IF EXISTS bytes_history,
      DROP COLUMN IF EXISTS bytes_system,
      DROP COLUMN IF EXISTS bytes_turn,
      DROP COLUMN IF EXISTS tool_calls_count,
      DROP COLUMN IF EXISTS llm_calls_count,
      DROP COLUMN IF EXISTS api_calls_count,
      DROP COLUMN IF EXISTS tool_errors_count,
      DROP COLUMN IF EXISTS retries_count,
      DROP COLUMN IF EXISTS iter_count,
      DROP COLUMN IF EXISTS ceremony_ratio,
      DROP COLUMN IF EXISTS assembly_context_pct,
      DROP COLUMN IF EXISTS prompt_sha,
      DROP COLUMN IF EXISTS tools_catalog_sha,
      DROP COLUMN IF EXISTS runtime_image_sha,
      DROP COLUMN IF EXISTS agent_role,
      DROP COLUMN IF EXISTS agent_tier,
      DROP COLUMN IF EXISTS turn_interrupted,
      DROP COLUMN IF EXISTS history_repaired_count,
      DROP COLUMN IF EXISTS budget_note_emitted;
  `);
};
