// 🟣 PROVIDER-CLOUD — Lemon Squeezy simulator proof.
//
// Runs the REAL lemon_squeezy adapter (the generic REST-passthrough action + its
// thin fetch client with Bearer auth + parseLsResponse) against the lemon_squeezy
// simulator. The client builds https://api.lemonsqueezy.com/v1{path}, sends Bearer +
// accept:application/vnd.api+json, and parseLsResponse throws on non-2xx (reading
// errors[].detail). So a green run is the correctness gate: a wrong-shaped JSON:API
// reply makes the real adapter throw. Covers: GET /orders (JSON:API list doc with
// meta.page + universe-coherent MoR orders), GET /orders/:id (single doc),
// GET /subscriptions (+ filter[status]), GET /customers, GET /customers/:id (portal
// url), GET /stores, POST /refunds (write → order mutates → follow-up read reflects
// it), DELETE /subscriptions/:id (cancel write), the 401 auth shape, the 404 error
// shape, and per-workspace tenancy isolation.
//
// Run: cd services/workspaces-api && npx tsx --test test/connectors/provider-cloud/lemon_squeezy-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { lemon_squeezySimulator } from '../../../src/modules/connectors/provider-cloud/simulators/lemon_squeezy';
import { lemonSqueezyRequestAction } from '../../../src/modules/connectors/adapters/lemon_squeezy/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://api.lemonsqueezy.com';

// The credential is { apiKey }; the client puts `Bearer <apiKey>` on the wire.
// mockToken(...) embeds `~ws~<id>~lemon_squeezy` in the apiKey so the simulator
// scopes its world per workspace via reqWorkspace.
const ctx = (ws: string): ConnectorActionContext => ({
  bindingId: 'b',
  workspaceId: 'ws',
  principalId: 'p',
  credential: { apiKey: mockToken('lstk', ws, 'lemon_squeezy') },
});

function setup(): void {
  installInterceptor();
  registerSimulator(ORIGIN, lemon_squeezySimulator);
}
function teardown(): void {
  uninstallInterceptor();
  clearWorlds();
}

// JSON:API shapes the adapter returns verbatim.
interface Resource<A> {
  type: string;
  id: string;
  attributes: A;
  relationships: Record<string, { links: { related: string; self: string } }>;
  links: { self: string };
}
interface ListDoc<A> {
  jsonapi: { version: string };
  links: { first: string; last: string };
  meta: { page: { currentPage: number; from: number; lastPage: number; perPage: number; to: number; total: number } };
  data: Resource<A>[];
}
interface SingleDoc<A> { jsonapi: { version: string }; links: { self: string }; data: Resource<A>; }

interface OrderAttrs { status: string; total: number; total_formatted: string; refunded: boolean; refunded_amount: number; user_email: string; currency: string; }
interface SubAttrs { status: string; cancelled: boolean; renews_at: string | null; ends_at: string | null; product_name: string; urls: { customer_portal: string }; }
interface CustomerAttrs { name: string; email: string; status: string; urls: { customer_portal: string | null }; total_revenue_currency: number; }
interface StoreAttrs { name: string; currency: string; total_revenue: number; }
interface RefundAttrs { order_id: number; amount: number; status: string; amount_formatted: string; }

test('GET /orders (read): the real adapter parses a JSON:API list doc; resources have type/id/attributes; meta.page present', async () => {
  setup();
  try {
    const res = await lemonSqueezyRequestAction.handler({ path: '/orders' }, ctx('ws1'));
    const doc = res.data as ListDoc<OrderAttrs>;
    assert.equal(doc.jsonapi.version, '1.0', 'JSON:API version envelope present');
    assert.ok(Array.isArray(doc.data) && doc.data.length > 0, 'orders present');
    assert.equal(doc.meta.page.total, doc.data.length, 'meta.page.total matches data length');
    const o = doc.data[0];
    assert.equal(o.type, 'orders', 'resource type=orders');
    assert.equal(typeof o.id, 'string', 'id is a numeric string');
    assert.ok(o.relationships.customer && o.relationships.customer.links.related.length > 0, 'relationships.customer.links present');
    assert.equal(typeof o.attributes.total, 'number', 'money is integer cents');
    assert.match(o.attributes.total_formatted, /^\$\d+\.\d{2}$/, '*_formatted is a $-string');
  } finally {
    teardown();
  }
});

test('GET /orders filter[status]=paid narrows results (server-side filter)', async () => {
  setup();
  try {
    const all = (await lemonSqueezyRequestAction.handler({ path: '/orders' }, ctx('ws1'))).data as ListDoc<OrderAttrs>;
    const paidExpected = all.data.filter((o) => o.attributes.status === 'paid').length;
    const res = await lemonSqueezyRequestAction.handler({ path: '/orders', query: { 'filter[status]': 'paid' } }, ctx('ws1'));
    const doc = res.data as ListDoc<OrderAttrs>;
    assert.ok(doc.data.length > 0 && doc.data.length === paidExpected, 'filter[status]=paid narrows results');
    assert.ok(doc.data.every((o) => o.attributes.status === 'paid'));
  } finally {
    teardown();
  }
});

test('universe coherence: a Merchant-of-Record order total (cents) equals a canonical AR invoice amount', async () => {
  setup();
  try {
    const doc = (await lemonSqueezyRequestAction.handler({ path: '/orders' }, ctx('ws1'))).data as ListDoc<OrderAttrs>;
    // INV-2001 Acme = $4,800 = 480000 cents; appended as a paid MoR order.
    const inv2001 = doc.data.find((o) => o.attributes.total === 480000 && o.attributes.status === 'paid');
    assert.ok(inv2001, 'an MoR order for the canonical INV-2001 amount ($4,800) is present');
    assert.equal(inv2001!.attributes.total_formatted, '$4800.00');
    assert.equal(inv2001!.attributes.user_email, 'ap@acme.io', 'buyer is the universe Acme contact');
  } finally {
    teardown();
  }
});

test('GET /orders/:id (read): single-resource JSON:API doc', async () => {
  setup();
  try {
    const list = (await lemonSqueezyRequestAction.handler({ path: '/orders' }, ctx('ws1'))).data as ListDoc<OrderAttrs>;
    const target = list.data[0];
    const res = await lemonSqueezyRequestAction.handler({ path: `/orders/${target.id}` }, ctx('ws1'));
    const doc = res.data as SingleDoc<OrderAttrs>;
    assert.equal(doc.data.id, target.id, 'find returns the same order');
    assert.equal(doc.data.type, 'orders');
    assert.equal(doc.data.attributes.total, target.attributes.total);
    assert.match(doc.links.self, /\/v1\/orders\//, 'document self link present');
  } finally {
    teardown();
  }
});

test('GET /subscriptions (read) + filter[status]=active narrows; resources are JSON:API', async () => {
  setup();
  try {
    const all = (await lemonSqueezyRequestAction.handler({ path: '/subscriptions' }, ctx('ws1'))).data as ListDoc<SubAttrs>;
    assert.ok(all.data.length > 0, 'subscriptions present');
    const activeExpected = all.data.filter((s) => s.attributes.status === 'active').length;
    const res = await lemonSqueezyRequestAction.handler({ path: '/subscriptions', query: { 'filter[status]': 'active' } }, ctx('ws1'));
    const doc = res.data as ListDoc<SubAttrs>;
    assert.equal(doc.data.length, activeExpected, 'filter[status]=active narrows');
    assert.ok(doc.data.every((s) => s.attributes.status === 'active'));
  } finally {
    teardown();
  }
});

test('GET /customers + GET /customers/:id (read): customer-portal url present on the resource', async () => {
  setup();
  try {
    const list = (await lemonSqueezyRequestAction.handler({ path: '/customers' }, ctx('ws1'))).data as ListDoc<CustomerAttrs>;
    assert.ok(list.data.length > 0, 'customers present');
    const target = list.data[0];
    const res = await lemonSqueezyRequestAction.handler({ path: `/customers/${target.id}` }, ctx('ws1'));
    const doc = res.data as SingleDoc<CustomerAttrs>;
    assert.equal(doc.data.id, target.id);
    assert.equal(doc.data.type, 'customers');
    assert.match(doc.data.attributes.urls.customer_portal ?? '', /^https:\/\//, 'signed customer_portal url present');
  } finally {
    teardown();
  }
});

test('GET /stores (read): the storefront is the shared universe company in USD', async () => {
  setup();
  try {
    const doc = (await lemonSqueezyRequestAction.handler({ path: '/stores' }, ctx('ws1'))).data as ListDoc<StoreAttrs>;
    assert.ok(doc.data.length === 1, 'one store');
    assert.equal(doc.data[0].attributes.currency, 'USD');
    assert.equal(typeof doc.data[0].attributes.total_revenue, 'number', 'store revenue is integer cents');
  } finally {
    teardown();
  }
});

test('POST /refunds (write): refunds a paid order; the order mutates so a follow-up read reflects it', async () => {
  setup();
  try {
    // Pick a paid order.
    const orders = (await lemonSqueezyRequestAction.handler({ path: '/orders', query: { 'filter[status]': 'paid' } }, ctx('ws1'))).data as ListDoc<OrderAttrs>;
    const order = orders.data[0];
    const totalCents = order.attributes.total;

    const created = await lemonSqueezyRequestAction.handler(
      {
        path: '/refunds',
        method: 'POST',
        body: {
          data: {
            type: 'refunds',
            attributes: { amount: totalCents },
            relationships: { order: { data: { type: 'orders', id: order.id } } },
          },
        },
      },
      ctx('ws1'),
    );
    const refundDoc = created.data as SingleDoc<RefundAttrs>;
    assert.equal(refundDoc.data.type, 'refunds', 'returns a refunds resource');
    assert.equal(refundDoc.data.attributes.order_id, Number(order.id), 'refund references the order');
    assert.equal(refundDoc.data.attributes.amount, totalCents, 'full refund amount in cents');
    assert.equal(refundDoc.data.attributes.status, 'refunded');

    // The order now reads back as refunded (world mutated via the wire).
    const after = (await lemonSqueezyRequestAction.handler({ path: `/orders/${order.id}` }, ctx('ws1'))).data as SingleDoc<OrderAttrs>;
    assert.equal(after.data.attributes.status, 'refunded', 'order is now refunded');
    assert.equal(after.data.attributes.refunded, true);
    assert.equal(after.data.attributes.refunded_amount, totalCents);
  } finally {
    teardown();
  }
});

test('DELETE /subscriptions/:id (write): cancel sets status=cancelled, clears renews_at, sets ends_at; reads back cancelled', async () => {
  setup();
  try {
    // Find an active subscription.
    const active = (await lemonSqueezyRequestAction.handler({ path: '/subscriptions', query: { 'filter[status]': 'active' } }, ctx('ws1'))).data as ListDoc<SubAttrs>;
    const sub = active.data[0];
    const prevRenews = sub.attributes.renews_at;

    const res = await lemonSqueezyRequestAction.handler({ path: `/subscriptions/${sub.id}`, method: 'DELETE' }, ctx('ws1'));
    const doc = res.data as SingleDoc<SubAttrs>;
    assert.equal(doc.data.attributes.status, 'cancelled');
    assert.equal(doc.data.attributes.cancelled, true);
    assert.equal(doc.data.attributes.renews_at, null, 'renews_at cleared');
    assert.equal(doc.data.attributes.ends_at, prevRenews, 'ends_at = prior renews_at (end of paid period)');

    // Reads back cancelled.
    const after = (await lemonSqueezyRequestAction.handler({ path: `/subscriptions/${sub.id}` }, ctx('ws1'))).data as SingleDoc<SubAttrs>;
    assert.equal(after.data.attributes.status, 'cancelled', 'subscription reads back cancelled');
  } finally {
    teardown();
  }
});

test('error mapping: GET /orders/:id on an unknown id makes the adapter throw the LS error detail', async () => {
  setup();
  try {
    await assert.rejects(
      () => lemonSqueezyRequestAction.handler({ path: '/orders/99999999' }, ctx('ws1')),
      (err: Error) => {
        assert.match(err.message, /no order matches|not found/i, 'adapter surfaces the LS error detail');
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('error mapping: an unrecognized route returns the LS JSON:API 404 error document', async () => {
  setup();
  try {
    await assert.rejects(
      () => lemonSqueezyRequestAction.handler({ path: '/no_such_resource' }, ctx('ws1')),
      (err: Error) => {
        assert.match(err.message, /could not be found|not found/i);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('auth: a missing/empty apiKey is rejected on the wire (401)', async () => {
  setup();
  try {
    await assert.rejects(
      () => lemonSqueezyRequestAction.handler({ path: '/orders' }, {
        bindingId: 'b', workspaceId: 'ws', principalId: 'p',
        credential: { apiKey: '' },
      }),
      (err: Error) => {
        assert.ok(err instanceof Error, 'adapter throws on empty apiKey');
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('tenancy isolation: a refund in ws1 does not affect ws2 (each workspace has its own world)', async () => {
  setup();
  try {
    const orders = (await lemonSqueezyRequestAction.handler({ path: '/orders', query: { 'filter[status]': 'paid' } }, ctx('ws1'))).data as ListDoc<OrderAttrs>;
    const order = orders.data[0];
    await lemonSqueezyRequestAction.handler(
      {
        path: '/refunds',
        method: 'POST',
        body: { data: { type: 'refunds', attributes: {}, relationships: { order: { data: { type: 'orders', id: order.id } } } } },
      },
      ctx('ws1'),
    );

    const ws2 = (await lemonSqueezyRequestAction.handler({ path: `/orders/${order.id}` }, ctx('ws2'))).data as SingleDoc<OrderAttrs>;
    assert.equal(ws2.data.attributes.status, 'paid', "ws2's copy of the order is untouched (still paid)");
    assert.equal(ws2.data.attributes.refunded, false);
  } finally {
    teardown();
  }
});
