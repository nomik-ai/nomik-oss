// 🟡 INFRASTRUCTURE LAYER — next-UX P1 (scoped messages, S8): knowledge/RAG audience scope.
//
// The S8 seam of the canView checklist (docs/design/next-ux/gaps/03, ledger P1.3): if message-
// derived content is ever indexed into the knowledge store, the row must carry the source
// message's audience so retrieval can filter per-viewer — otherwise search/RAG re-broadcasts a
// scoped ("only-you") message to the whole workspace. The column + read filter land BEFORE any
// ingestion path exists, closing the seam ahead of its first writer (IMPLEMENTATION-PLAN
// invariant #7: one missed read seam = a leak).
//
//   audience — NULL = channel-wide (every existing row; behavior unchanged). Otherwise the
//              platform MessageAudienceSchema shape {mode:'channel'|'scoped', visibleTo[], reason}
//              (packages/platform/src/events/messaging.ts), carried verbatim from the message.
//              SERVER-STAMPED ONLY: no HTTP write path accepts it (same posture as trust/goal_id).
//
// Partial jsonb_path_ops GIN serves the `audience @> …` containment forms the read filter uses
// (appendAudienceClause in PostgresKnowledgeRepository). knowledge_item already runs FORCE RLS
// (mig 052): audience is an app-layer retrieval filter INSIDE the tenant, not a policy change.

exports.up = async function up(pool) {
  await pool.query(`
    ALTER TABLE workspace.knowledge_item ADD COLUMN IF NOT EXISTS audience JSONB;

    CREATE INDEX IF NOT EXISTS idx_knowledge_item_audience
      ON workspace.knowledge_item USING gin (audience jsonb_path_ops)
      WHERE audience IS NOT NULL;
  `);
};

exports.down = async function down(pool) {
  await pool.query(`
    DROP INDEX IF EXISTS workspace.idx_knowledge_item_audience;
    ALTER TABLE workspace.knowledge_item DROP COLUMN IF EXISTS audience;
  `);
};
