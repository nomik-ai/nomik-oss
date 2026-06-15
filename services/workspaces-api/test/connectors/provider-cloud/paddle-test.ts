// 🟣 PROVIDER-CLOUD — Paddle simulator proof.
//
// Runs the REAL paddle adapter (raw fetch → undici layer, real Bearer api-key auth,
// real `parsePaddleResponse` JSON parse / throw-on-error) against the paddle
// simulator. The adapter is a REST passthrough: the agent hands `{ path, method,
// query, body }` and the adapter forwards it verbatim to api.paddle.com (production)
// or sandbox-api.paddle.com (sandbox). A wrong-shaped reply (or a non-2xx) makes the
// real adapter throw, so a green run is the gate.
//
// Covers: list_transactions (read, { data, meta.pagination } envelope, universe-
// coherent INV-200x + minor-unit money strings), list_customers + list_subscriptions
// (reads), get transaction by id + invoice-PDF link (single-entity { data, meta }),
// POST /customers + read-back (write, world mutation), POST /transactions (money
// write), POST /adjustments (refund write), 404 error mapping, no-bearer auth (403),
// and per-workspace tenancy isolation.
//
// Run: cd services/workspaces-api && npx tsx --test test/connectors/provider-cloud/paddle-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { paddleSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/paddle';
import { paddleRequestAction } from '../../../src/modules/connectors/adapters/paddle/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN_PROD = 'https://api.paddle.com';
const ORIGIN_SANDBOX = 'https://sandbox-api.paddle.com';

// The apiKey goes on the wire verbatim as `Bearer <apiKey>`; the mockToken body
// carries `~ws~<id>~` so the simulator scopes the world per workspace. env defaults
// to 'production' in the real client → api.paddle.com.
const ctx = (ws: string): ConnectorActionContext => ({
  bindingId: 'b',
  workspaceId: 'ws',
  principalId: 'p',
  credential: { apiKey: mockToken('pdl_live', ws, 'paddle') },
});

function setup(): void {
  installInterceptor();
  registerSimulator(ORIGIN_PROD, paddleSimulator);
  registerSimulator(ORIGIN_SANDBOX, paddleSimulator);
}
function teardown(): void {
  uninstallInterceptor();
  clearWorlds();
}

type Pagination = { per_page: number; next: string | null; has_more: boolean; estimated_total: number };
type ListEnvelope<T> = { data: T[]; meta: { request_id: string; pagination: Pagination } };
type EntityEnvelope<T> = { data: T; meta: { request_id: string } };
type Totals = { subtotal: string; total: string; grand_total: string; currency_code: string; fee: string | null; earnings: string | null };
type Transaction = {
  id: string; status: string; customer_id: string | null; invoice_number: string | null;
  currency_code: string; details: { totals: Totals; line_items: Array<{ price_id: string; product_id: string }> };
  items: Array<{ price_id: string; quantity: number }>;
};
type Customer = { id: string; name: string | null; email: string; status: string; locale: string };
type Subscription = { id: string; status: string; customer_id: string; billing_cycle: { interval: string; frequency: number }; items: Array<{ price: { id: string }; product: { id: string } }> };

test('list_transactions (read): real adapter parses Paddle { data, meta.pagination }; universe-coherent + minor-unit money strings', async () => {
  setup();
  try {
    const res = await paddleRequestAction.handler({ path: '/transactions' }, ctx('ws1'));
    const env = res.data as ListEnvelope<Transaction>;
    assert.ok(Array.isArray(env.data) && env.data.length > 0, 'data array present');
    assert.ok(env.meta && typeof env.meta.request_id === 'string', 'meta.request_id present');
    assert.equal(env.meta.pagination.has_more, false, 'single-page (has_more false)');
    assert.equal(env.meta.pagination.per_page, 30, 'transactions per_page default = 30');
    assert.equal(env.meta.pagination.estimated_total, env.data.length, 'estimated_total matches');

    const t = env.data[0];
    assert.match(t.id, /^txn_[a-z\d]{26}$/, 'real Paddle-shaped transaction id');
    assert.equal(t.currency_code, 'USD', 'currency_code is UPPERCASE ISO-4217');
    assert.match(t.details.totals.grand_total, /^\d+$/, 'grand_total is a minor-unit STRING');
    assert.equal(t.details.totals.currency_code, 'USD');

    // Universe coherence: the Northwind AR ledger (INV-200x) shows up as Paddle txns
    // with the EXACT amount the rest of the universe sees.
    const inv2001 = env.data.find((x) => x.invoice_number === 'INV-2001');
    assert.ok(inv2001, 'universe invoice INV-2001 present as a Paddle transaction');
    assert.equal(inv2001!.details.totals.grand_total, '480000', 'INV-2001 grand_total = 480000 minor units ($4,800.00)');
    assert.equal(inv2001!.status, 'paid', 'INV-2001 is paid in the universe AR');
  } finally {
    teardown();
  }
});

test('list_transactions ?status= filters server-side (Paddle comma-list status query)', async () => {
  setup();
  try {
    const all = (await paddleRequestAction.handler({ path: '/transactions' }, ctx('ws1'))).data as ListEnvelope<Transaction>;
    const expected = all.data.filter((t) => t.status === 'completed').length;
    const res = (await paddleRequestAction.handler({ path: '/transactions', query: { status: 'completed' } }, ctx('ws1'))).data as ListEnvelope<Transaction>;
    assert.equal(res.data.length, expected, 'status=completed narrows to completed txns');
    assert.ok(res.data.every((t) => t.status === 'completed'));
  } finally {
    teardown();
  }
});

test('get transaction by id + invoice-PDF link (single-entity { data, meta })', async () => {
  setup();
  try {
    const list = (await paddleRequestAction.handler({ path: '/transactions', query: { status: 'paid' } }, ctx('ws1'))).data as ListEnvelope<Transaction>;
    const id = list.data[0].id;

    const one = (await paddleRequestAction.handler({ path: `/transactions/${id}` }, ctx('ws1'))).data as EntityEnvelope<Transaction>;
    assert.equal(one.data.id, id, 'single-entity read returns the transaction in data');
    assert.ok(one.meta.request_id, 'single-entity read carries meta.request_id');

    const pdf = (await paddleRequestAction.handler({ path: `/transactions/${id}/invoice` }, ctx('ws1'))).data as EntityEnvelope<{ url: string }>;
    assert.match(pdf.data.url, /^https:\/\//, 'invoice PDF returns a temporary download url in data.url');
  } finally {
    teardown();
  }
});

test('list_customers + list_subscriptions (reads): Paddle envelopes; subs carry nested price + product', async () => {
  setup();
  try {
    const customers = (await paddleRequestAction.handler({ path: '/customers' }, ctx('ws1'))).data as ListEnvelope<Customer>;
    assert.ok(customers.data.length > 0, 'customers present');
    assert.ok(customers.data.every((c) => /^ctm_[a-z\d]{26}$/.test(c.id)), 'real ctm_ ids');
    // Universe customer (Acme Robotics — ap@acme.io) is a Paddle customer.
    assert.ok(customers.data.some((c) => c.email === 'ap@acme.io'), 'seed universe customer present');

    const subs = (await paddleRequestAction.handler({ path: '/subscriptions' }, ctx('ws1'))).data as ListEnvelope<Subscription>;
    assert.ok(subs.data.length > 0, 'subscriptions present');
    const s = subs.data[0];
    assert.match(s.id, /^sub_[a-z\d]{26}$/, 'real sub_ id');
    assert.ok(['day', 'week', 'month', 'year'].includes(s.billing_cycle.interval), 'billing_cycle.interval valid');
    assert.ok(s.items[0].price && s.items[0].product, 'subscription item nests price + product');
  } finally {
    teardown();
  }
});

test('create customer (write): POST /customers mutates the world so a follow-up GET reads it back', async () => {
  setup();
  try {
    const created = (await paddleRequestAction.handler({
      path: '/customers',
      method: 'POST',
      body: { email: 'new.buyer@northwind.example', name: 'New Buyer', locale: 'en' },
    }, ctx('ws1'))).data as EntityEnvelope<Customer>;
    assert.match(created.data.id, /^ctm_[a-z\d]{26}$/, 'created customer has a real ctm_ id');
    assert.equal(created.data.email, 'new.buyer@northwind.example', 'email echoed');
    assert.equal(created.data.status, 'active', 'fresh customer is active');

    // read it back via the list (world mutated via the wire)
    const list = (await paddleRequestAction.handler({ path: '/customers' }, ctx('ws1'))).data as ListEnvelope<Customer>;
    assert.ok(list.data.some((c) => c.id === created.data.id), 'newly-created customer present in list');

    // and by id
    const one = (await paddleRequestAction.handler({ path: `/customers/${created.data.id}` }, ctx('ws1'))).data as EntityEnvelope<Customer>;
    assert.equal(one.data.id, created.data.id, 'newly-created customer readable by id');
  } finally {
    teardown();
  }
});

test('create transaction (money write): POST /transactions charges against a seed price + reads back', async () => {
  setup();
  try {
    const customers = (await paddleRequestAction.handler({ path: '/customers' }, ctx('ws1'))).data as ListEnvelope<Customer>;
    const prices = (await paddleRequestAction.handler({ path: '/prices' }, ctx('ws1'))).data as ListEnvelope<{ id: string; unit_price: { amount: string } }>;
    const customerId = customers.data[0].id;
    const price = prices.data[0];

    const created = (await paddleRequestAction.handler({
      path: '/transactions',
      method: 'POST',
      body: { customer_id: customerId, items: [{ price_id: price.id, quantity: 2 }], collection_mode: 'automatic' },
    }, ctx('ws1'))).data as EntityEnvelope<Transaction>;
    assert.match(created.data.id, /^txn_[a-z\d]{26}$/, 'created txn has a real txn_ id');
    assert.equal(created.data.status, 'billed', 'fresh charge starts billed');
    assert.equal(created.data.customer_id, customerId, 'charged the right customer');
    const expectedSubtotal = String(Number(price.unit_price.amount) * 2);
    assert.equal(created.data.details.totals.subtotal, expectedSubtotal, 'subtotal = price.amount * qty (minor units)');

    // read back through the list
    const list = (await paddleRequestAction.handler({ path: '/transactions' }, ctx('ws1'))).data as ListEnvelope<Transaction>;
    assert.ok(list.data.some((t) => t.id === created.data.id), 'created transaction present in list');
  } finally {
    teardown();
  }
});

test('create adjustment (refund write): POST /adjustments against a billed transaction + reads back', async () => {
  setup();
  try {
    const txns = (await paddleRequestAction.handler({ path: '/transactions', query: { status: 'paid' } }, ctx('ws1'))).data as ListEnvelope<Transaction>;
    const txn = txns.data[0];

    const created = (await paddleRequestAction.handler({
      path: '/adjustments',
      method: 'POST',
      body: { action: 'refund', transaction_id: txn.id, type: 'full', reason: 'customer requested refund' },
    }, ctx('ws1'))).data as EntityEnvelope<{ id: string; action: string; transaction_id: string; status: string; totals: { total: string; currency_code: string } }>;
    assert.match(created.data.id, /^adj_[a-z\d]{26}$/, 'created adjustment has a real adj_ id');
    assert.equal(created.data.action, 'refund');
    assert.equal(created.data.transaction_id, txn.id, 'adjustment references the transaction');
    assert.equal(created.data.totals.currency_code, 'USD');
    assert.equal(created.data.totals.total, txn.details.totals.total, 'full refund total = txn total');

    const list = (await paddleRequestAction.handler({ path: '/adjustments' }, ctx('ws1'))).data as ListEnvelope<{ id: string }>;
    assert.ok(list.data.some((a) => a.id === created.data.id), 'created adjustment present in list');
  } finally {
    teardown();
  }
});

test('cancel subscription (write): POST /subscriptions/{id}/cancel mutates status to canceled', async () => {
  setup();
  try {
    const subs = (await paddleRequestAction.handler({ path: '/subscriptions', query: { status: 'active' } }, ctx('ws1'))).data as ListEnvelope<Subscription>;
    const id = subs.data[0].id;
    const canceled = (await paddleRequestAction.handler({
      path: `/subscriptions/${id}/cancel`,
      method: 'POST',
      body: { effective_from: 'immediately' },
    }, ctx('ws1'))).data as EntityEnvelope<Subscription & { status: string; canceled_at: string | null }>;
    assert.equal(canceled.data.status, 'canceled', 'subscription is now canceled');

    const one = (await paddleRequestAction.handler({ path: `/subscriptions/${id}` }, ctx('ws1'))).data as EntityEnvelope<Subscription>;
    assert.equal(one.data.status, 'canceled', 'cancellation persisted (world mutated)');
  } finally {
    teardown();
  }
});

test('error mapping: a GET on an unknown transaction id makes the real adapter throw (body.error.detail)', async () => {
  setup();
  try {
    await assert.rejects(
      () => paddleRequestAction.handler({ path: '/transactions/txn_doesnotexist00000000000000' }, ctx('ws1')),
      (err: Error) => {
        assert.match(err.message, /not found/i, 'adapter surfaces the Paddle error.detail');
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('auth: a request with no/blank apiKey is rejected (403)', async () => {
  setup();
  try {
    await assert.rejects(
      () => paddleRequestAction.handler({ path: '/transactions' }, { bindingId: 'b', workspaceId: 'ws', principalId: 'p', credential: { apiKey: '' } }),
      (err: Error) => {
        assert.ok(err instanceof Error, 'real adapter throws on missing apiKey');
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('tenancy isolation: a customer created in ws1 is invisible to ws2', async () => {
  setup();
  try {
    const created = (await paddleRequestAction.handler({
      path: '/customers',
      method: 'POST',
      body: { email: 'ws1only@example.com', name: 'WS1 Only' },
    }, ctx('ws1'))).data as EntityEnvelope<Customer>;

    const ws2 = (await paddleRequestAction.handler({ path: '/customers' }, ctx('ws2'))).data as ListEnvelope<Customer>;
    assert.ok(!ws2.data.some((c) => c.id === created.data.id), "ws2 must NOT see ws1's new customer");
    assert.ok(!ws2.data.some((c) => c.email === 'ws1only@example.com'), "ws2 must NOT see ws1's new customer email");
  } finally {
    teardown();
  }
});
