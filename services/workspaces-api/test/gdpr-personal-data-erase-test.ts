#!/usr/bin/env tsx
// SECURITY-FIXES.md Ticket 1 — GDPR personal-data erase regression.
//
// Before this fix "erase my account" only nulled context_default; vaulted OAuth tokens
// and PII-bearing notifications survived indefinitely across every workspace. This gate
// proves the cross-service erase core (services/workspaces-api/src/application/services/
// erasePersonalData) on real Postgres: Alice has personal connector bindings + their vault
// ciphertext AND notification rows in two workspaces; a second member and a workspace-
// shared binding are seeded as SURVIVORS. After erase: all of Alice's personal bindings +
// vault rows + notifications are gone everywhere; the survivors are untouched. Re-running
// is idempotent.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:gdpr-personal-data-erase

import pg from 'pg';
import crypto from 'node:crypto';

const HOST = process.env.PGHOST || process.env.POSTGRES_HOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || process.env.POSTGRES_PORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const SUPER_USER = process.env.POSTGRES_SUPERUSER || 'agentworkspace';
const SUPER_PASSWORD = process.env.POSTGRES_SUPERUSER_PASSWORD || 'postgres';
process.env.POSTGRES_HOST = HOST;
process.env.POSTGRES_PORT = String(PG_PORT);
process.env.POSTGRES_DB = DB;
process.env.POSTGRES_USER = process.env.APP_DB_USER || 'agentworkspace_app';
process.env.POSTGRES_PASSWORD = process.env.APP_DB_PASSWORD || 'postgres';
delete process.env.DATABASE_URL;
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://${SUPER_USER}:${SUPER_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;
process.env.SUPERUSER_DATABASE_URL = SUPER_URL; // erasePersonalData runs via withSuperuserClient (cross-workspace)

const mkWs = (seed: string) => {
  const h = crypto.createHash('sha256').update(seed).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
};
const WS_A = mkWs('gdpr-erase-ws-a');
const WS_B = mkWs('gdpr-erase-ws-b');
const ALICE_EMAIL = 'gdpr-erase-alice@test.local';
const OTHER_EMAIL = 'gdpr-erase-other@test.local';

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
      const col = await c.query(`SELECT 1 FROM information_schema.columns WHERE table_schema='workspace' AND table_name='vault_secrets' AND column_name='binding_id'`);
      const notif = await c.query(`SELECT 1 FROM information_schema.tables WHERE table_schema='workspace' AND table_name='notification'`);
      if (!col.rowCount) return { ok: false, reason: 'vault_secrets.binding_id missing — run migration 166' };
      if (!notif.rowCount) return { ok: false, reason: 'workspace.notification missing — run migration 054' };
      return { ok: true };
    });
  } catch (err) { return { ok: false, reason: `Postgres unreachable — ${(err as Error).message}` }; }
}

const ids: Record<string, string> = {};
const seeded: Record<string, { id: string; keyName: string; ws: string }> = {};

async function seedBinding(c: pg.Client, opts: { ws: string; kind: string; bound: string | null; populate: boolean; creator: string }) {
  const { encryptSecret } = await import('@nomik/platform');
  const id = crypto.randomUUID();
  const keyName = `connector:${opts.kind}:${id}`;
  await c.query(
    `INSERT INTO workspace.connector_binding (id, workspace_id, kind, status, credentials_vault_ref, created_by_principal_id, auth_mode, bound_principal_id)
     VALUES ($1,$2,$3,'active',$4,$5,'oauth',$6)`,
    [id, opts.ws, opts.kind, keyName, opts.creator, opts.bound]);
  await c.query(
    `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext, created_by_principal_id, binding_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [opts.ws, keyName, encryptSecret(JSON.stringify({ access_token: 't' }), opts.ws), opts.creator, opts.populate ? id : null]);
  return { id, keyName, ws: opts.ws };
}
async function seedNotification(c: pg.Client, opts: { ws: string; userId: string; ref: string }) {
  await c.query(
    `INSERT INTO workspace.notification (workspace_id, user_id, class, event_ref, event_type, title, body, priority, needs_judgment)
     VALUES ($1,$2,'mention',$3,'chat.mention',$4,'sensitive personal detail',$5,false)
     ON CONFLICT (workspace_id, user_id, event_ref) DO NOTHING`,
    [opts.ws, opts.userId, opts.ref, `notify ${opts.ref}`, 'normal']);
}
const vaultCount = (c: pg.Client, ws: string, keyName: string) =>
  c.query<{ n: string }>(`SELECT count(*)::text n FROM workspace.vault_secrets WHERE workspace_id=$1 AND key_name=$2`, [ws, keyName]).then(r => Number(r.rows[0]!.n));
const bindingExists = (c: pg.Client, id: string) =>
  c.query(`SELECT 1 FROM workspace.connector_binding WHERE id=$1`, [id]).then(r => (r.rowCount ?? 0) > 0);
const notifCount = (c: pg.Client, userId: string) =>
  c.query<{ n: string }>(`SELECT count(*)::text n FROM workspace.notification WHERE user_id=$1`, [userId]).then(r => Number(r.rows[0]!.n));

async function cleanup() {
  await withSuper(async (c) => {
    await c.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
    await c.query(`DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email=ANY($1))`, [[ALICE_EMAIL, OTHER_EMAIL]]);
    await c.query(`DELETE FROM auth.users WHERE email=ANY($1)`, [[ALICE_EMAIL, OTHER_EMAIL]]);
  });
}
async function seed() {
  await withSuper(async (c) => {
    for (const email of [ALICE_EMAIL, OTHER_EMAIL]) {
      const u = await c.query<{ id: string }>(`INSERT INTO auth.users (email,display_name,password_hash,is_active) VALUES ($1,$1,'x',true) ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`, [email]);
      const p = await c.query<{ id: string }>(`INSERT INTO identity.principals (type,user_id,display_name) VALUES ('human',$1,$2) ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`, [u.rows[0]!.id, email]);
      ids[email] = p.rows[0]!.id; ids[`user:${email}`] = u.rows[0]!.id;
    }
    for (const [ws, name] of [[WS_A, 'gdpr-erase-ws-a'], [WS_B, 'gdpr-erase-ws-b']] as const) {
      await c.query(`SELECT set_config('app.current_workspace',$1,false)`, [ws]);
      await c.query(`INSERT INTO workspace.workspaces (id,name,owner_id) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING`, [ws, name, ids[`user:${OTHER_EMAIL}`]]);
    }
    await c.query(`SELECT set_config('app.current_workspace','',false)`);
    const aliceP = ids[ALICE_EMAIL]!, otherP = ids[OTHER_EMAIL]!;
    const aliceU = ids[`user:${ALICE_EMAIL}`]!, otherU = ids[`user:${OTHER_EMAIL}`]!;
    // Alice's personal credentials — must DIE.
    seeded.aliceA = await seedBinding(c, { ws: WS_A, kind: 'github', bound: aliceP, populate: true, creator: aliceP });   // populated binding_id
    seeded.aliceB = await seedBinding(c, { ws: WS_B, kind: 'slack', bound: aliceP, populate: false, creator: aliceP });   // legacy NULL binding_id
    // Survivors — must LIVE.
    seeded.shared = await seedBinding(c, { ws: WS_A, kind: 'notion', bound: null, populate: true, creator: otherP });     // workspace-shared
    seeded.otherP = await seedBinding(c, { ws: WS_A, kind: 'linear', bound: otherP, populate: true, creator: otherP });   // other member's personal
    // Notifications — Alice's PII must DIE (across both workspaces); Other's must LIVE.
    await seedNotification(c, { ws: WS_A, userId: aliceU, ref: 'evt-alice-a' });
    await seedNotification(c, { ws: WS_B, userId: aliceU, ref: 'evt-alice-b' });
    await seedNotification(c, { ws: WS_A, userId: otherU, ref: 'evt-other-a' });
  });
}

async function assertErased(c: pg.Client, label: string) {
  check(`${label}: WS_A personal binding gone`, !(await bindingExists(c, seeded.aliceA.id)));
  check(`${label}: WS_B personal binding gone`, !(await bindingExists(c, seeded.aliceB.id)));
  check(`${label}: WS_A personal vault destroyed (populated binding_id)`, (await vaultCount(c, WS_A, seeded.aliceA.keyName)) === 0);
  check(`${label}: WS_B personal vault destroyed (legacy NULL binding_id)`, (await vaultCount(c, WS_B, seeded.aliceB.keyName)) === 0);
  check(`${label}: Alice notifications gone (all workspaces)`, (await notifCount(c, ids[`user:${ALICE_EMAIL}`]!)) === 0);
  // Survivors untouched.
  check(`${label}: workspace-shared binding SURVIVES`, await bindingExists(c, seeded.shared.id));
  check(`${label}: workspace-shared vault SURVIVES`, (await vaultCount(c, WS_A, seeded.shared.keyName)) === 1);
  check(`${label}: other member's personal binding SURVIVES`, await bindingExists(c, seeded.otherP.id));
  check(`${label}: other member's notification SURVIVES`, (await notifCount(c, ids[`user:${OTHER_EMAIL}`]!)) === 1);
}

async function main() {
  const pre = await preflight();
  if (!pre.ok) { console.warn(`[skip] gdpr-personal-data-erase — ${pre.reason}`); process.exit(0); }
  await cleanup(); await seed();

  const { silentLogger } = await import('@nomik/platform');
  const { erasePersonalData } = await import('../src/application/services/erasePersonalData');
  const logger = silentLogger();

  try {
    console.log('\n▶ erasePersonalData(Alice) — cross-workspace GDPR credential + notification erase');
    const result = await erasePersonalData(ids[ALICE_EMAIL]!, ids[`user:${ALICE_EMAIL}`]!, logger);
    check('erased ≥2 bindings (one per workspace)', result.bindingsDeleted >= 2, result);
    check('erased ≥2 notifications (one per workspace)', result.notificationsDeleted >= 2, result);
    await withSuper((c) => assertErased(c, 'after erase'));

    console.log('\n▶ erasePersonalData(Alice) AGAIN — idempotent');
    const again = await erasePersonalData(ids[ALICE_EMAIL]!, ids[`user:${ALICE_EMAIL}`]!, logger);
    check('idempotent re-run deletes nothing new (0 bindings)', again.bindingsDeleted === 0, again);
    check('idempotent re-run deletes nothing new (0 notifications)', again.notificationsDeleted === 0, again);
    await withSuper((c) => assertErased(c, 'after idempotent re-run'));
  } finally {
    await cleanup();
  }
  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.error('fatal:', e); process.exit(2); });
