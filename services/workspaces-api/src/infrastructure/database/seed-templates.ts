// 🟡 INFRASTRUCTURE — CLI seeder for system templates.
//
// System templates (workspace_id IS NULL) can't be written through the runtime
// app role — it's demoted per D50 (NOSUPERUSER NOBYPASSRLS) and the templates
// RLS policy blocks NULL-workspace inserts. This script connects with the
// MIGRATION_DATABASE_URL / SUPERUSER_DATABASE_URL (the same role that owns
// migrations) so it can bypass the policy and seed.
//
// Idempotent via ON CONFLICT — safe to re-run after editing seed.ts. Run it
// from the workspaces-api directory:
//
//   MIGRATION_DATABASE_URL=$SUPERUSER_DATABASE_URL pnpm seed:templates
//
// Or just `pnpm seed:templates` if MIGRATION_DATABASE_URL is set in your .env.

import 'dotenv/config';
import { Database, createLogger } from '@nomik/platform';
import { seedSystemTemplates } from '../../modules/templates';

const logger = createLogger({ service: 'workspaces-api-seed-templates' });

async function run(): Promise<void> {
  // Prefer an explicit superuser URL; otherwise fall back to discrete POSTGRES_*
  // (same shape migrate.ts uses, so bootstrap-db.sh can run this exactly like a
  // migration). Either way the connecting role must be able to bypass the
  // templates RLS policy to write NULL-workspace rows (D50).
  const url = process.env.MIGRATION_DATABASE_URL || process.env.SUPERUSER_DATABASE_URL || process.env.DATABASE_URL;
  const db = new Database({
    host: process.env.POSTGRES_HOST || 'localhost',
    port: parseInt(process.env.POSTGRES_PORT || '15432', 10),
    database: process.env.POSTGRES_DB || 'agentworkspace_auth',
    user: process.env.POSTGRES_USER || 'agentworkspace',
    password: process.env.POSTGRES_PASSWORD || 'postgres',
    url,
  }, logger);
  try {
    const r = await seedSystemTemplates(db);
    logger.info('templates.seeded', { inserted: r.inserted, updated: r.updated });
  } finally {
    await db.close();
  }
}

run().catch((err: Error) => {
  logger.error('seed.failed', { err: err.message });
  process.exit(1);
});
