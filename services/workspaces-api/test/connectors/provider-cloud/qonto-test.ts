// 🟣 PROVIDER-CLOUD — Qonto simulator proof.
//
// Runs the REAL qonto adapter (the generic REST-passthrough action + its thin
// fetch client with the raw `login:secret` auth header + parseQontoResponse) against
// the qonto simulator. The adapter throws on a wrong-shaped reply (parseQontoResponse
// rejects non-2xx and the agent gets the parsed JSON for 2xx), so a green run is the
// correctness gate. Covers: GET /organization (bank accounts, EUR, string money),
// GET /transactions (filtered, list+meta envelope, universe-coherent deposits),
// GET /transactions/:id (single envelope), GET /beneficiaries, GET /external_transfers,
// POST /external_transfers (write → world mutates → follow-up list reads it back),
// the 401 auth shape + 404 error shape, and per-workspace tenancy isolation.
//
// Run: cd services/workspaces-api && npx tsx --test test/connectors/provider-cloud/qonto-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { qontoSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/qonto';
import { qontoRequestAction } from '../../../src/modules/connectors/adapters/qonto/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://thirdparty.qonto.com';

// The credential is { login, secretKey }; the client puts `${login}:${secretKey}`
// on the wire verbatim. mockToken(...) embeds `~ws~<id>~qonto` in the secret so the
// simulator scopes the world per workspace via reqWorkspace.
const ctx = (ws: string): ConnectorActionContext => ({
  bindingId: 'b',
  workspaceId: 'ws',
  principalId: 'p',
  credential: { login: 'northwind-trading-1234', secretKey: mockToken('qsecret', ws, 'qonto') },
});

function setup(): void {
  installInterceptor();
  registerSimulator(ORIGIN, qontoSimulator);
}
function teardown(): void {
  uninstallInterceptor();
  clearWorlds();
}

interface BankAccount { id: string; iban: string; bic: string; currency: string; balance: string; balance_cents: number; name: string; main: boolean; status: string; }
interface Txn { id: string; transaction_id: string; amount: string; amount_cents: number; side: string; currency: string; operation_type: string; status: string; label: string; reference: string; bank_account_id: string; emitted_at: string; }
interface Transfer { id: string; amount: string; amount_cents: number; currency: string; status: string; credit_iban: string; reference: string; debit_iban: string; }
interface ListMeta { total_count: number; current_page: number; total_pages: number; }

test('GET /organization (read): the real adapter parses bank_accounts; EUR, money as strings, universe org', async () => {
  setup();
  try {
    const res = await qontoRequestAction.handler({ path: '/organization' }, ctx('ws1'));
    const data = res.data as { organization: { slug: string; legal_name: string; bank_accounts: BankAccount[] } };
    const org = data.organization;
    assert.equal(org.legal_name, 'Northwind Trading Co., Inc.', 'org is the shared universe company');
    const accounts = org.bank_accounts;
    assert.ok(Array.isArray(accounts) && accounts.length === 3, 'three bank accounts present');
    const main = accounts.find((a) => a.main)!;
    assert.ok(main, 'a main account exists');
    assert.equal(main.currency, 'EUR');
    assert.match(main.iban, /^FR76/, 'French IBAN');
    assert.equal(typeof main.balance, 'string', 'Qonto money is a string (major units)');
    assert.match(main.balance, /^\d+\.\d{2}$/, 'balance is a 2dp string');
    assert.equal(main.balance, (main.balance_cents / 100).toFixed(2), 'balance string matches balance_cents');
  } finally {
    teardown();
  }
});

test('GET /transactions (read): list+meta envelope; universe deposit references a canonical invoice', async () => {
  setup();
  try {
    const res = await qontoRequestAction.handler({ path: '/transactions' }, ctx('ws1'));
    const data = res.data as { transactions: Txn[]; meta: ListMeta };
    assert.ok(Array.isArray(data.transactions) && data.transactions.length > 0, 'transactions present');
    assert.ok(typeof data.meta.total_count === 'number', 'meta.total_count present (pagination)');
    assert.equal(data.meta.total_count, data.transactions.length);
    const t0 = data.transactions[0];
    assert.equal(typeof t0.amount, 'string', 'amount is a string');
    assert.ok(['debit', 'credit'].includes(t0.side), 'side is debit|credit (amount always positive)');
    assert.equal(t0.currency, 'EUR');
    // A canonical EU invoice deposit reconciles against the shared universe.
    const castello = data.transactions.find((t) => t.reference === 'INV-2005');
    assert.ok(castello, 'Castello INV-2005 deposit present (universe-coherent)');
    assert.equal(castello!.side, 'credit', 'a received payment is a credit');
    assert.equal(castello!.amount_cents, 162000, 'amount matches canonical INV-2005 (€1,620)');
    assert.equal(castello!.amount, '1620.00');
  } finally {
    teardown();
  }
});

test('GET /transactions filtered by side+iban (server-side query params) narrows results', async () => {
  setup();
  try {
    const org = (await qontoRequestAction.handler({ path: '/organization' }, ctx('ws1'))).data as { organization: { bank_accounts: BankAccount[] } };
    const mainIban = org.organization.bank_accounts.find((a) => a.main)!.iban;

    const all = ((await qontoRequestAction.handler({ path: '/transactions', query: { iban: mainIban } }, ctx('ws1'))).data as { transactions: Txn[] }).transactions;
    const creditsExpected = all.filter((t) => t.side === 'credit').length;

    const res = await qontoRequestAction.handler({ path: '/transactions', query: { iban: mainIban, side: 'credit' } }, ctx('ws1'));
    const credits = (res.data as { transactions: Txn[] }).transactions;
    assert.ok(credits.length > 0 && credits.length === creditsExpected, 'side=credit filter narrows results');
    assert.ok(credits.every((t) => t.side === 'credit'));
  } finally {
    teardown();
  }
});

test('GET /transactions/:id (read): single-resource envelope unwraps to { transaction }', async () => {
  setup();
  try {
    const list = ((await qontoRequestAction.handler({ path: '/transactions' }, ctx('ws1'))).data as { transactions: Txn[] }).transactions;
    const target = list[0];
    const res = await qontoRequestAction.handler({ path: `/transactions/${target.transaction_id}` }, ctx('ws1'));
    const data = res.data as { transaction: Txn };
    assert.equal(data.transaction.transaction_id, target.transaction_id, 'find returns the same transaction');
    assert.equal(data.transaction.amount_cents, target.amount_cents);
  } finally {
    teardown();
  }
});

test('GET /beneficiaries (read): validated beneficiaries with iban + bank_account shape', async () => {
  setup();
  try {
    const res = await qontoRequestAction.handler({ path: '/beneficiaries' }, ctx('ws1'));
    const data = res.data as { beneficiaries: Array<{ id: string; name: string; iban: string; bic: string; status: string; bank_account: { iban: string } }>; meta: ListMeta };
    assert.ok(data.beneficiaries.length > 0, 'beneficiaries present');
    const b = data.beneficiaries[0];
    assert.match(b.iban, /^FR76/, 'French beneficiary IBAN');
    assert.equal(b.bank_account.iban, b.iban, 'nested bank_account.iban mirrors iban');
    assert.ok(typeof b.status === 'string');
  } finally {
    teardown();
  }
});

test('GET /external_transfers (read): list envelope with status filter', async () => {
  setup();
  try {
    const all = ((await qontoRequestAction.handler({ path: '/external_transfers' }, ctx('ws1'))).data as { external_transfers: Transfer[] }).external_transfers;
    assert.ok(all.length > 0, 'transfers present');
    const settledExpected = all.filter((t) => t.status === 'settled').length;
    const res = await qontoRequestAction.handler({ path: '/external_transfers', query: { status: 'settled' } }, ctx('ws1'));
    const settled = (res.data as { external_transfers: Transfer[] }).external_transfers;
    assert.equal(settled.length, settledExpected, 'status filter narrows');
    assert.ok(settled.every((t) => t.status === 'settled'));
  } finally {
    teardown();
  }
});

test('POST /external_transfers (write): moves funds; world mutates so a follow-up list reads it back', async () => {
  setup();
  try {
    const org = (await qontoRequestAction.handler({ path: '/organization' }, ctx('ws1'))).data as { organization: { bank_accounts: BankAccount[] } };
    const main = org.organization.bank_accounts.find((a) => a.main)!;
    const beforeCents = main.balance_cents;

    const bens = ((await qontoRequestAction.handler({ path: '/beneficiaries' }, ctx('ws1'))).data as { beneficiaries: Array<{ iban: string; name: string }> }).beneficiaries;
    const payee = bens[0];

    const created = (await qontoRequestAction.handler(
      {
        path: '/external_transfers',
        method: 'POST',
        body: {
          debit_iban: main.iban,
          external_transfers: [
            { amount: '4200.00', currency: 'EUR', credit_iban: payee.iban, credit_account_name: payee.name, reference: 'INV-TEST-001' },
          ],
        },
      },
      ctx('ws1'),
    )).data as { external_transfers: Transfer[] };
    assert.ok(Array.isArray(created.external_transfers) && created.external_transfers.length === 1, 'returns external_transfers array');
    const transfer = created.external_transfers[0];
    assert.equal(transfer.amount, '4200.00', 'amount echoed as a string in major units');
    assert.equal(transfer.amount_cents, 420000);
    assert.equal(transfer.currency, 'EUR');
    assert.equal(transfer.status, 'pending', 'a fresh transfer starts pending');
    assert.equal(transfer.credit_iban, payee.iban);

    // funds debited from the source account (world mutated via the wire)
    const orgAfter = (await qontoRequestAction.handler({ path: '/organization' }, ctx('ws1'))).data as { organization: { bank_accounts: BankAccount[] } };
    const mainAfter = orgAfter.organization.bank_accounts.find((a) => a.main)!;
    assert.equal(mainAfter.balance_cents, beforeCents - 420000, 'balance debited by the transfer amount');

    // and it appears in the transfers list
    const list = ((await qontoRequestAction.handler({ path: '/external_transfers' }, ctx('ws1'))).data as { external_transfers: Transfer[] }).external_transfers;
    assert.ok(list.some((t) => t.id === transfer.id), 'created transfer present in the list');
  } finally {
    teardown();
  }
});

test('error mapping: GET /transactions/:id on an unknown id makes the adapter throw not_found', async () => {
  setup();
  try {
    await assert.rejects(
      () => qontoRequestAction.handler({ path: '/transactions/transaction_does_not_exist' }, ctx('ws1')),
      (err: Error) => {
        assert.match(err.message, /not found|not_found/i, 'adapter surfaces the Qonto error detail');
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('error mapping: an unrecognized route returns the Qonto 404 error envelope', async () => {
  setup();
  try {
    await assert.rejects(
      () => qontoRequestAction.handler({ path: '/no_such_resource' }, ctx('ws1')),
      (err: Error) => {
        assert.match(err.message, /unrecognized|not found|not_found/i);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('auth: a missing/empty credential is rejected on the wire (401)', async () => {
  setup();
  try {
    await assert.rejects(
      () => qontoRequestAction.handler({ path: '/organization' }, {
        bindingId: 'b', workspaceId: 'ws', principalId: 'p',
        credential: { login: 'login', secretKey: '   ' },
      }),
      (err: Error) => {
        assert.ok(err instanceof Error, 'adapter throws on empty secret');
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('tenancy isolation: a transfer created in ws1 is invisible to ws2', async () => {
  setup();
  try {
    const org = (await qontoRequestAction.handler({ path: '/organization' }, ctx('ws1'))).data as { organization: { bank_accounts: BankAccount[] } };
    const main = org.organization.bank_accounts.find((a) => a.main)!;
    const bens = ((await qontoRequestAction.handler({ path: '/beneficiaries' }, ctx('ws1'))).data as { beneficiaries: Array<{ iban: string }> }).beneficiaries;

    const created = (await qontoRequestAction.handler(
      {
        path: '/external_transfers',
        method: 'POST',
        body: { debit_iban: main.iban, external_transfers: [{ amount: '99.00', currency: 'EUR', credit_iban: bens[0].iban, reference: 'WS1-ONLY' }] },
      },
      ctx('ws1'),
    )).data as { external_transfers: Transfer[] };
    const id = created.external_transfers[0].id;

    const ws2 = ((await qontoRequestAction.handler({ path: '/external_transfers' }, ctx('ws2'))).data as { external_transfers: Transfer[] }).external_transfers;
    assert.ok(!ws2.some((t) => t.id === id), "ws2 must NOT see ws1's new transfer");
  } finally {
    teardown();
  }
});
