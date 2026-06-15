#!/usr/bin/env tsx
// next-UX P4 (frame 14) — test:reach-matrix. Static (no-DB) gate for buildReachMatrix: the
// agent reach matrix must mirror the ConnectionResolver fail-closed rule exactly —
//   shared binding (bound_principal_id NULL) → reachable; personal-only kind → unreachable;
//   non-active bindings don't count; reachable rows lead. A drift here = the UI lies about
//   what an agent can touch.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReachMatrix, type ReachBinding } from '../../src/modules/connectors/reachMatrix';

const b = (kind: string, boundPrincipalId: string | null, status = 'active'): ReachBinding => ({ kind, boundPrincipalId, status });

test('a workspace-shared binding makes the kind reachable', () => {
  const m = buildReachMatrix([b('stripe', null)]);
  assert.deepEqual(m.rows, [{ kind: 'stripe', reachable: true, scope: 'workspace-shared', bindingCount: 1 }]);
});

test('a personal-ONLY kind is unreachable (the autonomous fail-closed rule)', () => {
  const m = buildReachMatrix([b('gmail', 'principal-alice')]);
  assert.equal(m.rows[0].reachable, false);
  assert.equal(m.rows[0].scope, 'personal-only');
});

test('shared + personal of the same kind → reachable (shared wins), counts both', () => {
  const m = buildReachMatrix([b('slack', 'principal-bob'), b('slack', null)]);
  assert.deepEqual(m.rows[0], { kind: 'slack', reachable: true, scope: 'workspace-shared', bindingCount: 2 });
});

test('non-active bindings never count', () => {
  const m = buildReachMatrix([b('notion', null, 'revoked'), b('notion', null, 'pending')]);
  assert.equal(m.rows.length, 0);
});

test('reachable kinds lead, then alphabetical', () => {
  const m = buildReachMatrix([b('zoom', 'p1'), b('asana', null), b('github', 'p2'), b('box', null)]);
  assert.deepEqual(m.rows.map((r) => r.kind), ['asana', 'box', 'github', 'zoom']);
  assert.deepEqual(m.rows.map((r) => r.reachable), [true, true, false, false]);
});

test('the gate floor + fail-closed flags are invariant', () => {
  const m = buildReachMatrix([]);
  assert.deepEqual(m.gate, { moneyAlwaysApproval: true, destructiveAlwaysApproval: true });
  assert.equal(m.autonomousPersonalUnreachable, true);
  assert.deepEqual(m.rows, []);
});
