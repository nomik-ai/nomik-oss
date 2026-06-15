#!/usr/bin/env tsx
// next-UX gaps/12 A0 — the member-arrival spine, on real PG with a captured bus.
//
// Proves the deterministic arrival event the build sheet specifies:
//   1. invite door  — ONE durable inbox publish to the workspace's ORACLE, wakeAuthorized,
//      typed member_arrived fields, the per-door directive prose (task-first deference,
//      one nudge), the msg-id dedup key, and the board nudge.
//   2. signup door  — the owner-orientation directive (the single intake question).
//   3. fail-soft    — no bus (dev without NATS_OPERATOR_SEED) → no throw, no publish:
//      a join/create NEVER fails on a greeting.
//   4. no Oracle    — a workspace without a seeded Oracle skips cleanly (warn, no throw).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:member-arrival

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { StringCodec } from 'nats';
import { Database } from '@nomik/platform';
import { MemberArrivalNotifier } from '../src/application/services/MemberArrivalNotifier';

const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';
const sc = StringCodec();
const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;

interface Captured { kind: 'js' | 'nc'; subject: string; payload: Record<string, unknown>; opts?: Record<string, unknown> }

function capturingBus(captured: Captured[]) {
  return {
    nc: {
      publish(subject: string, data: Uint8Array, opts?: { headers?: unknown }) {
        captured.push({ kind: 'nc', subject, payload: JSON.parse(sc.decode(data)), opts: opts as Record<string, unknown> });
      },
    },
    js: {
      async publish(subject: string, data: Uint8Array, opts?: { headers?: unknown }) {
        captured.push({ kind: 'js', subject, payload: JSON.parse(sc.decode(data)), opts: opts as Record<string, unknown> });
        return {};
      },
    },
  };
}

const state: { ready: boolean; reason?: string; su?: pg.Client; db?: Database; ws?: string; oracleId?: string; bareWs?: string } = { ready: false };

before(async () => {
  const su = new pg.Client({ connectionString: SUPER });
  try {
    await su.connect();
    // A workspace with a seeded Oracle (full-reset/seed-qa guarantees one).
    const r = await su.query(
      `SELECT a.workspace_id AS ws, a.id AS oracle
         FROM agent.agents a WHERE a.kind = 'oracle' ORDER BY a.created_at ASC LIMIT 1`,
    );
    if (!r.rows.length) { state.reason = 'no Oracle-seeded workspace (run full-reset/seed-qa)'; await su.end(); return; }
    // A bare workspace WITHOUT an Oracle for the skip case.
    const owner = (await su.query(`SELECT owner_id FROM workspace.workspaces WHERE id = $1`, [r.rows[0].ws])).rows[0].owner_id;
    const bareWs = crypto.randomUUID();
    await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`, [bareWs, `arrival-test-${bareWs.slice(0, 8)}`, owner]);
    state.su = su;
    state.db = new Database(undefined, logger);
    state.ws = r.rows[0].ws;
    state.oracleId = r.rows[0].oracle;
    state.bareWs = bareWs;
    state.ready = true;
  } catch (e: unknown) {
    state.reason = `setup failed: ${e instanceof Error ? e.message : String(e)}`;
    try { await su.end(); } catch { /* best-effort */ }
  }
});

after(async () => {
  if (state.bareWs) await state.su?.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [state.bareWs]).catch(() => undefined);
  await state.db?.close();
  await state.su?.end();
});

test('invite door: ONE wake-authorized inbox publish to the Oracle with typed fields + the directive + dedup key + board nudge', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const captured: Captured[] = [];
  const notifier = new MemberArrivalNotifier({ getBus: async () => capturingBus(captured) }, state.db!, logger);
  const memberId = crypto.randomUUID();
  await notifier.notifyArrived({ workspaceId: state.ws!, memberId, displayName: 'jordan', role: 'member', via: 'invite', invitedBy: 'alex' });

  const inbox = captured.filter((c) => c.kind === 'js');
  assert.equal(inbox.length, 1, 'exactly one durable inbox publish');
  assert.equal(inbox[0]!.subject, `t.${state.ws}.agents.inbox.${state.oracleId}`, 'addressed to the workspace ORACLE');
  const msg = inbox[0]!.payload;
  assert.equal(msg.wakeAuthorized, true, 'wakes a resting Oracle');
  assert.equal(msg.kind, 'member_arrived');
  assert.equal(msg.memberId, memberId);
  assert.equal(msg.via, 'invite');
  assert.equal(msg.invitedBy, 'alex');
  assert.match(String(msg.content), /jordan/, 'directive names the joiner');
  assert.match(String(msg.content), /role: member/, 'directive carries the role');
  assert.match(String(msg.content), /task wins/i, 'task-first deference travels inline (anti-hijack)');
  assert.match(String(msg.content), /One nudge only/i, 'D32: one nudge');
  assert.equal(inbox[0]!.opts?.msgID, `arrival-${state.ws}-${memberId}`, 'msg-id dedup rides the duplicate window');

  const nudge = captured.filter((c) => c.kind === 'nc');
  assert.equal(nudge.length, 1, 'one board nudge');
  assert.equal(nudge[0]!.subject, `t.${state.ws}.agents.board.task.updated`);
});

test('signup door: the owner-orientation directive opens with the single intake question', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const captured: Captured[] = [];
  const notifier = new MemberArrivalNotifier({ getBus: async () => capturingBus(captured) }, state.db!, logger);
  await notifier.notifyArrived({ workspaceId: state.ws!, memberId: crypto.randomUUID(), displayName: 'the owner', role: 'owner', via: 'signup' });
  const msg = captured.find((c) => c.kind === 'js')!.payload;
  assert.equal(msg.via, 'signup');
  assert.match(String(msg.content), /what does your business do/i, 'D26 intake opener travels inline');
  assert.match(String(msg.content), /exactly ONE question/i, 'never a wall of questions');
});

test('fail-soft: no bus (dev without NATS) → no throw, no publish — the join/create proceeds', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const notifier = new MemberArrivalNotifier({ getBus: async () => null }, state.db!, logger);
  await assert.doesNotReject(
    notifier.notifyArrived({ workspaceId: state.ws!, memberId: crypto.randomUUID(), displayName: 'x', role: 'member', via: 'invite' }),
  );
});

test('no Oracle in the workspace → skip cleanly (no throw, no publish)', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const captured: Captured[] = [];
  const notifier = new MemberArrivalNotifier({ getBus: async () => capturingBus(captured) }, state.db!, logger);
  await assert.doesNotReject(
    notifier.notifyArrived({ workspaceId: state.bareWs!, memberId: crypto.randomUUID(), displayName: 'x', role: 'member', via: 'invite' }),
  );
  assert.equal(captured.length, 0, 'nothing published without an Oracle to address');
});

// ── gaps/12 A1 — the once-only guard (mig 216 + the idempotent stamp) ────────────────────────────
test('A1: markOnboarded stamps once and FOREVER returns the first moment (idempotent COALESCE)', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const { PostgresMembershipRepository } = await import('../src/infrastructure/repositories/PostgresMembershipRepository');
  const repo = new PostgresMembershipRepository(state.db!, logger);
  // A member of the Oracle workspace — any existing membership row works; reset its stamp first.
  const member = (await state.su!.query(
    `SELECT principal_id FROM workspace.workspace_members WHERE workspace_id = $1 LIMIT 1`,
    [state.ws],
  )).rows[0];
  assert.ok(member, 'needs a seeded membership row');
  await state.su!.query(
    `UPDATE workspace.workspace_members SET onboarded_at = NULL WHERE workspace_id = $1 AND principal_id = $2`,
    [state.ws, member.principal_id],
  );
  await state.db!.runInWorkspace({ workspaceId: state.ws! }, async () => {
    assert.equal(await repo.getOnboardedAt(state.ws!, member.principal_id), null, 'fresh member reads null (card shows)');
    const first = await repo.markOnboarded(state.ws!, member.principal_id);
    assert.ok(first, 'stamp landed');
    const replay = await repo.markOnboarded(state.ws!, member.principal_id);
    assert.equal(replay!.getTime(), first!.getTime(), 'a replay returns the FIRST moment — never moves the clock');
    assert.equal((await repo.getOnboardedAt(state.ws!, member.principal_id))!.getTime(), first!.getTime(), 'the read agrees');
    assert.equal(await repo.getOnboardedAt(state.ws!, crypto.randomUUID()), undefined, 'no membership row = undefined (404 signal)');
  });
  // Restore: the live QA member keeps whatever stamp they had before this test reset it —
  // re-stamping here would be wrong only for a card-demo workspace; leave the fresh stamp.
});

// ── gaps/12 A2 — the owner-handoff context update ────────────────────────────────────────────────
test('A2: handoff publishes a member_arrival_context UPDATE — typed template/goal fields, its own dedup namespace, never a re-greeting', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const captured: Captured[] = [];
  const notifier = new MemberArrivalNotifier({ getBus: async () => capturingBus(captured) }, state.db!, logger);
  const memberId = crypto.randomUUID();
  await notifier.notifyHandoffContext({ workspaceId: state.ws!, memberId, template: 'Engineering', description: 'a SaaS app for dentists', goalSeeded: true });

  const inbox = captured.filter((c) => c.kind === 'js');
  assert.equal(inbox.length, 1, 'exactly one durable inbox publish');
  assert.equal(inbox[0]!.subject, `t.${state.ws}.agents.inbox.${state.oracleId}`, 'addressed to the workspace ORACLE');
  const msg = inbox[0]!.payload;
  assert.equal(msg.kind, 'member_arrival_context', 'a CONTEXT UPDATE, not a second arrival');
  assert.equal(msg.template, 'Engineering');
  assert.equal(msg.description, 'a SaaS app for dentists', 'D26 — the founder description rides the envelope');
  assert.equal(msg.firstGoalSeeded, true);
  assert.equal(msg.wakeAuthorized, true, 'context still wakes — Nomik folds it into the opening');
  assert.match(String(msg.content), /do NOT greet again/i, 'anti-double-greeting travels inline');
  assert.match(String(msg.content), /"Engineering"/, 'directive names the chosen template');
  assert.match(String(msg.content), /SaaS app for dentists/, 'D26 — the directive leads with the founder’s own words');
  assert.match(String(msg.content), /do NOT ask/i, 'D26 — tells the Oracle not to re-ask what the business does');
  assert.match(String(msg.content), /task wins/i, 'a seeded goal IS the concrete task');
  assert.equal(inbox[0]!.opts?.msgID, `arrival-ctx-${state.ws}-${memberId}`, 'own dedup namespace — never collides with the arrival msg-id');
  assert.equal(captured.filter((c) => c.kind === 'nc').length, 1, 'board nudge rides along (same wake belt-and-braces as A0)');

  // The not-seeded variant flips the directive to the intake opener.
  captured.length = 0;
  await notifier.notifyHandoffContext({ workspaceId: state.ws!, memberId: crypto.randomUUID(), goalSeeded: false });
  const second = captured.find((c) => c.kind === 'js')!.payload;
  assert.equal(second.firstGoalSeeded, false);
  assert.equal('template' in second, false, 'no template field when none was picked');
  assert.match(String(second.content), /did not seed a first goal/i, 'falls back to opening the intake');
});
