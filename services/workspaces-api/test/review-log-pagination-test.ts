#!/usr/bin/env tsx
// next-UX conformance — review-log keyset pagination CI gate.
//
// Proves ActionApprovalRepository.listReviewRecords paginates the data-access log
// with a stable keyset (created_at DESC, id DESC) + cursor: pages don't overlap,
// cover every row exactly once, and stay strictly descending across the boundary.
// Drives the repo through Database.runInWorkspace — the exact path the controller
// (ConnectorsController.listReviewLog) uses.
//
// Skips (exit 0) when Postgres is unreachable or unmigrated, matching the other
// repo gates (lint-only CI steps have no PG service container).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:review-log-pagination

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

function wsUuid(label: string): string {
  const h = crypto.createHash('sha256').update(`review-log-pagination-${label}`).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}
const WS = wsUuid('WS');
const OWNER_EMAIL = 'review-log-pagination-owner@test.local';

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
      const tbl = await c.query(
        `SELECT 1 FROM pg_tables WHERE schemaname = 'workspace' AND tablename = 'action_approval'`,
      );
      if (!tbl.rowCount) return { ok: false, reason: 'workspace.action_approval missing — run pnpm migrate' };
      return { ok: true };
    });
  } catch (err) {
    return { ok: false, reason: `Postgres unreachable at ${HOST}:${PG_PORT} — ${(err as Error).message}` };
  }
}

async function seedWorkspace(): Promise<void> {
  await withSuper(async (c) => {
    const u = await c.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash, is_active)
       VALUES ($1, $1, 'x', true)
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [OWNER_EMAIL],
    );
    const ownerId = u.rows[0]!.id;
    await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await c.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
      [WS, `revlog-${WS.slice(0, 8)}`, ownerId],
    );
    await c.query(`SELECT set_config('app.current_workspace', '', false)`);
  });
}

async function cleanup(): Promise<void> {
  await withSuper(async (c) => {
    await c.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await c.query(`DELETE FROM auth.users WHERE email = $1`, [OWNER_EMAIL]);
  });
}

const N = 5;       // rows to seed
const LIMIT = 2;   // page size → pages of [2, 2, 1]

async function main() {
  const pre = await preflight();
  if (!pre.ok) { console.warn(`[skip] review-log-pagination — ${pre.reason}`); process.exit(0); }

  await cleanup();
  await seedWorkspace();

  const { Database, silentLogger, approvalExpiry } = await import('@nomik/platform');
  const { ActionApprovalRepository } = await import('../src/modules/approvals/ActionApprovalRepository');
  const db = new Database(undefined, silentLogger());
  const repo = new ActionApprovalRepository(db);

  try {
    console.log('\n▶ seed N review-tier records');
    const ids: string[] = [];
    for (let i = 0; i < N; i++) {
      const rec = await db.runInWorkspace({ workspaceId: WS, principalId: 'agent-rl' }, () =>
        repo.create({
          workspaceId: WS,
          requesterId: 'agent-rl',
          action: { kind: 'connector.action', connectorKind: 'google_workspace', actionName: 'gmail_read', summary: `read ${i}` },
          riskCategory: 'data',
          gateLevel: 'review',
          evidence: { summary: `read ${i}` },
          channelId: 'global',
          expiresAt: approvalExpiry(),
        }),
      );
      ids.push(rec.id);
    }
    // Spread created_at to deterministic, distinct values so the keyset crosses
    // real boundaries (row i is i seconds older → DESC order is the seed order).
    await withSuper(async (c) => {
      for (let i = 0; i < ids.length; i++) {
        await c.query(
          `UPDATE workspace.action_approval SET created_at = now() - ($2 || ' seconds')::interval WHERE id = $1`,
          [ids[i], String(i)],
        );
      }
    });
    check(`seeded ${N} review records`, ids.length === N);

    console.log('\n▶ paginate by keyset cursor');
    const pages: string[][] = [];
    let cursor: { createdAt: string; id: string } | undefined;
    let guard = 0;
    for (;;) {
      if (++guard > N + 3) { check('pagination terminates (no infinite loop)', false); break; }
      const page = await db.runInWorkspace({ workspaceId: WS }, () =>
        repo.listReviewRecords({ workspaceId: WS, limit: LIMIT, cursor }),
      );
      if (page.length === 0) break;
      pages.push(page.map((r) => r.id));
      // strictly descending within the page
      for (let i = 1; i < page.length; i++) {
        const a = page[i - 1]!, b = page[i]!;
        const ordered = a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.id > b.id);
        check(`page rows descending (${a.id.slice(0, 6)} > ${b.id.slice(0, 6)})`, ordered);
      }
      const last = page[page.length - 1]!;
      cursor = { createdAt: last.createdAt, id: last.id };
      if (page.length < LIMIT) break;
    }

    const flat = pages.flat();
    check('page sizes are [2, 2, 1]', JSON.stringify(pages.map((p) => p.length)) === JSON.stringify([2, 2, 1]), pages.map((p) => p.length));
    check('every row returned exactly once (no overlap, no gap)', flat.length === N && new Set(flat).size === N);
    check('union equals the seeded set', new Set(flat).size === new Set(ids).size && flat.every((id) => ids.includes(id)));
    check('full order is newest→oldest (seed order)', JSON.stringify(flat) === JSON.stringify(ids));

    // a cursor at the very last row yields an empty page (clean termination)
    const tail = await db.runInWorkspace({ workspaceId: WS }, () =>
      repo.listReviewRecords({ workspaceId: WS, limit: LIMIT, cursor }),
    );
    check('cursor past the last row returns empty', tail.length === 0);
  } finally {
    await db.close?.();
    await cleanup();
  }

  if (failures) { console.error(`\n❌ review-log pagination FAILED (${failures})`); process.exit(1); }
  console.log('\n✅ review-log pagination PASSED');
  process.exit(0);
}

main().catch((err) => { console.error('review-log-pagination crashed', err); process.exit(1); });
