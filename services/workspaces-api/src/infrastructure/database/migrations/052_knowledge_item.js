// 🟡 INFRASTRUCTURE LAYER - WS6: knowledge_item (memory · learnings · skills · standards · retros).
//
// Single workspace-scoped table holding every knowledge type behind one `type`
// discriminator (locked decision: one row shape, one retrieval path; the type
// field + index does the routing). pgvector for semantic search, tsvector for
// keyword/FTS — memory_search/knowledge_search RRFs both. RLS FORCEd on workspace_id (matches WS-ISO
// PR3b/c/d pattern; the per-workspace `app.current_workspace` GUC is the
// isolation boundary, not the FK).
//
// Embedding column is `vector(1536)` to match OpenAI text-embedding-3-small;
// nomic-embed-text (Ollama local) produces 768 dims so the LOCAL adapter
// upserts into a sibling table or pads — for v1 we hard-pin 1536 since the
// embedding service does the projection (locked decision: "embeddings are
// inference calls metered through WS3"; service-layer concern, not schema).

exports.up = async function (pool) {
  return pool.query(`
    -- pgvector extension is installed at the DB level by infra provisioning
    -- (CI's "Provision consolidated DB" step + docker-compose's pgvector image).
    -- We assume it's present; if not, the vector(1536) column type below fails
    -- loud — that's the right signal that the DB image is wrong (must be
    -- pgvector/pgvector:* not stock postgres).

    CREATE TABLE IF NOT EXISTS workspace.knowledge_item (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      type VARCHAR(16) NOT NULL,
      scope VARCHAR(16) NOT NULL DEFAULT 'workspace',
      agent_id UUID,
      title TEXT,
      body TEXT NOT NULL CHECK (length(body) >= 1),
      tags JSONB NOT NULL DEFAULT '[]'::jsonb,
      embedding vector(1536),
      -- FTS column derived from title+body; refreshed by trigger below so writers
      -- don't have to remember to update it.
      fts tsvector,
      status VARCHAR(16) NOT NULL DEFAULT 'active',
      created_by_principal_id UUID REFERENCES identity.principals(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      retired_at TIMESTAMPTZ,

      CONSTRAINT valid_knowledge_type
        CHECK (type IN ('memory', 'learning', 'gotcha', 'skill', 'standard', 'retro')),
      CONSTRAINT valid_knowledge_scope
        CHECK (scope IN ('agent', 'workspace', 'fleet')),
      CONSTRAINT valid_knowledge_status
        CHECK (status IN ('active', 'retired'))
    );

    CREATE INDEX IF NOT EXISTS idx_knowledge_item_workspace ON workspace.knowledge_item(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_knowledge_item_workspace_type ON workspace.knowledge_item(workspace_id, type);
    CREATE INDEX IF NOT EXISTS idx_knowledge_item_workspace_status ON workspace.knowledge_item(workspace_id, status);
    CREATE INDEX IF NOT EXISTS idx_knowledge_item_agent ON workspace.knowledge_item(agent_id) WHERE agent_id IS NOT NULL;

    -- Partial vector index per workspace = the "pgvector indexes are per-workspace
    -- partial" locked decision. Cosine distance is the default similarity for OpenAI
    -- embeddings; ivfflat lists tuned at first VACUUM.
    CREATE INDEX IF NOT EXISTS idx_knowledge_item_embedding
      ON workspace.knowledge_item USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100)
      WHERE embedding IS NOT NULL AND status = 'active';

    CREATE INDEX IF NOT EXISTS idx_knowledge_item_fts
      ON workspace.knowledge_item USING gin (fts) WHERE status = 'active';

    -- FTS auto-update — title gets higher weight than body for ranking.
    CREATE OR REPLACE FUNCTION workspace.knowledge_item_fts_trigger() RETURNS trigger AS $$
    BEGIN
      NEW.fts :=
        setweight(to_tsvector('english', coalesce(NEW.title, '')), 'A') ||
        setweight(to_tsvector('english', coalesce(NEW.body, '')), 'B');
      RETURN NEW;
    END
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS knowledge_item_fts_update ON workspace.knowledge_item;
    CREATE TRIGGER knowledge_item_fts_update
      BEFORE INSERT OR UPDATE OF title, body
      ON workspace.knowledge_item
      FOR EACH ROW EXECUTE FUNCTION workspace.knowledge_item_fts_trigger();

    -- RLS — FORCEd, matches the workspace_members pattern (PR3b/c/d).
    ALTER TABLE workspace.knowledge_item ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.knowledge_item FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS knowledge_item_select ON workspace.knowledge_item;
    CREATE POLICY knowledge_item_select ON workspace.knowledge_item FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    DROP POLICY IF EXISTS knowledge_item_insert ON workspace.knowledge_item;
    CREATE POLICY knowledge_item_insert ON workspace.knowledge_item FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    DROP POLICY IF EXISTS knowledge_item_update ON workspace.knowledge_item;
    CREATE POLICY knowledge_item_update ON workspace.knowledge_item FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    DROP POLICY IF EXISTS knowledge_item_delete ON workspace.knowledge_item;
    CREATE POLICY knowledge_item_delete ON workspace.knowledge_item FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TRIGGER IF EXISTS knowledge_item_fts_update ON workspace.knowledge_item;
    DROP FUNCTION IF EXISTS workspace.knowledge_item_fts_trigger;
    DROP TABLE IF EXISTS workspace.knowledge_item;
  `);
};
