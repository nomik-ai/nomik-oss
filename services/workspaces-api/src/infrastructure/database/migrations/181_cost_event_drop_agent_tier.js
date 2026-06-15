// @migration-incompatible: ORACLE-UNIFICATION P4 — agent_tier is dead; agent_kind (migration 180) is the canonical classification and no shipped code SELECTs agent_tier. Intentional, lossless drop after the one-release projection window.
// ORACLE-UNIFICATION P4 (2026-06-03) — D-ORC-23 shim cleanup.
//
// docs/specs/ORACLE-UNIFICATION.md §5 P4: drop the `workspace.cost_event.agent_tier` column.
// Migration 180 added `agent_kind` as the canonical classification + the projection layer in
// PostgresCostLedgerRepository translates legacy agent_tier values on read. After one release
// window, every active row has agent_kind populated (or has been read+translated already), so
// agent_tier is dead. Drop the column + the index that referenced it.
//
// Data preservation note: agent_kind already carries the equivalent classification. The drop is
// lossless because the mapping is bijective: agent_tier='oracle' ↔ agent_kind='oracle',
// agent_tier='fleet' ↔ agent_kind='specialist'. The repo's P3 reader did the translation on every
// SELECT, so backoffice analytics that read CostEventRow.agentKind already see the unified value.

exports.up = async (db) => {
  await db.query(`ALTER TABLE workspace.cost_event DROP COLUMN IF EXISTS agent_tier`);
};

exports.down = async (db) => {
  await db.query(`
    ALTER TABLE workspace.cost_event
      ADD COLUMN IF NOT EXISTS agent_tier TEXT
  `);
  // Best-effort backfill: derive agent_tier from agent_kind for rollback continuity. Rows with
  // NULL agent_kind stay NULL (they were never classified).
  await db.query(`
    UPDATE workspace.cost_event
       SET agent_tier = CASE agent_kind
                          WHEN 'oracle' THEN 'oracle'
                          WHEN 'specialist' THEN 'fleet'
                          ELSE NULL
                        END
     WHERE agent_kind IS NOT NULL
  `);
};
