#!/usr/bin/env -S npx tsx --test
// agents-api external-brain link gate (next-UX P4 frame 22, slice A0). The agent.agents row can now
// point at a workspace.external_agent binding (external_binding_id) + carry the reach it was granted
// (granted_tools, mig 030). This locks the entity contract: the fields round-trip through
// toPublicData, and a normal (in-sandbox) agent defaults both to null — so the engine:'external'
// projection (slice A1) is the only thing that ever sets them, and existing agents are unaffected.
// No DB.
// Usage: pnpm --filter @agentworkspace/agents-api run test:agent-external-link

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../src/domain/entities/Agent';

const base = { name: 'Link Test', ownerId: 'owner-1', workspaceId: '11111111-2222-3333-4444-555555555555', status: 'active' as const };

test('a normal agent defaults external link to null (no leak onto in-sandbox agents)', () => {
  const a = new Agent({ ...base } as any);
  assert.equal(a.externalBindingId, null);
  assert.equal(a.grantedTools, null);
  const pub = a.toPublicData() as Record<string, unknown>;
  assert.equal(pub.externalBindingId, null);
  assert.equal(pub.grantedTools, null);
});

test('an external agent carries the binding id + granted tools, round-tripped through toPublicData', () => {
  const binding = '99999999-8888-7777-6666-555555555555';
  const a = new Agent({ ...base, engine: 'external', externalBindingId: binding, grantedTools: ['quickbooks.read', 'gmail.send'] } as any);
  assert.equal(a.externalBindingId, binding);
  assert.deepEqual(a.grantedTools, ['quickbooks.read', 'gmail.send']);
  const pub = a.toPublicData() as Record<string, unknown>;
  assert.equal(pub.externalBindingId, binding);
  assert.deepEqual(pub.grantedTools, ['quickbooks.read', 'gmail.send']);
  assert.equal(pub.engine, 'external');
});

test('grantedTools may be an explicit empty array (granted nothing) — distinct from null (not external)', () => {
  const a = new Agent({ ...base, externalBindingId: '99999999-8888-7777-6666-555555555555', grantedTools: [] } as any);
  assert.deepEqual(a.grantedTools, []);
  assert.deepEqual((a.toPublicData() as Record<string, unknown>).grantedTools, []);
});
