#!/usr/bin/env tsx
// WS-WORKFLOWS Phase 1 + WORKFLOW-RUNNER-NATS-ISOLATION — WorkflowRunner
// pool-mode CI gate.
//
// The runner is now STRICT pool-only: it owns no connection of its own and
// registers as an EventsBusPool observer, running one WORKFLOW_DISPATCH pump
// per workspace account (WS-ISO PR4 P3). There is no injected-connection seam
// and no unauthenticated self-connect(). This gate exercises the runner the
// way it runs in production — over real per-tenant account creds against an
// operator-mode broker.
//
// Coverage:
//   1. happy path        — 2-step transform → transform; outputs threaded.
//   2. cost budget       — addRunCost rolls over PG on the run row.
//   3. on_error continue  — failing transform continues to next step.
//   4. long_running       — dispatch rejects with NotImplemented (D-WF-2).
//   5. cross-account iso  — a run dispatched in WS-A is invisible to a
//      WS-B-account subscription, and a WS-A-account subscription never sees
//      WS-B traffic (accounts are the isolation boundary; §12).
//   6. hot-add            — a workspace attached AFTER the runner started
//      executes runs without a restart (EventsBusPool.onAttach → pump).
//   7. crash recovery     — a dispatch message published while the runner is
//      DOWN is consumed + executed when the runner comes back up (durable
//      WORKFLOW_DISPATCH workqueue; un-acked messages survive restart).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:workflow-runner
//
// Preflight-gated: skip cleanly unless NATS_OPERATOR_SEED + NATS_CI_WS_A_SEED
// + NATS_CI_WS_B_SEED are exported (the CI nats-bootstrap step, or locally
// `node packages/platform/test/_nats-ci-bootstrap.mjs`). Same gating as
// test:connectors:pool-e2e.

// Vault key MUST be set before importing @nomik/platform (encryptSecret reads
// it at module load). Test-only deterministic value (byte 0x42 × 32).
if (!process.env.PLATFORM_VAULT_KEY) process.env.PLATFORM_VAULT_KEY = Buffer.alloc(32, 0x42).toString('base64');
process.env.REDIS_DENYLIST_DISABLED = 'true';
process.env.NODE_ENV = 'test';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connect, credsAuthenticator, StringCodec, type NatsConnection } from 'nats';
import pg from 'pg';
import crypto from 'node:crypto';
import winston from 'winston';
import { Database, encryptSecret, generateUser, workspaceScopedUserPermissions, silentLogger } from '@nomik/platform';
import { PostgresWorkflowRepository } from '../src/modules/workflows/infrastructure/PostgresWorkflowRepository';
import { PostgresConnectorRepository } from '../src/modules/connectors/PostgresConnectorRepository';
import { EventsBusPool } from '../src/modules/connectors/EventsBusPool';
import { WorkflowRunner } from '../src/modules/workflows/infrastructure/WorkflowRunner';
import { WorkflowEventTrigger } from '../src/modules/workflows/application/WorkflowEventTrigger';
import type { WorkflowSpec } from '../src/modules/workflows/domain/types';

const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';
const OPERATOR_SEED = process.env.NATS_OPERATOR_SEED;
const WS_A_SEED = process.env.NATS_CI_WS_A_SEED;
const WS_B_SEED = process.env.NATS_CI_WS_B_SEED;

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;
// EventsBusPool enumerates workspaces via withSuperuserClient → SUPERUSER_DATABASE_URL.
if (!process.env.SUPERUSER_DATABASE_URL) process.env.SUPERUSER_DATABASE_URL = SUPER_URL;

const WS_A = crypto.randomUUID();
const WS_B = crypto.randomUUID();
const OWNER_EMAIL = `wf-runner-${WS_A.slice(0, 8)}@test.local`;
const sc = StringCodec();

const state: {
  ready: boolean;
  reason?: string;
  db?: Database;
  pool?: EventsBusPool;
  runner?: WorkflowRunner;
  workflowRepo?: PostgresWorkflowRepository;
  ownerId?: string;
} = { ready: false };

function uniqWfId(prefix: string): string {
  return `wf_${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

async function waitForTerminal(
  repo: PostgresWorkflowRepository,
  ws: string,
  runId: string,
  timeoutMs = 15_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await repo.getRun(ws, runId);
    if (run && run.status !== 'pending' && run.status !== 'running' && run.status !== 'gated') return run.status;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`run ${runId} did not reach terminal status within ${timeoutMs}ms`);
}

/** Insert a workspace row carrying the encrypted NATS account seed (AAD-bound
 *  to the workspaceId, the way EventsBusPool.attachInner decrypts it). */
async function seedWorkspace(su: pg.Client, ws: string, accountSeed: string, ownerId: string): Promise<void> {
  const cipher = encryptSecret(accountSeed, ws);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id, nats_account_seed_ciphertext)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO UPDATE SET nats_account_seed_ciphertext = EXCLUDED.nats_account_seed_ciphertext`,
    [ws, `wf-runner-${ws.slice(0, 8)}`, ownerId, cipher],
  );
}

before(async () => {
  if (!OPERATOR_SEED || !WS_A_SEED || !WS_B_SEED) {
    state.reason = 'NATS_OPERATOR_SEED + NATS_CI_WS_A_SEED + NATS_CI_WS_B_SEED required (run packages/platform/test/_nats-ci-bootstrap.mjs)';
    return;
  }
  const su = new pg.Client({ connectionString: SUPER_URL });
  try {
    await su.connect();
  } catch (err) {
    state.reason = `PG unreachable at ${HOST}:${PG_PORT} — ${(err as Error).message}`;
    return;
  }
  try {
    const tbl = await su.query(`SELECT 1 FROM pg_tables WHERE schemaname='workspace' AND tablename='workflow'`);
    if ((tbl.rowCount ?? 0) === 0) {
      state.reason = 'workspace.workflow table missing — run pnpm migrate';
      await su.end();
      return;
    }
    // NATS preflight — operator-mode broker must accept the WS-A account user.
    try {
      const u = await generateUser(WS_A_SEED, 'wf-runner-preflight', { name: 'wf-runner-preflight' });
      const nc = await connect({
        servers: NATS_URL,
        name: 'wf-runner-preflight',
        authenticator: credsAuthenticator(new TextEncoder().encode(u.creds)),
        reconnect: false,
        timeout: 3_000,
      });
      await nc.drain();
    } catch (err) {
      state.reason = `NATS operator-mode preflight failed at ${NATS_URL} — ${(err as Error).message}`;
      await su.end();
      return;
    }

    const ownerR = await su.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash, is_active)
       VALUES ($1, $1, 'x', true)
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [OWNER_EMAIL],
    );
    const ownerId = ownerR.rows[0]!.id;
    state.ownerId = ownerId;

    // Seed WS-A up front (pool.start enumerates it). WS-B is inserted later by
    // the hot-add test so we can prove attach-after-start.
    await seedWorkspace(su, WS_A, WS_A_SEED, ownerId);

    const logger = winston.createLogger({ level: 'error', transports: [new winston.transports.Console()] });
    const db = new Database({ host: HOST, port: PG_PORT, database: DB, user: APP_USER, password: APP_PASSWORD, url: SUPER_URL }, silentLogger());
    const workflowRepo = new PostgresWorkflowRepository(db);
    const connectorRepo = new PostgresConnectorRepository(db);
    const pool = new EventsBusPool(db, NATS_URL, OPERATOR_SEED, logger);
    await pool.start();
    // maxStepTransitions low so the runaway-goto-cycle test trips in ~1s (each
    // transition is a few DB round-trips); still far above every other test's
    // transition count (all ≤ a handful of steps).
    const runner = new WorkflowRunner(db, workflowRepo, connectorRepo, logger, { eventsBusPool: pool, maxStepTransitions: 30 });
    await runner.start();

    state.ready = true;
    state.db = db;
    state.pool = pool;
    state.runner = runner;
    state.workflowRepo = workflowRepo;
  } finally {
    await su.end().catch(() => undefined);
  }
});

after(async () => {
  if (state.runner) await state.runner.stop();
  if (state.pool) await state.pool.stop();
  if (state.db) await state.db.close();
  try {
    const su = new pg.Client({ connectionString: SUPER_URL });
    await su.connect();
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
    await su.query(`DELETE FROM auth.users WHERE email = $1`, [OWNER_EMAIL]);
    await su.end();
  } catch { /* best-effort */ }
});

test('happy path: transform → transform, outputs threaded via steps.x.output', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const runner = state.runner!;
  const spec: WorkflowSpec = {
    id: uniqWfId('hp'),
    name: 'happy path',
    durability: 'standard',
    visibility: 'private',
    trigger: { kind: 'manual' },
    inputs: { x: 'int', y: 'int' },
    steps: [
      { id: 'sum', kind: 'transform', expression: 'inputs.x + inputs.y' },
      { id: 'double', kind: 'transform', expression: 'steps.sum.output * 2' },
    ],
    outputs: { total: 'steps.double.output' },
  };
  const { workflow } = await repo.create({ workspaceId: WS_A, spec, authorKind: 'human', authorId: state.ownerId!, approved: true });
  const { runId } = await runner.createAndStartRun({
    workspaceId: WS_A, workflowId: workflow.id, inputs: { x: 3, y: 4 }, triggerSource: 'manual:test',
  });
  const status = await waitForTerminal(repo, WS_A, runId);
  assert.equal(status, 'success', `expected success, got ${status}`);
  const run = await repo.getRun(WS_A, runId);
  assert.equal(run?.outputs?.total, 14, `expected outputs.total=14, got ${JSON.stringify(run?.outputs)}`);
  const steps = await repo.listStepRuns(WS_A, runId);
  assert.equal(steps.length, 2, `expected 2 step_runs, got ${steps.length}`);
  assert.equal(steps[0]?.output as number, 7);
  assert.equal(steps[1]?.output as number, 14);
});

test('on_error continue: failing transform continues to next step', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const runner = state.runner!;
  const spec: WorkflowSpec = {
    id: uniqWfId('cont'),
    name: 'on_error continue',
    durability: 'standard',
    visibility: 'private',
    trigger: { kind: 'manual' },
    steps: [
      { id: 'boom', kind: 'transform', expression: '$nonexistent.deep.field.fail()', on_error: 'continue' },
      { id: 'ok', kind: 'transform', expression: '1 + 1' },
    ],
    outputs: { v: 'steps.ok.output' },
  };
  const { workflow } = await repo.create({ workspaceId: WS_A, spec, authorKind: 'human', authorId: state.ownerId!, approved: true });
  const { runId } = await runner.createAndStartRun({ workspaceId: WS_A, workflowId: workflow.id, triggerSource: 'manual:test' });
  const status = await waitForTerminal(repo, WS_A, runId);
  assert.equal(status, 'success', `expected success after continue, got ${status}`);
  const run = await repo.getRun(WS_A, runId);
  assert.equal(run?.outputs?.v, 2);
});

test('long_running: now runs to success (durable long-wait support — gap F)', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const runner = state.runner!;
  const spec = {
    id: uniqWfId('lr'),
    name: 'long running',
    durability: 'long_running',
    visibility: 'private',
    trigger: { kind: 'manual' },
    steps: [{ id: 'noop', kind: 'transform', expression: '1' }],
  } as unknown as WorkflowSpec;
  const { workflow } = await repo.create({ workspaceId: WS_A, spec, authorKind: 'human', authorId: state.ownerId!, approved: true });
  // long_running no longer 501s — it dispatches + runs. A long `wait` step would
  // suspend durably (status='waiting' + wake_at), but a trivial step runs straight
  // through to success.
  const { runId } = await runner.createAndStartRun({ workspaceId: WS_A, workflowId: workflow.id, triggerSource: 'manual:test' });
  const status = await waitForTerminal(repo, WS_A, runId);
  assert.equal(status, 'success', `long_running should run to success, got ${status}`);
});

test('cross-account isolation: WS-A account never sees a run dispatched in WS-B', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  // Subscribe with a WS-A-account user to the WS-B dispatch subject. Accounts
  // are the isolation boundary: even though the subject STRING is well-formed,
  // a WS-A connection physically cannot receive WS-B's account traffic.
  const aUser = await generateUser(WS_A_SEED!, 'iso-probe-a', { name: 'iso-probe-a' });
  const aNc: NatsConnection = await connect({
    servers: NATS_URL, name: 'iso-probe-a',
    authenticator: credsAuthenticator(new TextEncoder().encode(aUser.creds)),
    reconnect: false, timeout: 3_000,
  });
  const bUser = await generateUser(WS_B_SEED!, 'iso-pub-b', { name: 'iso-pub-b' });
  const bNc: NatsConnection = await connect({
    servers: NATS_URL, name: 'iso-pub-b',
    authenticator: credsAuthenticator(new TextEncoder().encode(bUser.creds)),
    reconnect: false, timeout: 3_000,
  });
  try {
    const subject = `t.${WS_B}.workflows.runs.pending`;
    const sub = aNc.subscribe(subject);
    let leaked = false;
    void (async () => { for await (const _m of sub) { leaked = true; break; } })();
    await new Promise((r) => setTimeout(r, 100));
    bNc.publish(subject, sc.encode(JSON.stringify({ workspaceId: WS_B, runId: 'iso-test' })));
    await bNc.flush();
    await new Promise((r) => setTimeout(r, 400));
    sub.unsubscribe();
    assert.equal(leaked, false, 'WS-A account received WS-B dispatch traffic — account isolation breached');
  } finally {
    await aNc.drain().catch(() => undefined);
    await bNc.drain().catch(() => undefined);
  }
});

test('least-privilege: events-bus user is denied cross-tenant subjects (AUDIT-3)', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  // Mint the events-bus user with the SAME scoped permissions EventsBusPool
  // mints in production, then prove it is confined: it can publish inside its
  // own workspace tree but a publish to a DIFFERENT workspace's subject is
  // refused by the broker (PERMISSIONS_VIOLATION) even though the subject
  // string is well-formed. This is the committed CI gate for §7.2 / §14.
  const u = await generateUser(WS_A_SEED!, `events-bus:${WS_A}`, {
    name: `events-bus-${WS_A}`,
    permissions: workspaceScopedUserPermissions(WS_A, {
      // Kept in lockstep with EventsBusPool.ts (the comment above says "SAME as
      // production"): NOTIFICATION-ENGINE added hire.> + channel.member_added.> (sub)
      // and gate.> (pub) for the WS8 producers/subscriber on this bus.
      extraSub: ['cost.cap.>', 'notification.agent_online.>', 'gate.>', 'mention.>', 'money.>', 'hire.>', 'channel.member_added.>'],
      extraPub: ['money.>', 'gate.>'],
    }),
  });
  const nc: NatsConnection = await connect({
    servers: NATS_URL, name: 'lp-probe',
    authenticator: credsAuthenticator(new TextEncoder().encode(u.creds)),
    reconnect: false, timeout: 3_000,
  });
  const violations: string[] = [];
  void (async () => { for await (const s of nc.status()) { const d = String(s.data || s.type); if (/permission/i.test(d)) violations.push(d); } })();
  try {
    // Allowed: its own workspace data namespace.
    nc.publish(`t.${WS_A}.workflows.runs.pending`, sc.encode('{}'));
    await nc.flush();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(violations.length, 0, `own-workspace publish must be allowed; got ${JSON.stringify(violations)}`);
    // Allowed: the bare `money.>` notification subject — NotificationsNatsSubscriber
    // SUBSCRIBES it and notifySpend PUBLISHES money.spent.<ws> on this same bus.
    // Both grants are required; their absence is the "Subscription to money.>"
    // permissions-violation flood this gate now guards against.
    nc.subscribe('money.>');
    nc.publish(`money.spent.${WS_A}`, sc.encode('{}'));
    await nc.flush();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(violations.length, 0, `money.> pub+sub must be allowed; got ${JSON.stringify(violations)}`);
    // Denied: a different tenant's subjects (cross-tenant confinement).
    nc.publish(`t.${WS_B}.workflows.runs.pending`, sc.encode('{}'));
    await nc.flush();
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(
      violations.some((v) => /PERMISSIONS_VIOLATION/i.test(v)),
      `expected PERMISSIONS_VIOLATION on cross-tenant publish; got ${JSON.stringify(violations)}`,
    );
  } finally {
    await nc.drain().catch(() => undefined);
  }
});

test('hot-add: a workspace attached after start executes runs without a restart', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const runner = state.runner!;
  const pool = state.pool!;

  // Insert WS-B's row + hot-attach it (the workspace-create flow's path).
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();
  try {
    await seedWorkspace(su, WS_B, WS_B_SEED!, state.ownerId!);
  } finally {
    await su.end();
  }
  const bus = await pool.attachWorkspaceById(WS_B);
  assert.ok(bus, 'pool failed to hot-attach WS-B');
  // The runner's onAttach observer adds the pump asynchronously; give it a tick.
  await new Promise((r) => setTimeout(r, 200));

  const spec: WorkflowSpec = {
    id: uniqWfId('hotadd'),
    name: 'hot-add',
    durability: 'standard',
    visibility: 'private',
    trigger: { kind: 'manual' },
    steps: [{ id: 'compute', kind: 'transform', expression: '21 * 2' }],
    outputs: { answer: 'steps.compute.output' },
  };
  const { workflow } = await repo.create({ workspaceId: WS_B, spec, authorKind: 'human', authorId: state.ownerId!, approved: true });
  const { runId } = await runner.createAndStartRun({ workspaceId: WS_B, workflowId: workflow.id, triggerSource: 'manual:test' });
  const status = await waitForTerminal(repo, WS_B, runId);
  assert.equal(status, 'success', `hot-added WS-B run expected success, got ${status}`);
  const run = await repo.getRun(WS_B, runId);
  assert.equal(run?.outputs?.answer, 42);
});

test('crash recovery: a dispatch published while the runner is down is processed on restart', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const pool = state.pool!;
  const db = state.db!;

  const spec: WorkflowSpec = {
    id: uniqWfId('crash'),
    name: 'crash recovery',
    durability: 'standard',
    visibility: 'private',
    trigger: { kind: 'manual' },
    steps: [{ id: 'compute', kind: 'transform', expression: '7 * 6' }],
    outputs: { answer: 'steps.compute.output' },
  };
  const { workflow } = await repo.create({ workspaceId: WS_A, spec, authorKind: 'human', authorId: state.ownerId!, approved: true });

  // Persist a pending run row + publish the dispatch message DIRECTLY to WS-A's
  // WORKFLOW_DISPATCH stream while the shared runner is stopped — simulating a
  // message that was enqueued before the runner process came up.
  await state.runner!.stop();
  // createRun now returns { run, deduped } (idempotency, gap §2-idem) — destructure.
  const { run } = await repo.createRun({
    workspaceId: WS_A, workflowId: workflow.id, version: workflow.currentVersion,
    triggerSource: 'manual:crash-test', triggerPayload: null, inputs: {},
  });
  const busA = await pool.getBus(WS_A);
  assert.ok(busA, 'WS-A bus missing');
  await busA!.js.publish(
    `t.${WS_A}.workflows.runs.pending`,
    sc.encode(JSON.stringify({ workspaceId: WS_A, runId: run.id })),
  );

  // Bring a fresh runner up on the same pool — it must consume the durable,
  // un-acked dispatch message and drive the run to terminal.
  const logger = winston.createLogger({ level: 'error', transports: [new winston.transports.Console()] });
  // Keep maxStepTransitions in sync with the before() runner — this reassigns
  // state.runner, and a later test (runaway guard) relies on the low cap.
  const restarted = new WorkflowRunner(db, repo, new PostgresConnectorRepository(db), logger, { eventsBusPool: pool, maxStepTransitions: 30 });
  await restarted.start();
  state.runner = restarted; // so after() stops it
  const status = await waitForTerminal(repo, WS_A, run.id);
  assert.equal(status, 'success', `crash-recovered run expected success, got ${status}`);
  const finalRun = await repo.getRun(WS_A, run.id);
  assert.equal(finalRun?.outputs?.answer, 42);
});

// 8. idempotency — a duplicate external delivery (same idemKey) maps to the SAME
//    run and creates exactly one row (no double-fire of a money-moving workflow).
test('idempotency: same idemKey → one run, no double-fire', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const runner = state.runner!;
  const spec = {
    id: uniqWfId('idem'), name: 'idem', visibility: 'private', durability: 'standard',
    trigger: { kind: 'webhook', source: 'stripe.invoice.payment_failed' },
    steps: [{ id: 'x', kind: 'transform', expression: '1 + 1' }],
  } as unknown as WorkflowSpec;
  const { workflow } = await repo.create({ workspaceId: WS_A, spec, authorKind: 'human', authorId: state.ownerId!, approved: true });
  const idemKey = `delivery-${crypto.randomUUID()}`;
  const first = await runner.createAndStartRun({ workspaceId: WS_A, workflowId: workflow.id, triggerSource: 'webhook:stripe.invoice.payment_failed', idemKey });
  const second = await runner.createAndStartRun({ workspaceId: WS_A, workflowId: workflow.id, triggerSource: 'webhook:stripe.invoice.payment_failed', idemKey });
  assert.equal(second.runId, first.runId, 'a duplicate delivery must return the SAME run');
  await waitForTerminal(repo, WS_A, first.runId);
  const runs = await repo.listRunsByWorkspace(WS_A, { workflowId: workflow.id });
  assert.equal(runs.length, 1, `expected exactly one run for the workflow, got ${runs.length}`);
});

// 9. durable long wait — a wait longer than the threshold SUSPENDS the run
//    (status='waiting' + wake_at) instead of blocking; the scheduler's sweep
//    re-dispatches it once due, and it resumes at the wait step + completes.
//    (gap F end-to-end; we backdate wake_at so the test doesn't sit for 90s.)
test('durable wait: long wait parks the run, sweep resumes it to completion', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const runner = state.runner!;
  const spec = {
    id: uniqWfId('wait'), name: 'durable wait', visibility: 'private', durability: 'long_running',
    trigger: { kind: 'manual' },
    steps: [
      { id: 'park', kind: 'wait', until: { kind: 'duration', value: '90s' } },
      { id: 'done', kind: 'transform', expression: '42' },
    ],
  } as unknown as WorkflowSpec;
  const { workflow } = await repo.create({ workspaceId: WS_A, spec, authorKind: 'human', authorId: state.ownerId!, approved: true });
  const { runId } = await runner.createAndStartRun({ workspaceId: WS_A, workflowId: workflow.id, triggerSource: 'manual:test' });

  // It must PARK as 'waiting' with a wake_at (not run straight through).
  let parked = false;
  for (let i = 0; i < 80 && !parked; i++) {
    const r = await repo.getRun(WS_A, runId);
    if (r?.status === 'waiting') { parked = true; assert.ok(r.wakeAt, 'parked run must have wake_at'); break; }
    if (r && r.status !== 'pending' && r.status !== 'running') assert.fail(`expected waiting, got ${r.status}`);
    await new Promise((res) => setTimeout(res, 100));
  }
  assert.ok(parked, 'long wait should park the run as waiting');

  // Backdate wake_at to the past so the sweep treats it as due, then sweep.
  await repo.setRunStatus(WS_A, runId, 'waiting', { wakeAt: new Date(Date.now() - 1_000) });
  const resumed = await runner.resumeDueWaits(WS_A);
  assert.ok(resumed >= 1, 'sweep should resume at least the one due run');

  const status = await waitForTerminal(repo, WS_A, runId);
  assert.equal(status, 'success', `resumed run should complete, got ${status}`);
});

// 10. KEYSTONE (gap A) — a connector event published on t.<ws>.events.> fires a
//     webhook-triggered workflow, exactly once per provider delivery id.
test('event trigger: a connector event fires a webhook workflow, once per delivery', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const pool = state.pool!;
  const spec = {
    id: uniqWfId('evt'), name: 'event-fired', visibility: 'private', durability: 'standard',
    trigger: { kind: 'webhook', source: 'stripe.invoice.payment_failed' },
    steps: [{ id: 'x', kind: 'transform', expression: '1 + 1' }],
  } as unknown as WorkflowSpec;
  const { workflow } = await repo.create({ workspaceId: WS_A, spec, authorKind: 'human', authorId: state.ownerId!, approved: true });

  const logger = winston.createLogger({ level: 'error', transports: [new winston.transports.Console()] });
  // Per-run durable name (the option exists for exactly this): WS_A is random
  // per run but the NATS account persists across runs, so the DEFAULT durable
  // would already exist bound to a PRIOR run's filter_subject — consumers.add
  // silently no-ops on the conflict and this run's events never deliver.
  const eventTrigger = new WorkflowEventTrigger(() => state.runner!, repo, logger, {
    eventsBusPool: pool,
    durableConsumerName: `workflow-event-trigger-${WS_A.slice(0, 8)}`,
  });
  await eventTrigger.start();
  try {
    const busA = await pool.getBus(WS_A);
    assert.ok(busA, 'WS-A bus missing');
    // EventEnvelope shape (must satisfy safeParseEnvelope). sourceEvent is the
    // precise provider event (the enrichment that makes the template source match);
    // payload.id is the provider delivery id → the idempotency key.
    const envelope = {
      type: 'stripe.dunning_or_churn',          // coarse routing type
      class: 'threshold',
      sourceEvent: 'stripe.invoice.payment_failed', // precise — what the workflow matches
      workspaceId: WS_A,
      actor: { type: 'system', id: 'webhook:stripe:test' },
      needs_judgment: false,
      priority: 'normal',
      emittedAt: new Date().toISOString(),
      payload: { id: 'evt_test_123', amount_cents: 25000 },
    };
    const subject = `t.${WS_A}.events.threshold.stripe`;
    // Publish the SAME delivery twice — exactly one run must result.
    await busA!.js.publish(subject, sc.encode(JSON.stringify(envelope)));
    await busA!.js.publish(subject, sc.encode(JSON.stringify(envelope)));

    // Wait for the fired run to appear + complete.
    let runId: string | undefined;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !runId) {
      const runs = await repo.listRunsByWorkspace(WS_A, { workflowId: workflow.id });
      if (runs.length > 0) runId = runs[0].id;
      else await new Promise((res) => setTimeout(res, 150));
    }
    assert.ok(runId, 'a connector event should have fired a run');
    const status = await waitForTerminal(repo, WS_A, runId!);
    assert.equal(status, 'success', `event-fired run should complete, got ${status}`);
    // Idempotency: the duplicate delivery must NOT have created a second run.
    const finalRuns = await repo.listRunsByWorkspace(WS_A, { workflowId: workflow.id });
    assert.equal(finalRuns.length, 1, `expected exactly one run (dedup on delivery id), got ${finalRuns.length}`);
  } finally {
    await eventTrigger.stop();
  }
});

// 11. agent_task selector (gap C/D — "the core reported bug"): an unresolvable
//     {skill|role|squad} fails the run FAST + LOUD (AgentSelectorUnresolved),
//     NOT the old silent 5-minute inbox timeout. (Resolution throws before any
//     inbox publish, so this needs no agent worker / inbox stream.)
test('agent_task: unresolvable selector fails fast + loud (no 5-min timeout)', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const runner = state.runner!;
  const spec = {
    id: uniqWfId('sel'), name: 'selector', visibility: 'private', durability: 'standard',
    trigger: { kind: 'manual' },
    steps: [{ id: 'ask', kind: 'agent_task', agent: { skill: 'no_such_skill_xyz' }, prompt: 'hello' }],
  } as unknown as WorkflowSpec;
  const { workflow } = await repo.create({ workspaceId: WS_A, spec, authorKind: 'human', authorId: state.ownerId!, approved: true });
  const t0 = Date.now();
  const { runId } = await runner.createAndStartRun({ workspaceId: WS_A, workflowId: workflow.id, triggerSource: 'manual:test' });
  const status = await waitForTerminal(repo, WS_A, runId, 20_000);
  const elapsedMs = Date.now() - t0;
  assert.equal(status, 'failed', `unresolvable selector should fail, got ${status}`);
  assert.ok(elapsedMs < 15_000, `should fail FAST (resolution-time), took ${elapsedMs}ms — not a 5-min inbox timeout`);
  const run = await repo.getRun(WS_A, runId);
  assert.match(run?.error?.message ?? '', /no active agent|selector|agent_task/i, `clear selector error, got: ${run?.error?.message}`);
});

// 12. parallel race (R4): a child that FAILS FAST must not kill the parallel —
//     race resolves on first SUCCESS, aborts the loser, and only fails if every
//     child fails. (Pre-fix Promise.race rejected on the fast failure + leaked
//     the surviving sibling.)
test('parallel race: a fast-failing child does not kill the race; the succeeding child wins', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const runner = state.runner!;
  const spec = {
    id: uniqWfId('race'), name: 'race', visibility: 'private', durability: 'standard',
    trigger: { kind: 'manual' },
    steps: [
      { id: 'fan', kind: 'parallel', strategy: 'race', children: [
        // Invoking an undefined name as a function throws (JSONata T1006) — a
        // DETERMINISTIC failure, unlike `$x.y` which leniently yields null.
        [{ id: 'boom', kind: 'transform', expression: '$notafunction()' }],
        [{ id: 'good', kind: 'transform', expression: '40 + 2' }],
      ] },
    ],
  } as unknown as WorkflowSpec;
  const { workflow } = await repo.create({ workspaceId: WS_A, spec, authorKind: 'human', authorId: state.ownerId!, approved: true });
  const { runId } = await runner.createAndStartRun({ workspaceId: WS_A, workflowId: workflow.id, triggerSource: 'manual:test' });
  const status = await waitForTerminal(repo, WS_A, runId);
  // The key regression: pre-fix the fast-failing child rejected Promise.race →
  // the whole parallel (and run) FAILED. Success proves race waits for a winner.
  assert.equal(status, 'success', `race should succeed via the surviving child, got ${status}`);
  // The winning child's output is recorded on the parallel step under its index.
  const steps = await repo.listStepRuns(WS_A, runId);
  const fan = steps.find((s) => s.stepId === 'fan');
  const results = (fan?.output as { results?: Record<string, { good?: number }> } | undefined)?.results ?? {};
  assert.equal(results['1']?.good, 42, `the succeeding child (index 1) should win, got ${JSON.stringify(fan?.output)}`);
});

// 13. cooperative cancel (R4): cancel during an in-flight step ends the run
//     'cancelled' PROMPTLY (the run-abort signal aborts the step) and does NOT
//     get overwritten by a later success/fail write. Simulates the controller:
//     write status='cancelled' THEN runner.requestCancel(runId).
test('cancel during an in-flight wait aborts the step + run ends cancelled (no overwrite)', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const runner = state.runner!;
  const spec = {
    id: uniqWfId('cxl'), name: 'cancel', visibility: 'private', durability: 'standard',
    trigger: { kind: 'manual' },
    // A short in-process wait (< 60s durable threshold) is the in-flight step;
    // a trailing step proves we never advanced past the cancel.
    steps: [
      { id: 'hold', kind: 'wait', until: { kind: 'duration', value: '30s' } },
      { id: 'after', kind: 'transform', expression: '1' },
    ],
  } as unknown as WorkflowSpec;
  const { workflow } = await repo.create({ workspaceId: WS_A, spec, authorKind: 'human', authorId: state.ownerId!, approved: true });
  const { runId } = await runner.createAndStartRun({ workspaceId: WS_A, workflowId: workflow.id, triggerSource: 'manual:test' });
  // Let the run reach the wait step, then cancel (controller order: PG write → abort).
  await new Promise((r) => setTimeout(r, 400));
  const t0 = Date.now();
  await repo.setRunStatus(WS_A, runId, 'cancelled', { error: { message: 'cancelled by test' } });
  assert.equal(runner.requestCancel(runId), true, 'an in-flight run should be signalled');
  const status = await waitForTerminal(repo, WS_A, runId, 10_000);
  const elapsedMs = Date.now() - t0;
  assert.equal(status, 'cancelled', `run should stay cancelled, got ${status}`);
  assert.ok(elapsedMs < 5_000, `cancel should be prompt (aborted the 30s wait), took ${elapsedMs}ms`);
  const steps = await repo.listStepRuns(WS_A, runId);
  assert.ok(!steps.some((s) => s.stepId === 'after'), 'the post-cancel step must never run');
});

// 14. idempotency release (R4): when a dispatch publish fails, the runner calls
//     deleteIdem so a redelivery of the SAME external event can re-claim instead
//     of dedup'ing forever against a never-executed run. Test the repo primitive
//     the publish-failure path relies on.
test('deleteIdem releases the claim so the same idem key re-creates a fresh run', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const spec = {
    id: uniqWfId('idem'), name: 'idem', visibility: 'private', durability: 'standard',
    trigger: { kind: 'webhook', source: 'x.y' }, steps: [{ id: 'n', kind: 'transform', expression: '1' }],
  } as unknown as WorkflowSpec;
  const { workflow } = await repo.create({ workspaceId: WS_A, spec, authorKind: 'human', authorId: state.ownerId!, approved: true });
  const idemKey = `evt:test:${crypto.randomUUID()}`;
  const base = { workspaceId: WS_A, workflowId: workflow.id, version: workflow.currentVersion, triggerSource: 'webhook:test', idemKey };
  const first = await repo.createRun(base);
  assert.equal(first.deduped, false, 'first claim creates the run');
  const dup = await repo.createRun(base);
  assert.equal(dup.deduped, true, 'a re-delivery before release dedups against the same run');
  assert.equal(dup.run.id, first.run.id);
  await repo.deleteIdem(WS_A, idemKey);
  const retry = await repo.createRun(base);
  assert.equal(retry.deduped, false, 'after release, the same key re-claims (event is not lost)');
  assert.notEqual(retry.run.id, first.run.id, 'retry creates a fresh run id');
});

// NOTE: agent_task happy-path (the subscribe-before-publish rewrite) is exercised
// by the integration env with a REAL agent worker — its inbox is a JetStream
// consumer, which this unit harness (no worker) can't cheaply stand in for. The
// unresolvable-selector path is covered by test 11; the rewrite is typecheck +
// review verified. The cross-cutting sub_workflow deadlock fix is covered below.

// 16. sub_workflow happy path (R5): a parent step runs a child workflow to
//     completion + threads its outputs. Proves the sub_workflow wiring + that a
//     fast child resolves well inside the (now generous) step timeout.
test('sub_workflow: parent runs a child to success and threads its outputs', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const runner = state.runner!;
  const child = {
    id: uniqWfId('child'), name: 'child', visibility: 'private', durability: 'standard',
    trigger: { kind: 'manual' },
    steps: [{ id: 'double', kind: 'transform', expression: 'inputs.n * 2' }],
    outputs: { doubled: 'steps.double.output' },
  } as unknown as WorkflowSpec;
  const { workflow: childWf } = await repo.create({ workspaceId: WS_A, spec: child, authorKind: 'human', authorId: state.ownerId!, approved: true });

  const parent = {
    id: uniqWfId('parent'), name: 'parent', visibility: 'private', durability: 'standard',
    trigger: { kind: 'manual' },
    steps: [{ id: 'call', kind: 'sub_workflow', workflow_id: childWf.id, version: childWf.currentVersion, inputs: { n: 21 } }],
    outputs: { result: 'steps.call.output.outputs.doubled' },
  } as unknown as WorkflowSpec;
  const { workflow: parentWf } = await repo.create({ workspaceId: WS_A, spec: parent, authorKind: 'human', authorId: state.ownerId!, approved: true });

  const { runId } = await runner.createAndStartRun({ workspaceId: WS_A, workflowId: parentWf.id, triggerSource: 'manual:test' });
  const status = await waitForTerminal(repo, WS_A, runId, 15_000);
  assert.equal(status, 'success', `parent sub_workflow run should succeed, got ${status}`);
  const run = await repo.getRun(WS_A, runId);
  assert.equal(run?.outputs?.result, 42, `child output should thread to the parent, got ${JSON.stringify(run?.outputs)}`);
});

// 17. runaway guard (R7): an unterminated branch/goto cycle must NOT loop forever
//     — the per-execution MAX_STEP_TRANSITIONS cap (200 in this harness) fails the
//     run loud. lintSpec deliberately ALLOWS the cycle (a wait+branch-back poll is
//     valid); the runtime cap is the backstop.
test('runaway guard: an unconditional branch/goto cycle is bounded + fails (not infinite)', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const runner = state.runner!;
  const spec = {
    id: uniqWfId('loop'), name: 'loop', visibility: 'private', durability: 'standard',
    trigger: { kind: 'manual' },
    steps: [
      { id: 'a', kind: 'transform', expression: '1' },
      { id: 'back', kind: 'branch', cases: [{ when: 'true', goto: 'a' }], default: { goto: 'a' } },
    ],
  } as unknown as WorkflowSpec;
  const { workflow } = await repo.create({ workspaceId: WS_A, spec, authorKind: 'human', authorId: state.ownerId!, approved: true });
  const { runId } = await runner.createAndStartRun({ workspaceId: WS_A, workflowId: workflow.id, triggerSource: 'manual:test' });
  const status = await waitForTerminal(repo, WS_A, runId, 20_000);
  assert.equal(status, 'failed', `a goto cycle must terminate as failed (bounded), got ${status}`);
  const run = await repo.getRun(WS_A, runId);
  assert.match(run?.error?.message ?? '', /transition limit|cycle/i, `clear runaway error, got: ${run?.error?.message}`);
});

// 18. NDB-0 FINAL DRAIN: the approval step's gate is BORN IN PG (workspace.action_approval
//     — the single system-of-record), resolves through the standard resolve surface
//     (ActionApprovalService), carries the workflow back-refs in its evidence, routes via
//     intendedApprover, stamps the run's goal, and unblocks the step through the runner's
//     PG poll leg. The legacy AGENT_APPROVALS KV write is retired (this was its last
//     producer — the runner no longer opens that bucket at all).
test('approval step: born in PG, goal-stamped, resolved via the standard surface → run proceeds', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const repo = state.workflowRepo!;
  const runner = state.runner!;
  const db = state.db!;

  // A goal for the run — proves the gate row inherits run.goal_id (the approvals rollup axis).
  // Goals live on the records plane (one workspace.record row, object_type='goal').
  const { insertGoalRecord } = await import('./helpers/goal-records');
  const goalId = await insertGoalRecord(db, { workspaceId: WS_A, title: 'gate goal', status: 'active' });

  const spec: WorkflowSpec = {
    id: uniqWfId('appr'),
    name: 'pg approval gate',
    durability: 'standard',
    visibility: 'private',
    trigger: { kind: 'manual' },
    steps: [
      { id: 'gate', kind: 'approval', action: 'ship the release', approver: { user_id: state.ownerId! } },
      { id: 'after', kind: 'transform', expression: '40 + 2' },
    ],
    outputs: { v: 'steps.after.output' },
  } as unknown as WorkflowSpec;
  const { workflow } = await repo.create({ workspaceId: WS_A, spec, authorKind: 'human', authorId: state.ownerId!, approved: true });
  const { runId } = await runner.createAndStartRun({
    workspaceId: WS_A, workflowId: workflow.id, triggerSource: 'manual:test', goalId,
  });

  // The PG row appears with the (run, step) idempotency key — poll until the runner created it.
  const idemKey = `wfstep-${runId}-gate`;
  let approvalRow: { id: string; status: string; goal_id: string | null; intended: string | null; evidence: { preview?: { runId?: string; stepId?: string } }; action: { kind?: string; summary?: string } } | null = null;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !approvalRow) {
    const r = await db.query(
      `SELECT id, status, goal_id, intended_approver_principal_id AS intended, evidence, action
         FROM workspace.action_approval WHERE workspace_id = $1 AND idempotency_key = $2`,
      [WS_A, idemKey],
    );
    approvalRow = r.rows[0] ?? null;
    if (!approvalRow) await new Promise((res) => setTimeout(res, 100));
  }
  assert.ok(approvalRow, 'the gate row must be born in PG (action_approval)');
  assert.equal(approvalRow!.status, 'pending', 'born pending');
  assert.equal(approvalRow!.goal_id, goalId, 'the gate inherits the run goal (approvals rollup axis)');
  assert.equal(approvalRow!.intended, state.ownerId, 'concrete approver routes via intendedApprover');
  assert.equal(approvalRow!.action.kind, 'adhoc');
  assert.equal(approvalRow!.evidence.preview?.runId, runId, 'evidence carries the run back-ref');
  assert.equal(approvalRow!.evidence.preview?.stepId, 'gate', 'evidence carries the step back-ref');

  // Resolve through the STANDARD surface — the same orchestrator the HTTP route uses.
  const { ActionApprovalService } = await import('../src/modules/approvals/ActionApprovalService');
  const service = new ActionApprovalService(db);
  const outcome = await db.runInWorkspace({ workspaceId: WS_A }, () =>
    service.resolveAndMaybeExecute(approvalRow!.id, 'approve', state.ownerId!),
  );
  assert.equal(outcome.changed, true, 'resolve flipped the decision');

  // The runner's PG poll leg (no transition event published here — the notifier lives at the
  // controller layer) unblocks the step; the run completes past the gate.
  const status = await waitForTerminal(repo, WS_A, runId, 20_000);
  assert.equal(status, 'success', `run must proceed past the approved gate, got ${status}`);
  const run = await repo.getRun(WS_A, runId);
  assert.equal(run?.outputs?.v, 42, `the post-gate step ran, got ${JSON.stringify(run?.outputs)}`);

  await db.query(`DELETE FROM workspace.action_approval WHERE id = $1`, [approvalRow!.id]);
  await db.query(`DELETE FROM workspace.record WHERE id = $1`, [goalId]);
});
