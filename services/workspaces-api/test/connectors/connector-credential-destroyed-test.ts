#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING §3 / D-CPBH-8/9/10 — credential destruction gate.
//
// The privacy promise ("your personal token is destroyed when you leave / disconnect / are
// revoked") was FALSE pre-fix: vault_secrets.binding_id was never populated, so migration-166's
// ON DELETE CASCADE matched nothing, and member-leave / operator-revoke left the OAuth ciphertext
// in the vault. This gate proves the destruction now happens, on real Postgres via the RLS-bound
// app role (same as connector-gate-test):
//   • operator revoke of a PERSONAL binding → token destroyed, status='revoked' row kept (audit);
//   • operator revoke of a WORKSPACE binding → token KEPT (no per-person privacy risk);
//   • member-leave → ALL the leaver's personal tokens destroyed — INCLUDING a legacy row whose
//     binding_id is NULL (proves the explicit-by-key_name DELETE, not just the FK cascade);
//   • re-OAuth (revokePriorActive) of a PERSONAL binding → prior token destroyed.
//
// It MUST FAIL on pre-fix code: revoke/revokePriorActive/removeMember left the vault row intact.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connector-credential-destroyed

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

const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${SUPER_USER}:${SUPER_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const WS = (() => {
  const h = crypto.createHash('sha256').update('cred-destroyed-ws').digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
})();
const OWNER_EMAIL = 'cred-destroyed-owner@test.local';
const ALICE_EMAIL = 'cred-destroyed-alice@test.local';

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
          WHERE table_schema='workspace' AND table_name='vault_secrets' AND column_name='binding_id'`,
      );
      return col.rowCount ? { ok: true } : { ok: false, reason: 'vault_secrets.binding_id missing — run migration 166' };
    });
  } catch (err) {
    return { ok: false, reason: `Postgres unreachable at ${HOST}:${PG_PORT} — ${(err as Error).message}` };
  }
}

const ids: Record<string, string> = {};

/** Seed a binding + its vault row. `boundPrincipalId` NULL = workspace-shared. `populateBindingId`
 *  false simulates a LEGACY row (binding_id never written) so we can prove the explicit DELETE. */
async function seedBinding(
  c: pg.Client,
  opts: { kind: string; boundPrincipalId: string | null; populateBindingId: boolean; ownerPrincipalId: string },
): Promise<{ id: string; keyName: string }> {
  const { encryptSecret } = await import('@nomik/platform');
  const id = crypto.randomUUID();
  const keyName = `connector:${opts.kind}:${id}`;
  // Binding first — vault_secrets.binding_id has an FK to connector_binding(id).
  await c.query(
    `INSERT INTO workspace.connector_binding
       (id, workspace_id, kind, status, credentials_vault_ref, created_by_principal_id, auth_mode, bound_principal_id)
     VALUES ($1, $2, $3, 'active', $4, $5, 'oauth', $6)`,
    [id, WS, opts.kind, keyName, opts.ownerPrincipalId, opts.boundPrincipalId],
  );
  await c.query(
    `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext, created_by_principal_id, binding_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [WS, keyName, encryptSecret(JSON.stringify({ access_token: 'tok' }), WS), opts.ownerPrincipalId, opts.populateBindingId ? id : null],
  );
  return { id, keyName };
}

const vaultCount = (c: pg.Client, keyName: string) =>
  c.query<{ n: string }>(`SELECT count(*)::text AS n FROM workspace.vault_secrets WHERE workspace_id=$1 AND key_name=$2`, [WS, keyName])
    .then((r) => Number(r.rows[0]!.n));
const bindingStatus = (c: pg.Client, id: string) =>
  c.query<{ status: string }>(`SELECT status FROM workspace.connector_binding WHERE id=$1`, [id]).then((r) => r.rows[0]?.status ?? null);

let seeded: Record<string, { id: string; keyName: string }> = {};

async function cleanup(): Promise<void> {
  await withSuper(async (c) => {
    await c.query(`DELETE FROM workspace.workspaces WHERE id=$1`, [WS]);
    await c.query(`DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email=ANY($1))`, [[OWNER_EMAIL, ALICE_EMAIL]]);
    await c.query(`DELETE FROM auth.users WHERE email=ANY($1)`, [[OWNER_EMAIL, ALICE_EMAIL]]);
  });
}

async function seed(): Promise<void> {
  await withSuper(async (c) => {
    for (const email of [OWNER_EMAIL, ALICE_EMAIL]) {
      const u = await c.query<{ id: string }>(
        `INSERT INTO auth.users (email, display_name, password_hash, is_active) VALUES ($1,$1,'x',true)
         ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`, [email]);
      ids[`user:${email}`] = u.rows[0]!.id;
      const p = await c.query<{ id: string }>(
        `INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human',$1,$2)
         ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`, [u.rows[0]!.id, email]);
      ids[`prin:${email}`] = p.rows[0]!.id;
    }
    await c.query(`SELECT set_config('app.current_workspace',$1,false)`, [WS]);
    await c.query(`INSERT INTO workspace.workspaces (id,name,owner_id) VALUES ($1,'cred-ws',$2) ON CONFLICT (id) DO NOTHING`, [WS, ids[`user:${OWNER_EMAIL}`]]);
    for (const [email, role] of [[OWNER_EMAIL, 'owner'], [ALICE_EMAIL, 'member']] as const) {
      await c.query(
        `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1,$2,$3)
         ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role=EXCLUDED.role`,
        [WS, ids[`prin:${email}`], role]);
    }
    await c.query(`SELECT set_config('app.current_workspace','',false)`);

    const alice = ids[`prin:${ALICE_EMAIL}`]!;
    const owner = ids[`prin:${OWNER_EMAIL}`]!;
    seeded.alicePersonal = await seedBinding(c, { kind: 'github', boundPrincipalId: alice, populateBindingId: true, ownerPrincipalId: alice });
    seeded.workspaceShared = await seedBinding(c, { kind: 'notion', boundPrincipalId: null, populateBindingId: true, ownerPrincipalId: owner });
    seeded.aliceLeavePopulated = await seedBinding(c, { kind: 'slack', boundPrincipalId: alice, populateBindingId: true, ownerPrincipalId: alice });
    seeded.aliceLeaveLegacy = await seedBinding(c, { kind: 'linear', boundPrincipalId: alice, populateBindingId: false, ownerPrincipalId: alice });
    seeded.aliceReoauth = await seedBinding(c, { kind: 'hubspot', boundPrincipalId: alice, populateBindingId: true, ownerPrincipalId: alice });
  });
}

async function main() {
  const pre = await preflight();
  if (!pre.ok) { console.warn(`[skip] connector-credential-destroyed — ${pre.reason}`); process.exit(0); }

  await cleanup();
  await seed();

  const { Database, silentLogger } = await import('@nomik/platform');
  const { PostgresConnectorRepository } = await import('../../src/modules/connectors/PostgresConnectorRepository');
  const { PostgresMembershipRepository } = await import('../../src/infrastructure/repositories/PostgresMembershipRepository');
  const db = new Database(undefined, silentLogger());
  const connectorRepo = new PostgresConnectorRepository(db);
  const membershipRepo = new PostgresMembershipRepository(db, silentLogger());
  const alice = ids[`prin:${ALICE_EMAIL}`]!;
  const run = <T>(fn: () => Promise<T>, principalId = ids[`prin:${OWNER_EMAIL}`]!) =>
    db.runInWorkspace({ workspaceId: WS, principalId }, fn);

  try {
    // ── D-CPBH-10 — operator revoke of a PERSONAL binding destroys the token ──
    console.log('\n▶ operator revoke · personal binding → token DESTROYED, revoked row kept');
    await run(() => connectorRepo.revoke(seeded.alicePersonal.id));
    await withSuper(async (c) => {
      check('personal: vault row destroyed', (await vaultCount(c, seeded.alicePersonal.keyName)) === 0);
      check('personal: binding row kept as revoked (audit)', (await bindingStatus(c, seeded.alicePersonal.id)) === 'revoked');
    });

    // ── D-CPBH-10 — operator revoke of a WORKSPACE binding KEEPS the token ──
    console.log('\n▶ operator revoke · workspace binding → token KEPT (no per-person risk)');
    await run(() => connectorRepo.revoke(seeded.workspaceShared.id));
    await withSuper(async (c) => {
      check('workspace: vault row retained', (await vaultCount(c, seeded.workspaceShared.keyName)) === 1);
      check('workspace: binding revoked', (await bindingStatus(c, seeded.workspaceShared.id)) === 'revoked');
    });

    // ── D-CPBH-10 — re-OAuth (revokePriorActive) of a PERSONAL binding destroys prior token ──
    console.log('\n▶ re-OAuth revokePriorActive · personal → prior token DESTROYED');
    const revoked = await run(() => connectorRepo.revokePriorActive('hubspot', 'oauth', alice));
    await withSuper(async (c) => {
      check('revokePriorActive revoked ≥1 row', revoked >= 1, revoked);
      check('reoauth: prior vault row destroyed', (await vaultCount(c, seeded.aliceReoauth.keyName)) === 0);
    });

    // ── D-CPBH-9 — member-leave destroys ALL the leaver's personal tokens, incl legacy NULL binding_id ──
    console.log('\n▶ member-leave · destroys every personal token (FK cascade + explicit-by-key_name for legacy)');
    const removed = await run(() => membershipRepo.removeMember(WS, alice));
    check('removeMember returned true', removed === true);
    await withSuper(async (c) => {
      check('member-leave: populated-binding_id vault destroyed (cascade or explicit)', (await vaultCount(c, seeded.aliceLeavePopulated.keyName)) === 0);
      check('member-leave: LEGACY (NULL binding_id) vault destroyed (explicit-by-key_name)', (await vaultCount(c, seeded.aliceLeaveLegacy.keyName)) === 0);
      const remaining = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM workspace.connector_binding WHERE workspace_id=$1 AND bound_principal_id=$2`, [WS, alice]);
      check('member-leave: no personal bindings remain for the leaver', Number(remaining.rows[0]!.n) === 0, remaining.rows[0]);
      // The workspace-shared binding is untouched by member-leave.
      check('member-leave: workspace-shared vault still present', (await vaultCount(c, seeded.workspaceShared.keyName)) === 1);
    });
  } finally {
    await db.close?.();
    await cleanup();
  }

  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('fatal:', e); process.exit(2); });
