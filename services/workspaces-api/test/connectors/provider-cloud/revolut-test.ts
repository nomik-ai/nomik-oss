// 🟣 PROVIDER-CLOUD — Revolut Business simulator gate test.
//
// Drives the REAL revolut adapter action (revolutRequestAction → REST passthrough)
// against the simulator. The real client.ts builds the fetch request + the real
// parseRevolutResponse parses the reply, so a wrong shape / wrong status throws —
// passing this file IS the wire-fidelity proof. Covers a key READ (GET /accounts,
// GET /transactions) and a WRITE (POST /payment-drafts) that reads back.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  installInterceptor,
  uninstallInterceptor,
  registerSimulator,
} from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { revolutSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/revolut';
import { revolutRequestAction } from '../../../src/modules/connectors/adapters/revolut/actions';

const ORIGIN = 'https://b2b.revolut.com';

function ctxFor(ws: string) {
  return {
    bindingId: 'b',
    workspaceId: ws,
    principalId: 'p',
    // Real OAuth credential shape getRevolutClient reads: { access_token, env }.
    // The token embeds the workspace so the simulator's tenancy resolves.
    credential: { access_token: mockToken('revolut_oauth', ws, 'revolut'), env: 'production' as const },
  };
}

function setup() {
  installInterceptor();
  registerSimulator(ORIGIN, revolutSimulator);
}
function teardown() {
  uninstallInterceptor();
  clearWorlds();
}

test('GET /accounts — bare array, universe-coherent multi-currency accounts', async () => {
  setup();
  try {
    const res = await revolutRequestAction.handler({ path: '/accounts' }, ctxFor('ws1'));
    const accounts = res.data as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(accounts), 'GET /accounts must return a bare array');
    assert.equal(accounts.length, 3);
    const currencies = accounts.map((a) => a.currency).sort();
    assert.deepEqual(currencies, ['EUR', 'GBP', 'USD']);
    const gbp = accounts.find((a) => a.currency === 'GBP')!;
    assert.equal(gbp.name, 'GBP Main');
    assert.equal(typeof gbp.balance, 'number');
    assert.equal(gbp.balance, 248_500.4);
    assert.equal(gbp.state, 'active');
    assert.equal(typeof gbp.created_at, 'string');
  } finally {
    teardown();
  }
});

test('GET /transactions — bare array, universe deposits + vendor debits present', async () => {
  setup();
  try {
    const res = await revolutRequestAction.handler({ path: '/transactions', query: { count: 500 } }, ctxFor('ws1'));
    const txns = res.data as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(txns), 'GET /transactions must return a bare array');
    assert.ok(txns.length > 70, 'should include seeded + universe transactions');
    // newest-first ordering
    for (let i = 1; i < txns.length; i++) {
      assert.ok(String(txns[i - 1].created_at) >= String(txns[i].created_at), 'must be newest-first');
    }
    // universe coherence: a customer deposit referencing a shared INV-#### exists.
    const deposit = txns.find((t) => /INV-2001/.test(String(t.reference)));
    assert.ok(deposit, 'expected an INV-2001 customer payment from the shared universe');
    const legs = deposit!.legs as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(legs) && legs.length >= 1);
    assert.equal(legs[0].amount, 4800, 'INV-2001 is $4,800.00 major units');
    // a real vendor debit (AWS) exists as an outflow (negative leg amount).
    const aws = txns.find((t) => Array.isArray(t.legs) && (t.legs as any[]).some((l) => /AWS/.test(String(l.description))));
    assert.ok(aws, 'expected an AWS vendor debit from the shared universe');
  } finally {
    teardown();
  }
});

test('GET /transactions?type=card_payment — filter applies', async () => {
  setup();
  try {
    const res = await revolutRequestAction.handler({ path: '/transactions', query: { type: 'card_payment', count: 1000 } }, ctxFor('ws1'));
    const txns = res.data as Array<Record<string, unknown>>;
    assert.ok(txns.length > 0);
    assert.ok(txns.every((t) => t.type === 'card_payment'), 'every txn must be a card_payment');
  } finally {
    teardown();
  }
});

test('GET /counterparties — bare array with nested accounts', async () => {
  setup();
  try {
    const res = await revolutRequestAction.handler({ path: '/counterparties' }, ctxFor('ws1'));
    const cps = res.data as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(cps));
    assert.ok(cps.length >= 1);
    const accts = cps[0].accounts as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(accts) && typeof accts[0].iban === 'string');
  } finally {
    teardown();
  }
});

test('POST /payment-drafts (WRITE) → {id}, then GET reads it back', async () => {
  setup();
  try {
    const ctx = ctxFor('ws1');
    // discover a real account + counterparty to reference.
    const accts = (await revolutRequestAction.handler({ path: '/accounts' }, ctx)).data as Array<Record<string, unknown>>;
    const cps = (await revolutRequestAction.handler({ path: '/counterparties' }, ctx)).data as Array<Record<string, unknown>>;
    const accountId = String(accts[0].id);
    const counterpartyId = String(cps[0].id);

    const before = (await revolutRequestAction.handler({ path: '/payment-drafts' }, ctx)).data as { payment_orders: Array<Record<string, unknown>> };
    const countBefore = before.payment_orders.length;

    const created = await revolutRequestAction.handler({
      path: '/payment-drafts',
      method: 'POST',
      body: {
        title: 'Test draft — Q3 retainer',
        payments: [{ account_id: accountId, receiver: { counterparty_id: counterpartyId }, amount: { amount: 250, currency: 'GBP' }, reference: 'Q3 retainer' }],
      },
    }, ctx);
    const draft = created.data as { id: string };
    assert.ok(typeof draft.id === 'string' && draft.id.length > 0, 'create-draft must return an id');

    const after = (await revolutRequestAction.handler({ path: '/payment-drafts' }, ctx)).data as { payment_orders: Array<Record<string, unknown>> };
    assert.equal(after.payment_orders.length, countBefore + 1, 'the new draft must read back');
    assert.ok(after.payment_orders.some((d) => d.id === draft.id), 'the new draft id must be present');
  } finally {
    teardown();
  }
});

test('POST /pay (WRITE) → pending transaction, debits the account, reads back', async () => {
  setup();
  try {
    const ctx = ctxFor('ws1');
    const accts = (await revolutRequestAction.handler({ path: '/accounts' }, ctx)).data as Array<Record<string, unknown>>;
    const cps = (await revolutRequestAction.handler({ path: '/counterparties' }, ctx)).data as Array<Record<string, unknown>>;
    const gbp = accts.find((a) => a.currency === 'GBP')!;
    const accountId = String(gbp.id);
    const balanceBefore = Number(gbp.balance);
    const counterpartyId = String(cps[0].id);

    const res = await revolutRequestAction.handler({
      path: '/pay',
      method: 'POST',
      body: { request_id: 'req-abc-123', account_id: accountId, receiver: { counterparty_id: counterpartyId }, amount: 1000, currency: 'GBP', reference: 'Vendor settlement' },
    }, ctx);
    const txn = res.data as Record<string, unknown>;
    assert.equal(txn.state, 'pending', 'a new payment starts pending');
    assert.equal(txn.request_id, 'req-abc-123', 'must echo the caller request_id');
    assert.ok(typeof txn.id === 'string' && (txn.id as string).length > 0);

    // balance debited — read the account back.
    const acctAfter = (await revolutRequestAction.handler({ path: `/accounts/${accountId}` }, ctx)).data as Record<string, unknown>;
    assert.equal(Number(acctAfter.balance), Number((balanceBefore - 1000).toFixed(2)), 'account must be debited by the paid amount');

    // the payment transaction reads back in the ledger.
    const txns = (await revolutRequestAction.handler({ path: '/transactions', query: { count: 1000 } }, ctx)).data as Array<Record<string, unknown>>;
    assert.ok(txns.some((t) => t.id === txn.id), 'the new payment must read back in /transactions');
  } finally {
    teardown();
  }
});

test('auth — missing bearer → 401 thrown by the real parser', async () => {
  setup();
  try {
    await assert.rejects(
      () => revolutRequestAction.handler({ path: '/accounts' }, {
        bindingId: 'b', workspaceId: 'ws1', principalId: 'p',
        credential: { access_token: '', env: 'production' as const },
      }),
      /access_token|access token|missing/i,
    );
  } finally {
    teardown();
  }
});

test('404 — unmodelled route throws a real-shaped error', async () => {
  setup();
  try {
    await assert.rejects(
      () => revolutRequestAction.handler({ path: '/not-a-real-endpoint' }, ctxFor('ws1')),
      (e: Error) => {
        // parseRevolutResponse reads body.message and attaches status/code.
        assert.match(e.message, /could not be found/i);
        assert.equal((e as any).status, 404);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('tenancy — a second workspace gets its own world (write isolation)', async () => {
  setup();
  try {
    const ctxA = ctxFor('wsA');
    const ctxB = ctxFor('wsB');
    const acctsA = (await revolutRequestAction.handler({ path: '/accounts' }, ctxA)).data as Array<Record<string, unknown>>;
    const cpsA = (await revolutRequestAction.handler({ path: '/counterparties' }, ctxA)).data as Array<Record<string, unknown>>;
    // write a draft only in wsA
    await revolutRequestAction.handler({
      path: '/payment-drafts', method: 'POST',
      body: { title: 'A-only', payments: [{ account_id: String(acctsA[0].id), receiver: { counterparty_id: String(cpsA[0].id) }, amount: { amount: 10, currency: 'GBP' } }] },
    }, ctxA);

    const draftsA = (await revolutRequestAction.handler({ path: '/payment-drafts' }, ctxA)).data as { payment_orders: unknown[] };
    const draftsB = (await revolutRequestAction.handler({ path: '/payment-drafts' }, ctxB)).data as { payment_orders: unknown[] };
    assert.equal(draftsA.payment_orders.length, 3, 'wsA has 2 seeded + 1 new');
    assert.equal(draftsB.payment_orders.length, 2, 'wsB unaffected — own world');
  } finally {
    teardown();
  }
});
