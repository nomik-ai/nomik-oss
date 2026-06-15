// 🟣 PROVIDER-CLOUD — HubSpot CRM v3 simulator (api.hubapi.com/crm/v3).
//
// REST routing strategy, faithful to the real HubSpot CRM v3 API the @hubspot/api-client
// SDK drives. The real adapter is a FULL SDK passthrough (`hubspot.api`, method e.g.
// "crm.contacts.basicApi.getPage" / "crm.deals.basicApi.create"), and the SDK ships
// requests over node-fetch → the node-http (nock) interceptor layer. So a wrong shape
// makes the real SDK's ObjectSerializer/ApiException machinery surface a parse/HTTP
// error (self-verifying).
//
// Wire facts the SDK enforces (verified against @hubspot/api-client@13.5):
//   • Base origin https://api.hubapi.com; objects under /crm/v3/objects/{object}.
//   • Auth: `Authorization: Bearer <accessToken>` (oauth2 security scheme).
//   • getPage  GET  /crm/v3/objects/{object}            → 200 { results, paging? }
//   • getById  GET  /crm/v3/objects/{object}/{id}       → 200 object
//   • create   POST /crm/v3/objects/{object}            → 201 object  (NOT 200!)
//   • update   PATCH/crm/v3/objects/{object}/{id}       → 200 object
//   • archive  DELETE /crm/v3/objects/{object}/{id}     → 204 (no body)
//   • search   POST /crm/v3/objects/{object}/search     → 200 { total, results, paging? }
//   Object = { id, properties: {…}, createdAt, updatedAt, archived }. createdAt/
//   updatedAt are ISO-8601 (the SDK's `Date` deserializer parses them). The retry
//   decorator retries on 429/5xx — so auth/not-found use 401/404 only.
//
// Mutable per-workspace world drawn from the shared universe (_seed.ts: Northwind's
// CUSTOMERS + INVOICES), so the CRM's "Acme deal" is the SAME Acme as the Stripe
// invoice / bank deposit. Writes (create_*) mutate the world; a follow-up read sees them.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import {
  CUSTOMERS,
  INVOICES,
  isoDaysAgo,
  dateDaysAhead,
  detInt,
  uuidLike,
} from '../../mock/providers/_seed';

// ── World shape ──────────────────────────────────────────────────────────────
// Each record keeps a `properties` bag (already carrying `createdate`) + an optional
// top-level `updatedate`; this projects into the wire object on serialization.

type Props = Record<string, string> & { createdate: string };
interface Record_ {
  id: string;
  properties: Props;
  updatedate?: string;
  // association ids (for the v3 `associations` block on getById)
  contactId?: string | null;
  companyId?: string | null;
}

export interface HubSpotWorld {
  contacts: Record_[];
  companies: Record_[];
  deals: Record_[];
  notes: Record_[];
  /** monotonically-increasing seq for minting numeric-string ids on writes. */
  seq: number;
}

const STAGE_PROB: Record<string, string> = {
  appointmentscheduled: '0.2',
  qualifiedtobuy: '0.4',
  presentationscheduled: '0.6',
  decisionmakerboughtin: '0.8',
  contractsent: '0.9',
  closedwon: '1.0',
  closedlost: '0.0',
};

const UNIVERSE_INDUSTRY: Record<string, string> = {
  acme: 'COMPUTER_SOFTWARE',
  brightfin: 'FINANCIAL_SERVICES',
  verdant: 'FARMING',
  nimbus: 'INTERNET',
  castello: 'RETAIL',
  kleinwerk: 'MANUFACTURING',
  toroni: 'TRANSPORTATION_TRUCKING_RAILROAD',
  helia: 'HEALTH_WELLNESS_AND_FITNESS',
};
const COUNTRY_NAME: Record<string, string> = { US: 'United States', IT: 'Italy', DE: 'Germany' };
const UNIVERSE_STAGES = ['closedwon', 'contractsent', 'qualifiedtobuy'] as const;

/** Build a fresh per-workspace world from the shared Northwind universe. Deterministic
 *  (no Date.now/Math.random). Companies/contacts/deals are the SAME customers that
 *  appear in Stripe/QuickBooks/the bank, with the deal amount = sum of that customer's
 *  universe invoices (in dollars). */
export function initHubSpotWorld(): HubSpotWorld {
  const companies: Record_[] = [];
  const contacts: Record_[] = [];
  const deals: Record_[] = [];

  CUSTOMERS.forEach((cust, i) => {
    const companyId = String(9001 + i);
    companies.push({
      id: companyId,
      properties: {
        name: cust.name,
        domain: cust.domain,
        industry: UNIVERSE_INDUSTRY[cust.key] ?? 'COMPUTER_SOFTWARE',
        city: cust.city,
        state: '',
        country: COUNTRY_NAME[cust.country] ?? cust.country,
        numberofemployees: String(detInt(i + 100, 20, 600)),
        annualrevenue: String(detInt(i + 100, 2, 90) * 1_000_000),
        phone: `+1 415 555 0${String(200 + i).slice(-3)}`,
        createdate: isoDaysAgo(detInt(i + 100, 120, 720)),
      },
    });

    const contactId = String(7001 + i);
    const [firstname, ...restName] = cust.contactName.split(' ');
    contacts.push({
      id: contactId,
      companyId,
      properties: {
        email: cust.contactEmail,
        firstname,
        lastname: restName.join(' '),
        company: cust.name,
        jobtitle: 'Procurement Lead',
        phone: `+1 ${300 + i} 555 ${String(2000 + i * 7).slice(-4)}`,
        lifecyclestage: 'customer',
        hs_lead_status: 'OPEN_DEAL',
        createdate: isoDaysAgo(detInt(i + 100, 120, 720)),
      },
    });

    const invoiceCents = INVOICES.filter((inv) => inv.customerKey === cust.key).reduce(
      (sum, inv) => sum + inv.amountCents,
      0,
    );
    const amountDollars = invoiceCents > 0 ? Math.round(invoiceCents / 100) : detInt(i + 100, 5000, 50000);
    const stage = UNIVERSE_STAGES[i % UNIVERSE_STAGES.length];
    const closed = stage === 'closedwon';
    deals.push({
      id: String(40001 + i),
      companyId,
      contactId,
      properties: {
        dealname: `${cust.name} — Annual`,
        amount: String(amountDollars),
        dealstage: stage,
        pipeline: 'default',
        closedate: closed
          ? isoDaysAgo(detInt(i + 100, 5, 90))
          : `${dateDaysAhead(detInt(i + 100, 7, 120))}T00:00:00.000Z`,
        hs_deal_stage_probability: STAGE_PROB[stage],
        dealtype: 'existingbusiness',
        createdate: isoDaysAgo(detInt(i + 100, 60, 500)),
      },
    });
  });

  return { contacts, companies, deals, notes: [], seq: 0 };
}

// ── Real-API serialization ───────────────────────────────────────────────────
// HubSpot returns EVERY record in one shape:
//   { id, properties: { …, hs_object_id, createdate, lastmodifieddate }, createdAt,
//     updatedAt, archived }
// The SDK's ObjectSerializer maps createdAt/updatedAt as `Date` (ISO-8601 in, Date out)
// and `properties` as a `{ [k]: string }` map — extra fields are ignored, missing
// fields become undefined (lenient), so the gate is: valid JSON + right status code.

interface HsObject {
  id: string;
  properties: Record<string, string>;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
}

function serialize(o: Record_, only?: readonly string[]): HsObject {
  const created = o.properties.createdate;
  const updated = o.updatedate ?? created;
  const full: Record<string, string> = {
    ...o.properties,
    hs_object_id: o.id,
    createdate: created,
    lastmodifieddate: updated,
    hs_lastmodifieddate: updated,
  };
  let properties = full;
  if (only && only.length) {
    const allow = new Set([...only, 'hs_object_id', 'createdate', 'lastmodifieddate']);
    properties = {};
    for (const [k, v] of Object.entries(full)) if (allow.has(k)) properties[k] = v;
  }
  return { id: o.id, properties, createdAt: created, updatedAt: updated, archived: false };
}

const PAGE_DEFAULT = 100;

/** The real `{ results, paging? }` list envelope — `paging.next` ({ after, link })
 *  present ONLY on truncation; object-list endpoints never return `total`. */
function listEnvelope(all: HsObject[], objectPath: string, limit?: number, after?: string) {
  const pageSize = limit && limit > 0 ? limit : PAGE_DEFAULT;
  const start = after ? all.findIndex((o) => o.id === after) + 1 : 0;
  const from = start > 0 ? start : 0;
  const results = all.slice(from, from + pageSize);
  const nextStart = from + pageSize;
  if (nextStart < all.length) {
    const nextAfter = all[nextStart - 1].id;
    return {
      results,
      paging: {
        next: {
          after: nextAfter,
          link: `https://api.hubapi.com/crm/v3/objects/${objectPath}?limit=${pageSize}&after=${nextAfter}`,
        },
      },
    };
  }
  return { results };
}

/** The real search `{ total, results, paging? }` envelope — search DOES return total. */
function searchEnvelope(matched: HsObject[], limit?: number, after?: string) {
  const total = matched.length;
  const pageSize = limit && limit > 0 ? Math.min(limit, 200) : PAGE_DEFAULT;
  const start = after ? matched.findIndex((o) => o.id === after) + 1 : 0;
  const from = start > 0 ? start : 0;
  const results = matched.slice(from, from + pageSize);
  const nextStart = from + pageSize;
  if (nextStart < matched.length) {
    return { total, results, paging: { next: { after: matched[nextStart - 1].id } } };
  }
  return { total, results };
}

// ── Real-API error envelope ──────────────────────────────────────────────────
// HubSpot errors: { status:'error', message, correlationId, category } (+ optional
// errors[]). correlationId is deterministic. The SDK's ApiException carries the body.

function hubspotError(
  statusCode: number,
  category: 'OBJECT_NOT_FOUND' | 'VALIDATION_ERROR' | 'UNAUTHORIZED' | 'NOT_FOUND',
  message: string,
  seed: number,
): SimResponse {
  return json(statusCode, {
    status: 'error',
    message,
    correlationId: uuidLike(seed),
    category,
  });
}

// ── Search filter evaluation (real CRM v3 search semantics) ───────────────────
// Results match if they satisfy AT LEAST ONE filterGroup (OR across groups) and ALL
// filters within a group (AND within). `query` = full-text. `sorts` = one rule.

type Filter = { propertyName: string; operator: string; value?: string; values?: string[] };
type Sort = { propertyName: string; direction: 'ASCENDING' | 'DESCENDING' };

function matchFilter(o: HsObject, f: Filter): boolean {
  const v = o.properties[f.propertyName];
  const target = f.value;
  switch (f.operator) {
    case 'EQ': return v === target;
    case 'NEQ': return v !== target;
    case 'LT': return v !== undefined && target !== undefined && Number(v) < Number(target);
    case 'LTE': return v !== undefined && target !== undefined && Number(v) <= Number(target);
    case 'GT': return v !== undefined && target !== undefined && Number(v) > Number(target);
    case 'GTE': return v !== undefined && target !== undefined && Number(v) >= Number(target);
    case 'HAS_PROPERTY': return v !== undefined && v !== '';
    case 'NOT_HAS_PROPERTY': return v === undefined || v === '';
    case 'IN': return v !== undefined && (f.values ?? []).includes(v);
    case 'NOT_IN': return v !== undefined && !(f.values ?? []).includes(v);
    case 'CONTAINS_TOKEN':
      return v !== undefined && target !== undefined && v.toLowerCase().includes(target.toLowerCase().replace(/\*/g, ''));
    case 'NOT_CONTAINS_TOKEN':
      return v === undefined || target === undefined || !v.toLowerCase().includes(target.toLowerCase().replace(/\*/g, ''));
    default: return false;
  }
}

function matchGroups(o: HsObject, groups: Array<{ filters: Filter[] }> | undefined): boolean {
  if (!groups || groups.length === 0) return true;
  return groups.some((g) => (g.filters ?? []).every((f) => matchFilter(o, f)));
}

function matchQuery(o: HsObject, query: string | undefined): boolean {
  if (!query) return true;
  const hay = Object.values(o.properties).join(' ').toLowerCase();
  return hay.includes(query.toLowerCase());
}

function applySort(objs: HsObject[], sorts: Sort[] | undefined): HsObject[] {
  if (!sorts || sorts.length === 0) return objs;
  const { propertyName, direction } = sorts[0];
  const dir = direction === 'DESCENDING' ? -1 : 1;
  return [...objs].sort((a, b) => {
    const av = a.properties[propertyName] ?? '';
    const bv = b.properties[propertyName] ?? '';
    const an = Number(av);
    const bn = Number(bv);
    const cmp =
      !Number.isNaN(an) && !Number.isNaN(bn) && av !== '' && bv !== ''
        ? an - bn
        : av < bv ? -1 : av > bv ? 1 : 0;
    return cmp * dir;
  });
}

// ── Routing ──────────────────────────────────────────────────────────────────

type Coll = 'contacts' | 'companies' | 'deals' | 'notes';

function collectionOf(seg: string): Coll | null {
  if (seg === 'contacts' || seg === 'companies' || seg === 'deals' || seg === 'notes') return seg;
  return null;
}

function rows(w: HubSpotWorld, c: Coll): Record_[] {
  return w[c];
}

/** Fixed mint instant for write timestamps (no Date.now). */
const NOW_ISO = new Date(Date.parse('2026-06-01T12:00:00.000Z')).toISOString();

function nextId(w: HubSpotWorld, base: number): string {
  w.seq += 1;
  return String(base + w.seq);
}

export function hubspotSimulator(req: SimRequest): SimResponse {
  // Auth on the wire — HubSpot oauth2: `Authorization: Bearer <token>`.
  if (!hasBearer(req)) {
    return hubspotError(401, 'UNAUTHORIZED', 'Authentication credentials not found. This API supports OAuth 2.0 authentication.', 401);
  }
  const w = getWorld(reqWorkspace(req), 'hubspot', initHubSpotWorld);
  const { method, path, query } = req;

  // /crm/v3/objects/{object}            (getPage GET / create POST)
  // /crm/v3/objects/{object}/{id}       (getById GET / update PATCH / archive DELETE)
  // /crm/v3/objects/{object}/search     (search POST)
  const m = path.match(/^\/crm\/v3\/objects\/([^/]+)(?:\/(.+))?$/);
  if (!m) return hubspotError(404, 'NOT_FOUND', `No route matches ${method} ${path}`, 404);

  const collName = m[1];
  const tail = m[2]; // undefined | "<id>" | "search"
  const coll = collectionOf(collName);
  if (!coll) {
    return hubspotError(404, 'NOT_FOUND', `Unsupported object type: ${collName}`, 404);
  }
  const list = rows(w, coll);

  // ── search ────────────────────────────────────────────────────────────────
  if (tail === 'search') {
    if (method !== 'POST') return hubspotError(404, 'NOT_FOUND', `No route matches ${method} ${path}`, 404);
    const body = parseBody(req) as {
      filterGroups?: Array<{ filters: Filter[] }>;
      sorts?: Sort[];
      query?: string;
      properties?: string[];
      limit?: number;
      after?: string;
    };
    const objs = list.map((r) => serialize(r));
    let matched = objs.filter((o) => matchGroups(o, body.filterGroups) && matchQuery(o, body.query));
    matched = applySort(matched, body.sorts);
    const projected =
      body.properties && body.properties.length
        ? matched.map((o) => serialize(list.find((r) => r.id === o.id)!, body.properties))
        : matched;
    return json(200, searchEnvelope(projected, body.limit, body.after));
  }

  // ── object list / create ────────────────────────────────────────────────────
  if (tail === undefined) {
    if (method === 'GET') {
      const limit = query.get('limit') ? Number(query.get('limit')) : undefined;
      const after = query.get('after') ?? undefined;
      const propsParam = query.getAll('properties');
      const only = propsParam.length ? propsParam : undefined;
      const objs = list.map((r) => serialize(r, only));
      return json(200, listEnvelope(objs, coll, limit, after));
    }
    if (method === 'POST') {
      const body = parseBody(req) as {
        properties?: Record<string, string>;
        associations?: unknown;
      };
      const props = (body.properties ?? {}) as Record<string, string>;
      const base = coll === 'contacts' ? 50000000 : coll === 'deals' ? 50100000 : coll === 'companies' ? 50300000 : 50200000;
      const id = nextId(w, base);

      let record: Record_;
      if (coll === 'deals') {
        const stage = props.dealstage ?? 'appointmentscheduled';
        record = {
          id,
          properties: {
            dealname: props.dealname ?? '',
            amount: props.amount ?? '0',
            dealstage: stage,
            pipeline: props.pipeline ?? 'default',
            closedate: props.closedate ?? `${dateDaysAhead(30)}T00:00:00.000Z`,
            hs_deal_stage_probability: STAGE_PROB[stage] ?? '0.2',
            dealtype: props.dealtype ?? 'newbusiness',
            ...props,
            createdate: NOW_ISO,
          },
          updatedate: NOW_ISO,
          contactId: null,
          companyId: null,
        };
      } else {
        record = {
          id,
          properties: { ...props, createdate: NOW_ISO },
          updatedate: NOW_ISO,
        };
      }
      list.push(record);
      // HubSpot returns 201 Created on object create (NOT 200).
      return json(201, serialize(record));
    }
    return hubspotError(404, 'NOT_FOUND', `No route matches ${method} ${path}`, 404);
  }

  // ── object by id (getById GET / update PATCH / archive DELETE) ───────────────
  const id = decodeURIComponent(tail);
  const idx = list.findIndex((r) => r.id === id);

  if (method === 'GET') {
    if (idx < 0) {
      return hubspotError(404, 'OBJECT_NOT_FOUND', `resource not found`, Number(id) || 1);
    }
    const r = list[idx];
    const propsParam = query.getAll('properties');
    const only = propsParam.length ? propsParam : undefined;
    const out: Record<string, unknown> = { ...serialize(r, only) };
    // v3 getById returns SimplePublicObjectWithAssociations — include the
    // associations block when requested (?associations=...).
    if (query.getAll('associations').length) {
      const associations: Record<string, unknown> = {};
      if (coll === 'deals') {
        associations.contacts = { results: r.contactId ? [{ id: r.contactId, type: 'deal_to_contact' }] : [] };
        associations.companies = { results: r.companyId ? [{ id: r.companyId, type: 'deal_to_company' }] : [] };
      } else if (coll === 'contacts') {
        associations.companies = { results: r.companyId ? [{ id: r.companyId, type: 'contact_to_company' }] : [] };
      }
      out.associations = associations;
    }
    return json(200, out);
  }

  if (method === 'PATCH') {
    if (idx < 0) {
      return hubspotError(404, 'OBJECT_NOT_FOUND', `resource not found`, Number(id) || 1);
    }
    const r = list[idx];
    const body = parseBody(req) as { properties?: Record<string, string> };
    const props = body.properties ?? {};
    for (const [k, v] of Object.entries(props)) r.properties[k] = String(v);
    if (coll === 'deals' && props.dealstage) {
      r.properties.hs_deal_stage_probability = STAGE_PROB[props.dealstage] ?? r.properties.hs_deal_stage_probability;
    }
    r.updatedate = NOW_ISO;
    return json(200, serialize(r));
  }

  if (method === 'DELETE') {
    if (idx < 0) {
      return hubspotError(404, 'OBJECT_NOT_FOUND', `resource not found`, Number(id) || 1);
    }
    list.splice(idx, 1);
    // HubSpot archive returns 204 No Content (empty body).
    return { statusCode: 204, body: '' };
  }

  return hubspotError(404, 'NOT_FOUND', `No route matches ${method} ${path}`, 404);
}
