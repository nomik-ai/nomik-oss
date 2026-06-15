#!/usr/bin/env tsx
// next-UX P1 (spaces) — the personal-ensure idempotency contract.
//
// EnsurePersonalWorkspaceUseCase is find-or-create-or-find: it must return the
// SAME personal space whether it already existed, was created now, or was created
// by a racing concurrent ensure (the migration-200 partial-unique index rejects the
// loser's INSERT → WORKSPACE_NAME_EXISTS → re-fetch the winner). This locks all
// three paths + the pass-through of unrelated errors, with fakes so it runs in CI
// without a database.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:ensure-personal

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EnsurePersonalWorkspaceUseCase } from '../src/application/usecases/EnsurePersonalWorkspaceUseCase';
import type { WorkspaceRow } from '../src/domain/repositories/WorkspaceRepository';

const row = (id: string, name = 'Private'): WorkspaceRow => ({
  id, name, description: null, type: 'standard', kind: 'personal', status: 'active',
  owner_id: 'u-alice', settings: {}, visibility: 'private',
  created_at: 't', updated_at: 't', last_accessed_at: 't', is_archived: false,
});

const logger = { info() {}, warn() {}, error() {} } as never;

// Minimal fakes — only the two methods the use case touches.
function makeRepo(findResults: Array<WorkspaceRow | null>) {
  let i = 0;
  const calls: string[] = [];
  return {
    findCalls: () => calls.length,
    repo: {
      async findPersonalByOwner(ownerId: string) {
        calls.push(ownerId);
        return findResults[Math.min(i++, findResults.length - 1)] ?? null;
      },
    } as never,
  };
}
function makeCreate(impl: () => Promise<{ workspace: WorkspaceRow }>) {
  let created = 0;
  return {
    createdCount: () => created,
    create: { async execute() { created++; return impl(); } } as never,
  };
}

test('returns the existing personal space without creating (created=false)', async () => {
  const { repo } = makeRepo([row('ws-1')]);
  const { create, createdCount } = makeCreate(async () => { throw new Error('must not create'); });
  const uc = new EnsurePersonalWorkspaceUseCase(repo, create, logger);

  const out = await uc.execute('u-alice');
  assert.equal(out.created, false);
  assert.equal(out.workspace.id, 'ws-1');
  assert.equal(createdCount(), 0, 'must not call create when one exists');
});

test('creates the personal space when none exists (created=true)', async () => {
  const { repo } = makeRepo([null]);
  const { create, createdCount } = makeCreate(async () => ({ workspace: row('ws-new') }));
  const uc = new EnsurePersonalWorkspaceUseCase(repo, create, logger);

  const out = await uc.execute('u-alice');
  assert.equal(out.created, true);
  assert.equal(out.workspace.id, 'ws-new');
  assert.equal(createdCount(), 1);
});

test('lost create race (WORKSPACE_NAME_EXISTS) re-fetches the winner (created=false)', async () => {
  // First find: null (no space yet) → attempt create → the index rejects our INSERT
  // → WORKSPACE_NAME_EXISTS → second find: the winner the racing ensure committed.
  const { repo, findCalls } = makeRepo([null, row('ws-winner')]);
  const { create } = makeCreate(async () => {
    const e: any = new Error('Workspace with this name already exists for this user');
    e.code = 'WORKSPACE_NAME_EXISTS';
    throw e;
  });
  const uc = new EnsurePersonalWorkspaceUseCase(repo, create, logger);

  const out = await uc.execute('u-alice');
  assert.equal(out.created, false, 'a lost race is not a create');
  assert.equal(out.workspace.id, 'ws-winner');
  assert.equal(findCalls(), 2, 'must re-fetch after the conflict');
});

test('an unrelated create error propagates (not swallowed as idempotent)', async () => {
  const { repo } = makeRepo([null]);
  const { create } = makeCreate(async () => { throw new Error('NATS_OPERATOR_SEED is required'); });
  const uc = new EnsurePersonalWorkspaceUseCase(repo, create, logger);

  await assert.rejects(() => uc.execute('u-alice'), /NATS_OPERATOR_SEED is required/);
});

test('a WORKSPACE_NAME_EXISTS with no winner on re-fetch still throws (no phantom success)', async () => {
  // Defensive: if the conflict fires but the re-fetch finds nothing (should never
  // happen — the index that rejected us implies a row exists), we must NOT fabricate
  // a result; the original error propagates.
  const { repo } = makeRepo([null, null]);
  const { create } = makeCreate(async () => {
    const e: any = new Error('dup'); e.code = 'WORKSPACE_NAME_EXISTS'; throw e;
  });
  const uc = new EnsurePersonalWorkspaceUseCase(repo, create, logger);

  await assert.rejects(() => uc.execute('u-alice'), /dup/);
});

test('an empty ownerId is rejected before any repo call', async () => {
  const { repo, findCalls } = makeRepo([null]);
  const { create } = makeCreate(async () => ({ workspace: row('x') }));
  const uc = new EnsurePersonalWorkspaceUseCase(repo, create, logger);

  await assert.rejects(() => uc.execute(''), /User ID is required/);
  assert.equal(findCalls(), 0);
});
