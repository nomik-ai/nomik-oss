#!/usr/bin/env tsx
// next-UX P1 (spaces) — the personal-space membership-immutability guard.
//
// rejectPersonalMemberWrite is the ONE seam that keeps a 🔒 personal space single-
// member forever: it 409s a member-add when the target workspace is kind='personal',
// and otherwise calls next(). This locks the reject (with the machine code the FE
// switches on), the pass-through for team/org spaces, and the fail-CLOSED posture on
// a probe error — a membership write must never slip past an unconfirmed kind.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:reject-personal-member

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rejectPersonalMemberWrite } from '../src/presentation/middleware/rejectPersonalMemberWrite';

function makeRes() {
  const captured: { status?: number; body?: any; headers: Record<string, string> } = { headers: {} };
  const res: any = {
    setHeader(k: string, v: string) { captured.headers[k] = v; },
    status(code: number) { captured.status = code; return res; },
    json(body: any) { captured.body = body; return res; },
  };
  return { res, captured };
}

const fakeDb = (impl: () => Promise<{ rows: Array<{ kind: string }> }>) =>
  ({ async query() { return impl(); } } as never);

test('a personal space 409s with WORKSPACE_PERSONAL_IMMUTABLE and does NOT call next', async () => {
  const mw = rejectPersonalMemberWrite(fakeDb(async () => ({ rows: [{ kind: 'personal' }] })));
  const { res, captured } = makeRes();
  let nexted = false;
  await mw({ params: { id: 'ws-1' }, path: '/v1/workspaces/ws-1/members' } as any, res, () => { nexted = true; });

  assert.equal(nexted, false, 'a personal space must block the write');
  assert.equal(captured.status, 409);
  assert.equal(captured.body?.code, 'workspace_personal_immutable');
  assert.equal(captured.headers['Content-Type'], 'application/problem+json');
});

test('a team space passes through to next()', async () => {
  const mw = rejectPersonalMemberWrite(fakeDb(async () => ({ rows: [{ kind: 'team' }] })));
  const { res, captured } = makeRes();
  let nexted = false;
  await mw({ params: { id: 'ws-2' }, path: '/p' } as any, res, () => { nexted = true; });

  assert.equal(nexted, true);
  assert.equal(captured.status, undefined, 'no response written — the route handler runs');
});

test('an org space passes through to next() (only personal is immutable)', async () => {
  const mw = rejectPersonalMemberWrite(fakeDb(async () => ({ rows: [{ kind: 'org' }] })));
  let nexted = false;
  await mw({ params: { id: 'ws-3' }, path: '/p' } as any, makeRes().res, () => { nexted = true; });
  assert.equal(nexted, true);
});

test('a missing workspace row passes through (RLS/404 handled downstream, not here)', async () => {
  const mw = rejectPersonalMemberWrite(fakeDb(async () => ({ rows: [] })));
  let nexted = false;
  await mw({ params: { id: 'ws-x' }, path: '/p' } as any, makeRes().res, () => { nexted = true; });
  assert.equal(nexted, true, 'absent kind ≠ personal → let the gated controller decide');
});

test('a probe error FAILS CLOSED — 500, no next()', async () => {
  const mw = rejectPersonalMemberWrite(fakeDb(async () => { throw new Error('pg down'); }));
  const { res, captured } = makeRes();
  let nexted = false;
  await mw({ params: { id: 'ws-1' }, path: '/p' } as any, res, () => { nexted = true; });

  assert.equal(nexted, false, 'must not let a write through when kind is unknown');
  assert.equal(captured.status, 500);
});
