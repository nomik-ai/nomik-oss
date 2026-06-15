#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — approval-card identity gate.
//
// When a PERSONAL-binding connector action is held for approval, the approver must SEE whose account
// it touches before saying yes. The dispatcher now stamps `actingScope` + `actingAccountEmail` onto
// the held approval's `action` (carried verbatim to workspace-web's ApprovalDock, like bindingId).
// This proves it end-to-end on real Postgres:
//   • a WRITE on a PERSONAL binding (waker = the owner) → held → record.action.actingScope='personal'
//     + actingAccountEmail = the binding's label (provider account);
//   • a WRITE on a WORKSPACE binding → held → actingScope='workspace', no account email.
// MUST FAIL pre-fix (the fields didn't exist on the persisted action).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connector-approval-identity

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
  const h = crypto.createHash('sha256').update('approval-identity-ws').digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
})();
const OWNER_EMAIL = 'approval-identity-owner@test.local';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`); else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};
async function withSuper<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: SUPER_URL }); await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}
async function preflight() {
  try {
    return await withSuper(async (c) => {
      const t = await c.query(`SELECT 1 FROM pg_tables WHERE schemaname='workspace' AND tablename='action_approval'`);
      return t.rowCount ? { ok: true } : { ok: false, reason: 'workspace.action_approval missing — run pnpm migrate' };
    });
  } catch (err) { return { ok: false, reason: `Postgres unreachable — ${(err as Error).message}` }; }
}

// Keep github writes off the network (we only need the HOLD, no execution).
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : (input?.url ?? String(input));
  if (url.startsWith('https://api.github.com/')) return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
  return realFetch(input as any, init);
}) as typeof globalThis.fetch;

let ownerPrincipal = '';
let personalBindingId = '';
let workspaceBindingId = '';
const PERSONAL_LABEL = 'alice@firm.fr';

async function cleanup() {
  await withSuper(async (c) => {
    await c.query(`DELETE FROM workspace.workspaces WHERE id=$1`, [WS]);
    await c.query(`DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email=$1)`, [OWNER_EMAIL]);
    await c.query(`DELETE FROM auth.users WHERE email=$1`, [OWNER_EMAIL]);
  });
}
async function seed() {
  const { encryptSecret } = await import('@nomik/platform');
  await withSuper(async (c) => {
    const u = await c.query<{ id: string }>(`INSERT INTO auth.users (email,display_name,password_hash,is_active) VALUES ($1,$1,'x',true) RETURNING id`, [OWNER_EMAIL]);
    const p = await c.query<{ id: string }>(`INSERT INTO identity.principals (type,user_id,display_name) VALUES ('human',$1,$2) ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`, [u.rows[0]!.id, OWNER_EMAIL]);
    ownerPrincipal = p.rows[0]!.id;
    await c.query(`SELECT set_config('app.current_workspace',$1,false)`, [WS]);
    await c.query(`INSERT INTO workspace.workspaces (id,name,owner_id) VALUES ($1,'approval-identity-ws',$2) ON CONFLICT (id) DO NOTHING`, [WS, u.rows[0]!.id]);
    const seedBinding = async (bound: string | null, label: string | null) => {
      const id = crypto.randomUUID();
      const key = `connector:github:${id}`;
      await c.query(`INSERT INTO workspace.connector_binding (id,workspace_id,kind,status,credentials_vault_ref,created_by_principal_id,auth_mode,bound_principal_id,label) VALUES ($1,$2,'github','active',$3,$4,'oauth',$5,$6)`,
        [id, WS, key, ownerPrincipal, bound, label]);
      await c.query(`INSERT INTO workspace.vault_secrets (workspace_id,key_name,ciphertext,created_by_principal_id) VALUES ($1,$2,$3,$4)`,
        [WS, key, encryptSecret(JSON.stringify({ access_token: 'ghp_x' }), WS), ownerPrincipal]);
      return id;
    };
    personalBindingId = await seedBinding(ownerPrincipal, PERSONAL_LABEL);
    // a workspace github of a DIFFERENT auth_mode slot isn't needed; seed in a second kind to avoid the unique-active clash.
    const wid = crypto.randomUUID();
    const wkey = `connector:stripe:${wid}`;
    await c.query(`INSERT INTO workspace.connector_binding (id,workspace_id,kind,status,credentials_vault_ref,created_by_principal_id,auth_mode,bound_principal_id) VALUES ($1,$2,'stripe','active',$3,$4,'oauth',NULL)`, [wid, WS, wkey, ownerPrincipal]);
    await c.query(`INSERT INTO workspace.vault_secrets (workspace_id,key_name,ciphertext,created_by_principal_id) VALUES ($1,$2,$3,$4)`, [WS, wkey, encryptSecret(JSON.stringify({ access_token: 'sk_x' }), WS), ownerPrincipal]);
    workspaceBindingId = wid;
    await c.query(`SELECT set_config('app.current_workspace','',false)`);
  });
}

async function main() {
  const pre = await preflight();
  if (!pre.ok) { console.warn(`[skip] connector-approval-identity — ${pre.reason}`); process.exit(0); }
  await cleanup(); await seed();

  const { Database, silentLogger } = await import('@nomik/platform');
  const { dispatchConnectorAction } = await import('../../src/modules/connectors/actionDispatcher');
  const { ActionApprovalRepository } = await import('../../src/modules/approvals/ActionApprovalRepository');
  const db = new Database(undefined, silentLogger());
  const approvals = new ActionApprovalRepository(db);
  const run = <T>(fn: () => Promise<T>, principalId = 'agent-a') => db.runInWorkspace({ workspaceId: WS, principalId }, fn);
  const GH_WRITE = { method: 'rest.issues.create', params: { owner: 'o', repo: 'r', title: 't', body: 'b' } };
  const STRIPE_WRITE = { method: 'refunds.create', params: { charge: 'ch_1', amount: 100 } };

  try {
    console.log('\n▶ hold a WRITE on a PERSONAL binding (waker = owner) → approval carries personal identity');
    const held = await run(() => dispatchConnectorAction({ db }, {
      workspaceId: WS, bindingId: personalBindingId, actionName: 'api', input: GH_WRITE,
      principalId: 'agent-a', actingPrincipalId: ownerPrincipal,
      gate: { principalType: 'agent', requesterId: 'agent-a', approvals },
    }));
    check('personal action held', held.ok === false && held.code === 'approval-required', held);
    const pid = held.ok === false ? held.approvalId! : '';
    const prec = await run(() => approvals.getById(pid));
    check('action.actingScope = personal', (prec?.action as any)?.actingScope === 'personal', prec?.action);
    check('action.actingAccountEmail = the binding label', (prec?.action as any)?.actingAccountEmail === PERSONAL_LABEL, prec?.action);

    console.log('\n▶ hold a WRITE on a WORKSPACE binding → scope=workspace, no account email');
    const held2 = await run(() => dispatchConnectorAction({ db }, {
      workspaceId: WS, bindingId: workspaceBindingId, actionName: 'api', input: STRIPE_WRITE,
      principalId: 'agent-b', actingPrincipalId: ownerPrincipal,
      gate: { principalType: 'agent', requesterId: 'agent-b', approvals },
    }), 'agent-b');
    check('workspace action held', held2.ok === false && held2.code === 'approval-required', held2);
    const wpid = held2.ok === false ? held2.approvalId! : '';
    const wrec = await run(() => approvals.getById(wpid));
    check('action.actingScope = workspace', (wrec?.action as any)?.actingScope === 'workspace', wrec?.action);
    check('action.actingAccountEmail absent for workspace binding', (wrec?.action as any)?.actingAccountEmail === undefined, wrec?.action);
  } finally {
    await cleanup();
    globalThis.fetch = realFetch;
  }
  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.error('fatal:', e); process.exit(2); });
