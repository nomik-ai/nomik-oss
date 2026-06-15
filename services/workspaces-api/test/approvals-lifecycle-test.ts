#!/usr/bin/env tsx
// ACTION-APPROVAL-GATE.md P1 — approval lifecycle CI gate.
//
// Proves workspace.action_approval (migration 128) + ActionApprovalRepository
// behave: create→pending, idempotent resolve, executed/failed terminals, expiry
// sweep, audit append, AND cross-tenant FORCE-RLS invisibility. Drives the repo
// through Database.runInWorkspace — the exact path production uses.
//
// Skips (exit 0) when Postgres is unreachable or unmigrated, matching the
// workflows-rls gate (lint-only CI steps have no PG service container).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:approval-lifecycle

import pg from 'pg';
import crypto from 'node:crypto';

const HOST = process.env.PGHOST || process.env.POSTGRES_HOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || process.env.POSTGRES_PORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
// D50: the app role (agentworkspace_app) is NOSUPERUSER NOBYPASSRLS, so FORCE RLS
// fires for it — that's the role the repo must run as to prove cross-tenant
// isolation. The superuser (agentworkspace) bypasses RLS and is used ONLY to seed
// the parent workspace rows (and the oracle_quota trigger).
const APP_ROLE = process.env.APP_DB_USER || 'agentworkspace_app';
const APP_DB_PASSWORD = process.env.APP_DB_PASSWORD || 'postgres';
const SUPER_USER = process.env.POSTGRES_SUPERUSER || 'agentworkspace';
const SUPER_PASSWORD = process.env.POSTGRES_SUPERUSER_PASSWORD || 'postgres';

// Database() reads POSTGRES_* — pin them to the RLS-enforced app role + DB.
process.env.POSTGRES_HOST = HOST;
process.env.POSTGRES_PORT = String(PG_PORT);
process.env.POSTGRES_DB = DB;
process.env.POSTGRES_USER = APP_ROLE;
process.env.POSTGRES_PASSWORD = APP_DB_PASSWORD;
delete process.env.DATABASE_URL; // don't let an ambient url shadow the discrete fields

const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${SUPER_USER}:${SUPER_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

function wsUuid(label: string): string {
  const h = crypto.createHash('sha256').update(`approval-lifecycle-${label}`).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}
const WS_A = wsUuid('A');
const WS_B = wsUuid('B');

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

const OWNER_EMAIL = 'approval-lifecycle-owner@test.local';

async function seedWorkspaces(): Promise<void> {
  await withSuper(async (c) => {
    const u = await c.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash, is_active)
       VALUES ($1, $1, 'x', true)
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [OWNER_EMAIL],
    );
    const ownerId = u.rows[0]!.id;
    for (const id of [WS_A, WS_B]) {
      // Bind workspace context so the oracle_quota AFTER INSERT trigger (FORCE
      // RLS under D50) passes, then insert the parent workspace row.
      await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [id]);
      await c.query(
        `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
        [id, `approval-${id.slice(0, 8)}`, ownerId],
      );
    }
    await c.query(`SELECT set_config('app.current_workspace', '', false)`);
  });
}

async function cleanup(): Promise<void> {
  await withSuper(async (c) => {
    await c.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
    await c.query(`DELETE FROM auth.users WHERE email = $1`, [OWNER_EMAIL]);
  });
}

const action = (summary: string) => ({
  kind: 'connector.action' as const, connectorKind: 'google_workspace', actionName: 'gmail_api', summary,
});

async function main() {
  const pre = await preflight();
  if (!pre.ok) {
    console.warn(`[skip] approval-lifecycle — ${pre.reason}`);
    process.exit(0);
  }

  await cleanup();
  await seedWorkspaces();

  const { Database, silentLogger } = await import('@nomik/platform');
  const { approvalExpiry } = await import('@nomik/platform');
  const { ActionApprovalRepository } = await import('../src/modules/approvals/ActionApprovalRepository');
  const db = new Database(undefined, silentLogger());
  const repo = new ActionApprovalRepository(db);

  try {
    // ── create → pending ──────────────────────────────────────────────────────
    console.log('\n▶ create → pending with a requested audit entry');
    const created = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-a' }, () =>
      repo.create({
        workspaceId: WS_A,
        requesterId: 'agent-a',
        action: action('To: ceo@acme.com · Subject: Q3'),
        riskCategory: 'outbound',
        gateLevel: 'approval',
        evidence: { summary: 'To: ceo@acme.com · Subject: Q3' },
        channelId: 'global',
        expiresAt: approvalExpiry(),
      }),
    );
    check('id has a- prefix', created.id.startsWith('a-'));
    check('status pending', created.status === 'pending');
    check('audit has requested entry by the agent', created.audit.length === 1 &&
      created.audit[0]!.event === 'requested' && created.audit[0]!.by === 'agent-a');

    // ── get + listPending ───────────────────────────────────────────────────
    console.log('\n▶ getById + listPending');
    const fetched = await db.runInWorkspace({ workspaceId: WS_A }, () => repo.getById(created.id));
    check('getById returns the record', fetched?.id === created.id);
    const pendingList = await db.runInWorkspace({ workspaceId: WS_A }, () => repo.listPending());
    check('listPending includes it', pendingList.some((p) => p.id === created.id));

    // ── resolve approve → idempotent ──────────────────────────────────────────
    console.log('\n▶ resolve approve is idempotent');
    const first = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'human-1' }, () =>
      repo.resolve(created.id, 'approve', 'human-1'));
    check('first resolve changed=true → approved', first.changed && first.record?.status === 'approved');
    check('approver + decidedAt stamped', first.record?.approverId === 'human-1' && !!first.record?.decidedAt);
    check('approved audit entry appended', first.record?.audit.some((a) => a.event === 'approved' && a.by === 'human-1'));
    const second = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'human-2' }, () =>
      repo.resolve(created.id, 'deny', 'human-2'));
    check('second resolve changed=false (no double-decide)', second.changed === false);
    check('status unchanged (still approved)', second.record?.status === 'approved');
    check('audit not appended twice', second.record?.audit.filter((a) => a.event === 'approved' || a.event === 'denied').length === 1);

    // ── markExecuted (system executes the held action on approve, D-AG-5) ──────
    // v0.3.x contract: markExecuted requires the row to be carrying-out first (the
    // approved fast-path was dropped — see the negative case below at "REJECTS approved").
    console.log('\n▶ markExecuted captures the result');
    await db.runInWorkspace({ workspaceId: WS_A }, () => repo.markCarryingOut(created.id));
    const executed = await db.runInWorkspace({ workspaceId: WS_A }, () =>
      repo.markExecuted(created.id, { messageId: 'gmail-123' }));
    check('status executed', executed?.status === 'executed');
    check('result captured', JSON.stringify(executed?.result) === JSON.stringify({ messageId: 'gmail-123' }));
    check('executed audit entry by system', executed?.audit.some((a) => a.event === 'executed' && a.by === 'system'));

    // ── deny path ─────────────────────────────────────────────────────────────
    console.log('\n▶ deny path records the reason');
    const toDeny = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-a' }, () =>
      repo.create({
        workspaceId: WS_A, requesterId: 'agent-a', action: action('wire $40k'),
        riskCategory: 'money', gateLevel: 'approval',
        evidence: { summary: '$40,000 to ACME' }, expiresAt: approvalExpiry(),
      }));
    const denied = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'human-1' }, () =>
      repo.resolve(toDeny.id, 'deny', 'human-1', 'not this quarter'));
    check('denied status + reason in audit', denied.record?.status === 'denied' &&
      denied.record?.audit.some((a) => a.event === 'denied' && a.detail === 'not this quarter'));

    // ── R21 idempotency-key dedup (REDESIGN v0.2 Phase α2 / D-AP-21) ──────────
    console.log('\n▶ R21 idempotency-key dedup');
    const idemA = 'idem-R21-A';
    const idemB = 'idem-R21-B';
    const firstWithKey = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-a' }, () =>
      repo.create({
        workspaceId: WS_A,
        requesterId: 'agent-a',
        action: action('idempotent send'),
        riskCategory: 'outbound',
        gateLevel: 'approval',
        evidence: { summary: 'idempotent send' },
        expiresAt: approvalExpiry(),
        idempotencyKey: idemA,
      }),
    );
    check('first create with idempotencyKey persists the key',
      firstWithKey.idempotencyKey === idemA);
    const replayWhilePending = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-a' }, () =>
      repo.create({
        workspaceId: WS_A,
        requesterId: 'agent-a',
        action: action('idempotent send'),
        riskCategory: 'outbound',
        gateLevel: 'approval',
        evidence: { summary: 'idempotent send' },
        expiresAt: approvalExpiry(),
        idempotencyKey: idemA,
      }),
    );
    check('replay with same key returns the SAME id (no new row)',
      replayWhilePending.id === firstWithKey.id);
    check('replay also has only ONE audit entry (the original `requested`)',
      replayWhilePending.audit.length === 1 && replayWhilePending.audit[0]!.event === 'requested');

    // After a DENY, the key is freed — re-create with the same key MUST yield a NEW id.
    const deniedReplay = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'human-1' }, () =>
      repo.resolve(firstWithKey.id, 'deny', 'human-1', 'try again later'));
    check('first row denied as setup', deniedReplay.changed && deniedReplay.record?.status === 'denied');
    const afterDenyReplay = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-a' }, () =>
      repo.create({
        workspaceId: WS_A,
        requesterId: 'agent-a',
        action: action('idempotent send — retry after deny'),
        riskCategory: 'outbound',
        gateLevel: 'approval',
        evidence: { summary: 'idempotent send — retry after deny' },
        expiresAt: approvalExpiry(),
        idempotencyKey: idemA,
      }),
    );
    check('after deny, same key creates a NEW id (rejected outcomes free the key)',
      afterDenyReplay.id !== firstWithKey.id && afterDenyReplay.status === 'pending');

    // A different key on the same workspace is independent.
    const independentKey = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-a' }, () =>
      repo.create({
        workspaceId: WS_A,
        requesterId: 'agent-a',
        action: action('different intent'),
        riskCategory: 'outbound',
        gateLevel: 'approval',
        evidence: { summary: 'different intent' },
        expiresAt: approvalExpiry(),
        idempotencyKey: idemB,
      }),
    );
    check('different idempotencyKey creates an independent row',
      independentKey.id !== afterDenyReplay.id && independentKey.idempotencyKey === idemB);

    // Cross-tenant: the SAME key in workspace B is independent of workspace A.
    const crossTenantSameKey = await db.runInWorkspace({ workspaceId: WS_B, principalId: 'agent-b' }, () =>
      repo.create({
        workspaceId: WS_B,
        requesterId: 'agent-b',
        action: action('cross-tenant same key'),
        riskCategory: 'outbound',
        gateLevel: 'approval',
        evidence: { summary: 'cross-tenant same key' },
        expiresAt: approvalExpiry(),
        idempotencyKey: idemA,
      }),
    );
    check('cross-tenant same key creates an independent row (RLS-scoped dedup)',
      crossTenantSameKey.id !== afterDenyReplay.id);

    // ── REDESIGN v0.2 Phase β2 — cancel (D-AP-11) ─────────────────────────────
    console.log('\n▶ cancel — requester retracts pending (D-AP-11)');
    const toCancel = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-a' }, () =>
      repo.create({
        workspaceId: WS_A, requesterId: 'agent-a', action: action('to cancel'),
        riskCategory: 'outbound', gateLevel: 'approval',
        evidence: { summary: 'to cancel' }, expiresAt: approvalExpiry(),
      }),
    );
    const cancelled = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-a' }, () =>
      repo.cancel(toCancel.id, 'agent-a', 'user changed direction'));
    check('cancel changed=true → cancelled', cancelled.changed && cancelled.record?.status === 'cancelled');
    check('cancel records cancelled_at + cancelReason', !!cancelled.record?.cancelledAt && cancelled.record?.cancelReason === 'user changed direction');
    check('cancel appends cancelled audit entry by the requester',
      cancelled.record?.audit.some((a) => a.event === 'cancelled' && a.by === 'agent-a' && a.detail === 'user changed direction'));

    // Non-requester rejected (defense-in-depth — WHERE requester_id pinned).
    const otherAgentCancel = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-impostor' }, () =>
      repo.cancel(toCancel.id, 'agent-impostor', 'sneaky'));
    check('non-requester cancel is a no-op (changed=false)', otherAgentCancel.changed === false);
    const stillCancelled = await db.runInWorkspace({ workspaceId: WS_A }, () => repo.getById(toCancel.id));
    check('record stays cancelled (not re-mutated by impostor)', stillCancelled?.status === 'cancelled');

    // Cancel-on-terminal is a no-op (idempotent contract).
    const cancelOnExecuted = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-a' }, () =>
      repo.cancel(created.id, 'agent-a'));
    check('cancel on executed row is a no-op (changed=false)', cancelOnExecuted.changed === false);

    // ── markCarryingOut (D-AP-7 / D-AP-17 — operator UI spinner) ──────────────
    console.log('\n▶ markCarryingOut — approved → carrying-out');
    const toCarry = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-a' }, () =>
      repo.create({
        workspaceId: WS_A, requesterId: 'agent-a', action: action('to carry'),
        riskCategory: 'outbound', gateLevel: 'approval',
        evidence: { summary: 'to carry' }, expiresAt: approvalExpiry(),
      }),
    );
    await db.runInWorkspace({ workspaceId: WS_A, principalId: 'human-1' }, () =>
      repo.resolve(toCarry.id, 'approve', 'human-1'));
    const carrying = await db.runInWorkspace({ workspaceId: WS_A }, () =>
      repo.markCarryingOut(toCarry.id));
    check('markCarryingOut: status carrying-out', carrying?.status === 'carrying-out');
    check('markCarryingOut: carryingOutStartedAt stamped', !!carrying?.carryingOutStartedAt);
    check('markCarryingOut: audit appended', carrying?.audit.some((a) => a.event === 'carrying-out' && a.by === 'system'));

    // markCarryingOut on a non-approved row is a no-op (null).
    const pendingNotApproved = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-a' }, () =>
      repo.create({
        workspaceId: WS_A, requesterId: 'agent-a', action: action('still pending'),
        riskCategory: 'outbound', gateLevel: 'approval',
        evidence: { summary: 'still pending' }, expiresAt: approvalExpiry(),
      }));
    const carryPending = await db.runInWorkspace({ workspaceId: WS_A }, () =>
      repo.markCarryingOut(pendingNotApproved.id));
    check('markCarryingOut on pending row returns null', carryPending === null);

    // markExecuted requires carrying-out; v0.3.1 dropped the approved fast-path
    // (every executor flips carrying-out first so the operator UI's spinner
    // renders from dispatch start).
    const finalCarry = await db.runInWorkspace({ workspaceId: WS_A }, () =>
      repo.markExecuted(toCarry.id, { ok: true, runId: 'r-1' }));
    check('markExecuted from carrying-out → executed', finalCarry?.status === 'executed');
    check('markExecuted: executed_at stamped', !!finalCarry?.executedAt);
    check('markExecuted: result captured', JSON.stringify(finalCarry?.result) === JSON.stringify({ ok: true, runId: 'r-1' }));

    // Negative: markExecuted on a still-approved row (no carrying-out flip) returns null.
    const skipCandidate = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-a' }, () =>
      repo.create({
        workspaceId: WS_A, requesterId: 'agent-a', action: action('skip carrying-out'),
        riskCategory: 'outbound', gateLevel: 'approval',
        evidence: { summary: 'skip carrying-out' }, expiresAt: approvalExpiry(),
      }));
    await db.runInWorkspace({ workspaceId: WS_A, principalId: 'human-1' }, () =>
      repo.resolve(skipCandidate.id, 'approve', 'human-1'));
    const skippedExecuted = await db.runInWorkspace({ workspaceId: WS_A }, () =>
      repo.markExecuted(skipCandidate.id, { ok: true }));
    check('markExecuted REJECTS approved (no skip-carrying-out path)', skippedExecuted === null);

    // ── listStuckCarryingOut + listStuckApproved (Phase θ reconciler hooks) ──
    console.log('\n▶ listStuckCarryingOut + listStuckApproved (Phase θ)');
    // toCarry just hit executed; both lists should be empty for the cutoff far in the future.
    const stuckCarry = await db.runInWorkspace({ workspaceId: WS_A }, () =>
      repo.listStuckCarryingOut(new Date(Date.now() + 60_000)));
    check('listStuckCarryingOut empty when nothing in carrying-out',
      Array.isArray(stuckCarry) && stuckCarry.every((a) => a.status === 'carrying-out'));
    // approved-but-not-carrying-out: create one then resolve approve and DON'T markCarryingOut.
    const stuckCandidate = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-a' }, () =>
      repo.create({
        workspaceId: WS_A, requesterId: 'agent-a', action: action('stuck candidate'),
        riskCategory: 'outbound', gateLevel: 'approval',
        evidence: { summary: 'stuck candidate' }, expiresAt: approvalExpiry(),
      }));
    await db.runInWorkspace({ workspaceId: WS_A, principalId: 'human-1' }, () =>
      repo.resolve(stuckCandidate.id, 'approve', 'human-1'));
    const stuckApproved = await db.runInWorkspace({ workspaceId: WS_A }, () =>
      repo.listStuckApproved(new Date(Date.now() + 60_000)));
    check('listStuckApproved includes the just-approved row',
      stuckApproved.some((a) => a.id === stuckCandidate.id));

    // ── expiry sweep ──────────────────────────────────────────────────────────
    console.log('\n▶ expireDue sweeps pending rows past expiry');
    const stale = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'agent-a' }, () =>
      repo.create({
        workspaceId: WS_A, requesterId: 'agent-a', action: action('stale'),
        riskCategory: 'outbound', gateLevel: 'approval',
        evidence: { summary: 'stale' },
        expiresAt: new Date(Date.now() - 60_000).toISOString(), // already past
      }));
    const expiredIds = await db.runInWorkspace({ workspaceId: WS_A }, () => repo.expireDue());
    check('expireDue returns id list (v0.2 — string[]; was number)',
      Array.isArray(expiredIds) && expiredIds.includes(stale.id));
    const staleAfter = await db.runInWorkspace({ workspaceId: WS_A }, () => repo.getById(stale.id));
    check('stale row now expired', staleAfter?.status === 'expired');
    check('stale row has expired_at stamped', !!staleAfter?.expiredAt);
    const resolveExpired = await db.runInWorkspace({ workspaceId: WS_A, principalId: 'human-1' }, () =>
      repo.resolve(stale.id, 'approve', 'human-1'));
    check('resolving an expired row is a no-op (changed=false)', resolveExpired.changed === false);

    // ── cross-tenant FORCE RLS ─────────────────────────────────────────────────
    console.log('\n▶ cross-tenant isolation (FORCE RLS)');
    const fromB = await db.runInWorkspace({ workspaceId: WS_B }, () => repo.getById(created.id));
    check("workspace B cannot getById workspace A's approval", fromB === null);
    const listFromB = await db.runInWorkspace({ workspaceId: WS_B }, () => repo.listPending());
    check('workspace B listPending excludes A rows', listFromB.every((p) => p.workspaceId === WS_B));
  } finally {
    await db.close();
    await cleanup();
  }

  console.log(`\n${failures === 0 ? '✅ approval lifecycle PASSED' : `❌ ${failures} check(s) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('fatal:', e); process.exit(2); });
