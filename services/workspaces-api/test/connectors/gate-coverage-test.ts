#!/usr/bin/env tsx
// ACTION-APPROVAL-GATE.md P4 — gate-coverage CI gate.
//
// The spec's load-bearing invariant: NO ungated external-effect path. Every
// connector kind that can produce a side-effect MUST resolve to a risk category
// (via the central CONNECTOR_RISK map or a per-action override) so the Action
// Gate at the dispatcher can classify it. A connector added WITHOUT a category
// would silently run agent actions ungated — exactly the WS11 dormant-marker
// mistake this whole spec corrects. This gate fails the moment that regresses.
//
// Pure (no DB). Run: pnpm --filter @agentworkspace/workspaces-api run test:gate-coverage

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONNECTOR_KINDS } from '../../src/modules/connectors/types';
import { CONNECTOR_RISK, resolveRiskCategory } from '../../src/modules/connectors/risk';
import { listConnectors, getConnector } from '../../src/modules/connectors/registry';
import { RISK_CATEGORIES } from '@nomik/platform';

// The only kinds intentionally WITHOUT a category: LLM providers whose sole
// agent-callable action is the read-only `cost_card` (internal aggregation, no
// external effect). If any of these ever grows an effect-bearing action, move it
// out of this set AND give it a category.
const READ_ONLY_LLM = new Set(['anthropic', 'openai', 'google', 'deepseek']);

test('every non-LLM connector kind has a resolved risk category', () => {
  const ungated: string[] = [];
  for (const kind of CONNECTOR_KINDS) {
    if (READ_ONLY_LLM.has(kind)) continue;
    // Credential-only connectors (e.g. the deepgram/cartesia speech keys, WS5 G5) expose NO
    // agent-callable actions — the key is consumed by the voice pipeline, not the action
    // dispatcher — so there is no external-effect path to gate. The invariant is "every kind that
    // CAN produce a side-effect", and a zero-action kind cannot. Action connectors still need one.
    const conn = getConnector(kind);
    if (!conn?.actions || conn.actions.length === 0) continue;
    if (!CONNECTOR_RISK[kind]) ungated.push(kind);
  }
  assert.deepEqual(
    ungated,
    [],
    `these connector kinds have effect-bearing actions but no risk category in CONNECTOR_RISK ` +
      `(add one in risk.ts or mark read-only): ${ungated.join(', ')}`,
  );
});

test('every CONNECTOR_RISK value is a valid risk category', () => {
  for (const [kind, cat] of Object.entries(CONNECTOR_RISK)) {
    assert.ok(
      (RISK_CATEGORIES as readonly string[]).includes(cat as string),
      `CONNECTOR_RISK[${kind}] = '${cat}' is not a valid RiskCategory`,
    );
  }
});

test('every registered connector with actions resolves a category for each action', () => {
  // Walk the live registry: any connector exposing agent-callable actions must
  // resolve a non-null category for every action (kind default OR per-action
  // override), unless it is a read-only LLM cost_card surface.
  const offenders: string[] = [];
  for (const c of listConnectors()) {
    const connector = getConnector(c.kind);
    const actions = connector?.actions ?? [];
    if (actions.length === 0) continue;
    if (READ_ONLY_LLM.has(c.kind)) continue;
    for (const a of actions) {
      const resolved = resolveRiskCategory(c.kind, a);
      if (!resolved) offenders.push(`${c.kind}.${a.name}`);
    }
  }
  assert.deepEqual(offenders, [], `ungated connector actions (no risk category): ${offenders.join(', ')}`);
});

test('per-action riskCategory overrides, when set, are valid', () => {
  for (const c of listConnectors()) {
    for (const a of getConnector(c.kind)?.actions ?? []) {
      if (a.riskCategory !== undefined) {
        assert.ok(
          (RISK_CATEGORIES as readonly string[]).includes(a.riskCategory),
          `${c.kind}.${a.name} riskCategory override '${a.riskCategory}' is invalid`,
        );
      }
    }
  }
});

// Regression lock — TL-passthrough-read-split-misses-absent-method (2026-06-05).
// The HTTP passthrough action (`request {path, method?}`) documents method as
// optional, default GET. A money-connector READ with the method OMITTED must
// still classify as a read (→ 'data' → review → executes), NOT fall through to
// the kind's money default (→ approval → held). Before the fix, omitting method
// gated ordinary balance/list reads for approval over the whole wire plane.
test('passthrough read-split treats an absent method on a path-shaped call as GET', () => {
  // A HEAD passthrough action carries no per-action classifyRisk → relies on the
  // universal read/write split in resolveRiskCategory.
  const reqAction = { name: 'request' } as Parameters<typeof resolveRiskCategory>[1];

  // mercury (money). Absent method + a path ⇒ GET read ⇒ 'data' (executes+logs).
  assert.equal(resolveRiskCategory('mercury', reqAction, { path: '/accounts' }), 'data',
    'absent method on a path-shaped money read must resolve to data, not money');
  // Explicit GET ⇒ same.
  assert.equal(resolveRiskCategory('mercury', reqAction, { path: '/accounts', method: 'GET' }), 'data');
  // A write (POST) ⇒ the kind's money risk (still gated).
  assert.equal(resolveRiskCategory('mercury', reqAction, { path: '/transactions', method: 'POST', body: {} }), 'money');
  // A non-path input (not the passthrough shape) ⇒ no GET default ⇒ kind default.
  assert.equal(resolveRiskCategory('mercury', reqAction, { amountCents: 1000 }), 'money');
  // Reads on a non-money kind stay fully free (null), not 'data'.
  assert.equal(resolveRiskCategory('slack', reqAction, { path: '/conversations.list' }), null);
});
