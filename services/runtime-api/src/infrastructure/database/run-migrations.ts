// Migration entry point — delegates to @nomik/platform's shared runner
// (one contract for every service; see docs/specs/PROVISIONING-LIFECYCLE.md §3).
// Deliberately does NOT boot the DIContainer (NATS/Docker) — migrations
// only need the DB, and the container's open handles would keep this hanging.
// Migrations live at the SERVICE ROOT (services/runtime-api/migrations/), not
// under src/ — the Dockerfile copies them accordingly (Dockerfile.backend §runtime-api).
// searchPath='sandbox' — unqualified table names resolve to the sandbox schema.
//   pnpm migrate · pnpm migrate:rollback [--steps N|--to <file>]
import 'dotenv/config';
import path from 'path';
import { runServiceMigrations, runServiceRollback, type ServiceMigrationOpts } from '@nomik/platform';

const opts: ServiceMigrationOpts = {
  service: 'runtime-api',
  migrationsDir: path.join(__dirname, '../../../migrations'),
  defaultDb: 'sandbox_service',
  searchPath: 'sandbox',
  testConnection: true,
};

if (process.argv.includes('rollback')) void runServiceRollback(opts);
else void runServiceMigrations(opts);
