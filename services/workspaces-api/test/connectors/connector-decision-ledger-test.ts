#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — decision-ledger backend gate.
//
// The decision ledger must render "on behalf of Alice Martin · using Bob's personal connection",
// not raw UUIDs. This proves the backend half end-to-end on real Postgres: a connector.action audit
// row carries acting/bound principal ids (P4), and AuditLogService resolves them → display names via
// the mig-184 projection. The console-web AdminPage renders from exactly this data (the FE render is
// visual; this gate locks the data it consumes).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connector-decision-ledger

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

const WS = (() => {
  const h = crypto.createHash('sha256').update('decision-ledger-ws').digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
})();
const ALICE = 'ledger-alice@test.local', ALICE_NAME = 'Alice Martin';
const BOB = 'ledger-bob@test.local', BOB_NAME = 'Bob Lang';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`); else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};
async function withSuper<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: SUPER_URL }); await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}
async function preflight() {
  try { return await withSuper(async (c) => { const t = await c.query(`SELECT 1 FROM pg_tables WHERE schemaname='workspace' AND tablename='workspace_audit_log'`); return t.rowCount ? { ok: true } : { ok: false, reason: 'audit table missing — run pnpm migrate' }; }); }
  catch (err) { return { ok: false, reason: `Postgres unreachable — ${(err as Error).message}` }; }
}

let aliceP = '', bobP = '';
async function cleanup() {
  await withSuper(async (c) => {
    await c.query(`DELETE FROM workspace.workspaces WHERE id=$1`, [WS]);
    await c.query(`DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email=ANY($1))`, [[ALICE, BOB]]);
    await c.query(`DELETE FROM auth.users WHERE email=ANY($1)`, [[ALICE, BOB]]);
  });
}

async function main() {
  const pre = await preflight();
  if (!pre.ok) { console.warn(`[skip] connector-decision-ledger — ${pre.reason}`); process.exit(0); }
  await cleanup();

  // Apply the real projection migration (idempotent) as superuser.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mig184 = require('../../src/infrastructure/database/migrations/184_principal_display_projection.js');
  await withSuper(async (c) => { await mig184.up({ query: (sql: string, params?: unknown[]) => c.query(sql, params) }); });

  await withSuper(async (c) => {
    for (const [email, name] of [[ALICE, ALICE_NAME], [BOB, BOB_NAME]] as const) {
      const u = await c.query<{ id: string }>(`INSERT INTO auth.users (email,display_name,password_hash,is_active) VALUES ($1,$2,'x',true) RETURNING id`, [email, name]);
      const p = await c.query<{ id: string }>(`INSERT INTO identity.principals (type,user_id,display_name) VALUES ('human',$1,$2) ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`, [u.rows[0]!.id, name]);
      if (email === ALICE) aliceP = p.rows[0]!.id; else bobP = p.rows[0]!.id;
    }
    await c.query(`SELECT set_config('app.current_workspace',$1,false)`, [WS]);
    await c.query(`INSERT INTO workspace.workspaces (id,name,owner_id) VALUES ($1,'ledger-ws',(SELECT id FROM auth.users WHERE email=$2)) ON CONFLICT (id) DO NOTHING`, [WS, ALICE]);
    await c.query(`SELECT set_config('app.current_workspace','',false)`);
  });

  const { Database, silentLogger } = await import('@nomik/platform');
  const { AuditLogService } = await import('../../src/modules/audit/AuditLogService');
  const db = new Database(undefined, silentLogger());
  const audit = new AuditLogService(db, silentLogger());

  try {
    console.log('\n▶ emit a connector.action row (acting=Alice, bound=Bob) → list → resolve names');
    const connectionId = crypto.randomUUID();
    await audit.emit({
      workspaceId: WS,
      principalId: aliceP,
      primitive: 'connector.action',
      ctx: { connectionId, action: 'gmail.search', acting_principal_id: aliceP, bound_principal_id: bobP },
      outcome: 'ok',
    });

    const entries = await db.runInWorkspace({ workspaceId: WS }, () => audit.list(WS, { primitive: 'connector.action' }));
    check('the connector.action row is listed', entries.length >= 1, entries.length);
    const row = entries.find((e) => (e.ctx as any)?.connectionId === connectionId)!;
    check('row ctx carries acting + bound principal (P4)', (row?.ctx as any)?.acting_principal_id === aliceP && (row?.ctx as any)?.bound_principal_id === bobP, row?.ctx);

    // Mirror the controller's id-collection + resolution.
    const ids = new Set<string>();
    if (row.principalId) ids.add(row.principalId);
    for (const k of ['acting_principal_id', 'bound_principal_id']) { const v = (row.ctx as any)?.[k]; if (typeof v === 'string') ids.add(v); }
    const names = await audit.resolvePrincipalNames([...ids]);

    check('acting principal resolves → "Alice Martin"', names[aliceP]?.displayName === ALICE_NAME, names[aliceP]);
    check('bound principal resolves → "Bob Lang"', names[bobP]?.displayName === BOB_NAME, names[bobP]);
    check('both resolved as human', names[aliceP]?.kind === 'human' && names[bobP]?.kind === 'human');
  } finally {
    await cleanup();
  }
  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.error('fatal:', e); process.exit(2); });
