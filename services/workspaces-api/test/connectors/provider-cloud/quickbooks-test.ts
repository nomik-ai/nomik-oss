// 🟣 PROVIDER-CLOUD — QuickBooks (NEW real adapter) self-verification.
// Runs the REAL quickbooks REST-passthrough adapter against the QBO simulator.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { quickbooksSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/quickbooks';
import { quickbooksRequestAction } from '../../../src/modules/connectors/adapters/quickbooks/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ctx = (ws: string): ConnectorActionContext => ({
  bindingId: 'b',
  workspaceId: 'ws',
  principalId: 'p',
  credential: { access_token: mockToken('qb', ws, 'quickbooks'), realm_id: 'mock-realm-9130' },
});

function setup() {
  installInterceptor();
  registerSimulator('https://quickbooks.api.intuit.com', quickbooksSimulator);
}
function cleanup() {
  uninstallInterceptor();
  clearWorlds();
}

test('quickbooks query: real adapter parses the QueryResponse; overdue invoices are universe-coherent', async () => {
  setup();
  try {
    const res = await quickbooksRequestAction.handler(
      { path: '/query', query: { query: "select * from Invoice where Balance > '0'", minorversion: '73' } },
      ctx('ws1'),
    );
    const qr = (res.data as { QueryResponse: { Invoice: Array<{ DocNumber: string; Balance: number; TotalAmt: number }> } }).QueryResponse;
    assert.ok(Array.isArray(qr.Invoice) && qr.Invoice.length > 0);
    assert.ok(qr.Invoice.every((i) => i.Balance > 0), 'Balance>0 filter applied');
    assert.ok(qr.Invoice.some((i) => i.DocNumber === 'INV-2006'), 'overdue INV-2006 present (universe-coherent)');
  } finally {
    cleanup();
  }
});

test('quickbooks get-by-id: /invoice/100 → INV-2001', async () => {
  setup();
  try {
    const res = await quickbooksRequestAction.handler({ path: '/invoice/100' }, ctx('ws1'));
    const inv = (res.data as { Invoice: { DocNumber: string; TotalAmt: number } }).Invoice;
    assert.equal(inv.DocNumber, 'INV-2001');
    assert.equal(inv.TotalAmt, 4800);
  } finally {
    cleanup();
  }
});

test('quickbooks write: POST /payment records a payment (money-moving write)', async () => {
  setup();
  try {
    const res = await quickbooksRequestAction.handler(
      { path: '/payment', method: 'POST', body: { TotalAmt: 480.0, CustomerRef: { value: '1' } } },
      ctx('ws1'),
    );
    const pmt = (res.data as { Payment: { Id: string; TotalAmt: number } }).Payment;
    assert.equal(pmt.TotalAmt, 480);
    assert.ok(pmt.Id);
  } finally {
    cleanup();
  }
});

test('quickbooks report: ProfitAndLoss parses with Rows', async () => {
  setup();
  try {
    const res = await quickbooksRequestAction.handler({ path: '/reports/ProfitAndLoss', query: { start_date: '2026-01-01', end_date: '2026-06-01' } }, ctx('ws1'));
    const rep = res.data as { Header: { ReportName: string }; Rows: { Row: unknown[] } };
    assert.equal(rep.Header.ReportName, 'ProfitAndLoss');
    assert.ok(rep.Rows.Row.length > 0);
  } finally {
    cleanup();
  }
});
