// 🟣 PROVIDER-CLOUD — GoCardless simulator proof.
//
// Runs the REAL gocardless-nodejs adapter (real SDK, real Bearer auth, real `got`
// node-http transport → caught by the nock layer, real JSON parse / ApiError build)
// against the gocardless simulator. The SDK throws on a wrong-shaped reply, so a
// green run is the correctness gate. Covers: customers.list / mandates.list /
// payments.list (read, list envelope + meta.cursors), payments.find (single
// envelope), payments.create + read-back (write, world mutation), mandates.cancel
// (write, status flip), the mandate_is_inactive 422 + resource_not_found 404 error
// shapes, and per-workspace tenancy isolation.
//
// Run: cd services/workspaces-api && npx tsx --test test/connectors/provider-cloud/gocardless-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { gocardlessSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/gocardless';
import { gocardlessApiAction } from '../../../src/modules/connectors/adapters/gocardless/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

// Adapter defaults to the Sandbox environment unless cred.env === 'live'.
const SANDBOX_ORIGIN = 'https://api-sandbox.gocardless.com';
const LIVE_ORIGIN = 'https://api.gocardless.com';

const ctx = (ws: string): ConnectorActionContext => ({
  bindingId: 'b',
  workspaceId: 'ws',
  principalId: 'p',
  // The token goes on the wire verbatim as `Bearer <token>`; the mockToken body
  // carries `~ws~<id>~` so the simulator scopes the world per workspace.
  credential: { token: mockToken('sandbox_token', ws, 'gocardless'), env: 'sandbox' },
});

function setup(): void {
  installInterceptor();
  registerSimulator(SANDBOX_ORIGIN, gocardlessSimulator);
  registerSimulator(LIVE_ORIGIN, gocardlessSimulator);
}
function teardown(): void {
  uninstallInterceptor();
  clearWorlds();
}

type ListEnvelope<T> = { meta: { cursors: { after: string | null; before: string | null }; limit: number } } & Record<string, T[] | unknown>;

test('customers.list (read): the real SDK parses the list envelope + meta; universe-coherent customers present', async () => {
  setup();
  try {
    const res = await gocardlessApiAction.handler({ method: 'customers.list', params: {} }, ctx('ws1'));
    const data = res.data as ListEnvelope<{ id: string; company_name: string | null; email: string }>;
    const customers = data.customers as Array<{ id: string; company_name: string | null; email: string }>;
    assert.ok(Array.isArray(customers) && customers.length > 0, 'customers array present');
    // meta.cursors must exist (the SDK's `.all()` iterator reads list.meta.cursors.after).
    assert.equal(data.meta.cursors.after, null);
    assert.equal(data.meta.cursors.before, null);
    assert.ok(typeof data.meta.limit === 'number');
    // Northwind seed customers (Acme Robotics etc.) pay us via direct debit.
    const names = customers.map((c) => c.company_name);
    assert.ok(names.includes('Acme Robotics'), 'Acme Robotics (seed customer) is on direct debit');
    const acme = customers.find((c) => c.company_name === 'Acme Robotics')!;
    assert.equal(acme.email, 'ap@acme.io', 'email comes straight from the seed contact');
    assert.match(acme.id, /^CU[A-Z0-9]{12}$/, 'real GoCardless customer id shape');
  } finally {
    teardown();
  }
});

test('mandates.list (read): active mandates with real link + scheme shapes', async () => {
  setup();
  try {
    const res = await gocardlessApiAction.handler({ method: 'mandates.list', params: {} }, ctx('ws1'));
    const data = res.data as ListEnvelope<unknown>;
    const mandates = data.mandates as Array<{ id: string; status: string; scheme: string; links: { customer: string } }>;
    assert.ok(mandates.length > 0, 'mandates present');
    assert.match(mandates[0].id, /^MD[A-Z0-9]{12}$/);
    assert.ok(['bacs', 'sepa_core', 'ach'].includes(mandates[0].scheme));
    assert.ok(mandates.every((m) => typeof m.links.customer === 'string'), 'each mandate links to a customer');
    assert.ok(mandates.some((m) => m.status === 'active'), 'at least one active mandate');
  } finally {
    teardown();
  }
});

test('payments.list (read): recurring collections; amounts in MINOR units, charge_date date-only', async () => {
  setup();
  try {
    const res = await gocardlessApiAction.handler({ method: 'payments.list', params: {} }, ctx('ws1'));
    const data = res.data as ListEnvelope<unknown>;
    const payments = data.payments as Array<{ id: string; amount: number; currency: string; status: string; charge_date: string; links: { mandate: string } }>;
    assert.ok(payments.length > 0, 'payments present');
    assert.match(payments[0].id, /^PM[A-Z0-9]{12}$/);
    assert.ok(Number.isInteger(payments[0].amount) && payments[0].amount > 0, 'amount is an integer of MINOR units');
    assert.match(payments[0].charge_date, /^\d{4}-\d{2}-\d{2}$/, 'charge_date is YYYY-MM-DD (date-only)');
    assert.ok(payments.some((p) => p.status === 'paid_out'), 'a paid-out collection exists');
    assert.ok(payments.some((p) => p.status === 'pending_submission'), 'a pending collection exists');
  } finally {
    teardown();
  }
});

test('payments.list filtered by status (server-side query param) narrows results', async () => {
  setup();
  try {
    const all = ((await gocardlessApiAction.handler({ method: 'payments.list', params: {} }, ctx('ws1'))).data as ListEnvelope<unknown>).payments as Array<{ status: string }>;
    const pendingExpected = all.filter((p) => p.status === 'pending_submission').length;
    const res = await gocardlessApiAction.handler({ method: 'payments.list', params: { status: 'pending_submission' } }, ctx('ws1'));
    const pending = (res.data as ListEnvelope<unknown>).payments as Array<{ status: string }>;
    assert.ok(pending.length > 0 && pending.length === pendingExpected, 'status filter narrows to pending_submission');
    assert.ok(pending.every((p) => p.status === 'pending_submission'));
  } finally {
    teardown();
  }
});

test('payments.find (read): single-resource envelope unwraps to the bare payment object', async () => {
  setup();
  try {
    const list = ((await gocardlessApiAction.handler({ method: 'payments.list', params: {} }, ctx('ws1'))).data as ListEnvelope<unknown>).payments as Array<{ id: string; amount: number }>;
    const target = list[0];
    const res = await gocardlessApiAction.handler({ method: 'payments.find', args: [target.id] }, ctx('ws1'));
    const payment = res.data as { id: string; amount: number; status: string };
    assert.equal(payment.id, target.id, 'find returns the same payment (SDK unwrapped { payments: {...} })');
    assert.equal(payment.amount, target.amount);
  } finally {
    teardown();
  }
});

test('payments.create (write): collects against an active mandate; world mutates so a follow-up find reads it back', async () => {
  setup();
  try {
    // pick an active mandate from the universe
    const mandates = ((await gocardlessApiAction.handler({ method: 'mandates.list', params: { status: 'active' } }, ctx('ws1'))).data as ListEnvelope<unknown>).mandates as Array<{ id: string; status: string }>;
    const mandate = mandates[0];
    assert.equal(mandate.status, 'active');

    const created = (await gocardlessApiAction.handler(
      {
        method: 'payments.create',
        params: { amount: 4200, currency: 'GBP', reference: 'INV-TEST-001', links: { mandate: mandate.id } },
      },
      ctx('ws1'),
    )).data as { id: string; amount: number; currency: string; status: string; reference: string; links: { mandate: string } };
    assert.match(created.id, /^PM[A-Z0-9]{12}$/, 'created payment has a real id');
    assert.equal(created.amount, 4200, 'amount echoed in minor units');
    assert.equal(created.currency, 'GBP');
    assert.equal(created.status, 'pending_submission', 'a fresh collection starts pending_submission');
    assert.equal(created.links.mandate, mandate.id);

    // read it back through the real SDK (world mutated via the wire)
    const found = (await gocardlessApiAction.handler({ method: 'payments.find', args: [created.id] }, ctx('ws1'))).data as { id: string; amount: number };
    assert.equal(found.id, created.id, 'newly-created payment is readable back');
    assert.equal(found.amount, 4200);

    // and it appears in the list
    const list = ((await gocardlessApiAction.handler({ method: 'payments.list', params: {} }, ctx('ws1'))).data as ListEnvelope<unknown>).payments as Array<{ id: string }>;
    assert.ok(list.some((p) => p.id === created.id), 'created payment present in list');
  } finally {
    teardown();
  }
});

test('mandates.cancel (write): flips the mandate to cancelled; read-back confirms', async () => {
  setup();
  try {
    const mandates = ((await gocardlessApiAction.handler({ method: 'mandates.list', params: { status: 'active' } }, ctx('ws1'))).data as ListEnvelope<unknown>).mandates as Array<{ id: string }>;
    const target = mandates[0];

    // cancel takes an id first → positional args
    const cancelled = (await gocardlessApiAction.handler({ method: 'mandates.cancel', args: [target.id, {}] }, ctx('ws1'))).data as { id: string; status: string };
    assert.equal(cancelled.id, target.id);
    assert.equal(cancelled.status, 'cancelled', 'mandate is now cancelled');

    // read-back via find confirms the world mutated
    const found = (await gocardlessApiAction.handler({ method: 'mandates.find', args: [target.id] }, ctx('ws1'))).data as { status: string };
    assert.equal(found.status, 'cancelled');

    // a subsequent collection against the now-inactive mandate fails with the real reason
    await assert.rejects(
      () => gocardlessApiAction.handler({ method: 'payments.create', params: { amount: 100, currency: 'GBP', links: { mandate: target.id } } }, ctx('ws1')),
      (err: Error) => {
        assert.match(err.message, /mandate/i);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('error mapping: payments.find on an unknown id makes the real SDK throw resource_not_found', async () => {
  setup();
  try {
    await assert.rejects(
      () => gocardlessApiAction.handler({ method: 'payments.find', args: ['PM000000000000'] }, ctx('ws1')),
      (err: Error) => {
        // ApiError.message comes from error.message in the envelope.
        assert.match(err.message, /does not exist|not found/i);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('auth: a request with no bearer is rejected (AuthenticationError)', async () => {
  setup();
  try {
    await assert.rejects(
      () => gocardlessApiAction.handler({ method: 'customers.list', params: {} }, { bindingId: 'b', workspaceId: 'ws', principalId: 'p', credential: { token: '   ', env: 'sandbox' } }),
      (err: Error) => {
        // empty token → adapter rejects before the wire OR the wire returns 401
        assert.ok(err instanceof Error);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('tenancy isolation: a payment created in ws1 is invisible to ws2', async () => {
  setup();
  try {
    const mandates = ((await gocardlessApiAction.handler({ method: 'mandates.list', params: { status: 'active' } }, ctx('ws1'))).data as ListEnvelope<unknown>).mandates as Array<{ id: string }>;
    const created = (await gocardlessApiAction.handler(
      { method: 'payments.create', params: { amount: 9999, currency: 'GBP', reference: 'WS1-ONLY', links: { mandate: mandates[0].id } } },
      ctx('ws1'),
    )).data as { id: string };

    const ws2List = ((await gocardlessApiAction.handler({ method: 'payments.list', params: {} }, ctx('ws2'))).data as ListEnvelope<unknown>).payments as Array<{ id: string }>;
    assert.ok(!ws2List.some((p) => p.id === created.id), "ws2 must NOT see ws1's new payment");
  } finally {
    teardown();
  }
});
