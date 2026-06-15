#!/usr/bin/env -S npx tsx --test
// agents-api Agent.updateSkills gate (next-UX P4 gap 3.5 — edit path). The generic UPDATE path now
// persists agents.skills TEXT[]; this locks the entity's validation/normalisation so a malformed
// edit can't reach the column: trims, drops empties, dedupes (case-insensitive), bounds each entry
// to 64 chars, caps the array at 64, and rejects non-array / non-string input (→ 422 at the
// controller via isDomainValidationError). No DB.
// Usage: pnpm --filter @agentworkspace/agents-api run test:agent-skills

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../src/domain/entities/Agent';

const make = () => new Agent({ name: 'Skills Test', ownerId: 'owner-1', workspaceId: '11111111-2222-3333-4444-555555555555', status: 'active' } as any);

test('trims, drops empties, and sets the array', () => {
  const a = make();
  a.updateSkills(['  sql ', '', '  ', 'code-review']);
  assert.deepEqual(a.skills, ['sql', 'code-review']);
});

test('dedupes case-insensitively, keeping first form', () => {
  const a = make();
  a.updateSkills(['SQL', 'sql', 'Sql', 'rls']);
  assert.deepEqual(a.skills, ['SQL', 'rls']);
});

test('rejects a non-array', () => {
  const a = make();
  assert.throws(() => a.updateSkills('sql' as any), /Invalid skills/);
});

test('rejects a non-string entry', () => {
  const a = make();
  assert.throws(() => a.updateSkills(['ok', 123 as any]), /Invalid skills/);
});

test('rejects an over-long entry (>64 chars)', () => {
  const a = make();
  assert.throws(() => a.updateSkills(['x'.repeat(65)]), /64 characters/);
});

test('rejects more than 64 skills (after dedupe)', () => {
  const a = make();
  const many = Array.from({ length: 65 }, (_, i) => `skill-${i}`);
  assert.throws(() => a.updateSkills(many), /at most 64/);
});

test('empty array clears skills', () => {
  const a = make();
  a.updateSkills(['sql']);
  a.updateSkills([]);
  assert.deepEqual(a.skills, []);
});
