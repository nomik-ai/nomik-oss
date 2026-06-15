// 🟢 WS6 / AGENT-MEMORY §12.5A (D-BUG-2, D-MEM-20) — embedding-space integrity.
//
// The dual-write embedder zero-padded local 768-dim (nomic-embed-text) vectors into the 1536-dim
// (OpenAI text-embedding-3-small) column, then cosine-compared them against native-1536 vectors —
// geometric nonsense that systematically mis-ranked fallback-embedded rows, with NO per-row
// provenance to even detect the mix. This migration makes the space explicit and stops the mixing:
//   • embedding_model / embedding_dims  — per-row provenance (which provider produced the vector).
//   • embedding_local vector(768)        — native local space, NEVER padded.
//   • legacy rows (the pre-existing `embedding` column, indistinguishably OpenAI-1536 or
//     padded-768) are stamped 'legacy-unknown' and EXCLUDED from vector search until a re-embed
//     pass repopulates them in a known space (FTS still finds them meanwhile — never invisible).
//   • IVFFLAT → HNSW (pgvector >= 0.5; image is 0.8.2) — removes the lists=100/probes=1 recall cliff.
//
// Additive + reversible. New 1536-shaped vectors keep using `embedding`; 768-shaped use
// `embedding_local`. Search routes by the query vector's own dimensionality (see repo) so a
// cross-provider cosine is structurally impossible.

exports.up = async function up(pool) {
  await pool.query(`
    ALTER TABLE workspace.knowledge_item
      ADD COLUMN IF NOT EXISTS embedding_model text,
      ADD COLUMN IF NOT EXISTS embedding_dims  smallint,
      ADD COLUMN IF NOT EXISTS embedding_local vector(768);

    -- Backfill: every existing embedding is 1536-shaped (padOrTrim made it so) but its TRUE
    -- provenance is unknowable, so mark it 'legacy-unknown' — the search path excludes these from
    -- the vector leg until the re-embed pass (ReembedKnowledgeUseCase) rewrites them.
    UPDATE workspace.knowledge_item
       SET embedding_model = 'legacy-unknown', embedding_dims = 1536
     WHERE embedding IS NOT NULL AND embedding_model IS NULL;

    ALTER TABLE workspace.knowledge_item
      DROP CONSTRAINT IF EXISTS chk_knowledge_embedding_dims,
      ADD  CONSTRAINT chk_knowledge_embedding_dims
           CHECK (embedding_dims IS NULL OR embedding_dims IN (768, 1536));

    -- IVFFLAT → HNSW on the hosted-1536 column (excludes legacy-unknown so a stale padded vector
    -- can never rank). Initially empty (all existing rows are legacy-unknown) so the build is cheap.
    DROP INDEX IF EXISTS workspace.idx_knowledge_item_embedding;
    CREATE INDEX IF NOT EXISTS idx_knowledge_item_embedding_hnsw
      ON workspace.knowledge_item USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)
      WHERE embedding IS NOT NULL AND status = 'active' AND embedding_model <> 'legacy-unknown';

    -- HNSW on the native local-768 column.
    CREATE INDEX IF NOT EXISTS idx_knowledge_item_embedding_local_hnsw
      ON workspace.knowledge_item USING hnsw (embedding_local vector_cosine_ops) WITH (m = 16, ef_construction = 64)
      WHERE embedding_local IS NOT NULL AND status = 'active';
  `);
};

exports.down = async function down(pool) {
  await pool.query(`
    DROP INDEX IF EXISTS workspace.idx_knowledge_item_embedding_hnsw;
    DROP INDEX IF EXISTS workspace.idx_knowledge_item_embedding_local_hnsw;

    -- restore the original 052 IVFFLAT index.
    CREATE INDEX IF NOT EXISTS idx_knowledge_item_embedding
      ON workspace.knowledge_item USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100)
      WHERE embedding IS NOT NULL AND status = 'active';

    ALTER TABLE workspace.knowledge_item DROP CONSTRAINT IF EXISTS chk_knowledge_embedding_dims;
    ALTER TABLE workspace.knowledge_item
      DROP COLUMN IF EXISTS embedding_local,
      DROP COLUMN IF EXISTS embedding_dims,
      DROP COLUMN IF EXISTS embedding_model;
  `);
};
