// Migration entry point — delegates to @nomik/platform's shared runner
// (one contract for every service; see docs/specs/PROVISIONING-LIFECYCLE.md §3).
//   pnpm migrate                          → apply pending migrations
//   pnpm migrate:rollback [--steps N|--to <file>]  → roll back (explicit)
import 'dotenv/config';
import path from 'path';
import { runServiceMigrations, runServiceRollback, type ServiceMigrationOpts } from '@nomik/platform';

const opts: ServiceMigrationOpts = {
  service: 'accounts-api',
  migrationsDir: path.join(__dirname, 'migrations'),
  defaultDb: 'agentworkspace_auth',
};

if (process.argv.includes('rollback')) void runServiceRollback(opts);
else void runServiceMigrations(opts);
