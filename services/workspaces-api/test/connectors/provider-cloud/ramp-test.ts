// 🟣 PROVIDER-CLOUD — Ramp simulator proof.
//
// Runs the REAL Ramp adapter (real fetch client, real Bearer OAuth auth, real
// `error_v2` parse) against the ramp simulator. The adapter throws on a non-2xx
// or wrong-shaped reply, so a green run is the correctness gate. Covers:
// transactions list (read, {data,page} envelope + universe-coherent vendor spend),
// transactions single (read), cards list (read), users list (read), bills create
// (WRITE — bill pay, world mutation) + bills read-back, the 404 error shape, and
// per-workspace tenancy isolation.
//
// Run: cd services/workspaces-api && npx tsx --test test/connectors/provider-cloud/ramp-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { rampSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/ramp';
import { rampRequestAction } from '../../../src/modules/connectors/adapters/ramp/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://api.ramp.com';

const ctx = (ws: string): ConnectorActionContext => ({
  bindingId: 'b',
  workspaceId: 'ws',
  principalId: 'p',
  // The token goes on the wire verbatim as `Bearer <token>`; the mockToken body
  // carries `~ws~<id>~` so the simulator scopes the world per workspace.
  credential: { access_token: mockToken('rmp_tok', ws, 'ramp') },
});

function setup(): void {
  installInterceptor();
  registerSimulator(ORIGIN, rampSimulator);
}
function teardown(): void {
  uninstallInterceptor();
  clearWorlds();
}

type Page<T> = { data: T[]; page: { next: string | null } };

interface Txn {
  id: string; amount: number; currency_code: string; merchant_name: string;
  state: string; sk_category_name: string; user_transaction_time: string;
  card_holder: { department_name: string };
}

test('transactions list (read): real adapter parses {data,page} envelope; universe-coherent vendor spend present', async () => {
  setup();
  try {
    const res = await rampRequestAction.handler({ path: '/transactions', query: { page_size: 100 } }, ctx('ws1'));
    const data = res.data as Page<Txn>;
    assert.ok(Array.isArray(data.data) && data.data.length > 0, 'data array present');
    assert.ok('next' in data.page, 'page.next present (DeveloperAPINestedPage)');
    const t = data.data[0];
    assert.match(t.id, /^[0-9a-f-]{36}$/, 'uuid-shaped transaction id');
    assert.equal(t.currency_code, 'USD');
    assert.ok(typeof t.amount === 'number', 'amount is a MAJOR-unit number');
    // shared VENDORS universe: an AWS card charge ($1348.56 from typicalAmountCents).
    const aws = data.data.find((x) => x.merchant_name === 'AWS');
    assert.ok(aws, 'AWS vendor charge present (shared universe coherence)');
    assert.equal(aws!.amount, 1348.56, 'AWS amount = typicalAmountCents/100');
    // and a Figma SaaS charge
    assert.ok(data.data.some((x) => x.merchant_name === 'Figma' && x.amount === 49), 'Figma monthly $49 present');
  } finally {
    teardown();
  }
});

test('transactions list filtered by state (server-side query param) narrows results', async () => {
  setup();
  try {
    const all = (await rampRequestAction.handler({ path: '/transactions', query: { page_size: 100 } }, ctx('ws1'))).data as Page<Txn>;
    const clearedExpected = all.data.filter((t) => t.state === 'CLEARED').length;
    const res = await rampRequestAction.handler({ path: '/transactions', query: { state: 'CLEARED', page_size: 100 } }, ctx('ws1'));
    const cleared = (res.data as Page<Txn>).data;
    assert.ok(cleared.length > 0 && cleared.length === clearedExpected, 'state filter narrows to CLEARED');
    assert.ok(cleared.every((t) => t.state === 'CLEARED'));
  } finally {
    teardown();
  }
});

test('transactions single (read): fetch one transaction by id', async () => {
  setup();
  try {
    const list = (await rampRequestAction.handler({ path: '/transactions', query: { page_size: 5 } }, ctx('ws1'))).data as Page<Txn>;
    const target = list.data[0];
    const res = await rampRequestAction.handler({ path: `/transactions/${target.id}` }, ctx('ws1'));
    const txn = res.data as Txn;
    assert.equal(txn.id, target.id, 'single fetch returns the bare transaction object');
    assert.equal(txn.amount, target.amount);
  } finally {
    teardown();
  }
});

test('cards list (read): issued cards with spending_restrictions + real card states', async () => {
  setup();
  try {
    const res = await rampRequestAction.handler({ path: '/cards' }, ctx('ws1'));
    const cards = (res.data as Page<{ id: string; state: string; last_four: string; spending_restrictions: { amount: number; interval: string } }>).data;
    assert.ok(cards.length > 0, 'cards present');
    assert.ok(['ACTIVE', 'SUSPENDED', 'TERMINATED', 'CHIP_LOCKED', 'UNACTIVATED'].includes(cards[0].state), 'real card state enum');
    assert.match(cards[0].last_four, /^\d{4}$/, 'four-digit last_four');
    assert.ok(Number.isInteger(cards[0].spending_restrictions.amount), 'limit in minor units (cents)');
  } finally {
    teardown();
  }
});

test('users list (read): roster drawn from the Northwind universe (PEOPLE)', async () => {
  setup();
  try {
    const res = await rampRequestAction.handler({ path: '/users' }, ctx('ws1'));
    const users = (res.data as Page<{ id: string; email: string; first_name: string; role: string }>).data;
    assert.ok(users.length > 0, 'users present');
    // Jordan Lee (CEO) is the first seed person → BUSINESS_OWNER.
    const owner = users.find((u) => u.email === 'jordan@northwind.example');
    assert.ok(owner, 'Jordan Lee (seed CEO) is a Ramp user');
    assert.equal(owner!.role, 'BUSINESS_OWNER');
    assert.equal(owner!.first_name, 'Jordan');
  } finally {
    teardown();
  }
});

test('bills create (WRITE): bill pay mutates the world; read-back via list + single confirms', async () => {
  setup();
  try {
    // seeded bills exist before any write
    const before = (await rampRequestAction.handler({ path: '/bills' }, ctx('ws1'))).data as Page<{ id: string; vendor: { name: string | null } }>;
    assert.ok(before.data.length > 0, 'seeded universe bills present');
    assert.ok(before.data.some((b) => b.vendor.name === 'Figma'), 'Figma bill from shared VENDORS universe');

    const vendorId = 'vendor_acme_supplier';
    const created = (await rampRequestAction.handler(
      {
        path: '/bills',
        method: 'POST',
        body: {
          vendor_id: vendorId,
          invoice_currency: 'USD',
          invoice_number: 'INV-WRITE-001',
          line_items: [
            { amount: 120000, memo: 'Onboarding & Setup' },
            { amount: 9500, memo: 'Priority Support' },
          ],
        },
      },
      ctx('ws1'),
    )).data as { id: string; amount: { amount: number; currency_code: string }; vendor: { id: string }; status: { status: string }; line_items: unknown[] };

    assert.match(created.id, /^[0-9a-f-]{36}$/, 'created bill has a uuid-shaped id');
    assert.equal(created.amount.amount, 129500, 'bill total = SUM of line_items (minor units)');
    assert.equal(created.amount.currency_code, 'USD');
    assert.equal(created.vendor.id, vendorId);
    assert.equal(created.status.status, 'OPEN');
    assert.equal(created.line_items.length, 2);

    // read it back via list (world mutated through the wire)
    const after = (await rampRequestAction.handler({ path: '/bills' }, ctx('ws1'))).data as Page<{ id: string }>;
    assert.ok(after.data.some((b) => b.id === created.id), 'created bill present in list read-back');
    assert.equal(after.data.length, before.data.length + 1, 'exactly one new bill');

    // and via single fetch
    const single = (await rampRequestAction.handler({ path: `/bills/${created.id}` }, ctx('ws1'))).data as { id: string; amount: { amount: number } };
    assert.equal(single.id, created.id, 'single fetch reads the new bill back');
    assert.equal(single.amount.amount, 129500);
  } finally {
    teardown();
  }
});

test('error mapping: GET an unknown transaction id makes the real adapter throw (404 error_v2)', async () => {
  setup();
  try {
    await assert.rejects(
      () => rampRequestAction.handler({ path: '/transactions/00000000-0000-4000-a000-000000000000' }, ctx('ws1')),
      (err: Error) => {
        // parseRampResponse builds the message from error_v2.message.
        assert.match(err.message, /no transaction found/i);
        assert.equal((err as Error & { status?: number }).status, 404);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('tenancy isolation: a bill created in ws1 is invisible to ws2', async () => {
  setup();
  try {
    const created = (await rampRequestAction.handler(
      {
        path: '/bills',
        method: 'POST',
        body: { vendor_id: 'vendor_ws1_only', invoice_currency: 'USD', line_items: [{ amount: 9999, memo: 'ws1 only' }] },
      },
      ctx('ws1'),
    )).data as { id: string };

    const ws2 = (await rampRequestAction.handler({ path: '/bills' }, ctx('ws2'))).data as Page<{ id: string }>;
    assert.ok(!ws2.data.some((b) => b.id === created.id), "ws2 must NOT see ws1's new bill");
  } finally {
    teardown();
  }
});
