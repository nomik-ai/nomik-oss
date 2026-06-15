// Locks the mandate SIGN safety floor (operator decision 2026-06-03): every
// signed mandate MUST be bounded per-payment AND per-window AND in a currency
// AND to a named-payee allowlist. This test fails if a future edit loosens the
// floor — silently weakening every autonomous-pay authority. See mandateSchemas.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MANDATE_CREATE_SCHEMA } from '../../src/modules/connectors/mandateSchemas';
import { getConnector } from '../../src/modules/connectors/registry';

const VALID = {
  agentId: '00000000-0000-0000-0000-0000000000aa',
  connectorKind: 'qonto',
  actionName: 'transfers.create',
  verb: 'pay',
  amountCap: 500,
  windowCap: 2000,
  windowKind: 'week',
  currency: 'EUR',
  payeeMatch: { mode: 'allowlist', payees: ['URSSAF', 'Free Pro'] },
};

test('accepts a full envelope (cap + window + currency + allowlist)', () => {
  const r = MANDATE_CREATE_SCHEMA.safeParse(VALID);
  assert.equal(r.success, true, r.success ? '' : JSON.stringify(r.error.issues));
});

test('verb defaults to write when omitted', () => {
  const { verb, ...rest } = VALID;
  void verb;
  const r = MANDATE_CREATE_SCHEMA.safeParse(rest);
  assert.equal(r.success, true);
  assert.equal(r.success && r.data.verb, 'write');
});

// Each weakening must be REJECTED — the floor is the whole point.
const rejections: Array<[string, Record<string, unknown>]> = [
  ['missing amountCap', { ...VALID, amountCap: undefined }],
  ['missing windowCap', { ...VALID, windowCap: undefined }],
  ['missing windowKind', { ...VALID, windowKind: undefined }],
  ['missing currency', { ...VALID, currency: undefined }],
  ['no payeeMatch (any payee)', { ...VALID, payeeMatch: undefined }],
  ['payeeMatch mode=any is not allowed', { ...VALID, payeeMatch: { mode: 'any' } }],
  ['empty allowlist', { ...VALID, payeeMatch: { mode: 'allowlist', payees: [] } }],
  ['non-positive amountCap', { ...VALID, amountCap: 0 }],
  ['non-uuid agentId', { ...VALID, agentId: 'agent-123' }],
  ['unknown field rejected (strict)', { ...VALID, sneaky: true }],
];

for (const [name, body] of rejections) {
  test(`rejects: ${name}`, () => {
    const r = MANDATE_CREATE_SCHEMA.safeParse(body);
    assert.equal(r.success, false, `expected rejection but it passed: ${name}`);
  });
}

// Mandate-CAPABILITY premise (createMandate's defense-in-depth guard + the UI's
// MONEY_CONNECTORS depend on this): a mandate only fires where the connector
// action implements classifyAmount (money extraction). Qonto's single 'request'
// passthrough is the one mandate-capable action today; non-money connectors have
// none. If a new money adapter lands, add it to the UI list + (ideally) here.
test('qonto.request is mandate-capable (implements classifyAmount)', () => {
  const action = (getConnector('qonto')?.actions ?? []).find((a) => a.name === 'request');
  assert.ok(action, 'qonto must expose a "request" action');
  assert.equal(typeof action?.classifyAmount, 'function', 'qonto.request must implement classifyAmount');
});

test('a non-money connector is NOT mandate-capable (guard would 400 it)', () => {
  const actions = getConnector('slack')?.actions ?? [];
  assert.ok(actions.length > 0, 'slack should expose actions');
  assert.ok(
    actions.every((a) => typeof a.classifyAmount !== 'function'),
    'no slack action should be mandate-capable',
  );
});
