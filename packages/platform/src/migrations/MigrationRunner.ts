// Raw-pg migration runner. The source of truth is a per-service `migrations/`
// dir of files exporting `up(db)` (and optional `down(db)`) running idempotent
// raw SQL via the pool. Applied files are tracked in the `migrations` table
// (filename + executed_at). Consolidates the auth/sandbox class + the
// agent/workspace inline variants into one. No knex.

import path from 'path';
import fs from 'fs';
import type { Database } from '../db/Database';

// D-PROV-6 — rollback is an EXPLICIT operator command, never automatic. A
// migration is rolled back by running its `down(db)` in reverse order. A
// migration with NO `down` export is treated as irreversible (roll forward
// with a new migration instead). A migration that CAN'T be safely reversed
// (drops data) should mark it explicitly: `exports.down = IRREVERSIBLE('why')`,
// which makes `rollback` refuse with the reason instead of silently doing nothing.
const IRREVERSIBLE_TAG = '__migration_irreversible__';
export function IRREVERSIBLE(reason: string): () => never {
  const fn = (() => {
    throw new Error(`irreversible migration: ${reason}`);
  }) as (() => never) & Record<string, unknown>;
  fn[IRREVERSIBLE_TAG] = reason;
  return fn;
}

export class MigrationRunner {
  private readonly dir: string;

  // Advisory-lock key for the migration runner. One constant is enough — each
  // service migrates its OWN database, so two services can't collide. Serializes
  // concurrent boots (multiple replicas of the same service) so two runners
  // can't double-execute the same migration.
  private static readonly LOCK_KEY = 472839;

  constructor(private readonly db: Database, dir: string) {
    this.dir = dir;
  }

  private files(): string[] {
    const files = fs
      .readdirSync(this.dir)
      .filter((f) => (f.endsWith('.js') || f.endsWith('.ts')) && !f.endsWith('.d.ts'))
      .sort();
    this.assertNoDuplicatePrefixes(files);
    return files;
  }

  // D-PROV-7 — files sort lexicographically and apply in that order, so two
  // migrations sharing a numeric prefix (e.g. `153_a.js` + `153_b.js`) would
  // BOTH run with an order that depends only on the trailing name — a silent
  // ambiguity. Refuse to run instead of guessing. The static CI gate
  // (scripts/ci/test-migration-numbering.sh) catches this at PR time; this is
  // the runtime backstop.
  private assertNoDuplicatePrefixes(files: string[]): void {
    const byPrefix = new Map<string, string[]>();
    for (const f of files) {
      const m = /^(\d+)_/.exec(f);
      if (!m) continue;
      const list = byPrefix.get(m[1]) ?? [];
      list.push(f);
      byPrefix.set(m[1], list);
    }
    const dups = [...byPrefix.entries()].filter(([, list]) => list.length > 1);
    if (dups.length > 0) {
      const detail = dups.map(([p, list]) => `${p}: ${list.join(' + ')}`).join('; ');
      throw new Error(
        `Duplicate migration number prefix in ${this.dir} — refusing to run (ambiguous order): ${detail}`
      );
    }
  }

  private async ensureTable(): Promise<void> {
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS migrations (
        id SERIAL PRIMARY KEY,
        filename VARCHAR(255) NOT NULL UNIQUE,
        executed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }

  private async executed(): Promise<Set<string>> {
    const res = await this.db.query<{ filename: string }>(
      'SELECT filename FROM migrations ORDER BY filename'
    );
    return new Set(res.rows.map((r) => r.filename));
  }

  async runMigrations(): Promise<void> {
    await this.ensureTable();
    // Hold a session-level advisory lock on a dedicated connection for the whole
    // run. Without it, two containers booting together both compute the same
    // `pending` set and both run `up()` — the `filename UNIQUE` constraint only
    // stops the double *record* (one INSERT crashes), NOT the double *execution*.
    // The lock makes a second runner block until the first finishes, then re-read
    // `executed()` and find nothing pending. Safe-by-construction, not merely
    // safe-by-one-container-per-service. pg auto-frees session advisory locks
    // when the backend connection closes, so a crash mid-run can't wedge it.
    const lock = await this.db.getClient();
    try {
      await lock.query('SELECT pg_advisory_lock($1)', [MigrationRunner.LOCK_KEY]);
      const done = await this.executed();
      const pending = this.files().filter((f) => !done.has(f));

      if (pending.length === 0) {
        console.log('✅ No pending migrations');
        return;
      }

      console.log(`🔄 Running ${pending.length} pending migration(s)...`);
      for (const filename of pending) {
        const migration = require(path.join(this.dir, filename));
        const up = migration.up || migration.default?.up;
        if (typeof up !== 'function') {
          throw new Error(`Migration ${filename} does not export an 'up' function`);
        }
        await up(this.db);
        await this.db.query('INSERT INTO migrations (filename) VALUES ($1)', [filename]);
        console.log(`✅ ${filename}`);
      }
      console.log('✅ All migrations completed successfully');
    } finally {
      try {
        await lock.query('SELECT pg_advisory_unlock($1)', [MigrationRunner.LOCK_KEY]);
      } catch {
        /* connection may be dead; the session lock auto-frees on close */
      }
      lock.release();
    }
  }

  async status(): Promise<{ completed: string[]; pending: string[] }> {
    await this.ensureTable();
    const done = await this.executed();
    const all = this.files();
    return {
      completed: all.filter((f) => done.has(f)),
      pending: all.filter((f) => !done.has(f))
    };
  }

  // Resolve a migration's down() (handles `default` interop). Returns the fn,
  // or a typed reason why it can't be rolled back.
  private resolveDown(filename: string): { down: ((db: Database) => Promise<void>) } | { error: string } {
    const migration = require(path.join(this.dir, filename));
    const down = migration.down || migration.default?.down;
    if (typeof down !== 'function') {
      return { error: `${filename}: no down() export — irreversible (roll forward with a new migration instead)` };
    }
    const reason = (down as Record<string, unknown>)[IRREVERSIBLE_TAG];
    if (typeof reason === 'string') {
      return { error: `${filename}: explicitly IRREVERSIBLE (${reason}) — roll forward instead` };
    }
    return { down };
  }

  // D-PROV-6 — roll back applied migrations in REVERSE order. Exactly the tail:
  // `steps` (default 1) rolls back the last N applied; `to` rolls back everything
  // applied AFTER the named migration (exclusive). Pre-checks that every target
  // is reversible BEFORE running any down() — so it's all-or-nothing intent, never
  // a half-rollback that stops on the first irreversible one.
  async rollback(opts: { steps?: number; to?: string } = {}): Promise<void> {
    await this.ensureTable();
    const applied = [...(await this.executed())].sort(); // ascending = application order
    if (applied.length === 0) {
      console.log('✅ Nothing to roll back (no applied migrations)');
      return;
    }

    let target: string[];
    if (opts.to !== undefined) {
      const idx = applied.indexOf(opts.to);
      if (idx === -1) {
        throw new Error(`rollback --to '${opts.to}' is not an applied migration (applied: ${applied.length})`);
      }
      target = applied.slice(idx + 1); // everything AFTER `to`
    } else {
      const n = Math.max(1, opts.steps ?? 1);
      target = applied.slice(Math.max(0, applied.length - n));
    }

    if (target.length === 0) {
      console.log('✅ Already at target — nothing to roll back');
      return;
    }

    // Pre-check ALL targets are reversible before touching the DB.
    const blocked: string[] = [];
    const downs = new Map<string, (db: Database) => Promise<void>>();
    for (const f of target) {
      const r = this.resolveDown(f);
      if ('error' in r) blocked.push(r.error);
      else downs.set(f, r.down);
    }
    if (blocked.length > 0) {
      throw new Error(`Refusing to roll back — ${blocked.length} target(s) are irreversible:\n  ${blocked.join('\n  ')}`);
    }

    console.log(`⏪ Rolling back ${target.length} migration(s) (newest first)…`);
    for (const filename of [...target].reverse()) {
      console.log(`⏪ ${filename}`);
      await downs.get(filename)!(this.db);
      await this.db.query('DELETE FROM migrations WHERE filename = $1', [filename]);
      console.log(`✅ rolled back ${filename}`);
    }
    console.log(`✅ Rolled back ${target.length} migration(s)`);
  }
}
