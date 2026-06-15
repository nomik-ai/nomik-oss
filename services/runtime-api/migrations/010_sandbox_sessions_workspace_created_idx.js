// 🟡 INFRASTRUCTURE LAYER — composite (workspace_id, created_at DESC) index for the
// listAgents hot path.
//
// Background: NatsAgentMessagingGateway.listAgentsUncached() runs
//   SELECT * FROM sandbox_sessions ORDER BY created_at DESC LIMIT 500
// on every listAgents() cache miss (F4 in-process TTL is 250ms, so this fires
// 4× per second under chat-burst load + on every UI poll). RLS implicitly adds
//   WHERE workspace_id::text = current_setting('app.current_workspace', true)
// (per migration 005_sandbox_isolation.js). The existing single-column index on
// workspace_id (migration 004) handles the WHERE clause but PG still has to do
// a separate in-memory sort of every matching row to apply ORDER BY + LIMIT.
//
// This composite index lets PG do an index range scan: filter by workspace via
// the leading column, then walk the next LIMIT rows in created_at DESC order
// directly off the btree. Sub-millisecond regardless of table size.
//
// Idempotent (CREATE INDEX IF NOT EXISTS). Non-concurrent — this is a
// forward-looking optimization, not an emergency hotfix on a busy prod table.
//
// See docs/specs/AGENT-RUNTIME/LATENCY-AUDIT-AND-FIXES.md WIN-3.

exports.up = async function (db) {
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_sandbox_sessions_workspace_created
      ON sandbox_sessions (workspace_id, created_at DESC);
  `);
};

exports.down = async function (db) {
  await db.query(`DROP INDEX IF EXISTS idx_sandbox_sessions_workspace_created;`);
};
