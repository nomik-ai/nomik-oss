// 🟣 PROVIDER-CLOUD — Brex simulator proof.
//
// Runs the REAL brex adapter (raw fetch → undici layer, real Bearer OAuth auth,
// real `parseBrexResponse` JSON parse / throw-on-error) against the brex simulator.
// The adapter is a REST passthrough: the agent hands `{ path, method, query, body }`
// and the adapter forwards it verbatim to platform.brexapis.com. A wrong-shaped
// reply (or a non-2xx) makes the real adapter throw, so a green run is the gate.
//
// Covers: list_card_transactions (read, {items,next_cursor} page), list_card_accounts
// (read, BARE ARRAY), get_cash_account primary (read, bare object), list_users +
// list_cards (read, Team API pages), POST /v1/transfers + read-back (write, world
// mutation), 404 error mapping, no-bearer auth, and per-workspace tenancy isolation.
//
// Run: cd services/workspaces-api && npx tsx --test test/connectors/provider-cloud/brex-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { brexSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/brex';
import { brexRequestAction } from '../../../src/modules/connectors/adapters/brex/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://platform.brexapis.com';

// The access token goes on the wire verbatim as `Bearer <access_token>`; the
// mockToken body carries `~ws~<id>~` so the simulator scopes the world per workspace.
const ctx = (ws: string): ConnectorActionContext => ({
  bindingId: 'b',
  workspaceId: 'ws',
  principalId: 'p',
  credential: { access_token: mockToken('brex_at', ws, 'brex') },
});

function setup(): void {
  installInterceptor();
  registerSimulator(ORIGIN, brexSimulator);
}
function teardown(): void {
  uninstallInterceptor();
  clearWorlds();
}

type Page<T> = { items: T[]; next_cursor: string | null };
type Money = { amount: number; currency: string };

test('list_card_transactions (read): real adapter parses the {items,next_cursor} page; universe-coherent vendors + Money in cents', async () => {
  setup();
  try {
    const res = await brexRequestAction.handler({ path: '/v2/transactions/card/primary', query: { limit: 100 } }, ctx('ws1'));
    const page = res.data as Page<{ id: string; description: string; amount: Money; type: string; posted_at_date: string }>;
    assert.ok(Array.isArray(page.items) && page.items.length > 0, 'items array present');
    assert.ok('next_cursor' in page, 'next_cursor key present (cursor pagination)');
    const t = page.items[0];
    assert.match(t.id, /^txn_card_/, 'real Brex-shaped transaction id');
    assert.equal(t.amount.currency, 'USD');
    assert.ok(Number.isInteger(t.amount.amount), 'amount is integer MINOR units (cents)');
    // newest-first
    assert.ok(page.items.every((x, i) => i === 0 || page.items[i - 1].posted_at_date >= x.posted_at_date), 'sorted newest-first');
    // Universe coherence: a seed VENDOR (AWS / Figma / Slack / …) appears as a card charge.
    const descs = page.items.map((x) => x.description);
    assert.ok(descs.some((d) => ['AWS', 'Figma', 'Slack', 'LinkedIn Ads', 'Hetzner', 'Google Workspace'].includes(d)), 'seed vendor present as card spend');
    // PURCHASE debit is positive; REFUND/REWARDS_CREDIT is negative.
    assert.ok(page.items.some((x) => x.type === 'PURCHASE' && x.amount.amount > 0), 'a positive PURCHASE debit');
    assert.ok(page.items.some((x) => x.amount.amount < 0), 'a credit (negative amount)');
  } finally {
    teardown();
  }
});

test('posted_at_start query param narrows the card-transaction list server-side', async () => {
  setup();
  try {
    const all = (await brexRequestAction.handler({ path: '/v2/transactions/card/primary' }, ctx('ws1'))).data as Page<{ posted_at_date: string }>;
    // pick a cutoff that excludes the oldest rows
    const sorted = [...all.items].map((x) => x.posted_at_date).sort();
    const cutoff = sorted[Math.floor(sorted.length / 2)];
    const expected = all.items.filter((x) => x.posted_at_date >= cutoff).length;
    const res = await brexRequestAction.handler({ path: '/v2/transactions/card/primary', query: { posted_at_start: cutoff } }, ctx('ws1'));
    const narrowed = (res.data as Page<{ posted_at_date: string }>).items;
    assert.equal(narrowed.length, expected, 'posted_at_start filters to on/after the cutoff');
    assert.ok(narrowed.every((x) => x.posted_at_date >= cutoff));
  } finally {
    teardown();
  }
});

test('list_card_accounts (read): /v2/accounts/card returns a BARE ARRAY (not a page) of CardAccount', async () => {
  setup();
  try {
    const res = await brexRequestAction.handler({ path: '/v2/accounts/card' }, ctx('ws1'));
    const accounts = res.data as Array<{ id: string; status: string; current_balance: Money; account_limit: Money; current_statement_period: { start_date: string; end_date: string } }>;
    assert.ok(Array.isArray(accounts), 'bare array (real /v2/accounts/card shape)');
    assert.ok(accounts.length > 0);
    const a = accounts[0];
    assert.equal(a.status, 'ACTIVE');
    assert.equal(a.current_balance.currency, 'USD');
    assert.ok(Number.isInteger(a.account_limit.amount), 'account_limit is Money in cents');
    assert.match(a.current_statement_period.start_date, /^\d{4}-\d{2}-\d{2}$/, 'statement period dates are YYYY-MM-DD');
  } finally {
    teardown();
  }
});

test('get cash account (read): /v2/accounts/cash/primary returns the bare CashAccount object', async () => {
  setup();
  try {
    const res = await brexRequestAction.handler({ path: '/v2/accounts/cash/primary' }, ctx('ws1'));
    const acct = res.data as { id: string; name: string; status: string; primary: boolean; routing_number: string; current_balance: Money };
    assert.equal(acct.name, 'Brex Cash');
    assert.equal(acct.status, 'ACTIVE');
    assert.equal(acct.primary, true);
    assert.equal(acct.routing_number, '021000021');
    assert.equal(acct.current_balance.currency, 'USD');
  } finally {
    teardown();
  }
});

test('list_users + list_cards (read, Team API): pages of seed PEOPLE; cards owned by users', async () => {
  setup();
  try {
    const users = (await brexRequestAction.handler({ path: '/v2/users' }, ctx('ws1'))).data as Page<{ id: string; email: string; first_name: string; status: string }>;
    assert.ok(users.items.length > 0, 'users present');
    assert.ok(users.items.some((u) => u.email === 'jordan@northwind.example'), 'seed person (Jordan Lee) is a Brex user');
    assert.ok(users.items.every((u) => u.status === 'ACTIVE'));

    const cards = (await brexRequestAction.handler({ path: '/v2/cards' }, ctx('ws1'))).data as Page<{ id: string; owner: { type: string; user_id: string }; last_four: string; status: string }>;
    assert.ok(cards.items.length > 0, 'cards present');
    const userIds = new Set(users.items.map((u) => u.id));
    assert.ok(cards.items.every((c) => c.owner.type === 'USER' && userIds.has(c.owner.user_id)), 'each card is owned by a real user');
    assert.ok(cards.items.every((c) => /^\d{4}$/.test(c.last_four)), 'last_four is 4 digits');
  } finally {
    teardown();
  }
});

test('create transfer (write): POST /v1/transfers mutates the world so a follow-up GET reads it back', async () => {
  setup();
  try {
    const created = (await brexRequestAction.handler({
      path: '/v1/transfers',
      method: 'POST',
      body: { amount: { amount: 480_000, currency: 'USD' }, counterparty: { type: 'EXTERNAL', id: 'cpt_acme' }, description: 'Pay AWS invoice', payment_type: 'ACH' },
    }, ctx('ws1'))).data as { id: string; amount: Money; status: string; description: string; counterparty: { id: string | null } };
    assert.match(created.id, /^xfer_/, 'created transfer has a real id');
    assert.equal(created.amount.amount, 480_000, 'amount echoed in minor units');
    assert.equal(created.amount.currency, 'USD');
    assert.equal(created.status, 'PROCESSING', 'a fresh transfer starts PROCESSING');
    assert.equal(created.counterparty.id, 'cpt_acme');

    // read it back through the real adapter (world mutated via the wire)
    const found = (await brexRequestAction.handler({ path: `/v1/transfers/${created.id}` }, ctx('ws1'))).data as { id: string; amount: Money };
    assert.equal(found.id, created.id, 'newly-created transfer is readable back');
    assert.equal(found.amount.amount, 480_000);

    // and it appears in the list
    const list = (await brexRequestAction.handler({ path: '/v1/transfers' }, ctx('ws1'))).data as Page<{ id: string }>;
    assert.ok(list.items.some((x) => x.id === created.id), 'created transfer present in list');
  } finally {
    teardown();
  }
});

test('classifyAmount: the real adapter extracts the spend from a POST /v1/transfers (mandate metering)', () => {
  const amount = brexRequestAction.classifyAmount?.({
    path: '/v1/transfers',
    method: 'POST',
    body: { amount: { amount: 700, currency: 'USD' }, counterparty: { id: 'cpt_x' } },
  } as never);
  assert.ok(amount, 'classifyAmount returned a spend for a transfer');
  assert.equal(amount!.amount, 7, 'fromMinor: 700 cents → $7.00');
  assert.equal(amount!.currency, 'USD');
  assert.equal(amount!.payee, 'cpt_x');
});

test('error mapping: a GET on an unknown transfer id makes the real adapter throw (body.message)', async () => {
  setup();
  try {
    await assert.rejects(
      () => brexRequestAction.handler({ path: '/v1/transfers/xfer_does_not_exist' }, ctx('ws1')),
      (err: Error) => {
        assert.match(err.message, /not found/i, 'adapter surfaces the Brex error message');
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('auth: a request with no/blank access token is rejected', async () => {
  setup();
  try {
    await assert.rejects(
      () => brexRequestAction.handler({ path: '/v2/users' }, { bindingId: 'b', workspaceId: 'ws', principalId: 'p', credential: { access_token: '' } }),
      (err: Error) => {
        assert.ok(err instanceof Error);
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
    const created = (await brexRequestAction.handler({
      path: '/v1/transfers',
      method: 'POST',
      body: { amount: { amount: 9999, currency: 'USD' }, counterparty: { type: 'EXTERNAL', id: 'cpt_ws1only' } },
    }, ctx('ws1'))).data as { id: string };

    const ws2 = (await brexRequestAction.handler({ path: '/v1/transfers' }, ctx('ws2'))).data as Page<{ id: string }>;
    assert.ok(!ws2.items.some((x) => x.id === created.id), "ws2 must NOT see ws1's new transfer");
  } finally {
    teardown();
  }
});
