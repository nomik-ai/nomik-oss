#!/usr/bin/env node
// ORACLE-UNIFICATION — oracle_quota repo + DB-trigger acceptance.
//
// Migration 103 added workspace.oracle_quota (per-workspace row, soft+hard
// caps, tokens_used counter, last_warning_at) PLUS a trigger on
// workspace.workspaces that seeds a row on every workspace-create at the
// free-tier defaults (D60: 1M soft, 2M hard).
//
// This test proves the contracts the runtime-api quota gate + the WS9
// plan-tier-sync subscriber rest on:
//
//   1) SEED ON CREATE: a freshly-created workspace gets a quota row via the
//      AFTER INSERT trigger with the free-tier defaults.
//   2) RLS ISOLATION: workspace A's quota row is invisible to workspace B
//      under FORCE RLS.
//   3) INCREMENT: incrementTokens accumulates and rolls the status field
//      from 'ok' → 'warn' (soft cap) → 'hard_capped' (hard cap) at the
//      right thresholds.
//   4) PLAN UPGRADE: updateCaps changes soft+hard without resetting
//      tokens_used (D60 — existing usage carries on upgrade).
//   5) PERIOD RESET: resetPeriod zeros tokens_used, rotates period dates,
//      clears last_warning_at.
//
// Usage: pnpm --filter @nomik/platform run test:oracle-quota
// Env:   SUPERUSER_DATABASE_URL — DB superuser conn for seed/teardown.
//        OWNER_DATABASE_URL    — RLS-scoped @nomik/platform Database conn.

import pg from 'pg';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import { Database, silentLogger } from '@nomik/platform';

const __dirname = dirname(fileURLToPath(import.meta.url));
const requireFromHere = createRequire(import.meta.url);

const oracleQuotaModulePath = resolve(
  __dirname,
  '../../../services/workspaces-api/dist/modules/oracle-quota/index.js',
);
let oracleQuotaModule;
try {
  oracleQuotaModule = requireFromHere(oracleQuotaModulePath);
} catch (err) {
  console.error(
    `\n❌ Could not load workspaces-api oracle-quota module from ${oracleQuotaModulePath}.\n` +
      `   Run: pnpm --filter @agentworkspace/workspaces-api run build\n` +
      `   ${err.message}`,
  );
  process.exit(2);
}
const { PostgresOracleQuotaRepository } = oracleQuotaModule;

const HOST = process.env.PGHOST || 'localhost';
const PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PORT}/${DB}`;
const OWNER_URL =
  process.env.OWNER_DATABASE_URL || `postgresql://agentworkspace_app:postgres@${HOST}:${PORT}/${DB}`;

const WS_A = '99999999-9999-9999-9999-999999999999';
const WS_B = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const EMAIL_A = 'oracle-quota-a@test.local';
const EMAIL_B = 'oracle-quota-b@test.local';

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  console.log('▶ SEED: 2 users + 2 workspaces + 2 principals + memberships');
  const userA = (
    await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'WQ A','x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
      [EMAIL_A],
    )
  ).rows[0].id;
  const userB = (
    await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'WQ B','x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
      [EMAIL_B],
    )
  ).rows[0].id;
  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
       SELECT 'human', id, display_name FROM auth.users WHERE id = ANY($1)
       AND id NOT IN (SELECT user_id FROM identity.principals WHERE user_id IS NOT NULL)`,
    [[userA, userB]],
  );
  const pA = (await su.query(`SELECT id FROM identity.principals WHERE user_id = $1`, [userA])).rows[0]
    .id;
  const pB = (await su.query(`SELECT id FROM identity.principals WHERE user_id = $1`, [userB])).rows[0]
    .id;
  await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);

  // ── 1) SEED ON CREATE ────────────────────────────────────────────────────
  console.log('▶ 1) AFTER INSERT trigger seeds oracle_quota with free-tier defaults');
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,'wq-A',$3),($2,'wq-B',$4)`,
    [WS_A, WS_B, userA, userB],
  );
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
       VALUES ($1,$2,'owner'),($3,$4,'owner')
       ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
    [WS_A, pA, WS_B, pB],
  );
  const seededA = (
    await su.query(`SELECT * FROM workspace.oracle_quota WHERE workspace_id = $1`, [WS_A])
  ).rows[0];
  check(`WS_A row seeded`, !!seededA);
  check(`WS_A defaults: soft_cap=1M`, seededA && String(seededA.soft_cap) === '1000000');
  check(`WS_A defaults: hard_cap=2M`, seededA && String(seededA.hard_cap) === '2000000');
  check(`WS_A defaults: tokens_used=0`, seededA && String(seededA.tokens_used) === '0');

  const db = new Database({ url: OWNER_URL }, silentLogger());
  const repo = new PostgresOracleQuotaRepository(db);

  // ── 2) RLS ISOLATION ─────────────────────────────────────────────────────
  console.log('▶ 2) Workspace A row is invisible to workspace B (FORCE RLS)');
  const rowFromA = await db.runInWorkspace(
    { workspaceId: WS_A, principalId: pA },
    async () => repo.findCurrent(),
  );
  const rowFromB = await db.runInWorkspace(
    { workspaceId: WS_B, principalId: pB },
    async () => repo.findCurrent(),
  );
  check(
    `WS_A sees its own row under its context`,
    rowFromA && rowFromA.workspaceId === WS_A && rowFromA.status === 'ok',
  );
  check(`WS_B sees its OWN row, not WS_A's`, rowFromB && rowFromB.workspaceId === WS_B);
  check(`WS_A row not visible from WS_B context`, rowFromB?.workspaceId !== WS_A);

  // ── 3) INCREMENT + STATUS TRANSITIONS ────────────────────────────────────
  console.log('▶ 3) incrementTokens accumulates; status flips ok → warn → hard_capped');
  let r;
  await db.runInWorkspace({ workspaceId: WS_A, principalId: pA }, async () => {
    r = await repo.incrementTokens(500_000); // under soft cap (1M)
  });
  check(`WS_A 500K used → status=ok`, r && r.tokensUsed === 500_000 && r.status === 'ok');

  await db.runInWorkspace({ workspaceId: WS_A, principalId: pA }, async () => {
    r = await repo.incrementTokens(600_000); // crosses soft cap (1.1M > 1M)
  });
  check(`WS_A 1.1M used → status=warn`, r && r.tokensUsed === 1_100_000 && r.status === 'warn');

  await db.runInWorkspace({ workspaceId: WS_A, principalId: pA }, async () => {
    r = await repo.incrementTokens(1_000_000); // crosses hard cap (2.1M > 2M)
  });
  check(`WS_A 2.1M used → status=hard_capped`, r && r.tokensUsed === 2_100_000 && r.status === 'hard_capped');

  // ── 4) PLAN UPGRADE ──────────────────────────────────────────────────────
  console.log('▶ 4) updateCaps lifts soft/hard without resetting tokens_used');
  await db.runInWorkspace({ workspaceId: WS_A, principalId: pA }, async () => {
    r = await repo.updateCaps({ softCap: 10_000_000, hardCap: 20_000_000 });
  });
  check(`WS_A caps lifted to 10M/20M`, r && r.softCap === 10_000_000 && r.hardCap === 20_000_000);
  check(`WS_A tokens_used preserved (2.1M)`, r && r.tokensUsed === 2_100_000);
  check(`WS_A status drops back to ok (2.1M < 10M soft)`, r && r.status === 'ok');

  // ── 5) PERIOD RESET ──────────────────────────────────────────────────────
  console.log('▶ 5) resetPeriod zeros tokens + rotates dates + clears warning');
  const beforeReset = r;
  await db.runInWorkspace({ workspaceId: WS_A, principalId: pA }, async () => {
    await repo.markWarningSent(); // simulate the WS8 fanout setting the timestamp
    r = await repo.resetPeriod();
  });
  check(`WS_A tokens_used reset to 0`, r && r.tokensUsed === 0);
  check(`WS_A period_start rotated`, r && r.periodStart.getTime() >= beforeReset.periodStart.getTime());
  check(`WS_A last_warning_at cleared`, r && r.lastWarningAt === null);
  check(`WS_A caps preserved (10M/20M)`, r && r.softCap === 10_000_000 && r.hardCap === 20_000_000);

  await db.close();

  // Cleanup — workspaces cascade-delete the quota rows via FK ON DELETE CASCADE.
  await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
  await su.query(`DELETE FROM identity.principals WHERE id = ANY($1)`, [[pA, pB]]);
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_A, EMAIL_B]]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ oracle-quota FAILED: ${failures} check(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ oracle-quota PASSED: seed/RLS/increment/upgrade/reset all hold');
}

main().catch((err) => {
  console.error('test crashed:', err);
  process.exit(1);
});
