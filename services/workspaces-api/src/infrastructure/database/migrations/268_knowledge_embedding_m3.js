// 🟢 MULTILINGUAL Phase 3b (REFACTOR-3, Decision D1) — BGE-M3 multilingual embedding space.
//
// The local default embedder (nomic-embed-text, 768-d) is ENGLISH-ONLY, so the *semantic* skill/
// knowledge matcher — the PRIMARY matcher — is English-biased: a non-English workspace gets ~zero
// semantic skill influence. The fix is BGE-M3 (1024-d, 100+ langs, 8192 ctx). BGE-M3 is a NEW
// dimensionality, so it needs its own dim-tagged column — never zero-pad across spaces (D-BUG-2).
//
//   • embedding_m3 vector(1024) — native BGE-M3 dense space. Parallel to embedding(1536, OpenAI)
//     and embedding_local(768, nomic). Search routes by the query vector's OWN dimensionality
//     (see repo) so a cross-provider cosine is structurally impossible.
//
// ADDITIVE + REVERSIBLE. embedding(1536)/embedding_local(768) are kept and stay populated, so existing
// rows survive a flag flip untouched. The m3 backfill is purely additive (never clears the old cols).
// The ONE caveat: rows WRITTEN while bge-m3 is the default land solely in embedding_m3 — flipping
// KNOWLEDGE_EMBEDDER back to nomic without re-embedding them leaves them vector-search-dead. The
// reverse pass `ReembedKnowledgeUseCase.backfillLocal` (cli: `backfill:m3-embeddings -- --reverse`)
// re-embeds those rows into embedding_local so rollback is genuinely lossless — run it before flipping
// back. (down() below normalizes any dims=1024 stamp first so re-narrowing the constraint can't throw.)
//
// HNSW (pgvector >= 0.5; image is 0.8.2), same recipe as migration 183 — partial index over the
// active, embedded rows. No legacy-unknown exclusion needed: the column is brand-new (all NULL until
// the ReembedKnowledgeUseCase m3 backfill / post-cutover writes populate it).

exports.up = async function up(pool) {
  await pool.query(`
    ALTER TABLE workspace.knowledge_item
      ADD COLUMN IF NOT EXISTS embedding_m3 vector(1024);

    -- widen the provenance dims constraint to admit the 1024-d BGE-M3 space (was 768/1536, mig 183).
    ALTER TABLE workspace.knowledge_item
      DROP CONSTRAINT IF EXISTS chk_knowledge_embedding_dims,
      ADD  CONSTRAINT chk_knowledge_embedding_dims
           CHECK (embedding_dims IS NULL OR embedding_dims IN (768, 1024, 1536));

    -- HNSW on the native BGE-M3 1024-d column (same m/ef_construction as the existing two spaces).
    -- Initially empty (all rows NULL) so the build is cheap; the m3 backfill populates it.
    CREATE INDEX IF NOT EXISTS idx_knowledge_item_embedding_m3_hnsw
      ON workspace.knowledge_item USING hnsw (embedding_m3 vector_cosine_ops) WITH (m = 16, ef_construction = 64)
      WHERE embedding_m3 IS NOT NULL AND status = 'active';
  `);
};

exports.down = async function down(pool) {
  await pool.query(`
    DROP INDEX IF EXISTS workspace.idx_knowledge_item_embedding_m3_hnsw;

    -- Normalize any post-cutover provenance BEFORE re-narrowing the constraint. A row written while
    -- KNOWLEDGE_EMBEDDER=bge-m3 carries embedding_dims=1024; Postgres validates a new CHECK against all
    -- existing rows immediately, so re-adding IN (768,1536) would THROW unless we clear those stamps
    -- first. The embedding_m3 vector is dropped just below anyway, so a row that has ONLY m3 becomes
    -- FTS-only after down() (the schema-rollback's inherent, acknowledged data loss — flag-rollback
    -- preserves it; run ReembedKnowledgeUseCase.backfillLocal first to keep vector recall). Rows that
    -- also hold a legacy vector keep their real 768/1536 stamp.
    UPDATE workspace.knowledge_item
       SET embedding_dims = NULL, embedding_model = NULL
     WHERE embedding_dims = 1024;

    -- restore the migration-183 dims constraint (768/1536).
    ALTER TABLE workspace.knowledge_item
      DROP CONSTRAINT IF EXISTS chk_knowledge_embedding_dims,
      ADD  CONSTRAINT chk_knowledge_embedding_dims
           CHECK (embedding_dims IS NULL OR embedding_dims IN (768, 1536));

    ALTER TABLE workspace.knowledge_item DROP COLUMN IF EXISTS embedding_m3;
  `);
};
