// Migration entry point — delegates to @nomik/platform's shared runner
// (one contract for every service; see docs/specs/PROVISIONING-LIFECYCLE.md §3).
// D50: the shared runner prefers MIGRATION_DATABASE_URL (bootstrap superuser)
// over DATABASE_URL (the demoted app role) so CREATE TABLE/INDEX/ROLE succeed.
//   pnpm migrate · pnpm migrate:rollback [--steps N|--to <file>]
import 'dotenv/config';
import path from 'path';
import { runServiceMigrations, runServiceRollback, type ServiceMigrationOpts } from '@nomik/platform';

const opts: ServiceMigrationOpts = {
  service: 'workspaces-api',
  migrationsDir: path.join(__dirname, 'migrations'),
  defaultDb: 'agentworkspace_auth',
};

if (process.argv.includes('rollback')) void runServiceRollback(opts);
else void runServiceMigrations(opts);
