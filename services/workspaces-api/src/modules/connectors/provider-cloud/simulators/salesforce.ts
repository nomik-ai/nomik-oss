// 🟣 PROVIDER-CLOUD — Salesforce REST API simulator (<org>.my.salesforce.com).
//
// REST routing for the jsforce SDK (jsforce 3.x → node-fetch → caught by the nock
// layer). jsforce's Connection builds these wire calls against
// `<instanceUrl>/services/data/v60.0`:
//   • query   GET  /services/data/v60.0/query?q=<SOQL>          → {totalSize,done,records}
//   • search  GET  /services/data/v60.0/search?q=<SOSL>         → [] / [{attributes,…}]
//   • create  POST /services/data/v60.0/sobjects/<Type>         → {id,success,errors}
//   • retrieve GET /services/data/v60.0/sobjects/<Type>/<id>    → {attributes,…fields}
//   • update  PATCH /services/data/v60.0/sobjects/<Type>/<id>   → 204 No Content
//   • delete  DELETE /services/data/v60.0/sobjects/<Type>/<id>  → 204 No Content
//   • request GET  /services/data/v60.0/limits (+ any REST path) → that resource
// Auth: `Authorization: Bearer <access_token>`. Errors are the Salesforce REST
// error array `[{message,errorCode,fields?}]` at status≥400 — the SDK's HttpApi
// throws HttpApiError(errorCode) on these (self-verifying: a wrong shape throws).
// 204 returns are surfaced by the SDK as its synthesized {id,success,errors:[]}.
//
// Mutable per-workspace world from the shared universe (_seed: Northwind, the same
// CUSTOMERS/INVOICES that appear in stripe/quickbooks/the bank), so a SOQL on
// Account returns the SAME businesses a Stripe invoice references. Writes mutate
// the world; a follow-up query/retrieve reads them back. Deterministic (no
// Date.now/Math.random — §_seed determinism rule).

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import {
  CUSTOMERS,
  INVOICES,
  isoDaysAgo,
  dateDaysAgo,
  dateDaysAhead,
  pick,
  detInt,
  token,
} from '../../mock/providers/_seed';

/** The REST API version jsforce is configured with (client.ts: version '60.0'). */
const API_VERSION = 'v60.0';

// ── World shapes (Salesforce sObject records, REST field names) ───────────────

type SObjectType = 'Account' | 'Contact' | 'Lead' | 'Opportunity' | 'Case';

interface SystemFields { CreatedDate: string; LastModifiedDate: string; SystemModstamp: string }
interface Account extends SystemFields { Id: string; Name: string; Industry: string; Type: string; Website: string; Phone: string; BillingCity: string; BillingState: string; BillingCountry?: string; NumberOfEmployees: number; AnnualRevenue: number; OwnerId: string }
interface Contact extends SystemFields { Id: string; FirstName: string; LastName: string; Name: string; Email: string; Title: string; Phone: string; AccountId: string; LeadSource: string }
interface Lead extends SystemFields { Id: string; FirstName: string; LastName: string; Name: string; Company: string; Email: string; Status: string; LeadSource: string; Rating: string; IsConverted: boolean }
interface Opportunity extends SystemFields { Id: string; Name: string; Amount: number; StageName: string; CloseDate: string; Probability: number; AccountId: string; Type: string; ForecastCategory: string; IsClosed: boolean; IsWon: boolean }
interface Case extends SystemFields { Id: string; CaseNumber: string; Subject: string; Description: string; Status: string; Priority: string; Origin: string; Type: string; AccountId: string; ContactId: string }

export interface SalesforceWorld {
  accounts: Account[];
  contacts: Contact[];
  leads: Lead[];
  opportunities: Opportunity[];
  cases: Case[];
}

// ── id + datetime helpers (faithful Salesforce shapes) ────────────────────────

const PREFIX: Record<SObjectType, string> = { Account: '001', Contact: '003', Lead: '00Q', Opportunity: '006', Case: '500' };
/** 18-char Salesforce id: 3-char object keyPrefix + 15 base-62-ish chars. */
function sfId(type: SObjectType, i: number): string {
  return PREFIX[type] + token('', i * 7 + PREFIX[type].length, 15);
}
function userId(i: number): string {
  return '005' + token('', i * 11 + 3, 15);
}
/** Salesforce datetime: `YYYY-MM-DDThh:mm:ss.SSS+0000` (numeric offset, never a `Z`). */
function sfDateTime(daysAgo: number): string {
  return isoDaysAgo(daysAgo).replace('Z', '+0000');
}
function sysFields(daysAgo: number, modifiedDaysAgo = Math.max(0, daysAgo - 2)): SystemFields {
  const created = sfDateTime(daysAgo);
  const modified = sfDateTime(modifiedDaysAgo);
  return { CreatedDate: created, LastModifiedDate: modified, SystemModstamp: modified };
}

const STAGES = ['Prospecting', 'Qualification', 'Needs Analysis', 'Proposal/Price Quote', 'Negotiation/Review', 'Closed Won', 'Closed Lost'];
const STAGE_PROB: Record<string, number> = {
  Prospecting: 10, Qualification: 20, 'Needs Analysis': 40, 'Proposal/Price Quote': 60,
  'Negotiation/Review': 75, 'Closed Won': 100, 'Closed Lost': 0,
};
const INDUSTRIES = ['Technology', 'Financial Services', 'Manufacturing', 'Healthcare', 'Agriculture', 'Retail'];
const LEAD_SOURCES = ['Web', 'Phone Inquiry', 'Partner Referral', 'Other'];
const CASE_STATUSES = ['New', 'Working', 'Escalated', 'Closed'];
const CASE_PRIORITIES = ['High', 'Medium', 'Low'];
const CASE_ORIGINS = ['Phone', 'Email', 'Web'];
const CASE_TYPES = ['Problem', 'Feature Request', 'Question'];
const LEAD_STATUSES = ['Open - Not Contacted', 'Working - Contacted', 'Closed - Converted'];
const RATINGS = ['Hot', 'Warm', 'Cold'];
const TITLES = ['VP Engineering', 'Head of Ops', 'CFO', 'Procurement Lead', 'Founder', 'CTO', 'Marketing Director', 'Account Executive', 'COO', 'IT Manager'];
const LEAD_FIRST = ['Liam', 'Aisha', 'Tom', 'Noah', 'Maria', 'Carlos', 'Lena', 'Diego', 'Emma', 'Yuki'];
const LEAD_LAST = ['Park', 'Khan', 'Williams', 'Gomez', 'Mendes', 'Vogel', 'Fuentes', 'Dubois', 'Patel', 'Tanaka'];
const LEAD_COMPANIES = ['Stark Industries', 'Wayne Enterprises', 'Pied Piper', 'Hooli', 'Vandelay Industries', 'Soylent Co', 'Cyberdyne', 'Tyrell Corp', 'Wonka Industries', 'Gekko & Co'];
const CASE_SUBJECTS = ['Login fails after password reset', 'Invoice discrepancy on March statement', 'Feature request: bulk export', 'Dashboard slow on Safari', 'API returns 500 on expired token', 'Cannot upload attachments over 5MB', 'Billing charged twice this month'];

/** Build the world from the shared business universe — the SAME companies that are
 *  customers in QuickBooks / Stripe / the bank, name-for-name, as Account + Contact
 *  + Opportunity, plus a handful of Leads and Cases. Opportunity amount = sum of the
 *  customer's universe invoices (cents → dollars), so a "Closed Won" deal equals the
 *  paid AR. Deterministic. */
function initSalesforceWorld(): SalesforceWorld {
  const accounts: Account[] = [];
  const contacts: Contact[] = [];
  const opportunities: Opportunity[] = [];
  const cases: Case[] = [];
  const leads: Lead[] = [];

  const UNIV_STAGES = ['Closed Won', 'Proposal/Price Quote', 'Negotiation/Review', 'Closed Won', 'Qualification', 'Negotiation/Review', 'Closed Won', 'Proposal/Price Quote'];

  CUSTOMERS.forEach((cust, j) => {
    const acc: Account = {
      Id: sfId('Account', j),
      Name: cust.name,
      Industry: pick(INDUSTRIES, j),
      Type: 'Customer - Direct',
      Website: `https://${cust.domain}`,
      Phone: `+1 415 555 0${String(300 + j).slice(-3)}`,
      BillingCity: cust.city,
      BillingState: '',
      BillingCountry: cust.country,
      NumberOfEmployees: detInt(j, 20, 600),
      AnnualRevenue: detInt(j, 2, 90) * 1_000_000,
      OwnerId: userId(j % 5),
      ...sysFields(detInt(j, 120, 720)),
    };
    accounts.push(acc);

    const parts = cust.contactName.trim().split(/\s+/);
    const firstName = parts[0] ?? cust.contactName;
    const lastName = parts.slice(1).join(' ') || cust.name;
    contacts.push({
      Id: sfId('Contact', j),
      FirstName: firstName,
      LastName: lastName,
      Name: `${firstName} ${lastName}`,
      Email: cust.contactEmail,
      Title: pick(TITLES, j),
      Phone: acc.Phone,
      AccountId: acc.Id,
      LeadSource: pick(LEAD_SOURCES, j),
      ...sysFields(detInt(j, 60, 500)),
    });

    const invoiceCents = INVOICES.filter((inv) => inv.customerKey === cust.key).reduce((s, inv) => s + inv.amountCents, 0);
    const amount = invoiceCents > 0 ? invoiceCents / 100 : detInt(j, 50, 500) * 100;
    const stage = pick(UNIV_STAGES, j);
    const closed = stage === 'Closed Won' || stage === 'Closed Lost';
    const won = stage === 'Closed Won';
    opportunities.push({
      Id: sfId('Opportunity', j),
      Name: `${cust.name} — Annual`,
      Amount: amount,
      StageName: stage,
      Probability: STAGE_PROB[stage],
      CloseDate: closed ? dateDaysAgo(detInt(j, 5, 90)) : dateDaysAhead(detInt(j, 7, 120)),
      AccountId: acc.Id,
      Type: 'Existing Customer - Upgrade',
      ForecastCategory: closed ? (won ? 'Closed' : 'Omitted') : 'Pipeline',
      IsClosed: closed,
      IsWon: won,
      ...sysFields(detInt(j, 30, 200)),
    });
  });

  // A handful of inbound Leads (not yet customers) and support Cases on existing
  // accounts/contacts — keeps the org realistic for SOQL on Lead/Case.
  for (let i = 0; i < 10; i++) {
    const first = pick(LEAD_FIRST, i);
    const last = pick(LEAD_LAST, i);
    const status = pick(LEAD_STATUSES, i);
    leads.push({
      Id: sfId('Lead', i),
      FirstName: first,
      LastName: last,
      Name: `${first} ${last}`,
      Company: pick(LEAD_COMPANIES, i),
      Email: `${first.toLowerCase()}.${last.toLowerCase().replace(/[^a-z]/g, '')}@example.com`,
      Status: status,
      LeadSource: pick(LEAD_SOURCES, i + 1),
      Rating: pick(RATINGS, i),
      IsConverted: status === 'Closed - Converted',
      ...sysFields(detInt(i, 10, 120)),
    });
  }

  for (let i = 0; i < 8; i++) {
    const acc = accounts[i % accounts.length];
    const ct = contacts[i % contacts.length];
    cases.push({
      Id: sfId('Case', i),
      CaseNumber: String(1000 + i).padStart(8, '0'),
      Subject: pick(CASE_SUBJECTS, i),
      Description: `Reported via ${pick(CASE_ORIGINS, i)} — ${pick(CASE_SUBJECTS, i).toLowerCase()}.`,
      Status: pick(CASE_STATUSES, i),
      Priority: pick(CASE_PRIORITIES, i),
      Origin: pick(CASE_ORIGINS, i),
      Type: pick(CASE_TYPES, i),
      AccountId: acc.Id,
      ContactId: ct.Id,
      ...sysFields(detInt(i, 1, 60)),
    });
  }

  return { accounts, contacts, leads, opportunities, cases };
}

// ── error + envelope helpers (real Salesforce REST shapes) ────────────────────

/** Salesforce REST error: array `[{message,errorCode,fields?}]` at status≥400.
 *  jsforce's HttpApi throws HttpApiError(message, errorCode) on these. */
function sfError(statusCode: number, errorCode: string, message: string, fields?: string[]): SimResponse {
  return json(statusCode, [{ message, errorCode, ...(fields ? { fields } : { fields: [] }) }]);
}
function authError(): SimResponse {
  // 401 with the documented session-expired message (errorcodes.htm).
  return json(401, [{ message: 'Session expired or invalid', errorCode: 'INVALID_SESSION_ID' }]);
}

type SObjectRecord = { Id: string } & Record<string, unknown>;
const RECORD_SET: Record<SObjectType, (w: SalesforceWorld) => SObjectRecord[]> = {
  Account: (w) => w.accounts as unknown as SObjectRecord[],
  Contact: (w) => w.contacts as unknown as SObjectRecord[],
  Lead: (w) => w.leads as unknown as SObjectRecord[],
  Opportunity: (w) => w.opportunities as unknown as SObjectRecord[],
  Case: (w) => w.cases as unknown as SObjectRecord[],
};

/** Attach the REST `attributes:{type,url}` envelope a record carries in a response. */
function withAttributes(type: SObjectType, rec: SObjectRecord): Record<string, unknown> {
  return { attributes: { type, url: `/services/data/${API_VERSION}/sobjects/${type}/${rec.Id}` }, ...rec };
}

const TYPE_BY_NAME: Record<string, SObjectType> = {
  account: 'Account', contact: 'Contact', lead: 'Lead', opportunity: 'Opportunity', case: 'Case',
};
function resolveType(name: string): SObjectType | null {
  return TYPE_BY_NAME[name.toLowerCase()] ?? null;
}
/** Detect the sObject named after FROM in a SOQL string. */
function detectFromType(q: string): SObjectType | null {
  const m = /\bfrom\s+([a-z_]+)/i.exec(q);
  return m ? resolveType(m[1]) : null;
}

/** Best-effort single-clause SOQL filter + LIMIT (enough for the seeded org). */
function applySoql<T extends SObjectRecord>(q: string, rowsIn: T[]): T[] {
  let rows = rowsIn;
  const where = /where\s+(\w+)\s*=\s*'([^']*)'/i.exec(q) ?? /where\s+(\w+)\s*=\s*(\d+)/i.exec(q);
  if (where) {
    const field = where[1];
    const val = where[2];
    rows = rows.filter((r) => String((r as Record<string, unknown>)[field]) === val);
  }
  const limit = /limit\s+(\d+)/i.exec(q);
  if (limit) rows = rows.slice(0, Number(limit[1]));
  return rows;
}

// ── route handlers ────────────────────────────────────────────────────────────

const BASE = `/services/data/${API_VERSION}`;

export function salesforceSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return authError();
  const w = getWorld(reqWorkspace(req), 'salesforce', initSalesforceWorld);
  const { method, path } = req;
  const q = req.query;

  // ── SOQL query: GET /services/data/vXX.0/query?q=<SOQL> ──────────────────────
  if (method === 'GET' && path === `${BASE}/query`) {
    const soql = q.get('q') ?? '';
    const type = detectFromType(soql);
    if (!type) {
      return sfError(400, 'MALFORMED_QUERY', `unexpected token: '${soql.trim().slice(0, 40)}'`);
    }
    const rows = applySoql(soql, RECORD_SET[type](w));
    const records = rows.map((r) => withAttributes(type, r));
    return json(200, { totalSize: records.length, done: true, records });
  }

  // ── SOSL search: GET /services/data/vXX.0/search?q=<SOSL> ────────────────────
  // jsforce's c.search() returns the searchRecords array. We map FIND {term} to a
  // cross-object name/subject contains, returning {attributes,…} records.
  if (method === 'GET' && path === `${BASE}/search`) {
    const sosl = q.get('q') ?? '';
    const term = (/find\s*\{([^}]*)\}/i.exec(sosl)?.[1] ?? '').replace(/[*]/g, '').trim().toLowerCase();
    const hits: Record<string, unknown>[] = [];
    if (term) {
      for (const t of ['Account', 'Contact', 'Lead', 'Opportunity', 'Case'] as SObjectType[]) {
        for (const r of RECORD_SET[t](w)) {
          const hay = Object.values(r).filter((v) => typeof v === 'string').join(' ').toLowerCase();
          if (hay.includes(term)) hits.push(withAttributes(t, r));
        }
      }
    }
    // jsforce parses {searchRecords:[…]} → returns the array.
    return json(200, { searchRecords: hits });
  }

  // ── sObject Rows: /services/data/vXX.0/sobjects/<Type>[/<id>] ────────────────
  const rowMatch = path.match(new RegExp(`^${BASE}/sobjects/([A-Za-z_]+)(?:/([A-Za-z0-9]+))?$`));
  if (rowMatch) {
    const typeName = rowMatch[1];
    const id = rowMatch[2];
    const type = resolveType(typeName);
    if (!type) {
      return sfError(404, 'NOT_FOUND', `The requested resource does not exist: sObject type '${typeName}' is not supported`);
    }

    // CREATE — POST /sobjects/<Type>
    if (method === 'POST' && !id) {
      const body = parseBody(req);
      return createRecord(w, type, body);
    }

    if (id) {
      // id-shape guard (15- or 18-char alphanumeric carrying the keyPrefix).
      if (!/^[A-Za-z0-9]{15}([A-Za-z0-9]{3})?$/.test(id) || !id.startsWith(PREFIX[type])) {
        return sfError(404, 'MALFORMED_ID', `${type} ID: id value of incorrect type: ${id}`, ['Id']);
      }
      const set = RECORD_SET[type](w);
      const rec = set.find((r) => r.Id === id);

      // RETRIEVE — GET /sobjects/<Type>/<id>
      if (method === 'GET') {
        if (!rec) return sfError(404, 'NOT_FOUND', 'The requested resource does not exist');
        return json(200, withAttributes(type, rec));
      }
      // UPDATE — PATCH /sobjects/<Type>/<id>  → 204 No Content
      if (method === 'PATCH') {
        if (!rec) return sfError(404, 'NOT_FOUND', 'The requested resource does not exist');
        const body = parseBody(req);
        applyUpdate(type, rec, body);
        return { statusCode: 204, body: '' };
      }
      // DELETE — DELETE /sobjects/<Type>/<id>  → 204 No Content
      if (method === 'DELETE') {
        const idx = set.findIndex((r) => r.Id === id);
        if (idx < 0) return sfError(404, 'NOT_FOUND', 'The requested resource does not exist');
        set.splice(idx, 1);
        return { statusCode: 204, body: '' };
      }
    }
    return sfError(405, 'METHOD_NOT_ALLOWED', `HTTP method '${method}' not allowed for this resource`);
  }

  // ── Limits (a common raw `request` target) ──────────────────────────────────
  if (method === 'GET' && path === `${BASE}/limits`) {
    return json(200, {
      DailyApiRequests: { Max: 15000, Remaining: 14997 },
      DataStorageMB: { Max: 1024, Remaining: 1010 },
      FileStorageMB: { Max: 1024, Remaining: 1018 },
    });
  }

  // ── Versions / data-root discovery (jsforce occasionally probes these) ───────
  if (method === 'GET' && path === `${BASE}/`) {
    return json(200, { sobjects: `${BASE}/sobjects`, query: `${BASE}/query`, search: `${BASE}/search`, limits: `${BASE}/limits` });
  }

  return sfError(404, 'NOT_FOUND', `The requested resource does not exist (${method} ${path})`);
}

// ── write logic (mutates the world) ───────────────────────────────────────────

let createSeq = 1000;

function createRecord(w: SalesforceWorld, type: SObjectType, body: Record<string, unknown>): SimResponse {
  const seq = createSeq++;
  const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
  const num = (v: unknown, d = 0): number => (typeof v === 'number' ? v : Number(v) || d);

  switch (type) {
    case 'Account': {
      const rec: Account = {
        Id: sfId('Account', seq),
        Name: str(body.Name),
        Industry: str(body.Industry, 'Technology'),
        Type: str(body.Type, 'Prospect'),
        Website: str(body.Website),
        Phone: str(body.Phone),
        BillingCity: str(body.BillingCity),
        BillingState: str(body.BillingState),
        BillingCountry: str(body.BillingCountry) || undefined,
        NumberOfEmployees: num(body.NumberOfEmployees),
        AnnualRevenue: num(body.AnnualRevenue),
        OwnerId: userId(0),
        ...sysFields(0, 0),
      };
      w.accounts.push(rec);
      return json(201, { id: rec.Id, success: true, errors: [] });
    }
    case 'Contact': {
      const first = str(body.FirstName);
      const last = str(body.LastName);
      const rec: Contact = {
        Id: sfId('Contact', seq),
        FirstName: first,
        LastName: last,
        Name: [first, last].filter(Boolean).join(' '),
        Email: str(body.Email),
        Title: str(body.Title),
        Phone: str(body.Phone),
        AccountId: str(body.AccountId),
        LeadSource: str(body.LeadSource),
        ...sysFields(0, 0),
      };
      w.contacts.push(rec);
      return json(201, { id: rec.Id, success: true, errors: [] });
    }
    case 'Lead': {
      const first = str(body.FirstName);
      const last = str(body.LastName);
      const rec: Lead = {
        Id: sfId('Lead', seq),
        FirstName: first,
        LastName: last,
        Name: [first, last].filter(Boolean).join(' '),
        Company: str(body.Company),
        Email: str(body.Email),
        Status: str(body.Status, 'Open - Not Contacted'),
        LeadSource: str(body.LeadSource, 'Web'),
        Rating: str(body.Rating, 'Warm'),
        IsConverted: false,
        ...sysFields(0, 0),
      };
      w.leads.push(rec);
      return json(201, { id: rec.Id, success: true, errors: [] });
    }
    case 'Opportunity': {
      const stage = str(body.StageName, 'Prospecting');
      if (!STAGES.includes(stage)) {
        return sfError(400, 'INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST', `bad value for restricted picklist field: ${stage}`, ['StageName']);
      }
      const closed = stage === 'Closed Won' || stage === 'Closed Lost';
      const won = stage === 'Closed Won';
      const rec: Opportunity = {
        Id: sfId('Opportunity', seq),
        Name: str(body.Name),
        Amount: num(body.Amount),
        StageName: stage,
        Probability: STAGE_PROB[stage] ?? 10,
        CloseDate: str(body.CloseDate, dateDaysAhead(30)),
        AccountId: str(body.AccountId),
        Type: str(body.Type, 'New Customer'),
        ForecastCategory: closed ? (won ? 'Closed' : 'Omitted') : 'Pipeline',
        IsClosed: closed,
        IsWon: won,
        ...sysFields(0, 0),
      };
      w.opportunities.push(rec);
      return json(201, { id: rec.Id, success: true, errors: [] });
    }
    case 'Case': {
      const seqCase = w.cases.length;
      const rec: Case = {
        Id: sfId('Case', seq),
        CaseNumber: String(2000 + seqCase).padStart(8, '0'),
        Subject: str(body.Subject),
        Description: str(body.Description),
        Status: str(body.Status, 'New'),
        Priority: str(body.Priority, 'Medium'),
        Origin: str(body.Origin, 'Web'),
        Type: str(body.Type, 'Question'),
        AccountId: str(body.AccountId),
        ContactId: str(body.ContactId),
        ...sysFields(0, 0),
      };
      w.cases.push(rec);
      return json(201, { id: rec.Id, success: true, errors: [] });
    }
  }
}

function applyUpdate(type: SObjectType, rec: SObjectRecord, body: Record<string, unknown>): void {
  // Opportunity StageName recomputes derived fields (matches the org behavior).
  if (type === 'Opportunity' && typeof body.StageName === 'string') {
    const stage = body.StageName;
    rec.StageName = stage;
    rec.Probability = STAGE_PROB[stage] ?? (rec.Probability as number);
    rec.IsClosed = stage === 'Closed Won' || stage === 'Closed Lost';
    rec.IsWon = stage === 'Closed Won';
    rec.ForecastCategory = rec.IsClosed ? (rec.IsWon ? 'Closed' : 'Omitted') : 'Pipeline';
  }
  for (const [k, v] of Object.entries(body)) {
    if (k === 'Id' || k === 'attributes') continue;
    if (type === 'Opportunity' && k === 'StageName') continue; // handled above
    (rec as Record<string, unknown>)[k] = v;
  }
  rec.LastModifiedDate = sfDateTime(0);
  rec.SystemModstamp = rec.LastModifiedDate as string;
}
