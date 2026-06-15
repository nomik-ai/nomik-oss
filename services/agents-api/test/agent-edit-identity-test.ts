#!/usr/bin/env tsx
// Pure unit test for the Oracle fleet-management rename/retitle domain logic
// (Agent.editIdentity / Agent.toRoleLabel). No DB / no HTTP — just the entity:
// the column↔persona-JSONB sync invariant + the ≤32-char role-label truncation.
//
// Usage: pnpm --filter @agentworkspace/agents-api run test:agent-edit-identity

import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../src/domain/entities/Agent';

const make = (over: Record<string, unknown> = {}): Agent =>
  new Agent({
    name: 'Nomik',
    ownerId: 'u-1' as never,
    workspaceId: 'ws-1' as never,
    role: 'member',
    persona: { name: 'Nomik', role: 'member', expertise: ['ops'] },
    ...over,
  } as never);

const persona = (a: Agent) => a.persona as Record<string, unknown>;

test('editIdentity: rename updates name column + persona.name, leaves role + other persona keys', () => {
  const a = make();
  a.editIdentity({ name: 'Max' });
  assert.equal(a.name, 'Max');
  assert.equal(persona(a).name, 'Max');
  assert.equal(a.role, 'member');
  assert.equal(persona(a).role, 'member');
  assert.deepEqual(persona(a).expertise, ['ops']); // untouched keys preserved
});

test('editIdentity: retitle updates role column + persona.role, leaves name', () => {
  const a = make();
  a.editIdentity({ role: 'Fullstack Dev' });
  assert.equal(a.role, 'Fullstack Dev');
  assert.equal(persona(a).role, 'Fullstack Dev');
  assert.equal(a.name, 'Nomik');
});

test('editIdentity: both name + role at once', () => {
  const a = make();
  a.editIdentity({ name: 'Kit', role: 'Designer' });
  assert.equal(a.name, 'Kit');
  assert.equal(a.role, 'Designer');
  assert.equal(persona(a).name, 'Kit');
  assert.equal(persona(a).role, 'Designer');
});

test('editIdentity: invalid name throws (entity regex), persona untouched', () => {
  const a = make();
  assert.throws(() => a.editIdentity({ name: 'a' }), /Invalid agent name/); // < 2 chars
  assert.throws(() => a.editIdentity({ name: 'no@symbols!' }), /Invalid agent name/);
  assert.equal(a.name, 'Nomik');
  assert.equal(persona(a).name, 'Nomik');
});

test('editIdentity: role that sanitises to < 2 chars throws', () => {
  assert.throws(() => make().editIdentity({ role: '!' }), /Invalid agent role/);
});

test('toRoleLabel: long title truncates on a word boundary to ≤ 32 chars', () => {
  const label = Agent.toRoleLabel('Fullstack Developer (Frontend-leaning) and Platform Architect');
  assert.ok(label.length <= 32, `expected ≤32, got ${label.length}: "${label}"`);
  assert.equal(label, 'Fullstack Developer'); // word-boundary cut, parens → space → collapsed
});

test('toRoleLabel: short title passes through, only whitespace-normalised', () => {
  assert.equal(Agent.toRoleLabel('CFO'), 'CFO');
  assert.equal(Agent.toRoleLabel('  Head  of   Ops  '), 'Head of Ops');
});
