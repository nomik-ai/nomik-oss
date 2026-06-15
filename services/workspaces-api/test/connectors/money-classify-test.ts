// Locks the money-metering classifiers for every mandate-capable connector. The
// cardinal rule is NEVER UNDER-METER: each test pins the extracted major-unit
// amount, the payee, and (critically) the currency-aware unit conversion. The
// zero-decimal-currency case (JPY) is the one that would silently under-count
// 100× if a classifier blindly divided minor units by 100.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromMajor, fromMinor } from '../../src/modules/connectors/moneyClassify';
import { getConnector } from '../../src/modules/connectors/registry';

type Money = { amount: number; payee?: string; currency?: string } | null;
const classifier = (kind: string) => {
  const a = (getConnector(kind as never)?.actions ?? [])[0];
  assert.ok(a?.classifyAmount, `${kind} action must implement classifyAmount`);
  return a!.classifyAmount as (i: unknown) => Money;
};

// ── shared helper ────────────────────────────────────────────────────────────
test('fromMajor: decimal string/number, guards', () => {
  assert.equal(fromMajor('100.50'), 100.5);
  assert.equal(fromMajor(100.5), 100.5);
  assert.equal(fromMajor(0), null);
  assert.equal(fromMajor(-5), null);
  assert.equal(fromMajor('abc'), null);
  assert.equal(fromMajor('1.005'), null); // sub-cent → reject
});

test('fromMinor: currency-aware units (zero-decimal must NOT divide)', () => {
  assert.equal(fromMinor(5000, 'USD'), 50);    // cents → dollars
  assert.equal(fromMinor(500, 'JPY'), 500);    // zero-decimal: already major
  assert.equal(fromMinor(500, 'jpy'), 500);    // case-insensitive
  assert.equal(fromMinor(1234, 'BHD'), 1.24); // three-decimal: 1234/1000 = 1.234 → ceil 2dp
  assert.equal(fromMinor(0, 'USD'), null);
  assert.equal(fromMinor(-100, 'USD'), null);
  assert.equal(fromMinor(50.5, 'USD'), null);  // non-integer minor → reject
});

// ── Revolut: POST /pay, major decimal, receiver.counterparty_id ──────────────
test('revolut: meters POST /pay, holds /transfer + GET', () => {
  const c = classifier('revolut');
  assert.deepEqual(
    c({ path: '/pay', method: 'POST', body: { amount: 100.5, currency: 'EUR', account_id: 'src', receiver: { counterparty_id: 'cp1' } } }),
    { amount: 100.5, payee: 'cp1', currency: 'EUR' },
  );
  assert.equal(c({ path: '/pay', method: 'GET', body: { amount: 100, receiver: { counterparty_id: 'cp1' } } }), null);
  assert.equal(c({ path: '/transfer', method: 'POST', body: { amount: 100 } }), null); // own-accounts move
  assert.equal(c({ path: '/pay', method: 'POST', body: { currency: 'EUR' } }), null);   // no amount
});

// ── Mercury: POST .../transactions|request-send-money, major dollars ──────────
test('mercury: meters POST send paths, USD stamped', () => {
  const c = classifier('mercury');
  assert.deepEqual(
    c({ path: '/account/acc1/transactions', method: 'POST', body: { amount: 100.5, recipientId: 'r1' } }),
    { amount: 100.5, payee: 'r1', currency: 'USD' },
  );
  assert.deepEqual(
    c({ path: '/account/acc1/request-send-money', method: 'POST', body: { amount: 250, recipientId: 'r2' } }),
    { amount: 250, payee: 'r2', currency: 'USD' },
  );
  assert.equal(c({ path: '/accounts', method: 'GET' }), null);
});

// ── Brex: POST /v1/transfers, nested cents, counterparty.id ──────────────────
test('brex: meters POST /transfers, cents → dollars', () => {
  const c = classifier('brex');
  assert.deepEqual(
    c({ path: '/v1/transfers', method: 'POST', body: { amount: { amount: 50000, currency: 'USD' }, counterparty: { id: 'v1' } } }),
    { amount: 500, payee: 'v1', currency: 'USD' },
  );
  assert.equal(c({ path: '/v1/transfers', method: 'POST', body: { counterparty: { id: 'v1' } } }), null); // no money obj
});

// ── Ramp: POST /bills, SUM line_items cents, vendor_id ───────────────────────
test('ramp: meters POST /bills summing line items', () => {
  const c = classifier('ramp');
  assert.deepEqual(
    c({ path: '/developer/v1/bills', method: 'POST', body: { line_items: [{ amount: 30000 }, { amount: 20000 }], invoice_currency: 'USD', vendor_id: 'v1' } }),
    { amount: 500, payee: 'v1', currency: 'USD' },
  );
  // any malformed line → hold the whole bill
  assert.equal(c({ path: '/developer/v1/bills', method: 'POST', body: { line_items: [{ amount: 30000 }, { amount: 'x' }], vendor_id: 'v1' } }), null);
});

// ── Wise: POST .../quotes, major source, require bound targetAccount ─────────
test('wise: meters quote only when recipient bound + source amount', () => {
  const c = classifier('wise');
  assert.deepEqual(
    c({ path: '/v3/profiles/1/quotes', method: 'POST', body: { sourceAmount: 100, sourceCurrency: 'USD', targetAccount: 123 } }),
    { amount: 100, payee: '123', currency: 'USD' },
  );
  assert.equal(c({ path: '/v3/profiles/1/quotes', method: 'POST', body: { sourceAmount: 100, sourceCurrency: 'USD' } }), null); // no recipient
  assert.equal(c({ path: '/v3/profiles/1/quotes', method: 'POST', body: { targetAmount: 100, targetCurrency: 'EUR', targetAccount: 123 } }), null); // no source amount
});

// ── Stripe: method allowlist, minor units, inbound NOT metered ───────────────
test('stripe: meters payouts/transfers, ignores inbound', () => {
  const c = classifier('stripe');
  assert.deepEqual(c({ method: 'payouts.create', params: { amount: 5000, currency: 'usd' } }), { amount: 50, currency: 'usd' });
  assert.deepEqual(c({ method: 'transfers.create', params: { amount: 500, currency: 'jpy', destination: 'acct_1' } }), { amount: 500, payee: 'acct_1', currency: 'jpy' });
  assert.equal(c({ method: 'paymentIntents.create', params: { amount: 5000, currency: 'usd' } }), null); // INBOUND
  assert.equal(c({ method: 'charges.create', params: { amount: 5000, currency: 'usd' } }), null);        // INBOUND
  assert.equal(c({ method: 'customers.create', params: { email: 'a@b.com' } }), null);
});
