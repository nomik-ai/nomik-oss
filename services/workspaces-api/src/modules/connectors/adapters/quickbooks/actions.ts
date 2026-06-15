// WS-CONNECTORS — QuickBooks Online connector action (full REST passthrough).
//
// One HTTP passthrough reaches any QBO endpoint (quickbooks.api.intuit.com/v3/
// company/{realmId}/...), not a curated slice. The client owns OAuth bearer auth +
// company scoping + error parsing.

import type { ConnectorActionDefinition } from '../../types';
import { makeRestPassthroughAction, type RestPassthroughInput } from '../../restPassthrough';
import { fromMajor, money, str, type Money } from '../../moneyClassify';
import { getQuickbooksClient } from './client';

// Mandate metering (verified against developer.intuit.com/app/developer/qbo/docs/api):
// money LEAVES on a Payment (customer payment recorded) / BillPayment / Purchase —
// each posts a MAJOR-unit decimal `TotalAmt`. The payee/customer rides in
// CustomerRef/PayeeRef/EntityRef. QBO is single-currency per company (default USD);
// a CurrencyRef may override. Anything else → null (hold for approval).
const SPEND_ENTITY = /\/(payment|billpayment|purchase)\b/i;

function quickbooksClassifyAmount(input: RestPassthroughInput): Money | null {
  if ((input.method ?? 'GET').toUpperCase() !== 'POST') return null;
  if (!SPEND_ENTITY.test((input.path ?? '').split('?')[0])) return null;
  const b = input.body;
  if (!b || typeof b !== 'object') return null;
  const body = b as Record<string, unknown>;
  const ref = (body.PayeeRef ?? body.EntityRef ?? body.CustomerRef) as { value?: unknown; name?: unknown } | undefined;
  const currency = (body.CurrencyRef as { value?: unknown } | undefined)?.value;
  return money(fromMajor(body.TotalAmt), str(ref?.name ?? ref?.value), str(currency) || 'USD');
}

export const quickbooksRequestAction: ConnectorActionDefinition<RestPassthroughInput> = {
  ...makeRestPassthroughAction({
    kind: 'quickbooks',
    description:
      'Call ANY QuickBooks Online API endpoint (base https://quickbooks.api.intuit.com/v3/company/{realmId}; the company/realm id is bound to your connection). Provide `path`, optional `method` (default GET), `query`, `body`. ' +
      'Examples — query overdue invoices: {path:"/query", query:{query:"select * from Invoice where Balance > \'0\'", minorversion:"73"}}; ' +
      'get invoice: {path:"/invoice/130"}; list customers: {path:"/query", query:{query:"select * from Customer"}}; ' +
      'create invoice: {path:"/invoice", method:"POST", body:{CustomerRef:{value:"1"}, Line:[...]}}; ' +
      'record a payment: {path:"/payment", method:"POST", body:{TotalAmt:480.0, CustomerRef:{value:"1"}, Line:[...]}}; ' +
      'P&L report: {path:"/reports/ProfitAndLoss", query:{start_date:"2026-01-01", end_date:"2026-06-01"}}. ' +
      'Reference: developer.intuit.com/app/developer/qbo/docs/api.',
    getClient: (ctx) => getQuickbooksClient(ctx),
  }),
  classifyAmount: quickbooksClassifyAmount,
};

export const quickbooksActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  quickbooksRequestAction as unknown as ConnectorActionDefinition,
]);
