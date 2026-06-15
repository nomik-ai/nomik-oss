// 🟢 WS6 / SOTA §4.3 S3 — decay / forgetting / salience.
//
// Retrieval ranks on relevance alone (RRF + the S1 reranker); it has no sense of TIME or SALIENCE,
// so a 6-month-old note never touched again ranks identically to a fresh one. S3 adds the
// recency×frequency×importance dimension the memory literature treats as core (Generative Agents;
// FadeMem arXiv:2601.18642): the search use case blends a decay score after fusion, and every recall
// "touches" the rows it returns so frequently/recently-used memories stay warm.
//
//   last_accessed_at — when the row was last RETRIEVED (not just created); recency decays from this.
//   access_count     — how often it's been retrieved (a salience/frequency signal).
//   importance       — intrinsic weight [0,10]. Default by type: curated canon (standard/skill) = 8,
//                      everything else = 5 (neutral). A future importance-scorer can refine it.
//
// Additive + idempotent. last_accessed_at backfills to created_at (a row's best-known "freshness"
// anchor); new rows get now() via the column default. CHECK-constrained like the other knowledge cols.

exports.up = async function up(pool) {
  await pool.query(`
    ALTER TABLE workspace.knowledge_item
      ADD COLUMN IF NOT EXISTS last_accessed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      ADD COLUMN IF NOT EXISTS access_count     INTEGER     NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS importance       REAL        NOT NULL DEFAULT 5;

    -- Backfill: anchor recency to creation time; canon (standard/skill) is intrinsically important.
    UPDATE workspace.knowledge_item SET last_accessed_at = created_at WHERE last_accessed_at >= created_at;
    UPDATE workspace.knowledge_item SET importance = 8 WHERE type IN ('standard', 'skill');

    ALTER TABLE workspace.knowledge_item
      DROP CONSTRAINT IF EXISTS chk_knowledge_importance,
      ADD  CONSTRAINT chk_knowledge_importance CHECK (importance >= 0 AND importance <= 10),
      DROP CONSTRAINT IF EXISTS chk_knowledge_access_count,
      ADD  CONSTRAINT chk_knowledge_access_count CHECK (access_count >= 0);
  `);
};

exports.down = async function down(pool) {
  await pool.query(`
    ALTER TABLE workspace.knowledge_item
      DROP CONSTRAINT IF EXISTS chk_knowledge_importance,
      DROP CONSTRAINT IF EXISTS chk_knowledge_access_count,
      DROP COLUMN IF EXISTS importance,
      DROP COLUMN IF EXISTS access_count,
      DROP COLUMN IF EXISTS last_accessed_at;
  `);
};
