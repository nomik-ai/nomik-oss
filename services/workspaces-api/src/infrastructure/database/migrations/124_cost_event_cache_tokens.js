// 🟡 INFRASTRUCTURE LAYER - cost ledger: cache token volume.
//
// Adds the two cache-token columns the cost_event ledger was missing. Before
// this, the ledger stored input/output/reasoning tokens but NOT cache reads —
// so M3 (cache hit ratio = cache_read / (cache_read + cache_write + input)),
// the single highest-leverage cost metric, was uncomputable from the durable
// truth and only recoverable by scraping each worker's worker.log.
//
//   tokens_cache_read   the 90%-off prefix-hit tokens (Anthropic
//                       cache_read_input_tokens / OpenAI cached_tokens)
//   tokens_cache_write  cache-creation tokens (5m=1.25x / 1h=2x write surcharge)
//
// Both default 0 so historical rows + engines without the concept (local) stay
// valid. The producer (agent-worker emitCostEvent) now reads every SDK usage
// shape (Anthropic snake_case included — the prior camelCase-only read logged
// 0/0 for the Claude engine on every turn) and carries these on the
// CostRecordedSchema wire shape; CostModule maps them here.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.cost_event
      ADD COLUMN IF NOT EXISTS tokens_cache_read  INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS tokens_cache_write INTEGER NOT NULL DEFAULT 0;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.cost_event
      DROP COLUMN IF EXISTS tokens_cache_read,
      DROP COLUMN IF EXISTS tokens_cache_write;
  `);
};
