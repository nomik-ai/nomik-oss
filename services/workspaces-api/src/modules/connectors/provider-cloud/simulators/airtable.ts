// 🟣 PROVIDER-CLOUD — Airtable Web API simulator (api.airtable.com/v0).
//
// REST routing strategy for the official `airtable` npm SDK (v0.12.x). The SDK is a
// base→table→record builder over node-fetch: it produces
//   • list   GET    /v0/{baseId}/{table}            → {records:[{id,createdTime,fields}], offset?}
//   • get    GET    /v0/{baseId}/{table}/{recordId} → {id,createdTime,fields}
//   • create POST   /v0/{baseId}/{table}/  body {records:[{fields}]}      → {records:[…]}
//   • update PATCH  /v0/{baseId}/{table}/  body {records:[{id,fields}]}   → {records:[…]}
//   • delete DELETE /v0/{baseId}/{table}?records[]=recId…                 → {records:[{id,deleted:true}]}
// Auth = `Bearer <PAT>` (validated on the wire). Errors are the real Airtable shape
// {error:{type,message}}; the SDK's _checkStatusForError reads body.error.type/.message
// and throws AirtableError, so a wrong-shaped reply self-verifies. Table is referenced
// by NAME (url-encoded) since the adapter calls base(tableName); we match name OR id.
// Mutable per-workspace world (state.ts), drawn from the shared universe (_seed.ts) so
// this Airtable's Customers/Invoices match Stripe/QuickBooks/Mercury exactly.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import { CUSTOMERS, INVOICES, PEOPLE, customerByKey, dateDaysAgo, dateDaysAhead } from '../../mock/providers/_seed';

// ── World types (the real wire record shape) ─────────────────────────────────

type Cell = Record<string, unknown>;
interface Record_ {
  id: string;
  createdTime: string;
  fields: Cell;
}
interface Table {
  id: string;
  name: string;
  records: Record_[];
}
interface Base {
  id: string;
  name: string;
  tables: Table[];
}
export interface AirtableWorld {
  bases: Base[];
  /** Monotonic counter so created records mint distinct `rec…` ids per workspace. */
  seq: number;
}

// Deterministic id minters (stable across two fresh workspaces).
const recId = (n: number) => `rec${String(n).padStart(14, '0')}`;

function makeRecords(rows: Cell[], startSeq: number, dayStep = 5): Record_[] {
  return rows.map((fields, i) => ({
    id: recId(startSeq + i),
    createdTime: dateDaysAgo(120 - i * dayStep) + 'T09:00:00.000Z',
    fields,
  }));
}

export function initAirtableWorld(): AirtableWorld {
  let seq = 0;
  const next = (rows: Cell[]): Record_[] => {
    const recs = makeRecords(rows, seq);
    seq += rows.length;
    return recs;
  };

  // ── Sales CRM base (Companies / Contacts / Deals) ──────────────────────────
  const companyRecs = next([
    { Name: 'Acme Robotics', Domain: 'acme.io', Industry: 'Software', Employees: 240 },
    { Name: 'Globex GmbH', Domain: 'globex.com', Industry: 'Manufacturing', Employees: 1200 },
    { Name: 'Initech', Domain: 'initech.io', Industry: 'Software', Employees: 80 },
    { Name: 'BrightFin Capital', Domain: 'brightfin.co', Industry: 'Finance', Employees: 320 },
    { Name: 'Verdant Farms', Domain: 'verdantfarms.org', Industry: 'Agriculture', Employees: 45 },
  ]);
  const contactRecs = next([
    { Name: 'Mara Cho', Email: 'mara@acme.io', Company: [companyRecs[0].id], Stage: 'Qualified', 'Last Contacted': dateDaysAgo(6), Owner: 'Jordan Lee', Notes: 'Evaluating annual plan.' },
    { Name: 'Devin Park', Email: 'devin@globex.com', Company: [companyRecs[1].id], Stage: 'Customer', 'Last Contacted': dateDaysAgo(14), Owner: 'Priya Nair', Notes: 'Renewal Q3.' },
    { Name: 'Lena Ruiz', Email: 'lena@initech.io', Company: [companyRecs[2].id], Stage: 'Lead', 'Last Contacted': dateDaysAgo(30), Owner: 'Marcus Bell', Notes: 'Inbound from blog.' },
    { Name: 'Tom Becker', Email: 'tom@brightfin.co', Company: [companyRecs[3].id], Stage: 'Customer', 'Last Contacted': dateDaysAgo(3), Owner: 'Jordan Lee', Notes: 'Expansion opportunity.' },
    { Name: 'Dana Okafor', Email: 'dana@verdantfarms.org', Company: [companyRecs[4].id], Stage: 'Churned', 'Last Contacted': dateDaysAgo(90), Owner: 'Priya Nair', Notes: 'Paused subscription.' },
  ]);
  const dealRecs = next([
    { 'Deal Name': 'Acme — Annual', Amount: 24000, Stage: 'Negotiation', 'Close Date': dateDaysAhead(18), Probability: 70 },
    { 'Deal Name': 'Globex Renewal', Amount: 12000, Stage: 'Won', 'Close Date': dateDaysAgo(5), Probability: 100 },
    { 'Deal Name': 'Initech Pilot', Amount: 4500, Stage: 'Discovery', 'Close Date': dateDaysAhead(45), Probability: 20 },
    { 'Deal Name': 'BrightFin Expansion', Amount: 60000, Stage: 'Proposal', 'Close Date': dateDaysAhead(30), Probability: 50 },
  ]);
  const salesCrm: Base = {
    id: 'appSalesCRM00000001',
    name: 'Sales CRM',
    tables: [
      { id: 'tblCompanies00000', name: 'Companies', records: companyRecs },
      { id: 'tblContacts000000', name: 'Contacts', records: contactRecs },
      { id: 'tblDeals000000000', name: 'Deals', records: dealRecs },
    ],
  };

  // ── Content Calendar base ──────────────────────────────────────────────────
  const calendarRecs = next([
    { Title: 'How we cut p95 latency 40%', Channels: ['Blog'], Status: 'Published', 'Publish Date': dateDaysAgo(1), Author: 'Jordan Lee' },
    { Title: 'Q3 product roundup', Channels: ['Email', 'LinkedIn'], Status: 'Scheduled', 'Publish Date': dateDaysAhead(6), Author: 'Priya Nair' },
    { Title: 'Mandate-based autopay explainer', Channels: ['Blog', 'X'], Status: 'Drafting', 'Publish Date': dateDaysAhead(14), Author: 'Marcus Bell' },
    { Title: 'Customer story: BrightFin', Channels: ['LinkedIn'], Status: 'Review', 'Publish Date': dateDaysAhead(9), Author: 'Dana Okafor' },
  ]);
  const contentCalendar: Base = {
    id: 'appContentCal0000001',
    name: 'Content Calendar',
    tables: [{ id: 'tblCalendar000000', name: 'Calendar', records: calendarRecs }],
  };

  // ── Northwind (Finance) base — the SHARED business universe ─────────────────
  // Customers + Invoices drawn from _seed so this Airtable matches QuickBooks /
  // Stripe / Mercury exactly: same customer names, same INV numbers, same amounts.
  const customerRecs = next(
    CUSTOMERS.map((c) => ({
      Name: c.name,
      Status: 'Active',
      Contact: c.contactName,
      Email: c.contactEmail,
      Country: c.country,
    })),
  );
  const invoiceRecs = next(
    INVOICES.map((inv) => ({
      'Invoice #': inv.number,
      Customer: customerByKey(inv.customerKey).name,
      Amount: inv.amountCents / 100,
      Status: inv.status === 'paid' ? 'Paid' : inv.status === 'open' ? 'Open' : 'Overdue',
    })),
  );
  const teamRecs = next(
    PEOPLE.map((p) => ({ Name: p.name, Email: p.email, Role: p.role })),
  );
  const northwind: Base = {
    id: 'appNorthwind00000001',
    name: 'Northwind',
    tables: [
      { id: 'tblCustomers00000', name: 'Customers', records: customerRecs },
      { id: 'tblInvoices000000', name: 'Invoices', records: invoiceRecs },
      { id: 'tblTeam0000000000', name: 'Team', records: teamRecs },
    ],
  };

  return { bases: [salesCrm, contentCalendar, northwind], seq };
}

// ── Wire helpers ─────────────────────────────────────────────────────────────

function authError(): SimResponse {
  // 401 → SDK maps to AUTHENTICATION_REQUIRED regardless of body, but a real-shaped
  // object body is required (the SDK's resp.json() must parse to a plain object).
  return json(401, { error: { type: 'AUTHENTICATION_REQUIRED', message: 'You should provide valid api key to perform this operation' } });
}
function notFound(message: string): SimResponse {
  return json(404, { error: { type: 'NOT_FOUND', message } });
}
function badRequest(type: string, message: string): SimResponse {
  return json(422, { error: { type, message } });
}

function findBase(w: AirtableWorld, baseId: string): Base | undefined {
  return w.bases.find((b) => b.id === baseId);
}
/** Match a table by url-decoded NAME first (the adapter references tables by name),
 *  falling back to id. */
function findTable(base: Base, tableSeg: string): Table | undefined {
  let name = tableSeg;
  try {
    name = decodeURIComponent(tableSeg);
  } catch {
    /* keep raw */
  }
  return base.tables.find((t) => t.name === name || t.id === name || t.name === tableSeg || t.id === tableSeg);
}

export function airtableSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return authError();
  const w = getWorld(reqWorkspace(req), 'airtable', initAirtableWorld);
  const { method, path, query } = req;

  // /v0/{baseId}/{table}            (list, create)
  // /v0/{baseId}/{table}/{recordId} (get, update, delete-one)
  const m = path.match(/^\/v0\/([^/]+)\/(.+?)(?:\/([^/]+))?\/?$/);
  if (!m) return notFound(`Could not find route for ${method} ${path}`);
  const [, baseId, tableSegRaw, recordId] = m;
  // The trailing-slash form used by create/update keeps the recordId group empty but
  // leaves a '/' captured into tableSeg; strip it.
  const tableSeg = tableSegRaw.replace(/\/$/, '');

  const base = findBase(w, baseId);
  if (!base) return notFound(`Could not find base '${baseId}'`);
  const table = findTable(base, tableSeg);
  if (!table) return notFound(`Could not find table '${tableSeg}' in base '${baseId}'`);

  // ── Record-scoped routes (recordId present) ────────────────────────────────
  if (recordId) {
    if (method === 'GET') {
      const r = table.records.find((x) => x.id === recordId);
      return r ? json(200, r) : notFound(`Record '${recordId}' not found`);
    }
    if (method === 'PATCH' || method === 'PUT') {
      const r = table.records.find((x) => x.id === recordId);
      if (!r) return notFound(`Record '${recordId}' not found`);
      const body = parseBody(req);
      const fields = (body.fields ?? {}) as Cell;
      r.fields = method === 'PUT' ? { ...fields } : { ...r.fields, ...fields };
      return json(200, r);
    }
    if (method === 'DELETE') {
      const idx = table.records.findIndex((x) => x.id === recordId);
      if (idx < 0) return notFound(`Record '${recordId}' not found`);
      table.records.splice(idx, 1);
      return json(200, { id: recordId, deleted: true });
    }
    return notFound(`Unsupported ${method} ${path}`);
  }

  // ── Table-scoped routes (no recordId) ──────────────────────────────────────
  if (method === 'GET') {
    // list — query carries filterByFormula/maxRecords/pageSize/offset/sort/fields,
    // but the adapter only needs the canonical {records, offset?} envelope back.
    let rows = [...table.records];
    const maxRecords = query.get('maxRecords');
    if (maxRecords) rows = rows.slice(0, Math.max(0, parseInt(maxRecords, 10) || 0));
    const pageSizeRaw = query.get('pageSize') ?? query.get('limit');
    const pageSize = pageSizeRaw ? Math.min(100, Math.max(1, parseInt(pageSizeRaw, 10) || 100)) : 100;
    const start = query.get('offset') ? Math.max(0, parseInt(query.get('offset')!, 10) || 0) : 0;
    const page = rows.slice(start, start + pageSize);
    const nextStart = start + pageSize;
    const out: { records: Record_[]; offset?: string } = { records: page };
    if (nextStart < rows.length) out.offset = String(nextStart);
    return json(200, out);
  }

  if (method === 'POST') {
    // create — body {records:[{fields}], typecast?}
    const body = parseBody(req);
    const input = Array.isArray(body.records) ? (body.records as Array<{ fields?: Cell }>) : [];
    if (input.length === 0) return badRequest('INVALID_REQUEST_MISSING_FIELDS', 'Could not parse records in request');
    const created = input.map((r) => {
      const row: Record_ = { id: recId(w.seq++), createdTime: dateDaysAgo(0) + 'T12:00:00.000Z', fields: { ...(r.fields ?? {}) } };
      table.records.push(row);
      return row;
    });
    return json(200, { records: created });
  }

  if (method === 'PATCH' || method === 'PUT') {
    // batch update — body {records:[{id, fields}], typecast?}
    const body = parseBody(req);
    const input = Array.isArray(body.records) ? (body.records as Array<{ id?: string; fields?: Cell }>) : [];
    if (input.length === 0) return badRequest('INVALID_REQUEST_MISSING_FIELDS', 'Could not parse records in request');
    const updated: Record_[] = [];
    for (const r of input) {
      const row = table.records.find((x) => x.id === r.id);
      if (!row) return notFound(`Record '${r.id}' not found`);
      const fields = (r.fields ?? {}) as Cell;
      row.fields = method === 'PUT' ? { ...fields } : { ...row.fields, ...fields };
      updated.push(row);
    }
    return json(200, { records: updated });
  }

  if (method === 'DELETE') {
    // batch delete — query records[]=recId&records[]=recId
    const ids = query.getAll('records[]').concat(query.getAll('records'));
    if (ids.length === 0) return badRequest('INVALID_REQUEST_UNKNOWN', 'No record ids supplied');
    const deleted = ids.map((id) => {
      const idx = table.records.findIndex((x) => x.id === id);
      if (idx >= 0) table.records.splice(idx, 1);
      return { id, deleted: true };
    });
    return json(200, { records: deleted });
  }

  return notFound(`Unsupported ${method} ${path}`);
}
