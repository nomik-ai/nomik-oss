#!/usr/bin/env tsx
// The ACHIEVEMENT axis on real PG, under the app role (FORCE RLS). Locks that the metric value is
// PLATFORM-READ — internal sources read LIVE off the goal rollup, 'manual' reads the latest recorded
// reading — and that the close path grades hit/miss server-side, NEVER from the request body. This is
// the seam that turns every verdict's `× unmeasured` into a real outcome judgement (D-GOAL-3/4).
//
// Env: DATABASE_URL / GOAL_TEST_APP_URL (app role, RLS-subject) + SUPERUSER_DATABASE_URL (cost_event
// seed + teardown). Run: pnpm --filter @agentworkspace/workspaces-api run test:goal-metric-reader

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';
import type { GoalMetric } from '../src/modules/goals/domain/types';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const su = new pg.Client({ connectionString: SUPER });
const createdGoals: string[] = [];
const ceIds: string[] = [];
const P1 = crypto.randomUUID();
let wsA = '', wsB = '';
let db: any, repo: any, controller: any;

const metric = (over: Partial<GoalMetric>): GoalMetric => ({
  key: 'k', label: 'l', target: 0, comparator: '<=', source: 'manual', unit: null, baseline: null, ...over,
});

async function makeGoal(ws: string, title: string, m: GoalMetric | undefined): Promise<string> {
  let id = '';
  await db.runInWorkspace({ workspaceId: ws }, async () => {
    const g = await repo.create({ title, detail: null, parentGoalId: null, charter: {}, metric: m, createdByPrincipalId: null });
    id = g.id;
  });
  createdGoals.push(id);
  return id;
}

async function seedCost(ws: string, goalId: string, usd: number): Promise<void> {
  const ev = crypto.randomUUID();
  ceIds.push(ev);
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [ws]);
  await su.query(
    `INSERT INTO workspace.cost_event (event_id, workspace_id, agent_id, engine, model, mode, cost_usd, goal_id)
     VALUES ($1, $2, $3, 'claude', 'x', 'local', $4, $5)`,
    [ev, ws, crypto.randomUUID(), usd, goalId],
  );
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
}

function fakeRes(): any {
  const r: any = { code: 0, body: null };
  r.status = (c: number) => { r.code = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}

before(async () => {
  await su.connect();
  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (ws.length < 2) throw new Error('goal-metric-reader test needs >= 2 seeded workspaces');
  wsA = ws[0].id; wsB = ws[1].id;
  const { Database } = await import('@nomik/platform');
  const { PostgresGoalRepository } = await import('../src/modules/goals/infrastructure/PostgresGoalRepository');
  const { GoalController } = await import('../src/modules/goals/presentation/GoalController');
  db = new Database(undefined, logger);
  repo = new PostgresGoalRepository(db, logger);
  controller = new GoalController(repo, logger);
});

after(async () => {
  if (ceIds.length) await su.query(`DELETE FROM workspace.cost_event WHERE event_id = ANY($1)`, [ceIds]);
  // goal_metric_reading cascades on the goal-record delete; goals last.
  if (createdGoals.length) await su.query(`DELETE FROM workspace.record WHERE id = ANY($1)`, [createdGoals]);
  await db.close();
  await su.end();
});

test('internal source (cost): readMetricValue reads LIVE cents off the rollup', async () => {
  const id = await makeGoal(wsA, 'Stay under budget', metric({ source: 'cost_usd_cents', target: 500, comparator: '<=' }));
  await seedCost(wsA, id, 1.5);
  await seedCost(wsA, id, 0.75); // $2.25 → 225¢
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const g = await repo.findById(id);
    assert.equal(await repo.readMetricValue(id, g.metric), 225, 'live cost reading in cents');
  });
});

test('close grades a HIT server-side: cost 225¢ <= 500 target → achievement hit, value carried', async () => {
  const id = await makeGoal(wsA, 'Budget hit', metric({ key: 'spend', label: 'Spend', source: 'cost_usd_cents', target: 500, comparator: '<=', unit: '¢' }));
  await seedCost(wsA, id, 2.25);
  const res = fakeRes();
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    // A malicious body cannot assert the outcome — `achievement` is server-computed, the body is ignored.
    await controller.closeGoal({ params: { goalId: id }, body: { outcome: 'done', achievement: 'miss' }, path: '/x', query: {}, principal: { id: P1 } }, res);
  });
  assert.equal(res.code, 200);
  const v = res.body.data.goal.verdict;
  assert.equal(v.completion, 'success');     // no tasks → trust the close
  assert.equal(v.achievement, 'hit');        // 225 <= 500, platform-read (NOT the body's 'miss')
  assert.deepEqual(v.metric, { key: 'spend', label: 'Spend', value: 225 });
});

test('the blameless quadrant is reachable: success completion × miss achievement', async () => {
  const id = await makeGoal(wsA, 'Shipped but over budget', metric({ key: 'spend', label: 'Spend', source: 'cost_usd_cents', target: 100, comparator: '<=' }));
  await seedCost(wsA, id, 2.25); // 225¢ > 100 → miss
  const res = fakeRes();
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    await controller.closeGoal({ params: { goalId: id }, body: { outcome: 'done' }, path: '/x', query: {}, principal: { id: P1 } }, res);
  });
  const v = res.body.data.goal.verdict;
  assert.equal(v.completion, 'success');
  assert.equal(v.achievement, 'miss', 'shipped the work, did NOT move the metric — the orthogonal quadrant');
});

test('manual source: unmeasured until a reading is recorded, then hit off the latest reading', async () => {
  const id = await makeGoal(wsA, 'Reach 1000 signups', metric({ key: 'signups', label: 'Signups', source: 'manual', target: 1000, comparator: '>=' }));
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const g = await repo.findById(id);
    assert.equal(await repo.readMetricValue(id, g.metric), null, 'no reading yet → null → unmeasured');
    const reading = await repo.recordReading(id, 1200, 'manual', P1);
    assert.equal(reading.value, 1200);
    assert.equal(reading.goalId, id);
    assert.equal(await repo.readMetricValue(id, g.metric), 1200, 'latest recorded reading');
  });
});

test('latest reading wins (append-only history): record 800 then 1100', async () => {
  const id = await makeGoal(wsA, 'Latest wins', metric({ source: 'manual', target: 1000, comparator: '>=' }));
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    await repo.recordReading(id, 800, 'manual', P1);
    await repo.recordReading(id, 1100, 'manual', P1);
    const g = await repo.findById(id);
    assert.equal(await repo.readMetricValue(id, g.metric), 1100, 'most recent reading is the one read');
    const res = fakeRes();
    await controller.closeGoal({ params: { goalId: id }, body: { outcome: 'done' }, path: '/x', query: {}, principal: { id: P1 } }, res);
    assert.equal(res.body.data.goal.verdict.achievement, 'hit'); // 1100 >= 1000
  });
});

test('a goal with NO metric stays unmeasured (D-GOAL-3: nudged, not blocked)', async () => {
  const id = await makeGoal(wsA, 'Unmeasured goal', undefined);
  const res = fakeRes();
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    await controller.closeGoal({ params: { goalId: id }, body: { outcome: 'done' }, path: '/x', query: {}, principal: { id: P1 } }, res);
  });
  const v = res.body.data.goal.verdict;
  assert.equal(v.achievement, 'unmeasured');
  assert.equal(v.metric, null);
});

test('RLS: recordReading on a wsB goal under wsA scope returns null (no cross-tenant write)', async () => {
  const idB = await makeGoal(wsB, 'B goal', metric({ source: 'manual', target: 1, comparator: '>=' }));
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    assert.equal(await repo.recordReading(idB, 5, 'manual', P1), null, 'wsA cannot record a reading on wsB’s goal');
  });
});
