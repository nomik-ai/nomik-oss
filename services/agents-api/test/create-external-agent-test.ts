#!/usr/bin/env -S npx tsx --test
// agents-api external-agent create contract (next-UX P4 frame 22, slice A1). The direct-create schema
// now accepts the external-brain link (externalBindingId + grantedTools) and REQUIRES the binding when
// engine==='external' (an off-sandbox brain must point at a workspace.external_agent row). This locks
// the schema contract — the CreateAgentUseCase persists the fields onto the agent row (A0 columns),
// dispatch (A3) re-reads the live binding. No DB.
// Usage: pnpm --filter @agentworkspace/agents-api run test:create-external-agent

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentSchema } from '../src/presentation/schemas/agent.schemas';

const BINDING = '99999999-8888-7777-6666-555555555555';

test('engine=external with a binding parses + carries the link fields', () => {
  const r = createAgentSchema.safeParse({
    name: 'External Brain', engine: 'external', externalBindingId: BINDING, grantedTools: ['quickbooks.read', 'gmail.send'],
  });
  assert.equal(r.success, true);
  if (r.success) {
    assert.equal(r.data.externalBindingId, BINDING);
    assert.deepEqual(r.data.grantedTools, ['quickbooks.read', 'gmail.send']);
    assert.equal(r.data.engine, 'external');
  }
});

test('engine=external WITHOUT a binding is rejected (off-sandbox brain must point at a binding)', () => {
  const r = createAgentSchema.safeParse({ name: 'No Brain', engine: 'external' });
  assert.equal(r.success, false);
  if (!r.success) {
    assert.match(r.error.issues.map((i) => i.message).join(' '), /requires an externalBindingId/);
  }
});

test('a non-uuid externalBindingId is rejected', () => {
  const r = createAgentSchema.safeParse({ name: 'Bad Binding', engine: 'external', externalBindingId: 'not-a-uuid' });
  assert.equal(r.success, false);
});

test('a normal (in-sandbox) create needs no link fields + has none', () => {
  const r = createAgentSchema.safeParse({ name: 'Normal', engine: 'claude', model: 'claude-sonnet-4-6' });
  assert.equal(r.success, true);
  if (r.success) {
    assert.equal(r.data.externalBindingId, undefined);
    assert.equal(r.data.grantedTools, undefined);
  }
});

test('a binding may be supplied on a non-external engine (link without switching the brain) — allowed by the schema', () => {
  // The refine only constrains engine==='external'; supplying a binding on another engine is not a
  // schema error (the create path simply persists it). Kept permissive on purpose.
  const r = createAgentSchema.safeParse({ name: 'Linked', engine: 'claude', externalBindingId: BINDING });
  assert.equal(r.success, true);
});
