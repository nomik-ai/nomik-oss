#!/usr/bin/env tsx
// Locks the per-agent persona FLAVOUR (src/personaFlavor.ts + its wiring into the tail):
//   1. Every flavour is well-formed and defers to the <voice> floor with a "never …" clause.
//   2. flavorFor is deterministic + case-insensitive → a name is a recurring character.
//   3. The flavour renders into the per-agent TAIL, NEVER the cache-locked shared base.
//   4. The Oracle is excluded (its character is the ORACLE_PLATFORM_PROMPT).
//   5. An explicit persona.flavor overrides the cast-by-name default.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PERSONA_FLAVORS, flavorFor } from '../src/personaFlavor';
import { renderAgentTail, renderSharedBase } from '../src/persona';

test('persona-flavour: every flavour is well-formed and defers to the floor', () => {
  const keys = new Set<string>();
  for (const f of PERSONA_FLAVORS) {
    assert.ok(/^[a-z][a-z-]*$/.test(f.key), `bad key: ${f.key}`);
    assert.ok(!keys.has(f.key), `duplicate key: ${f.key}`);
    keys.add(f.key);
    assert.ok(f.label.length > 0, `empty label: ${f.key}`);
    assert.ok(f.line.length > 40, `line too short: ${f.key}`);
    // light seasoning = a "never …" guardrail that defers to the <voice> floor
    assert.ok(/\bnever\b/i.test(f.line), `flavour "${f.key}" must close with a "never …" clause`);
  }
  assert.ok(PERSONA_FLAVORS.length >= 8, 'want a varied ensemble');
});

test('persona-flavour: flavorFor is deterministic + case-insensitive (recurring cast by name)', () => {
  assert.deepEqual(flavorFor('Sage'), flavorFor('Sage'));
  assert.deepEqual(flavorFor('Sage'), flavorFor('  sage '), 'trim + lowercase → same character');
  assert.equal(flavorFor(''), null);
  assert.equal(flavorFor(null), null);
  assert.equal(flavorFor(undefined), null);
  for (const name of ['Kit', 'Nova', 'Mei', 'Aarav', 'Kofi', 'Soren', 'Linh', 'Kai', 'Quinn']) {
    const f = flavorFor(name);
    assert.ok(f && PERSONA_FLAVORS.includes(f), `${name} → no flavour`);
  }
});

test('persona-flavour: renders into the per-agent TAIL, never the cache-locked shared base', () => {
  const tail = renderAgentTail({ agentId: 'x', persona: { name: 'Sage', role: 'Backend' } });
  assert.ok(tail.includes('<persona_flavor>'), 'specialist tail must carry the flavour block');
  assert.ok(tail.includes(flavorFor('Sage')!.line), "tail must carry Sage's cast line");
  assert.ok(!renderSharedBase().includes('<persona_flavor>'), 'shared base must stay byte-identical — no flavour leak');
});

test('persona-flavour: the Oracle keeps its own voice (no flavour block)', () => {
  const tail = renderAgentTail({ agentId: 'o', persona: { name: 'Nomik', role: 'Workspace chief-of-staff' }, agentKind: 'oracle' });
  assert.ok(tail.includes('<identity>'), 'oracle still has an identity');
  assert.ok(!tail.includes('<persona_flavor>'), 'oracle is excluded — ORACLE_PLATFORM_PROMPT is its character');
});

test('persona-flavour: an explicit persona.flavor overrides the cast-by-name default', () => {
  const tail = renderAgentTail({ agentId: 'y', persona: { name: 'Sage', flavor: 'Speaks in clipped, telegraphic bursts.' } });
  assert.ok(tail.includes('Speaks in clipped, telegraphic bursts.'), 'explicit flavour is rendered');
  assert.ok(!tail.includes(flavorFor('Sage')!.line), 'explicit flavour wins over the derived one');
});
