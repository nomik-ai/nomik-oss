// 🟣 PROVIDER-CLOUD — invoice DEPTH proof (S3 mock depth, Ring 3).
//
// Proves the S3 enrichment SURFACES over the REAL adapter→wire→sim path (not just in
// _seed.ts): invoice line items + tax + payment terms + recurring cadence in QuickBooks
// and Stripe, and the bank reconciliation edge cases (NSF return, hold, reversal) in
// Qonto and Revolut. A green run is the "measured, not asserted" gate for the depth.
//
// Run: cd services/workspaces-api && npx tsx --test test/connectors/provider-cloud/invoice-depth-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installProviderCloud } from '../../../src/modules/connectors/provider-cloud/install';
import { uninstallInterceptor } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { stripeApiAction } from '../../../src/modules/connectors/adapters/stripe/actions';
import { quickbooksRequestAction } from '../../../src/modules/connectors/adapters/quickbooks/actions';
import { qontoRequestAction } from '../../../src/modules/connectors/adapters/qonto/actions';
import { revolutRequestAction } from '../../../src/modules/connectors/adapters/revolut/actions';
import { INVOICES, invoiceDetail } from '../../../src/modules/connectors/mock/providers/_seed';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const stripeCtx = (ws: string): ConnectorActionContext => ({ bindingId: 'b', workspaceId: ws, principalId: 'p', credential: { access_token: mockToken('sk_test_mock', ws, 'stripe') } });
const qbCtx = (ws: string): ConnectorActionContext => ({ bindingId: 'b', workspaceId: ws, principalId: 'p', credential: { access_token: mockToken('qb', ws, 'quickbooks'), realm_id: 'mock-realm-9130' } });
const qontoCtx = (ws: string): ConnectorActionContext => ({ bindingId: 'b', workspaceId: ws, principalId: 'p', credential: { login: 'northwind-trading-1234', secretKey: mockToken('qsecret', ws, 'qonto') } });
const revolutCtx = (ws: string): ConnectorActionContext => ({ bindingId: 'b', workspaceId: ws, principalId: 'p', credential: { access_token: mockToken('revolut_oauth', ws, 'revolut'), env: 'production' } as Record<string, unknown> });

function cleanup(): void { uninstallInterceptor(); clearWorlds(); }

// ── The pure invariant: the breakdown ALWAYS reconciles to the face amount. ──
test('invoiceDetail: Σ(line items) + tax === amountCents for every invoice', () => {
  for (const [i, inv] of INVOICES.entries()) {
    const d = invoiceDetail(inv, i);
    const lineSum = d.lineItems.reduce((s, li) => s + li.amountCents, 0);
    assert.equal(lineSum, d.subtotalCents, `${inv.number}: line items must sum to subtotal`);
    assert.equal(d.subtotalCents + d.taxCents, inv.amountCents, `${inv.number}: subtotal + tax must equal the face amount`);
    assert.ok(d.taxCents >= 0, `${inv.number}: tax non-negative`);
    for (const li of d.lineItems) assert.equal(li.qty * li.unitAmountCents, li.amountCents, `${inv.number}: qty×unit === amount`);
  }
});

test('there is a recurring/subscription series in the universe (INV-2023..2025)', () => {
  const recurring = INVOICES.filter((x) => x.recurring);
  assert.ok(recurring.length >= 3, 'at least 3 recurring cycles');
  const retainer = recurring.filter((x) => x.recurring?.planKey === 'design-retainer');
  assert.equal(retainer.length, 3, 'the design-retainer plan has 3 consecutive monthly cycles');
});

// ── QuickBooks: line items + tax line + sales terms + recurring note surface. ──
test('quickbooks Invoice carries itemized lines, a tax line, sales terms (depth surfaces over the wire)', async () => {
  installProviderCloud();
  try {
    const res = await quickbooksRequestAction.handler({ path: '/query', query: { query: 'select * from Invoice', minorversion: '73' } }, qbCtx('wsd1'));
    const rows = (res.data as { QueryResponse: { Invoice: Array<Record<string, any>> } }).QueryResponse.Invoice;
    assert.ok(rows.length === INVOICES.length, 'one Invoice row per canonical invoice');

    // A non-recurring invoice has ≥1 SalesItemLine (with Qty/UnitPrice) + a SubTotalLine + a tax line.
    const inv2001 = rows.find((r) => r.DocNumber === 'INV-2001')!;
    const salesLines = (inv2001.Line as Array<Record<string, any>>).filter((l) => l.DetailType === 'SalesItemLineDetail');
    assert.ok(salesLines.length >= 1, 'has itemized sales lines');
    assert.ok(salesLines.every((l) => l.SalesItemLineDetail.Qty > 0 && l.SalesItemLineDetail.UnitPrice > 0), 'each line has qty + unit price');
    assert.ok((inv2001.Line as any[]).some((l) => l.DetailType === 'SubTotalLineDetail'), 'has a subtotal line');
    assert.ok(inv2001.TxnTaxDetail.TotalTax > 0, 'has a positive tax line');
    assert.ok(typeof inv2001.SalesTermRef?.name === 'string', 'carries payment terms (SalesTermRef)');
    // TotalAmt is unchanged (the grand total invariant the rest of the universe depends on).
    assert.equal(inv2001.TotalAmt, 4800);

    // The recurring cycle carries a recurring note; a big account gets NET_60 terms.
    const recurring = rows.find((r) => r.DocNumber === 'INV-2024')!;
    assert.match(String(recurring.PrivateNote), /Recurring monthly.*design-retainer/, 'recurring cycle is marked');
    const big = rows.find((r) => r.DocNumber === 'INV-2012')!; // $6,800 overdue → NET_60
    assert.equal(big.SalesTermRef.name, 'NET_60', 'large account gets longer terms (term-based aging input)');
  } finally { cleanup(); }
});

// ── Stripe: lines + subtotal/tax + subscription surface; total unchanged. ──
test('stripe invoice carries lines, subtotal+tax===total, and a subscription on recurring cycles', async () => {
  installProviderCloud();
  try {
    const res = await stripeApiAction.handler({ method: 'invoices.list' }, stripeCtx('wsd2'));
    const data = (res.data as { data: Array<Record<string, any>> }).data;
    const inv = data.find((x) => x.number === 'INV-2001')!;
    assert.equal(inv.subtotal + inv.tax, inv.total, 'subtotal + tax === total');
    assert.ok(inv.lines.data.length >= 1 && inv.lines.data[0].quantity > 0 && inv.lines.data[0].amount > 0, 'has line items with qty + amount');
    assert.equal(inv.subscription, null, 'a one-off invoice has no subscription');

    const recurring = data.find((x) => x.number === 'INV-2024')!;
    assert.ok(typeof recurring.subscription === 'string', 'a recurring cycle has a subscription id');
    assert.equal(recurring.metadata.recurring_plan, 'design-retainer');
    assert.equal(recurring.lines.data[0].price.type, 'recurring', 'the price is marked recurring');
  } finally { cleanup(); }
});

// ── Qonto: an NSF return (credit then a reversing debit) + a held (pending) deposit. ──
test('qonto surfaces an NSF return pair (INV-2017) and a held deposit (INV-2018)', async () => {
  installProviderCloud();
  try {
    const res = await qontoRequestAction.handler({ path: '/transactions' }, qontoCtx('wsd3'));
    const txns = (res.data as { transactions: Array<Record<string, any>> }).transactions;

    const nsfCredit = txns.find((t) => t.reference === 'INV-2017' && t.side === 'credit');
    const nsfReturn = txns.find((t) => t.reference === 'INV-2017' && t.side === 'debit' && /NSF|Rejet/i.test(String(t.label)));
    assert.ok(nsfCredit, 'the incoming INV-2017 payment is present');
    assert.ok(nsfReturn, 'the reversing NSF return debit is present');
    assert.equal(nsfCredit!.amount_cents, nsfReturn!.amount_cents, 'the return reverses the full received amount (net zero)');

    const hold = txns.find((t) => t.reference === 'INV-2018' && t.status === 'pending');
    assert.ok(hold, 'the held (pending) INV-2018 deposit is present');
    assert.equal(hold!.settled_balance_cents, null, 'a held deposit is NOT settled (cash not available)');
  } finally { cleanup(); }
});

// ── Revolut: a reversed (clawed-back) vendor payment. ──
test('revolut surfaces a reversed vendor payment (state=reverted)', async () => {
  installProviderCloud();
  try {
    const res = await revolutRequestAction.handler({ path: '/transactions', query: { count: 500 } }, revolutCtx('wsd4'));
    const txns = res.data as Array<Record<string, any>>;
    const reversed = txns.find((t) => t.state === 'reverted' && (t.legs as any[]).some((l) => /reversed/i.test(String(l.description))));
    assert.ok(reversed, 'a reverted vendor payment is present');
    assert.equal(reversed!.completed_at, null, 'a reverted transaction never settled');
  } finally { cleanup(); }
});
