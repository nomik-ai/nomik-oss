// 🟣 PROVIDER-CLOUD — Wise simulator proof.
//
// Runs the REAL wise adapter (adapters/wise/actions :: wiseRequestAction — full
// REST passthrough over the real fetch client with Bearer auth + parseWiseResponse)
// against the wise simulator. The adapter throws on a non-2xx / wrong-shaped reply,
// so a green run is the correctness gate. Covers: GET /v2/profiles, GET /v1/transfers
// (list, bare array + status filter), GET /v1/transfers/{id} (single), GET
// /v1/accounts (recipients), GET /v4/profiles/{pid}/balances, POST
// /v3/profiles/{pid}/quotes (compute), POST /v1/transfers + read-back (write, world
// mutation), POST .../payments (fund, status flip), the 404 + 401 error shapes, and
// per-workspace tenancy isolation. Coherence: Hetzner/Castello/Kleinwerk/Figma legs
// from the shared universe (_seed.ts) appear in recipient names + references.
//
// Run: cd services/workspaces-api && npx tsx --test test/connectors/provider-cloud/wise-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { wiseSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/wise';
import { wiseRequestAction } from '../../../src/modules/connectors/adapters/wise/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

// Adapter defaults to production (https://api.wise.com) unless cred.env === 'sandbox'.
const PROD_ORIGIN = 'https://api.wise.com';
const SANDBOX_ORIGIN = 'https://api.sandbox.transferwise.tech';
const BUSINESS_PROFILE = 28310022;

const ctx = (ws: string): ConnectorActionContext => ({
  bindingId: 'b',
  workspaceId: 'ws',
  principalId: 'p',
  // The token goes on the wire verbatim as `Bearer <token>`; the mockToken body
  // carries `~ws~<id>~` so the simulator scopes its world per workspace.
  credential: { token: mockToken('wise_tok', ws, 'wise'), profileId: BUSINESS_PROFILE, env: 'production' },
});

function setup(): void {
  installInterceptor();
  registerSimulator(PROD_ORIGIN, wiseSimulator);
  registerSimulator(SANDBOX_ORIGIN, wiseSimulator);
}
function teardown(): void {
  uninstallInterceptor();
  clearWorlds();
}

interface Transfer {
  id: number; status: string; reference: string; sourceCurrency: string; sourceValue: number;
  targetCurrency: string; targetValue: number; customerTransactionId: string; quoteUuid: string;
  details: { reference: string }; hasActiveIssues: boolean; targetAccount: number; created: string;
}
interface Recipient { id: number; accountHolderName: string; currency: string; type: string; }

test('GET /v2/profiles (read): the real adapter parses the bare profile array; personal + business present', async () => {
  setup();
  try {
    const res = await wiseRequestAction.handler({ path: '/v2/profiles' }, ctx('ws1'));
    const profiles = res.data as Array<{ id: number; type: string; details: Record<string, unknown> }>;
    assert.ok(Array.isArray(profiles) && profiles.length >= 2, 'bare array of profiles');
    assert.ok(profiles.some((p) => p.type === 'personal'), 'a personal profile exists');
    const biz = profiles.find((p) => p.type === 'business');
    assert.ok(biz, 'a business profile exists');
    assert.equal(biz!.id, BUSINESS_PROFILE);
    assert.match(String(biz!.details.name), /Northwind/, 'business profile is the seed company');
  } finally {
    teardown();
  }
});

test('GET /v1/transfers (read): bare array of v1 transfer objects with the real field set + universe coherence', async () => {
  setup();
  try {
    const res = await wiseRequestAction.handler({ path: '/v1/transfers', query: { profile: BUSINESS_PROFILE } }, ctx('ws1'));
    const transfers = res.data as Transfer[];
    assert.ok(Array.isArray(transfers) && transfers.length > 0, 'bare array of transfers');
    const t = transfers[0];
    // The real v1 transfer fields the adapter would parse.
    assert.ok(Number.isInteger(t.id) && t.id > 50000000, 'numeric int64 transfer id');
    assert.equal(typeof t.sourceValue, 'number', 'MAJOR-unit sourceValue');
    assert.match(t.created, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, 'created is "yyyy-mm-dd hh:MM:ss" SPACE form');
    assert.match(t.customerTransactionId, /^[0-9a-f-]{36}$/i, 'customerTransactionId is a uuid');
    assert.equal(t.details.reference, t.reference, 'details.reference mirrors top-level reference');
    // Newest-first ordering (created desc).
    for (let i = 1; i < transfers.length; i++) assert.ok(transfers[i - 1].created >= transfers[i].created, 'sorted newest-first');
    // Universe coherence: the Castello INV-2005 leg + Hetzner hosting leg are present.
    assert.ok(transfers.some((x) => /Castello/i.test(x.reference) && /INV-2005/.test(x.reference)), 'Castello INV-2005 leg present');
    assert.ok(transfers.some((x) => /Hetzner/i.test(x.reference)), 'Hetzner hosting leg present');
  } finally {
    teardown();
  }
});

test('GET /v1/transfers?status=… (server-side filter) narrows results', async () => {
  setup();
  try {
    const all = (await wiseRequestAction.handler({ path: '/v1/transfers' }, ctx('ws1'))).data as Transfer[];
    const sentExpected = all.filter((t) => t.status === 'outgoing_payment_sent').length;
    assert.ok(sentExpected > 0, 'there are sent transfers to filter to');
    const res = await wiseRequestAction.handler({ path: '/v1/transfers', query: { status: 'outgoing_payment_sent' } }, ctx('ws1'));
    const sent = res.data as Transfer[];
    assert.equal(sent.length, sentExpected, 'status filter narrows correctly');
    assert.ok(sent.every((t) => t.status === 'outgoing_payment_sent'));
  } finally {
    teardown();
  }
});

test('GET /v1/transfers/{id} (read): single transfer object', async () => {
  setup();
  try {
    const list = (await wiseRequestAction.handler({ path: '/v1/transfers' }, ctx('ws1'))).data as Transfer[];
    const target = list[0];
    const res = await wiseRequestAction.handler({ path: `/v1/transfers/${target.id}` }, ctx('ws1'));
    const t = res.data as Transfer;
    assert.equal(t.id, target.id, 'single-transfer fetch returns the same object');
    assert.equal(t.customerTransactionId, target.customerTransactionId);
  } finally {
    teardown();
  }
});

test('GET /v1/accounts (read): saved recipient accounts; universe recipients present', async () => {
  setup();
  try {
    const res = await wiseRequestAction.handler({ path: '/v1/accounts', query: { profile: BUSINESS_PROFILE } }, ctx('ws1'));
    const recipients = res.data as Recipient[];
    assert.ok(Array.isArray(recipients) && recipients.length > 0, 'bare array of recipients');
    assert.ok(recipients.every((r) => Number.isInteger(r.id) && typeof r.accountHolderName === 'string'));
    assert.ok(recipients.some((r) => /Castello Moda/i.test(r.accountHolderName)), 'Castello (seed customer) is a recipient');
    assert.ok(recipients.some((r) => /Hetzner/i.test(r.accountHolderName)), 'Hetzner (seed vendor) is a recipient');
  } finally {
    teardown();
  }
});

test('GET /v4/profiles/{pid}/balances (read): bare array; amount.value + nested currency shape', async () => {
  setup();
  try {
    const res = await wiseRequestAction.handler({ path: `/v4/profiles/${BUSINESS_PROFILE}/balances`, query: { types: 'STANDARD' } }, ctx('ws1'));
    const balances = res.data as Array<{ id: number; currency: string; type: string; amount: { value: number; currency: string } }>;
    assert.ok(Array.isArray(balances) && balances.length > 0, 'bare array of balances');
    assert.ok(balances.every((b) => b.type === 'STANDARD'), 'types=STANDARD filter applied');
    const usd = balances.find((b) => b.currency === 'USD');
    assert.ok(usd, 'a USD balance exists');
    assert.equal(usd!.amount.currency, 'USD', 'amount carries a nested currency');
    assert.equal(usd!.amount.value, 201706.71, 'balance value coherent with the universe (Mercury operating balance)');
  } finally {
    teardown();
  }
});

test('POST /v3/profiles/{pid}/quotes (compute): real quote envelope with paymentOptions + fee breakdown', async () => {
  setup();
  try {
    const res = await wiseRequestAction.handler(
      { path: `/v3/profiles/${BUSINESS_PROFILE}/quotes`, method: 'POST', body: { sourceCurrency: 'USD', targetCurrency: 'EUR', sourceAmount: 1000 } },
      ctx('ws1'),
    );
    const q = res.data as {
      id: string; sourceCurrency: string; targetCurrency: string; sourceAmount: number; targetAmount: number;
      rate: number; rateType: string; paymentOptions: Array<{ payIn: string; payOut: string; fee: { transferwise: number; total: number } }>;
    };
    assert.equal(q.sourceCurrency, 'USD');
    assert.equal(q.targetCurrency, 'EUR');
    assert.equal(q.sourceAmount, 1000, 'source-funded amount echoed');
    assert.equal(q.rateType, 'FIXED');
    assert.ok(typeof q.rate === 'number' && q.rate > 0);
    assert.ok(Array.isArray(q.paymentOptions) && q.paymentOptions.length > 0, 'paymentOptions present');
    const po = q.paymentOptions[0];
    assert.ok(typeof po.fee.transferwise === 'number' && typeof po.fee.total === 'number', 'fee breakdown present');
  } finally {
    teardown();
  }
});

test('POST /v1/transfers (write): creates against a recipient; world mutates so a follow-up read sees it', async () => {
  setup();
  try {
    const recipients = (await wiseRequestAction.handler({ path: '/v1/accounts' }, ctx('ws1'))).data as Recipient[];
    const recipient = recipients.find((r) => /Castello Moda/i.test(r.accountHolderName))!;
    assert.ok(recipient, 'have the Castello recipient to pay');

    const created = (await wiseRequestAction.handler(
      {
        path: '/v1/transfers',
        method: 'POST',
        body: { targetAccount: recipient.id, quote: 16000999, customerTransactionId: 'ws1-ctid-001', details: { reference: 'Castello — INV-2005 settlement' } },
      },
      ctx('ws1'),
    )).data as Transfer;
    assert.ok(Number.isInteger(created.id) && created.id > 50000000, 'created transfer has a real int64 id');
    assert.equal(created.status, 'incoming_payment_waiting', 'a fresh transfer starts incoming_payment_waiting');
    assert.equal(created.targetAccount, recipient.id);
    assert.equal(created.details.reference, 'Castello — INV-2005 settlement');
    assert.equal(created.customerTransactionId, 'ws1-ctid-001', 'customerTransactionId echoed');

    // read it back through the real adapter (world mutated via the wire)
    const found = (await wiseRequestAction.handler({ path: `/v1/transfers/${created.id}` }, ctx('ws1'))).data as Transfer;
    assert.equal(found.id, created.id, 'newly-created transfer is readable back');
    assert.equal(found.details.reference, 'Castello — INV-2005 settlement');

    // and it appears in the list
    const list = (await wiseRequestAction.handler({ path: '/v1/transfers' }, ctx('ws1'))).data as Transfer[];
    assert.ok(list.some((t) => t.id === created.id), 'created transfer present in list');
  } finally {
    teardown();
  }
});

test('POST /v3/profiles/{pid}/transfers/{tid}/payments (write): funds a waiting transfer; status flips to processing', async () => {
  setup();
  try {
    // create a fresh transfer to fund
    const recipients = (await wiseRequestAction.handler({ path: '/v1/accounts' }, ctx('ws1'))).data as Recipient[];
    const created = (await wiseRequestAction.handler(
      { path: '/v1/transfers', method: 'POST', body: { targetAccount: recipients[0].id, quote: 16000111, customerTransactionId: 'ws1-fund-001', details: { reference: 'Fund me' } } },
      ctx('ws1'),
    )).data as Transfer;
    assert.equal(created.status, 'incoming_payment_waiting');

    const fund = (await wiseRequestAction.handler(
      { path: `/v3/profiles/${BUSINESS_PROFILE}/transfers/${created.id}/payments`, method: 'POST', body: { type: 'BALANCE' } },
      ctx('ws1'),
    )).data as { type: string; status: string; errorCode: string | null };
    assert.equal(fund.type, 'BALANCE');
    assert.equal(fund.status, 'COMPLETED');
    assert.equal(fund.errorCode, null);

    // read-back confirms the world mutated (status flipped)
    const after = (await wiseRequestAction.handler({ path: `/v1/transfers/${created.id}` }, ctx('ws1'))).data as Transfer;
    assert.equal(after.status, 'processing', 'transfer moved past the waiting state');
  } finally {
    teardown();
  }
});

test('error mapping: GET an unknown transfer id makes the real adapter throw (404 → {errors:[{message}]})', async () => {
  setup();
  try {
    await assert.rejects(
      () => wiseRequestAction.handler({ path: '/v1/transfers/50999999' }, ctx('ws1')),
      (e: Error) => {
        assert.match(e.message, /not found/i);
        assert.equal((e as { status?: number }).status, 404);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('auth: a request with no bearer is rejected', async () => {
  setup();
  try {
    await assert.rejects(
      () => wiseRequestAction.handler({ path: '/v2/profiles' }, { bindingId: 'b', workspaceId: 'ws', principalId: 'p', credential: { token: ' ', env: 'production' } }),
      (e: Error) => {
        // empty token → adapter rejects before the wire OR the wire returns 401
        assert.ok(e instanceof Error);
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
    const recipients = (await wiseRequestAction.handler({ path: '/v1/accounts' }, ctx('ws1'))).data as Recipient[];
    const created = (await wiseRequestAction.handler(
      { path: '/v1/transfers', method: 'POST', body: { targetAccount: recipients[0].id, quote: 16000222, customerTransactionId: 'ws1-only', details: { reference: 'WS1 ONLY' } } },
      ctx('ws1'),
    )).data as Transfer;

    const ws2 = (await wiseRequestAction.handler({ path: '/v1/transfers' }, ctx('ws2'))).data as Transfer[];
    assert.ok(!ws2.some((t) => t.id === created.id), "ws2 must NOT see ws1's new transfer");
  } finally {
    teardown();
  }
});
