// 🟡 INFRASTRUCTURE — CLI seeder for the system recipe catalog.
//
// System recipes (workspace_id IS NULL) can't be written through the runtime app
// role — it's D50-demoted (NOSUPERUSER NOBYPASSRLS) and the recipes RLS policy
// blocks NULL-workspace inserts. This script connects with the
// MIGRATION_DATABASE_URL / SUPERUSER_DATABASE_URL (the role that owns
// migrations) so it can seed.
//
// Idempotent via ON CONFLICT — safe to re-run after regenerating
// recipes-data.json. Run from the workspaces-api directory:
//
//   MIGRATION_DATABASE_URL=$SUPERUSER_DATABASE_URL pnpm seed:recipes
//
// Or just `pnpm seed:recipes` if MIGRATION_DATABASE_URL is set in your .env.

import 'dotenv/config';
import { Database, createLogger } from '@nomik/platform';
import { seedSystemRecipes } from '../../modules/recipes/seed';

const logger = createLogger({ service: 'workspaces-api-seed-recipes' });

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
  try {
    const r = await seedSystemRecipes(db);
    logger.info('recipes.seeded', { inserted: r.inserted, updated: r.updated, total: r.total });
  } finally {
    await db.close();
  }
}

run().catch((err: Error) => {
  logger.error('seed.failed', { err: err.message });
  process.exit(1);
});
