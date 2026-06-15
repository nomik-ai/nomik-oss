#!/usr/bin/env tsx
// SECURITY-FIXES.md Ticket 1 — accounts-api GDPR-erase ORCHESTRATION invariants (the one piece of new
// logic the on-Postgres workspaces-api test can't reach). No DB, no HTTP — stubbed deps:
//   1. The high-value erase (workspaces-api s2s) runs BEFORE context_default is cleared; on failure
//      it THROWS and the pref is NOT cleared (so a failed erase never reports a false "erased").
//   2. On success the order is ensurePrincipalId → s2s erase → erasePersonal (pref cleared LAST),
//      and the remote counts are surfaced.
//
// Run: pnpm --filter @agentworkspace/accounts-api run test:erase-personal-data

import { test } from 'node:test';
import assert from 'node:assert';
import { ErasePersonalDataUseCase } from '../src/application/usecases/ErasePersonalDataUseCase';

const silentLogger = { warn() {}, info() {}, error() {} } as any;

function fakeRepo(calls: string[]) {
  return {
    async ensurePrincipalId(userId: string) { calls.push('ensurePrincipalId'); return `P-${userId}`; },
    async erasePersonal(_userId: string) { calls.push('erasePersonal'); return { cleared: true }; },
  } as any;
}

test('erase: high-value s2s erase FAILS → throws and context_default is NOT cleared', async () => {
  const calls: string[] = [];
  const s2sFetch = (async () => { calls.push('s2sFetch'); return { ok: false, status: 502, text: async () => 'down' }; }) as any;
  const uc = new ErasePersonalDataUseCase(fakeRepo(calls), s2sFetch, 'http://localhost:3103', silentLogger);
  await assert.rejects(() => uc.execute('U1'), /personal-data erase failed: 502/);
  assert.deepEqual(calls, ['ensurePrincipalId', 's2sFetch'], 'erasePersonal must NOT run after a failed high-value erase');
});

test('erase: success → order is principal → s2s erase → context_default LAST; counts surfaced', async () => {
  const calls: string[] = [];
  const s2sFetch = (async () => {
    calls.push('s2sFetch');
    return { ok: true, json: async () => ({ data: { bindingsDeleted: 2, vaultRowsDeleted: 2, notificationsDeleted: 3 } }) };
  }) as any;
  const uc = new ErasePersonalDataUseCase(fakeRepo(calls), s2sFetch, 'http://localhost:3103', silentLogger);
  const result = await uc.execute('U1');
  assert.deepEqual(calls, ['ensurePrincipalId', 's2sFetch', 'erasePersonal'], 'pref cleared LAST, after the remote erase');
  assert.equal(result.cleared, true);
  assert.equal(result.bindingsDeleted, 2);
  assert.equal(result.vaultRowsDeleted, 2);
  assert.equal(result.notificationsDeleted, 3);
});
