// 🟣 PROVIDER-CLOUD — QuickBooks Online simulator (quickbooks.api.intuit.com).
//
// QBO REST: every path is /v3/company/{realmId}/<resource>. Reads come back as
// {QueryResponse:{<Entity>:[...]}, time}; a single entity as {<Entity>:{...}, time};
// errors as {Fault:{Error:[{Message,code}]}, time} (parseQboResponse reads
// Fault.Error[0].Message). Mutable per-workspace world from the shared universe
// (INVOICES/CUSTOMERS); writes (invoice/payment) mutate. Template peer for
// REST-passthrough simulators with a company-scoped path prefix.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import {
  INVOICES,
  CUSTOMERS,
  PRODUCTS,
  OUR_COMPANY,
  customerByKey,
  invoiceDetail,
  dateDaysAgo,
  dateDaysAhead,
} from '../../mock/providers/_seed';

// QBO SalesTerm reference ids (the canonical company terms list).
const TERM_REF: Record<string, string> = { DUE_ON_RECEIPT: '1', NET_15: '2', NET_30: '3', NET_45: '4', NET_60: '5' };

type Row = Record<string, unknown>;
interface QbWorld {
  Customer: Row[];
  Invoice: Row[];
  Item: Row[];
  Payment: Row[];
}

function customerId(i: number): string {
  return String(i + 1);
}

function initQbWorld(): QbWorld {
  const Customer: Row[] = CUSTOMERS.map((c, i) => ({
    Id: customerId(i),
    SyncToken: '0',
    DisplayName: c.name,
    CompanyName: c.name,
    PrimaryEmailAddr: { Address: c.contactEmail },
    BillAddr: { City: c.city, Country: c.country },
    Balance: 0,
    Active: true,
    CurrencyRef: { value: 'USD' },
    domain: 'QBO',
    sparse: false,
  }));
  const custIndex = new Map(CUSTOMERS.map((c, i) => [c.key, i]));
  const Invoice: Row[] = INVOICES.map((inv, i) => {
    const cust = customerByKey(inv.customerKey);
    const ci = custIndex.get(inv.customerKey) ?? 0;
    const total = inv.amountCents / 100;
    // Partial payment: AR balance = face − received-so-far (paidCents). A partial stays
    // status open/overdue with Balance>0, so the `Balance > 0` filter still returns it.
    const balance = inv.status === 'paid' ? 0 : total - (inv.paidCents ?? 0) / 100;
    // Itemized lines + tax + terms (derived; Σ lines + tax === TotalAmt). A line-item filter
    // ("invoices with a Consulting line"), a tax line, and the sales terms all read off this.
    const detail = invoiceDetail(inv, i);
    const itemIdByName = (name: string): string => String(Math.max(0, PRODUCTS.findIndex((p) => p.name === name)) + 1);
    const salesLines = detail.lineItems.map((li, k) => ({
      Id: String(k + 1),
      LineNum: k + 1,
      Amount: li.amountCents / 100,
      DetailType: 'SalesItemLineDetail',
      Description: li.description,
      SalesItemLineDetail: { ItemRef: { value: itemIdByName(li.description), name: li.description }, Qty: li.qty, UnitPrice: li.unitAmountCents / 100 },
    }));
    return {
      Id: String(100 + i),
      SyncToken: '0',
      DocNumber: inv.number,
      TxnDate: dateDaysAgo(inv.issuedDaysAgo),
      DueDate: inv.dueDaysAgo >= 0 ? dateDaysAgo(inv.dueDaysAgo) : dateDaysAhead(-inv.dueDaysAgo),
      CustomerRef: { value: customerId(ci), name: cust.name },
      SalesTermRef: { value: TERM_REF[detail.terms] ?? '3', name: detail.terms },
      TotalAmt: total,
      Balance: balance,
      CurrencyRef: { value: inv.currency ?? 'USD' },
      Line: [
        ...salesLines,
        { Id: '0', DetailType: 'SubTotalLineDetail', Amount: detail.subtotalCents / 100, SubTotalLineDetail: {} },
      ],
      TxnTaxDetail: {
        TotalTax: detail.taxCents / 100,
        TaxLine: [{
          Amount: detail.taxCents / 100,
          DetailType: 'TaxLineDetail',
          TaxLineDetail: { PercentBased: true, TaxPercent: detail.taxRatePct, NetAmountTaxable: detail.subtotalCents / 100 },
        }],
      },
      ...(detail.recurring ? { PrivateNote: `Recurring ${detail.recurring.interval} — plan "${detail.recurring.planKey}"` } : {}),
      domain: 'QBO',
      sparse: false,
    };
  });
  const Item: Row[] = PRODUCTS.map((p, i) => ({
    Id: String(i + 1),
    Name: p.name,
    UnitPrice: p.unitAmountCents / 100,
    Type: 'Service',
    Active: true,
    domain: 'QBO',
  }));
  return { Customer, Invoice, Item, Payment: [] };
}

function fault(statusCode: number, message: string, code = '610'): SimResponse {
  return json(statusCode, { Fault: { Error: [{ Message: message, code }], type: 'ValidationFault' }, time: new Date(Date.parse('2026-06-01T12:00:00Z')).toISOString() });
}

const TIME = new Date(Date.parse('2026-06-01T12:00:00Z')).toISOString();

// Entity the SQL-ish QBO query selects from, e.g. "select * from Invoice where ...".
function queryEntity(sql: string): keyof QbWorld | null {
  const m = /\bfrom\s+([a-z]+)/i.exec(sql);
  if (!m) return null;
  const name = m[1].toLowerCase();
  if (name === 'customer') return 'Customer';
  if (name === 'invoice') return 'Invoice';
  if (name === 'item') return 'Item';
  if (name === 'payment') return 'Payment';
  return null;
}

export function quickbooksSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return fault(401, 'AuthenticationFailed', '3200');
  const w = getWorld(reqWorkspace(req), 'quickbooks', initQbWorld);
  // A scenario may seed a custom QB world that omits an entity array (or uses a foreign shape) —
  // coerce each to [] so a read/write can't throw and reject the fetch as "fetch failed". The QBO
  // entities are capitalized (Customer/Invoice/Item/Payment); a world without them reads as empty.
  if (!Array.isArray(w.Customer)) w.Customer = [];
  if (!Array.isArray(w.Invoice)) w.Invoice = [];
  if (!Array.isArray(w.Item)) w.Item = [];
  if (!Array.isArray(w.Payment)) w.Payment = [];

  // strip the /v3/company/{realmId} prefix → the resource path
  const m = req.path.match(/^\/v3\/company\/[^/]+\/(.+)$/);
  if (!m) return fault(404, `Unsupported path: ${req.path}`, '404');
  const resource = m[1];
  const { method } = req;

  // GET /query?query=select * from <Entity>
  if (method === 'GET' && resource === 'query') {
    const sql = req.query.get('query') ?? '';
    const entity = queryEntity(sql);
    if (!entity) return fault(400, `Unparseable query: ${sql}`, '4000');
    let rows = w[entity];
    if (entity === 'Invoice' && /balance\s*[>!]/i.test(sql)) rows = rows.filter((r) => Number(r.Balance) > 0); // open/overdue
    return json(200, { QueryResponse: { [entity]: rows, startPosition: 1, maxResults: rows.length }, time: TIME });
  }

  // GET /<entity>/<id>
  const getOne = resource.match(/^(invoice|customer|item|payment)\/(.+)$/i);
  if (method === 'GET' && getOne) {
    const entity = (getOne[1][0].toUpperCase() + getOne[1].slice(1)) as keyof QbWorld;
    const row = w[entity].find((r) => r.Id === getOne[2]);
    return row ? json(200, { [entity]: row, time: TIME }) : fault(404, `Object Not Found : ${getOne[2]}`, '610');
  }

  // POST /invoice (create), POST /payment (record)
  if (method === 'POST' && /^invoice$/i.test(resource)) {
    const b = parseBody(req);
    const total = Number(b.TotalAmt) || Number((Array.isArray(b.Line) ? (b.Line[0] as Row)?.Amount : 0)) || 0;
    const inv: Row = {
      Id: String(100 + w.Invoice.length),
      SyncToken: '0',
      DocNumber: (b.DocNumber as string) ?? `INV-DRAFT-${w.Invoice.length + 1}`,
      TxnDate: dateDaysAgo(0),
      CustomerRef: b.CustomerRef ?? { value: '1' },
      TotalAmt: total,
      Balance: total,
      CurrencyRef: { value: 'USD' },
      Line: b.Line ?? [],
      domain: 'QBO',
      sparse: false,
    };
    w.Invoice.push(inv);
    return json(200, { Invoice: inv, time: TIME });
  }
  if (method === 'POST' && /^payment$/i.test(resource)) {
    const b = parseBody(req);
    const pmt: Row = {
      Id: String(500 + w.Payment.length),
      SyncToken: '0',
      TxnDate: dateDaysAgo(0),
      TotalAmt: Number(b.TotalAmt) || 0,
      CustomerRef: b.CustomerRef ?? { value: '1' },
      CurrencyRef: { value: 'USD' },
      Line: b.Line ?? [],
      domain: 'QBO',
      sparse: false,
    };
    w.Payment.push(pmt);
    return json(200, { Payment: pmt, time: TIME });
  }

  // GET /reports/ProfitAndLoss
  if (method === 'GET' && /^reports\/ProfitAndLoss$/i.test(resource)) {
    const income = INVOICES.reduce((s, inv) => s + inv.amountCents / 100, 0);
    return json(200, {
      Header: { ReportName: 'ProfitAndLoss', StartPeriod: req.query.get('start_date') ?? '2026-01-01', EndPeriod: req.query.get('end_date') ?? '2026-06-01', Currency: 'USD', Time: TIME },
      Columns: { Column: [{ ColTitle: '', ColType: 'Account' }, { ColTitle: 'Total', ColType: 'Money' }] },
      Rows: {
        Row: [
          { type: 'Section', group: 'Income', Summary: { ColData: [{ value: 'Total Income' }, { value: income.toFixed(2) }] } },
          { type: 'Section', group: 'NetIncome', Summary: { ColData: [{ value: 'Net Income' }, { value: income.toFixed(2) }] } },
        ],
      },
    });
  }

  // CompanyInfo (a common probe)
  if (method === 'GET' && /^companyinfo\//i.test(resource)) {
    return json(200, { CompanyInfo: { CompanyName: OUR_COMPANY.legalName, LegalName: OUR_COMPANY.legalName, Country: 'US', Email: { Address: OUR_COMPANY.email } }, time: TIME });
  }

  return fault(404, `Unsupported operation: ${method} ${resource}`, '404');
}
