// D-PROV-3/D-PROV-4 (docs/specs/PROVISIONING-LIFECYCLE.md §3) — ONE shared
// migration entrypoint for every service. Replaces the 5 divergent
// run-migrations.ts / migrate.ts copies. Each service's entrypoint is now a
// few lines that call runServiceMigrations(opts) / runServiceRollback(opts).
//
// Uniform across services:
//  • D50 superuser split — migrations need CREATE TABLE/INDEX/ROLE, so connect
//    via MIGRATION_DATABASE_URL (bootstrap superuser) first, fall back to
//    DATABASE_URL, then discrete POSTGRES_* (with the standard dev defaults).
//  • searchPath is an explicit per-service field (agents='agent', runtime='sandbox')
//    — no hidden default; unqualified-DDL migrations land in the right schema.
//  • consistent migrate.complete / migrate.failed logging + exit codes.

import { Database } from '../db/Database';
import { MigrationRunner } from './MigrationRunner';
import { createLogger } from '../observability';

export interface ServiceMigrationOpts {
  /** logical service name, e.g. 'accounts-api' (used in the log tag) */
  service: string;
  /** absolute path to the service's migrations dir */
  migrationsDir: string;
  /** default DB name when no POSTGRES_DB / url is set (dev fallback) */
  defaultDb: string;
  /** explicit connection search_path (e.g. 'agent', 'sandbox'); omit for none */
  searchPath?: string;
  /** verify the connection before running (runtime-api's extra guard) */
  testConnection?: boolean;
}

function buildDb(opts: ServiceMigrationOpts, logger: ReturnType<typeof createLogger>): Database {
  return new Database(
    {
      host: process.env.POSTGRES_HOST || 'localhost',
      port: parseInt(process.env.POSTGRES_PORT || '15432', 10),
      database: process.env.POSTGRES_DB || opts.defaultDb,
      user: process.env.POSTGRES_USER || 'agentworkspace',
      password: process.env.POSTGRES_PASSWORD || 'postgres',
      searchPath: opts.searchPath,
      // D50: prefer the superuser migration URL; fall back to the app URL.
      url: process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL,
    },
    logger
  );
}

/** Apply all pending migrations, then exit(0). exit(1) on failure. */
export async function runServiceMigrations(opts: ServiceMigrationOpts): Promise<void> {
  const logger = createLogger({ service: `${opts.service}-migrate` });
  const db = buildDb(opts, logger);
  try {
    if (opts.testConnection && !(await db.testConnection())) {
      throw new Error('database connection failed — is PostgreSQL up and DATABASE_URL/POSTGRES_* correct?');
    }
    const runner = new MigrationRunner(db, opts.migrationsDir);
    await runner.runMigrations();
    logger.info('migrate.complete');
    await db.close();
    process.exit(0);
  } catch (error: unknown) {
    logger.error('migrate.failed', { err: error instanceof Error ? error.message : String(error) });
    await db.close().catch(() => undefined);
    process.exit(1);
  }
}

/**
 * Roll back applied migrations (EXPLICIT operator command — never automatic).
 * Reads `--steps N` (default 1) or `--to <filename>` from argv. exit(0)/exit(1).
 */
export async function runServiceRollback(
  opts: ServiceMigrationOpts & { argv?: string[] }
): Promise<void> {
  const logger = createLogger({ service: `${opts.service}-rollback` });
  const argv = opts.argv ?? process.argv.slice(2);
  let steps: number | undefined;
  let to: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--steps') steps = parseInt(argv[++i] ?? '', 10);
    else if (argv[i] === '--to') to = argv[++i];
  }
  if (steps !== undefined && Number.isNaN(steps)) {
    logger.error('rollback.failed', { err: '--steps requires an integer' });
    process.exit(1);
  }
  const db = buildDb(opts, logger);
  try {
    const runner = new MigrationRunner(db, opts.migrationsDir);
    await runner.rollback({ steps, to });
    logger.info('rollback.complete');
    await db.close();
    process.exit(0);
  } catch (error: unknown) {
    logger.error('rollback.failed', { err: error instanceof Error ? error.message : String(error) });
    await db.close().catch(() => undefined);
    process.exit(1);
  }
}
