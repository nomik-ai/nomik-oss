#!/usr/bin/env tsx
// WS-CONNECTORS Phase E (C5) — workspace-create hot-add wire.
//
// Locks the post-pushOne `eventsBusPool.attachWorkspaceById(wsId)` call so
// new workspaces start receiving inbound-webhook events without waiting
// for a workspaces-api restart. Stubs every other use-case dep (repo,
// seeder, channel, autostart) — this is purely a wire-contract test.
//
// Cases (5):
//   ✓ pool.attachWorkspaceById called once with the new workspace id
//   ✓ called AFTER natsAccountPusher.pushOne (not before)
//   ✓ pool failure logged + workspace creation still returns success
//   ✓ no pool wired (undefined) → no call, no throw
//   ✓ pushOne failure does NOT skip the pool hot-add (best-effort, independent)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Logger, createLogger, transports } from 'winston';
import { CreateWorkspaceUseCase } from '../../src/application/usecases/CreateWorkspaceUseCase';

function silentLogger(): Logger {
  return createLogger({ transports: [new transports.Console({ silent: true })] });
}

const WS_ID = 'fedcba98-7654-4321-8000-000000000001';
const OWNER_ID = '11111111-2222-4333-8444-555555555555';
const PRINCIPAL_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORACLE_ID = '00000000-1111-4222-8333-444444444444';

function makeDeps(opts: {
  pushOneThrows?: boolean;
  poolThrows?: boolean;
  pool?: { attachWorkspaceById: (wsId: string) => Promise<unknown> } | undefined;
} = {}) {
  const calls: string[] = [];
  const stubRepo = {
    create: async () => ({
      workspace: { id: WS_ID, ownerId: OWNER_ID } as never,
      accountJwt: 'ey.test.jwt',
    }),
    findById: async () => ({ id: WS_ID, ownerId: OWNER_ID }) as never,
  };
  const stubSeeder = {
    seed: async () => {
      calls.push('seed');
      return { agentId: ORACLE_ID };
    },
  };
  const stubDb = {
    transaction: async <T>(fn: (c: unknown) => Promise<T>) => fn(null),
    query: async () => ({ rows: [{ id: PRINCIPAL_ID }] }),
  };
  const stubGeneralChannel = {
    createGeneral: async () => {
      calls.push('createGeneral');
    },
  };
  const stubOracleAutoStart = {
    start: async () => {
      calls.push('oracleAutoStart');
    },
    // Use case checks isEnabled / etc — keep stub permissive.
  };
  const stubNatsPusher = {
    pushOne: async (_jwt: string, _wsId: string) => {
      calls.push(`pushOne:${_wsId}`);
      if (opts.pushOneThrows) throw new Error('pushOne failed');
    },
  };
  const pool = opts.pool ?? {
    attachWorkspaceById: async (wsId: string) => {
      calls.push(`attachWorkspaceById:${wsId}`);
      if (opts.poolThrows) throw new Error('attachWorkspaceById failed');
      return null;
    },
  };
  return { calls, stubRepo, stubSeeder, stubDb, stubGeneralChannel, stubOracleAutoStart, stubNatsPusher, pool };
}

function makeUseCase(deps: ReturnType<typeof makeDeps>, withPool: boolean): CreateWorkspaceUseCase {
  return new CreateWorkspaceUseCase(
    deps.stubRepo as never,
    silentLogger(),
    deps.stubSeeder as never,
    deps.stubDb as never,
    deps.stubGeneralChannel as never,
    deps.stubOracleAutoStart as never,
    deps.stubNatsPusher as never,
    undefined, // workflowInstaller
    withPool ? deps.pool : undefined,
  );
}

test('pool.attachWorkspaceById is called once with the new workspace id', async () => {
  const deps = makeDeps();
  const useCase = makeUseCase(deps, true);
  await useCase.execute({ name: 'Test WS' }, OWNER_ID, undefined);
  const attachCalls = deps.calls.filter((c) => c.startsWith('attachWorkspaceById'));
  assert.equal(attachCalls.length, 1);
  assert.equal(attachCalls[0], `attachWorkspaceById:${WS_ID}`);
});

test('pool.attachWorkspaceById is called AFTER natsAccountPusher.pushOne', async () => {
  const deps = makeDeps();
  const useCase = makeUseCase(deps, true);
  await useCase.execute({ name: 'Test WS' }, OWNER_ID, undefined);
  const pushIdx = deps.calls.findIndex((c) => c.startsWith('pushOne'));
  const attachIdx = deps.calls.findIndex((c) => c.startsWith('attachWorkspaceById'));
  assert.ok(pushIdx >= 0, 'pushOne was called');
  assert.ok(attachIdx >= 0, 'attachWorkspaceById was called');
  assert.ok(attachIdx > pushIdx, `attach (${attachIdx}) should come after push (${pushIdx})`);
});

test('pool failure logged + workspace creation still returns success', async () => {
  const deps = makeDeps({ poolThrows: true });
  const useCase = makeUseCase(deps, true);
  // Should NOT throw — pool failure is best-effort per the use case contract.
  const result = await useCase.execute({ name: 'Test WS' }, OWNER_ID, undefined);
  assert.equal(result.workspace.id, WS_ID, 'workspace creation completed despite pool throw');
  const attachCalls = deps.calls.filter((c) => c.startsWith('attachWorkspaceById'));
  assert.equal(attachCalls.length, 1, 'attach was attempted (even though it threw)');
});

test('no pool wired (undefined) → no attach call, no throw', async () => {
  const deps = makeDeps();
  const useCase = makeUseCase(deps, false);
  await useCase.execute({ name: 'Test WS' }, OWNER_ID, undefined);
  const attachCalls = deps.calls.filter((c) => c.startsWith('attachWorkspaceById'));
  assert.equal(attachCalls.length, 0);
});

test('pushOne failure does NOT skip the pool hot-add (best-effort + independent)', async () => {
  const deps = makeDeps({ pushOneThrows: true });
  const useCase = makeUseCase(deps, true);
  const result = await useCase.execute({ name: 'Test WS' }, OWNER_ID, undefined);
  assert.equal(result.workspace.id, WS_ID);
  const attachCalls = deps.calls.filter((c) => c.startsWith('attachWorkspaceById'));
  assert.equal(attachCalls.length, 1, 'attach still ran despite pushOne throw');
});
