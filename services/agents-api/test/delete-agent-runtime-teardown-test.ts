#!/usr/bin/env -S npx tsx --test
// agents-api delete-agent runtime teardown (DEEP-AUDIT-2026-06-15 §re-verify P1-15). Deleting an agent
// used to drop the durable row WITHOUT tearing down its runtime → the Docker container + sessions were
// orphaned forever (nothing reaps them once the row is gone). This locks the SOTA order:
//   authorize (RLS-scoped findById) → tear down the runtime → delete the row.
// Plus the two failure invariants: a teardown failure ABORTS (502, the row stays) so we never orphan;
// and a cross-tenant / missing agent (findById → null) is 404 BEFORE any teardown (the s2s teardown is
// by agentId only, so it must not run for an agent that isn't the caller's). Pure — stubbed repo +
// runtime client, no infra.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentController } from '../src/presentation/controllers/AgentController';

const UUID = '402635a0-1111-4111-8111-000000000001'; // valid v4

function build(opts: { agent: unknown; teardownThrows?: boolean; deleteResult?: boolean }) {
  const calls: string[] = [];
  const repo = {
    findById: async () => { calls.push('findById'); return opts.agent; },
    delete: async () => { calls.push('delete'); return opts.deleteResult ?? true; },
  };
  const runtime = {
    terminateAllSessionsForAgent: async () => {
      calls.push('terminate');
      if (opts.teardownThrows) throw new Error('runtime-api unreachable');
      return { terminated: [], count: 0 };
    },
  };
  const logger = { info: () => {}, error: () => {}, warn: () => {} };
  // 6 unused use-cases, then repo, logger, runtimeApiClient.
  const ctl = new AgentController(
    {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    repo as never, logger as never, runtime as never,
  );
  return { ctl, calls };
}

function fakeRes() {
  const out: { statusCode: number; body: unknown } = { statusCode: 200, body: undefined };
  const res = { status(c: number) { out.statusCode = c; return this; }, json(b: unknown) { out.body = b; return this; } };
  return { res, out };
}

const req = { principal: { id: 'p1' }, params: { id: UUID }, path: `/v1/agents/${UUID}`, headers: {} };

test('happy path: authorize → TEAR DOWN runtime → delete the row, in that order, 200', async () => {
  const { ctl, calls } = build({ agent: { id: UUID } });
  const { res, out } = fakeRes();
  await ctl.deleteAgent(req as never, res as never);
  assert.equal(out.statusCode, 200);
  assert.deepEqual(calls, ['findById', 'terminate', 'delete']); // teardown strictly BEFORE delete
});

test('teardown failure ABORTS (502) and does NOT delete the row — never orphan the container', async () => {
  const { ctl, calls } = build({ agent: { id: UUID }, teardownThrows: true });
  const { res, out } = fakeRes();
  await ctl.deleteAgent(req as never, res as never);
  assert.equal(out.statusCode, 502);
  assert.ok(!calls.includes('delete'), 'delete must NOT run when teardown failed');
});

test('cross-tenant / missing agent (findById null) → 404, NO teardown, NO delete', async () => {
  const { ctl, calls } = build({ agent: null });
  const { res, out } = fakeRes();
  await ctl.deleteAgent(req as never, res as never);
  assert.equal(out.statusCode, 404);
  assert.deepEqual(calls, ['findById']);
});
