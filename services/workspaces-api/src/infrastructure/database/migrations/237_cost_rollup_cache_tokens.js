// 🟡 INFRASTRUCTURE LAYER — Cost cache-hit (WS3 §4 / mig 124 follow-through): carry the cache-token
// columns from cost_event into the pre-aggregated cost_rollup so the dashboard can show the cache-hit
// ratio (cache_read / (cache_read + cache_write + input)) — the single highest-leverage cost metric.
//
// cost_event already has tokens_cache_read / tokens_cache_write (mig 124); the worker emits them and
// insert() persists them to the ledger. But the rollup (mig 209) stopped at cost/tokens_in/tokens_out,
// so the FAST dashboard read had no cache signal. This migration:
//   1. adds tokens_cache_read / tokens_cache_write to cost_rollup (BIGINT, default 0 — matches tokens_in/out),
//   2. one-time idempotent BACKFILL from cost_event so historical buckets are correct on day one.
// The incremental upsert in PostgresCostLedgerRepository.insert() keeps them current going forward.
// Additive + idempotent + reversible.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.cost_rollup
      ADD COLUMN IF NOT EXISTS tokens_cache_read  BIGINT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS tokens_cache_write BIGINT NOT NULL DEFAULT 0;

    -- One-time idempotent backfill from the ledger. Runs as the migration superuser (sees every
    -- workspace); the per-bucket GROUP BY keeps it tenant-correct. IS NOT DISTINCT FROM matches the
    -- NULL goal_id (unattributed) bucket. Re-run-safe: it sets, never increments.
    UPDATE workspace.cost_rollup r
       SET tokens_cache_read  = agg.tcr,
           tokens_cache_write = agg.tcw
      FROM (
        SELECT workspace_id,
               date_trunc('day', ts)::date AS bucket_day,
               agent_id, model, goal_id,
               SUM(tokens_cache_read)  AS tcr,
               SUM(tokens_cache_write) AS tcw
          FROM workspace.cost_event
         GROUP BY workspace_id, date_trunc('day', ts)::date, agent_id, model, goal_id
      ) agg
     WHERE r.workspace_id = agg.workspace_id
       AND r.bucket_day   = agg.bucket_day
       AND r.agent_id     = agg.agent_id
       AND r.model        = agg.model
       AND r.goal_id      IS NOT DISTINCT FROM agg.goal_id;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.cost_rollup
      DROP COLUMN IF EXISTS tokens_cache_read,
      DROP COLUMN IF EXISTS tokens_cache_write;
  `);
};
