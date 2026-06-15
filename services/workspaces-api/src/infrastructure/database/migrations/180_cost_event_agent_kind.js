// ORACLE-UNIFICATION P3 (2026-06-03) — D-ORC-23 dual-write column.
//
// docs/specs/ORACLE-UNIFICATION.md §5 P3: add `workspace.cost_event.agent_kind` as the canonical
// classification ('oracle' | 'specialist'). The existing `agent_tier` column ('oracle' | 'fleet')
// stays for one release so in-flight workers + analytics that still read it round-trip cleanly.
// P4 drops `agent_tier` in migration 1NN_cost_event_drop_agent_tier.js.
//
// Reader semantics (PostgresCostLedgerRepository, CostModule):
//   • Producers populate BOTH agent_kind and agent_tier where possible.
//   • Pre-P3 rows have agent_tier set but agent_kind NULL — the repo's projection translates
//     agent_tier on read so consumers always see a usable agentKind.
//   • Post-P4 rows have agent_kind only; the projection short-circuits at agent_kind.

exports.up = async (db) => {
  await db.query(`
    ALTER TABLE workspace.cost_event
      ADD COLUMN IF NOT EXISTS agent_kind TEXT
        CHECK (agent_kind IS NULL OR agent_kind IN ('oracle', 'specialist'))
  `);
  // Index for analytics that filter by kind (e.g. P5 OracleQuotaUpdater that will count tokens by
  // agent_kind='oracle' + engine='claude'). Partial index — only rows that carry the new column
  // ride it, so legacy NULL rows don't bloat the index.
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_cost_event_workspace_kind_engine
      ON workspace.cost_event (workspace_id, agent_kind, engine)
      WHERE agent_kind IS NOT NULL
  `);
};

exports.down = async (db) => {
  await db.query(`DROP INDEX IF EXISTS workspace.idx_cost_event_workspace_kind_engine`);
  await db.query(`ALTER TABLE workspace.cost_event DROP COLUMN IF EXISTS agent_kind`);
};
