#!/usr/bin/env tsx
// next-UX P1 (spaces) — the max_workspaces "landmine" regression.
//
// A member's auto-provisioned PERSONAL space (kind='personal') must NOT consume their one
// paid team-workspace allowance, or every free-tier signup bricks: their private space eats
// their single allowed workspace and they can't create a team. requireWorkspacesQuota excludes
// kind='personal' from both the owned-count and the best-tier rollup. This gate proves it on
// real Postgres, AS THE LEAST-PRIVILEGE APP ROLE under RLS (the exact path the middleware runs):
// the JOIN to the FORCE-RLS'd workspace.workspaces must be admitted under the bound principal AND
// must filter out the personal space. It also proves the filter is load-bearing (the naive count
// without it returns 2).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:workspace-kind-quota-exemption

import pg from 'pg';
import crypto from 'node:crypto';

const HOST = process.env.PGHOST || process.env.POSTGRES_HOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || process.env.POSTGRES_PORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const SUPER_USER = process.env.POSTGRES_SUPERUSER || 'agentworkspace';
const SUPER_PASSWORD = process.env.POSTGRES_SUPERUSER_PASSWORD || 'postgres';
const APP_ROLE = process.env.APP_DB_USER || 'agentworkspace_app';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://${SUPER_USER}:${SUPER_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const mkId = (seed: string) => {
  const h = crypto.createHash('sha256').update(seed).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
};
const WS_TEAM = mkId('kind-quota-team');
const WS_PERSONAL = mkId('kind-quota-personal');
const EMAIL = 'kind-quota-alice@test.local';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`); else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};
async function withSuper<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: SUPER_URL }); await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

const ids: Record<string, string> = {};

async function preflight() {
  try {
    return await withSuper(async (c) => {
      const col = await c.query(`SELECT 1 FROM information_schema.columns WHERE table_schema='workspace' AND table_name='workspaces' AND column_name='kind'`);
      return col.rowCount ? { ok: true } : { ok: false, reason: 'workspaces.kind missing — run migration 199' };
    });
  } catch (err) { return { ok: false, reason: `Postgres unreachable — ${(err as Error).message}` }; }
}

async function cleanup() {
  await withSuper(async (c) => {
    await c.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_TEAM, WS_PERSONAL]]);
    await c.query(`DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email=$1)`, [EMAIL]);
    await c.query(`DELETE FROM auth.users WHERE email=$1`, [EMAIL]);
  });
}

async function seed() {
  await withSuper(async (c) => {
    const u = await c.query<{ id: string }>(`INSERT INTO auth.users (email,display_name,password_hash,is_active) VALUES ($1,$1,'x',true) ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`, [EMAIL]);
    const p = await c.query<{ id: string }>(`INSERT INTO identity.principals (type,user_id,display_name) VALUES ('human',$1,$2) ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`, [u.rows[0]!.id, EMAIL]);
    ids.user = u.rows[0]!.id; ids.principal = p.rows[0]!.id;
    // Two workspaces Alice OWNS: one team (counts), one personal (must NOT count).
    for (const [id, name, kind] of [[WS_TEAM, 'kq-team', 'team'], [WS_PERSONAL, 'kq-personal', 'personal']] as const) {
      await c.query(`SELECT set_config('app.current_workspace',$1,false)`, [id]);
      await c.query(`INSERT INTO workspace.workspaces (id,name,owner_id,kind) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`, [id, name, ids.user, kind]);
      await c.query(`INSERT INTO workspace.workspace_members (workspace_id,principal_id,role) VALUES ($1,$2,'owner') ON CONFLICT (workspace_id,principal_id) DO NOTHING`, [id, ids.principal]);
    }
    await c.query(`SELECT set_config('app.current_workspace','',false)`);
  });
}

async function main() {
  const pre = await preflight();
  if (!pre.ok) { console.warn(`[skip] workspace-kind-quota-exemption — ${pre.reason}`); process.exit(0); }
  await cleanup(); await seed();

  try {
    await withSuper(async (c) => {
      // Run the EXACT requireWorkspacesQuota count query as the least-privilege app role under the
      // principal's RLS context (set_config + SET LOCAL ROLE in a ROLLBACK txn — the canary pattern).
      // NOTE: this SQL is intentionally a verbatim copy of requireWorkspacesQuota.ts's count + tier
      // queries — keep the two in lockstep (a drift here means the gate stops matching the middleware).
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.current_principal', $1, true)`, [ids.principal]);
      await c.query(`SET LOCAL ROLE ${APP_ROLE}`);

      console.log('\n▶ requireWorkspacesQuota owned-count — personal excluded, under RLS as the app role');
      const exempt = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM workspace.workspace_members m
           JOIN workspace.workspaces w ON w.id = m.workspace_id AND w.kind <> 'personal'
           WHERE m.principal_id = $1 AND m.role = 'owner'`,
        [ids.principal]);
      check('owned-count excludes personal → 1 (the team space only)', Number(exempt.rows[0]!.n) === 1, exempt.rows[0]);

      // The naive count WITHOUT the kind filter — proves the exemption is load-bearing (would be 2 → brick).
      const naive = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM workspace.workspace_members m
           JOIN workspace.workspaces w ON w.id = m.workspace_id
           WHERE m.principal_id = $1 AND m.role = 'owner'`,
        [ids.principal]);
      check('without the exemption the count would be 2 (the landmine) — filter is load-bearing', Number(naive.rows[0]!.n) === 2, naive.rows[0]);

      console.log('\n▶ best-tier rollup — also excludes personal');
      const tier = await c.query<{ best_tier: string }>(
        `SELECT CASE WHEN bool_or(s.plan_id='enterprise') THEN 'enterprise'
                     WHEN bool_or(s.plan_id='pro') THEN 'pro' ELSE 'free' END AS best_tier
           FROM workspace.workspace_members m
           JOIN workspace.workspaces w ON w.id = m.workspace_id AND w.kind <> 'personal'
           LEFT JOIN billing.subscription s ON s.workspace_id = m.workspace_id
           WHERE m.principal_id = $1 AND m.role = 'owner'`,
        [ids.principal]);
      check('best-tier rollup runs under RLS + returns a tier', typeof tier.rows[0]?.best_tier === 'string', tier.rows[0]);

      await c.query('ROLLBACK');
    });
  } finally {
    await cleanup();
  }
  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.error('fatal:', e); process.exit(2); });
