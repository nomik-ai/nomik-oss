#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING §5 / D5 — multi-account state machine.
//
// A principal may hold >1 personal account of one kind (the notaire's personal + firm mailbox).
// Pre-fix `label`/`is_default_for_principal` were read by the resolver but NEVER written, so a 2nd
// account of a kind collided on the active unique index (two NULL labels) and there was no default.
// This gate proves the wired behavior on real Postgres via the RLS-bound app role:
//   • activate writes label + is_default (first account of a kind → default);
//   • a SECOND account (different label) COEXISTS — revokePriorActive does NOT revoke the first;
//   • re-OAuth of an account (same label) rotates it AND preserves default-ness.
// (The `/me` default-account SETTER is intentionally not shipped in v1 — first-wins + re-OAuth-
//  preserve is the whole default story until a `/me` picker UI exists; resolveByKind honoring the
//  default is covered by connection-resolver-test. So this gate stops at the write-side machine.)
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connector-multi-account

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
  const h = crypto.createHash('sha256').update('multi-account-ws').digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
})();
const ALICE_EMAIL = 'multi-acct-alice@test.local';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

async function withSuper<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: SUPER_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

async function preflight(): Promise<{ ok: boolean; reason?: string }> {
  try {
    return await withSuper(async (c) => {
      const col = await c.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema='workspace' AND table_name='connector_binding' AND column_name='is_default_for_principal'`);
      return col.rowCount ? { ok: true } : { ok: false, reason: 'connector_binding.is_default_for_principal missing — run migration 166' };
    });
  } catch (err) {
    return { ok: false, reason: `Postgres unreachable — ${(err as Error).message}` };
  }
}

let alicePrincipal = '';
async function seedPending(c: pg.Client, kind: string): Promise<string> {
  const id = crypto.randomUUID();
  await c.query(
    `INSERT INTO workspace.connector_binding
       (id, workspace_id, kind, status, credentials_vault_ref, created_by_principal_id, auth_mode, bound_principal_id)
     VALUES ($1, $2, $3, 'pending', $4, $5, 'oauth', $5)`,
    [id, WS, kind, `connector:${kind}:${id}`, alicePrincipal],
  );
  return id;
}

const bindingState = (c: pg.Client, id: string) =>
  c.query<{ status: string; label: string | null; is_default_for_principal: boolean }>(
    `SELECT status, label, is_default_for_principal FROM workspace.connector_binding WHERE id=$1`, [id],
  ).then((r) => r.rows[0]!);

async function cleanup(): Promise<void> {
  await withSuper(async (c) => {
    await c.query(`DELETE FROM workspace.workspaces WHERE id=$1`, [WS]);
    await c.query(`DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email=$1)`, [ALICE_EMAIL]);
    await c.query(`DELETE FROM auth.users WHERE email=$1`, [ALICE_EMAIL]);
  });
}

let A1 = '', B1 = '', A2 = '';
async function seed(): Promise<void> {
  await withSuper(async (c) => {
    const u = await c.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash, is_active) VALUES ($1,$1,'x',true)
       ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`, [ALICE_EMAIL]);
    const p = await c.query<{ id: string }>(
      `INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human',$1,$2)
       ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`, [u.rows[0]!.id, ALICE_EMAIL]);
    alicePrincipal = p.rows[0]!.id;
    await c.query(`SELECT set_config('app.current_workspace',$1,false)`, [WS]);
    await c.query(`INSERT INTO workspace.workspaces (id,name,owner_id) VALUES ($1,'ma-ws',$2) ON CONFLICT (id) DO NOTHING`, [WS, u.rows[0]!.id]);
    await c.query(`SELECT set_config('app.current_workspace','',false)`);
    A1 = await seedPending(c, 'google_workspace');
    B1 = await seedPending(c, 'google_workspace');
    A2 = await seedPending(c, 'google_workspace');
  });
}

async function main() {
  const pre = await preflight();
  if (!pre.ok) { console.warn(`[skip] connector-multi-account — ${pre.reason}`); process.exit(0); }
  await cleanup();
  await seed();

  const { Database, silentLogger } = await import('@nomik/platform');
  const { PostgresConnectorRepository } = await import('../../src/modules/connectors/PostgresConnectorRepository');
  const db = new Database(undefined, silentLogger());
  const repo = new PostgresConnectorRepository(db);
  const run = <T>(fn: () => Promise<T>) => db.runInWorkspace({ workspaceId: WS, principalId: alicePrincipal }, fn);

  try {
    // ── account A: first personal gmail → label set, becomes DEFAULT (first-wins) ──
    console.log('\n▶ activate account A (alice@personal) → label + is_default=true (first-wins)');
    const aDefault = await run(async () => {
      const isFirst = !(await repo.hasDefaultPersonalBindingOfKind('google_workspace', alicePrincipal));
      await repo.revokePriorActive('google_workspace', 'oauth', alicePrincipal, 'alice@personal');
      await repo.activate(A1, `connector:google_workspace:${A1}`, { label: 'alice@personal', isDefaultForPrincipal: isFirst });
      return isFirst;
    });
    await withSuper(async (c) => {
      const a = await bindingState(c, A1);
      check('A is active', a.status === 'active');
      check('A label = alice@personal', a.label === 'alice@personal');
      check('A is default (first account)', aDefault === true && a.is_default_for_principal === true);
    });

    // ── account B: SECOND gmail (different label) → COEXISTS, non-default, A untouched ──
    console.log('\n▶ activate account B (alice@firm) → coexists with A, non-default');
    await run(async () => {
      const isFirst = !(await repo.hasDefaultPersonalBindingOfKind('google_workspace', alicePrincipal));
      await repo.revokePriorActive('google_workspace', 'oauth', alicePrincipal, 'alice@firm');
      await repo.activate(B1, `connector:google_workspace:${B1}`, { label: 'alice@firm', isDefaultForPrincipal: isFirst });
    });
    await withSuper(async (c) => {
      const a = await bindingState(c, A1), b = await bindingState(c, B1);
      check('B is active (coexists)', b.status === 'active');
      check('B is NOT default (A already default)', b.is_default_for_principal === false);
      check('A still active (2nd account did NOT revoke the first)', a.status === 'active');
      check('A still default', a.is_default_for_principal === true);
    });

    // ── re-OAuth account A (same label) → rotates A, PRESERVES default-ness ──
    console.log('\n▶ re-OAuth account A → old A revoked, new A active + still default');
    await run(async () => {
      await repo.revokePriorActive('google_workspace', 'oauth', alicePrincipal, 'alice@personal'); // revokes old A (was default)
      const isFirst = !(await repo.hasDefaultPersonalBindingOfKind('google_workspace', alicePrincipal)); // true now: default was just revoked
      await repo.activate(A2, `connector:google_workspace:${A2}`, { label: 'alice@personal', isDefaultForPrincipal: isFirst });
    });
    await withSuper(async (c) => {
      const oldA = await bindingState(c, A1), newA = await bindingState(c, A2), b = await bindingState(c, B1);
      check('old A revoked', oldA.status === 'revoked');
      check('new A active', newA.status === 'active');
      check('new A is default (re-OAuth preserved default-ness)', newA.is_default_for_principal === true);
      check('B unchanged (active, non-default)', b.status === 'active' && b.is_default_for_principal === false);
    });

    // NOTE: the `/me` default-account SETTER (PATCH /me/connections/:id/default +
    // setDefaultPersonalBinding) is intentionally NOT shipped in v1 — first-account-wins +
    // re-OAuth-preserves (proven above) is the whole default story until a `/me` account-picker UI
    // exists. resolveByKind honoring is_default is covered by connection-resolver-test. So this gate
    // stops at the write-side state machine; no setter assertions.
  } finally {
    await db.close?.();
    await cleanup();
  }

  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('fatal:', e); process.exit(2); });
