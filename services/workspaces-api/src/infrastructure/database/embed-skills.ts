// 🟡 INFRASTRUCTURE — backfill embeddings for type='skill' knowledge rows (SOTA semantic selection).
//
// Skills are seeded by SkillSeeder via raw SQL (no embedding), so vectorSearch can't rank them and
// skill selection falls back to crude token-overlap (L-baseline-seeding-skill-selection-drift). This
// embeds every skill row that lacks a vector, via the EmbeddingService (Ollama nomic-embed-text 768
// locally; OpenAI 1536 where a per-workspace key exists) → repo.upsertEmbedding. Idempotent: skips
// rows that already have an embedding. Run from the workspaces-api directory:
//
//   MIGRATION_DATABASE_URL=$SUPERUSER_DATABASE_URL pnpm exec tsx src/infrastructure/database/embed-skills.ts
//
// Requires an embedding provider reachable (Ollama at OLLAMA_URL, default :11434).

import 'dotenv/config';
import { Database, createLogger } from '@nomik/platform';
import { EmbeddingService } from '../../modules/knowledge/infrastructure/EmbeddingService';
import { PostgresKnowledgeRepository } from '../../modules/knowledge/infrastructure/PostgresKnowledgeRepository';

const logger = createLogger({ service: 'workspaces-api-embed-skills' });

async function run(): Promise<void> {
  const url = process.env.MIGRATION_DATABASE_URL || process.env.SUPERUSER_DATABASE_URL || process.env.DATABASE_URL;
  const db = new Database(
    {
      host: process.env.POSTGRES_HOST || 'localhost',
      port: parseInt(process.env.POSTGRES_PORT || '15432', 10),
      database: process.env.POSTGRES_DB || 'agentworkspace_auth',
      user: process.env.POSTGRES_USER || 'agentworkspace',
      password: process.env.POSTGRES_PASSWORD || 'postgres',
      url,
    },
    logger,
  );
  const embeddings = new EmbeddingService(logger);
  const repo = new PostgresKnowledgeRepository(db, logger);
  try {
    // Skill rows missing a vector (superuser bypasses RLS, so all workspaces in one pass).
    const rows = await db.query<{ id: string; title: string | null; body: string }>(
      `SELECT id, title, body FROM workspace.knowledge_item
        WHERE type = 'skill' AND status = 'active'
          AND embedding IS NULL AND embedding_local IS NULL`,
    );
    let embedded = 0;
    let skipped = 0;
    for (const r of rows.rows) {
      const vec = await embeddings.embedItem(r.body, r.title);
      if (!vec) { skipped++; continue; }
      await repo.upsertEmbedding(r.id, vec);
      embedded++;
    }
    logger.info('skills.embedded', { candidates: rows.rows.length, embedded, skipped });
  } finally {
    await db.close();
  }
}

run().catch((err: Error) => {
  logger.error('embed.failed', { err: err.message });
  process.exit(1);
});
