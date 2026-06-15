// 🟡 INFRASTRUCTURE — F4 Context Model: knowledge/memory carry contexts[] (CONTEXT-MODEL §10 F4).
//
// A knowledge item (memory · learning · gotcha · skill · standard · retro) is tagged with the
// Contexts it belongs to, so recall is clamped THROUGH the projection (project(), F3) — a broad
// agent that promoted a fact to Knowledge can't have a narrow agent recall it across an ungranted
// context (the laundering channel F4 closes). `context_ids = []` = workspace-wide (uniform server-
// seeded skills, etc.) and is always visible; a tagged item is visible only when the projection's
// visible contexts OVERLAP its tags.
//
// Additive + reversible. Existing rows default to '[]' (workspace-wide — unchanged visibility).
// No new table grants — the column inherits knowledge_item's existing RLS + app/rls_tester grants.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.knowledge_item
      ADD COLUMN IF NOT EXISTS context_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
    -- Default jsonb_ops GIN (indexes array ELEMENTS) supports the overlap existence operator
    -- (context_ids ?| array[...]) the projection's knowledgeInContexts uses.
    CREATE INDEX IF NOT EXISTS idx_knowledge_item_contexts
      ON workspace.knowledge_item USING gin (context_ids);
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_knowledge_item_contexts;
    ALTER TABLE workspace.knowledge_item DROP COLUMN IF EXISTS context_ids;
  `);
};
