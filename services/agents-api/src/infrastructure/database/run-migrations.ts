// Migration entry point — delegates to @nomik/platform's shared runner
// (one contract for every service; see docs/specs/PROVISIONING-LIFECYCLE.md §3).
// searchPath='agent' — migrations 001–009 use unqualified table names and rely
// on the connection search_path to land them in the agent schema.
//   pnpm migrate · pnpm migrate:rollback [--steps N|--to <file>]
import 'dotenv/config';
import path from 'path';
import { runServiceMigrations, runServiceRollback, type ServiceMigrationOpts } from '@nomik/platform';

const opts: ServiceMigrationOpts = {
  service: 'agents-api',
  migrationsDir: path.join(__dirname, 'migrations'),
  defaultDb: 'agentworkspace_agent',
  searchPath: 'agent',
};

if (process.argv.includes('rollback')) void runServiceRollback(opts);
else void runServiceMigrations(opts);
