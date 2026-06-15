// 🟣 PROVIDER-CLOUD — Plaid simulator gate.
//
// Drives the REAL plaid adapter (`api` passthrough action → official `plaid` SDK,
// axios on node-http → nock layer) against the plaidSimulator. The SDK is
// OpenAPI-generated; a wrong-shaped reply makes axios/the SDK throw, so a green run
// proves the simulator is wire-faithful. Covers the key READ (accountsGet) AND a
// WRITE (sandboxTransactionsCreate) that the follow-up read sees.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { plaidSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/plaid';
import { plaidApiAction } from '../../../src/modules/connectors/adapters/plaid/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGINS = ['https://sandbox.plaid.com', 'https://production.plaid.com'];

function ctx(): ConnectorActionContext {
  return {
    bindingId: 'b',
    workspaceId: 'ws',
    principalId: 'p',
    // PlaidCredential shape (adapters/plaid/client.ts). The secret embeds the
    // workspace via mockToken so state.ts derives ws1 from the PLAID-SECRET header.
    credential: {
      clientId: 'test_client_id',
      secret: mockToken('secret', 'ws1', 'plaid'),
      access_token: 'access-sandbox-' + mockToken('tok', 'ws1', 'plaid'),
      env: 'sandbox',
    },
  } as ConnectorActionContext;
}

function setup(): void {
  installInterceptor();
  for (const o of ORIGINS) registerSimulator(o, plaidSimulator);
}
function teardown(): void {
  uninstallInterceptor();
  clearWorlds();
}

test('accountsGet returns real-shaped accounts + item (universe-coherent)', async () => {
  setup();
  try {
    const res = await plaidApiAction.handler({ method: 'accountsGet' }, ctx());
    const data = res.data as { accounts: Array<Record<string, unknown>>; item: Record<string, unknown>; request_id: string };
    assert.ok(Array.isArray(data.accounts), 'accounts is an array');
    assert.equal(data.accounts.length, 3, 'three seeded accounts');
    const checking = data.accounts[0];
    assert.equal(checking.name, 'Plaid Checking');
    assert.equal(checking.type, 'depository');
    assert.equal(checking.subtype, 'checking');
    const balances = checking.balances as Record<string, unknown>;
    assert.equal(typeof balances.current, 'number');
    assert.equal(balances.iso_currency_code, 'USD');
    assert.equal(typeof (checking.account_id as string), 'string');
    assert.equal(data.item.institution_name, 'First Platypus Bank');
    assert.equal(typeof data.request_id, 'string');
  } finally {
    teardown();
  }
});

test('accountsBalanceGet returns full accounts with balances', async () => {
  setup();
  try {
    const res = await plaidApiAction.handler({ method: 'accountsBalanceGet' }, ctx());
    const data = res.data as { accounts: Array<Record<string, unknown>>; request_id: string };
    assert.equal(data.accounts.length, 3);
    const bal = (data.accounts[0].balances as Record<string, unknown>);
    assert.equal(typeof bal.available, 'number');
  } finally {
    teardown();
  }
});

test('transactionsGet returns universe-coherent transactions (deposit reconciles to a paid invoice)', async () => {
  setup();
  try {
    const res = await plaidApiAction.handler(
      { method: 'transactionsGet', params: { start_date: '2025-01-01', end_date: '2026-12-31', options: { count: 500 } } },
      ctx(),
    );
    const data = res.data as { transactions: Array<Record<string, unknown>>; total_transactions: number };
    assert.ok(Array.isArray(data.transactions), 'transactions is an array');
    assert.ok(data.transactions.length > 0, 'has transactions');
    assert.equal(typeof data.total_transactions, 'number');

    // A paid INV-2001 (Acme, $4800) deposit must appear as money IN (NEGATIVE).
    const acmeDeposit = data.transactions.find((t) => String(t.name).includes('INV-2001'));
    assert.ok(acmeDeposit, 'INV-2001 deposit present');
    assert.ok((acmeDeposit!.amount as number) < 0, 'deposit is negative (money in)');
    assert.equal(Math.round(Math.abs(acmeDeposit!.amount as number) * 100), 480000, 'amount = $4800.00 = 480000 cents');

    // A vendor debit (AWS) must appear as money OUT (POSITIVE).
    const awsDebit = data.transactions.find((t) => t.merchant_name === 'AWS');
    assert.ok(awsDebit, 'AWS debit present');
    assert.ok((awsDebit!.amount as number) > 0, 'debit is positive (money out)');
  } finally {
    teardown();
  }
});

test('transactionsSync returns cursor-paged added[] + terminal status', async () => {
  setup();
  try {
    const res = await plaidApiAction.handler({ method: 'transactionsSync', params: {} }, ctx());
    const data = res.data as { added: unknown[]; modified: unknown[]; removed: unknown[]; has_more: boolean; next_cursor: string; transactions_update_status: string };
    assert.ok(Array.isArray(data.added) && data.added.length > 0, 'added has items on initial sync');
    assert.deepEqual(data.modified, []);
    assert.deepEqual(data.removed, []);
    assert.equal(data.has_more, false);
    assert.equal(typeof data.next_cursor, 'string');
    assert.equal(data.transactions_update_status, 'HISTORICAL_UPDATE_COMPLETE');
  } finally {
    teardown();
  }
});

test('sandboxTransactionsCreate (WRITE) mutates the world; transactionsGet reads it back', async () => {
  setup();
  try {
    // Count before.
    const before = await plaidApiAction.handler(
      { method: 'transactionsGet', params: { start_date: '2025-01-01', end_date: '2026-12-31', options: { count: 500 } } },
      ctx(),
    );
    const beforeTotal = (before.data as { total_transactions: number }).total_transactions;

    // Write a new transaction via the sandbox endpoint.
    const writeRes = await plaidApiAction.handler(
      {
        method: 'sandboxTransactionsCreate',
        params: {
          transactions: [
            { date_transacted: '2026-05-15', date_posted: '2026-05-16', amount: 123.45, description: 'NORTHWIND TEST DEBIT', iso_currency_code: 'USD' },
          ],
        },
      },
      ctx(),
    );
    const writeData = writeRes.data as { request_id: string };
    assert.equal(typeof writeData.request_id, 'string', 'create returns request_id');

    // Read back — the new transaction is visible and total grew by 1.
    const after = await plaidApiAction.handler(
      { method: 'transactionsGet', params: { start_date: '2025-01-01', end_date: '2026-12-31', options: { count: 500 } } },
      ctx(),
    );
    const afterData = after.data as { transactions: Array<Record<string, unknown>>; total_transactions: number };
    assert.equal(afterData.total_transactions, beforeTotal + 1, 'total grew by 1');
    const written = afterData.transactions.find((t) => t.name === 'NORTHWIND TEST DEBIT');
    assert.ok(written, 'written transaction reads back');
    assert.equal(written!.amount, 123.45);
  } finally {
    teardown();
  }
});

test('missing credentials → real Plaid auth error envelope (SDK throws)', async () => {
  setup();
  try {
    await assert.rejects(
      () => plaidApiAction.handler({ method: 'accountsGet' }, {
        bindingId: 'b', workspaceId: 'ws', principalId: 'p',
        credential: { clientId: '', secret: '' },
      } as ConnectorActionContext),
      /missing clientId|missing secret|INVALID_API_KEYS/i,
    );
  } finally {
    teardown();
  }
});
