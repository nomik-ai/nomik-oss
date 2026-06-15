#!/usr/bin/env tsx
// Pins the two pieces that activate the mandate path for REST-passthrough money
// connectors: the passthrough's method→verb classifier (grant/mandate scope) and
// Qonto's transfer money-discriminator (what spend a call moves). Both are pure.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { qontoClassifyAmount } = require('../../src/modules/connectors/adapters/qonto/actions.ts');
const { makeRestPassthroughAction } = require('../../src/modules/connectors/restPassthrough.ts');

test('qontoClassifyAmount: flat external transfer → amount/payee/currency (amount string parsed)', () => {
  assert.deepEqual(
    qontoClassifyAmount({ method: 'POST', path: '/v2/external_transfers', body: { amount: '450.00', currency: 'EUR', credit_account_name: 'Acme' } }),
    { amount: 450, payee: 'Acme', currency: 'EUR' },
  );
});

test('qontoClassifyAmount: single-item batch → extracted (iban as payee)', () => {
  assert.deepEqual(
    qontoClassifyAmount({ method: 'POST', path: '/v2/external_transfers', body: { external_transfers: [{ amount: '100.50', currency: 'EUR', credit_iban: 'DE89' }] } }),
    { amount: 100.5, payee: 'DE89', currency: 'EUR' },
  );
});

test('qontoClassifyAmount: GET / reads → null (move no money)', () => {
  assert.equal(qontoClassifyAmount({ method: 'GET', path: '/v2/transactions' }), null);
});

test('qontoClassifyAmount: non-transfer POST → null', () => {
  assert.equal(qontoClassifyAmount({ method: 'POST', path: '/v2/beneficiaries', body: { amount: '5' } }), null);
});

test('qontoClassifyAmount: multi-item batch → null (conservative, never guess a total)', () => {
  assert.equal(qontoClassifyAmount({ method: 'POST', path: '/v2/external_transfers', body: { external_transfers: [{ amount: '1' }, { amount: '2' }] } }), null);
});

test('qontoClassifyAmount: missing / zero / negative amount → null', () => {
  assert.equal(qontoClassifyAmount({ method: 'POST', path: '/v2/external_transfers', body: { currency: 'EUR' } }), null);
  assert.equal(qontoClassifyAmount({ method: 'POST', path: '/v2/external_transfers', body: { amount: '0' } }), null);
  assert.equal(qontoClassifyAmount({ method: 'POST', path: '/v2/external_transfers', body: { amount: '-5' } }), null);
});

test('passthrough classifyVerb: HTTP method → grant/mandate verb', () => {
  const a = makeRestPassthroughAction({ kind: 'x', description: 'd', getClient: () => ({ request: async () => ({}) }) });
  assert.equal(a.classifyVerb({ path: '/p' }), 'read'); // default GET
  assert.equal(a.classifyVerb({ method: 'GET', path: '/p' }), 'read');
  assert.equal(a.classifyVerb({ method: 'POST', path: '/p' }), 'write');
  assert.equal(a.classifyVerb({ method: 'PATCH', path: '/p' }), 'write');
  assert.equal(a.classifyVerb({ method: 'DELETE', path: '/p' }), 'admin');
});
