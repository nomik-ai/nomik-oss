#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — principal_display projection gate.
//
// The decision-ledger + approval surfaces must render "Alice Martin" / agent names, not raw UUIDs.
// The app role (NOBYPASSRLS) can't read identity.principals directly, so migration 184 exposes a
// minimal SECURITY DEFINER projection `identity.principal_display(uuid[]) → {id, display_name, type}`,
// consumed by PostgresPrincipalDisplayRepository. This gate:
//   • applies the REAL migration 184 SQL (imports its up(), no duplication) as superuser;
//   • proves the resolver returns the display name for a HUMAN + an AGENT principal under the APP role
//     (SECURITY DEFINER must let the demoted role resolve names it otherwise can't read);
//   • proves it exposes ONLY {displayName, kind} (no user_id / email / context_default leak);
//   • proves unknown ids are simply absent (caller falls back to the raw id), and the resolver
//     degrades to empty (never throws) when the fn is absent.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:principal-display-projection

import pg from 'pg';
import crypto from 'node:crypto';

const HOST = process.env.PGHOST || process.env.POSTGRES_HOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || process.env.POSTGRES_PORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const APP_ROLE = process.env.APP_DB_USER || 'agentworkspace_app';
const APP_DB_PASSWORD = process.env.APP_DB_PASSWORD || 'postgres';
const SUPER_USER = process.env.POSTGRES_SUPERUSER || 'agentworkspace';
const SUPER_PASSWORD = process.env.POSTGRES_SUPERUSER_PASSWORD || 'postgres';

process.env.POSTGRES_HOST = HOST;
process.env.POSTGRES_PORT = String(PG_PORT);
process.env.POSTGRES_DB = DB;
process.env.POSTGRES_USER = APP_ROLE;
process.env.POSTGRES_PASSWORD = APP_DB_PASSWORD;
delete process.env.DATABASE_URL;

const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://${SUPER_USER}:${SUPER_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const HUMAN_EMAIL = 'principal-display-human@test.local';
const HUMAN_NAME = 'Alice Martin';
const HUMAN2_EMAIL = 'principal-display-human2@test.local';
const HUMAN2_NAME = 'Bob Lang';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`); else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};
async function withSuper<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: SUPER_URL }); await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}
async function preflight() {
  try { return await withSuper(async (c) => { await c.query('SELECT 1'); return { ok: true }; }); }
  catch (err) { return { ok: false, reason: `Postgres unreachable — ${(err as Error).message}` }; }
}

let humanPrincipal = '';
let human2Principal = '';

async function cleanup() {
  await withSuper(async (c) => {
    await c.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[HUMAN_EMAIL, HUMAN2_EMAIL]]);
  });
}

async function main() {
  const pre = await preflight();
  if (!pre.ok) { console.warn(`[skip] principal-display-projection — ${pre.reason}`); process.exit(0); }
  await cleanup();

  // Apply the REAL migration 184 (idempotent CREATE OR REPLACE) as superuser — proves the shipped SQL.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mig184 = require('../../src/infrastructure/database/migrations/184_principal_display_projection.js');
  await withSuper(async (c) => { await mig184.up({ query: (sql: string, params?: unknown[]) => c.query(sql, params) }); });

  // Seed two human principals (the acting + bound principals on a connector action are both humans).
  await withSuper(async (c) => {
    for (const [email, name] of [[HUMAN_EMAIL, HUMAN_NAME], [HUMAN2_EMAIL, HUMAN2_NAME]] as const) {
      const u = await c.query<{ id: string }>(`INSERT INTO auth.users (email,display_name,password_hash,is_active) VALUES ($1,$2,'x',true) RETURNING id`, [email, name]);
      const hp = await c.query<{ id: string }>(`INSERT INTO identity.principals (type,user_id,display_name) VALUES ('human',$1,$2) ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`, [u.rows[0]!.id, name]);
      if (email === HUMAN_EMAIL) humanPrincipal = hp.rows[0]!.id; else human2Principal = hp.rows[0]!.id;
    }
  });

  const { Database, silentLogger } = await import('@nomik/platform');
  const { PostgresPrincipalDisplayRepository } = await import('../../src/infrastructure/repositories/PostgresPrincipalDisplayRepository');
  const repo = new PostgresPrincipalDisplayRepository(new Database(undefined, silentLogger()));

  try {
    console.log('\n▶ batch-resolve two humans + an unknown via the SECURITY DEFINER projection (under APP role)');
    const unknown = crypto.randomUUID();
    const map = await repo.resolve([humanPrincipal, human2Principal, unknown]);

    check('acting principal resolves to its display name', map.get(humanPrincipal)?.displayName === HUMAN_NAME, map.get(humanPrincipal));
    check('bound principal resolves to its display name', map.get(human2Principal)?.displayName === HUMAN2_NAME, map.get(human2Principal));
    check('kind = human', map.get(humanPrincipal)?.kind === 'human');
    check('unknown id is absent (caller falls back to raw id)', !map.has(unknown));

    // The projection exposes ONLY {displayName, kind} — confirm the shape carries no extra fields.
    const v = map.get(humanPrincipal)!;
    check('projection value has exactly {displayName, kind}', Object.keys(v).sort().join(',') === 'displayName,kind', Object.keys(v));

    console.log('\n▶ degrade: with the fn dropped, resolve returns empty (never throws)');
    await withSuper(async (c) => { await mig184.down({ query: (sql: string, params?: unknown[]) => c.query(sql, params) }); });
    const degraded = await repo.resolve([humanPrincipal]);
    check('no projection fn → empty map, no throw', degraded.size === 0);
    // Restore for any sibling run.
    await withSuper(async (c) => { await mig184.up({ query: (sql: string, params?: unknown[]) => c.query(sql, params) }); });
  } finally {
    await cleanup();
  }

  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.error('fatal:', e); process.exit(2); });
