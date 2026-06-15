#!/usr/bin/env tsx
// test:board-deps — the board dependency integrity rail (SELF-ORCHESTRATION-PROTOCOL §15).
// Two pure functions shared by BOTH writers (this gateway copy is canonical + tested here; the MCP
// server mirrors them inline and is contract-guarded by mcp-squad-integration-test). They are the
// rail: the done-hard-block (can't complete while a blocker is open) + the cycle guard (a dependsOn
// edge can't deadlock that rule). Regression test for the closure of the 2026-05-27 audit gaps.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDependencyBlockers, wouldFormDependencyCycle } from '../src/domain/messaging/Board';

const states = (m: Record<string, string>) =>
  new Map(Object.entries(m).map(([id, state]) => [id, { state }])) as ReadonlyMap<string, { state: any }>;
const edges = (m: Record<string, string[]>) =>
  new Map(Object.entries(m).map(([id, dependsOn]) => [id, { dependsOn }])) as ReadonlyMap<string, { dependsOn?: string[] }>;

test('openDependencyBlockers: open deps block; done + missing deps are satisfied', () => {
  const byId = states({ A: 'open', B: 'done', C: 'in_progress' });
  assert.deepEqual(openDependencyBlockers(undefined, byId), []);
  assert.deepEqual(openDependencyBlockers([], byId), []);
  assert.deepEqual(openDependencyBlockers(['B'], byId), []);          // done → satisfied
  assert.deepEqual(openDependencyBlockers(['ghost'], byId), []);       // missing → satisfied (no ghost-brick)
  assert.deepEqual(openDependencyBlockers(['A'], byId), ['A']);        // open → blocks
  assert.deepEqual(openDependencyBlockers(['A', 'B', 'C', 'ghost'], byId).sort(), ['A', 'C']);
});

test('wouldFormDependencyCycle: catches self / direct / transitive; allows DAGs + new nodes', () => {
  const byId = edges({ B: ['C'], C: [], D: ['E'], E: [] });
  assert.equal(wouldFormDependencyCycle('A', ['A'], byId), true);       // self-dependency
  assert.equal(wouldFormDependencyCycle('C', ['B'], byId), true);       // C→B→C (B already →C)
  assert.equal(wouldFormDependencyCycle('A', ['B'], byId), false);      // A→B→C, no loop
  assert.equal(wouldFormDependencyCycle('A', ['B', 'D'], byId), false); // DAG (two branches)

  const chain = edges({ X: ['Y'], Y: ['Z'], Z: [] });
  assert.equal(wouldFormDependencyCycle('Z', ['X'], chain), true);      // Z→X→Y→Z (transitive)
  assert.equal(wouldFormDependencyCycle('Z', ['Y'], chain), true);      // Z→Y→Z
  assert.equal(wouldFormDependencyCycle('W', ['X'], chain), false);     // brand-new node → no incoming edge
  assert.equal(wouldFormDependencyCycle('A', [], byId), false);         // no deps → no cycle
});
