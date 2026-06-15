// 🟣 PROVIDER-CLOUD — generic descriptor-driven simulator for the 694 marketplace
// connectors.
//
// The marketplace connectors all share ONE engine (marketplace/factory.ts:
// descriptorRestClient = generic `fetch(baseURL + path)` with descriptor-driven
// auth; 692/694 over global fetch, 10 GraphQL, 2 SDK). There's no SDK parsing the
// REST responses — the factory hands raw JSON to the agent — so the mock only has
// to return WELL-FORMED, business-coherent JSON, auth-gated, per the descriptor.
// We mirror the factory's own descriptor-driven design: one simulator reads each
// descriptor and answers its host. Universe-coherent for the categories that map
// to the shared business (mock/providers/_seed.ts); generic-but-valid for the
// niche tail. Off (MOCK_PROVIDER_CLOUD unset) ⇒ never installed ⇒ real endpoints.

import { MARKETPLACE_DESCRIPTORS } from '../marketplace/descriptors';
import type { ConnectorDescriptor } from '../marketplace/factory';
import type { SimRequest, SimResponse } from './interceptor';
import { mockToken } from './state';
import { parseBody, json } from './helpers';
import {
  INVOICES,
  CUSTOMERS,
  VENDORS,
  PEOPLE,
  OUR_COMPANY,
  customerByKey,
  dateDaysAgo,
  isoDaysAgo,
  token,
} from '../mock/providers/_seed';

type Row = Record<string, unknown>;

// ── placeholder resolution (baseURL {shop}/{domain}/… → deterministic mock host) ─

const PLACEHOLDER: Record<string, string> = {
  shop: 'northwind', subdomain: 'northwind', domain: 'northwind', tenant: 'northwind',
  instance: 'northwind', account: 'northwind', accountId: 'acct-northwind', youraccount: 'northwind',
  platform: 'northwind', key: 'mockkey', dc: 'us1', server: 'na1', zone: 'us', cluster: 'us-1',
  swimlane: 'us', school_id: 'school-northwind',
  // Host-shaped placeholders. The value must build a VALID absolute URL in BOTH
  // the factory's real adapter (descriptorRestClient → new URL(base+path)) and our
  // descriptorOrigin(). Split by how descriptors write the placeholder:
  //  • BARE ('{baseUrl}' IS the whole baseURL) → value MUST carry the scheme, else
  //    a scheme-less base throws in new URL() (was the mirakl/dpd/shopware/mitid hole).
  //  • PREFIXED ('https://{tenant_host}/…') → value is host-only (scheme is literal).
  baseURL: 'https://mock-northwind.example', baseUrl: 'https://mock-northwind.example', brokerUrl: 'https://mock-northwind.example',
  tenant_host: 'mock-northwind.example', pbx_fqdn: 'mock-pbx.example', iamHost: 'mock-iam.example',
  mls_host: 'mock-mls.example', pa_host: 'mock-pa.example', access_point_host: 'mock-ap.example',
};
function placeholder(key: string): string {
  return PLACEHOLDER[key] ?? 'northwind';
}
function resolveBase(baseURL: string): string {
  return baseURL.replace(/\{(\w+)\}/g, (_m, k: string) => placeholder(k));
}

/** The concrete mock origin a descriptor's baseURL resolves to (scheme+host). */
export function descriptorOrigin(d: ConnectorDescriptor): string {
  try {
    return new URL(resolveBase(d.baseURL)).origin;
  } catch {
    return '';
  }
}

// ── provisioning: the mock credential for a marketplace descriptor ───────────────

/** Real-shaped, ~ws~-scoped credential for a marketplace kind, derived from its
 *  descriptor (auth scheme + the baseURL placeholder values the engine needs). */
export function marketplaceMockCredential(d: ConnectorDescriptor, ws: string): Row {
  const tok = mockToken('mk', ws, d.kind);
  const cred: Row = {};
  if (d.auth === 'oauth') cred.access_token = tok;
  else if (d.auth === 'basic') { cred.username = 'northwind'; cred.password = tok; }
  else cred.apiKey = tok; // api_key — credString() reads apiKey regardless of authScheme
  for (const m of d.baseURL.matchAll(/\{(\w+)\}/g)) cred[m[1]] = placeholder(m[1]);
  return cred;
}

// ── origin → descriptor(s) index (built once) ────────────────────────────────────

let INDEX: Map<string, ConnectorDescriptor[]> | null = null;
function index(): Map<string, ConnectorDescriptor[]> {
  if (INDEX) return INDEX;
  const m = new Map<string, ConnectorDescriptor[]>();
  for (const d of MARKETPLACE_DESCRIPTORS) {
    const o = descriptorOrigin(d);
    if (!o) continue;
    const arr = m.get(o);
    if (arr) arr.push(d);
    else m.set(o, [d]);
  }
  INDEX = m;
  return m;
}

/** Every distinct origin the marketplace simulator must be registered on. */
export function marketplaceOrigins(): string[] {
  return [...index().keys()];
}

/** Descriptor for a request — by origin, disambiguated when a host serves several
 *  connectors. Prefer the longest matching baseURL path-prefix; among the survivors
 *  (or when none declares a path) prefer the one whose auth scheme THIS request
 *  actually satisfies — the only signal that separates connectors that collapse to
 *  the same mock host AND path (e.g. okta vs n8n on `https://northwind/api/v1`,
 *  which carry different api_key headers). Else the first. */
function descriptorFor(req: SimRequest): ConnectorDescriptor | undefined {
  const list = index().get(req.origin);
  if (!list || list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  const candidates = list
    .map((d) => {
      let p = '';
      try { p = new URL(resolveBase(d.baseURL)).pathname.replace(/\/$/, ''); } catch { /* keep '' */ }
      return { d, p };
    })
    .filter((x) => !x.p || req.path.startsWith(x.p))
    .sort((a, b) => b.p.length - a.p.length)
    .map((x) => x.d);
  const pool = candidates.length ? candidates : list;
  return pool.find((d) => authValid(d, req)) ?? pool[0];
}

// ── auth validation (descriptor-driven, mirrors factory.authHeaders in reverse) ──

function authValid(d: ConnectorDescriptor, req: SimRequest): boolean {
  const h = req.headers;
  if (d.auth === 'oauth') return /^Bearer\s+\S+/i.test(h['authorization'] ?? '');
  if (d.auth === 'basic') return /^Basic\s+\S+/i.test(h['authorization'] ?? '');
  // api_key
  switch (d.authScheme ?? 'bearer') {
    case 'header': return Boolean(h[(d.authParam ?? 'X-API-Key').toLowerCase()]);
    case 'query': return Boolean(req.query.get(d.authParam ?? 'api_key'));
    case 'token': return /^Token\s+\S+/i.test(h['authorization'] ?? '');
    case 'bearer':
    default: return /^Bearer\s+\S+/i.test(h['authorization'] ?? '');
  }
}

// ── category → universe-coherent data ────────────────────────────────────────────

function invoiceRows(): Row[] {
  return INVOICES.map((inv, i) => {
    const c = customerByKey(inv.customerKey);
    return { id: token('inv_', i + 1, 10), number: inv.number, contact: c.name, email: c.contactEmail, total: inv.amountCents / 100, currency: 'USD', status: inv.status, dueDate: dateDaysAgo(inv.dueDaysAgo) };
  });
}
function contactRows(): Row[] {
  return CUSTOMERS.map((c, i) => ({ id: token('con_', i + 1, 10), name: c.contactName, email: c.contactEmail, company: c.name, city: c.city, country: c.country }));
}
function orderRows(): Row[] {
  return INVOICES.map((inv, i) => { const c = customerByKey(inv.customerKey); return { id: token('ord_', i + 1, 10), orderNumber: `SO-${1000 + i}`, customer: c.name, total: inv.amountCents / 100, currency: 'USD', fulfillmentStatus: inv.status === 'paid' ? 'fulfilled' : 'pending' }; });
}
function transactionRows(): Row[] {
  return VENDORS.map((v, i) => ({ id: token('txn_', i + 1, 10), amount: -(v.typicalAmountCents / 100), currency: 'USD', counterparty: v.name, category: v.category, date: isoDaysAgo(i * 3 + 1) }));
}
function messageRows(): Row[] {
  return PEOPLE.map((p, i) => ({ id: token('msg_', i + 1, 10), from: p.email, fromName: p.name, body: `Update from ${p.name} re: Q2 ops`, createdAt: isoDaysAgo(i + 1), status: 'received' }));
}
function eventRows(): Row[] {
  return PEOPLE.slice(0, 4).map((p, i) => ({ id: token('evt_', i + 1, 10), title: `Sync with ${p.name}`, attendee: p.email, start: isoDaysAgo(-(i + 1)), durationMinutes: 30, status: 'confirmed' }));
}
function peopleRows(): Row[] {
  return PEOPLE.map((p, i) => ({ id: token('emp_', i + 1, 10), name: p.name, email: p.email, role: p.role, department: 'Operations', status: 'active' }));
}
function shipmentRows(): Row[] {
  return INVOICES.slice(0, 6).map((inv, i) => { const c = customerByKey(inv.customerKey); return { id: token('shp_', i + 1, 10), trackingNumber: `1Z${token('', i + 1, 12).toUpperCase()}`, status: i % 2 ? 'in_transit' : 'delivered', destination: `${c.city}, ${c.country}`, recipient: c.name }; });
}
function genericRows(): Row[] {
  return CUSTOMERS.slice(0, 5).map((c, i) => ({ id: token('rec_', i + 1, 10), name: c.name, reference: `REF-${2000 + i}`, status: 'active', createdAt: isoDaysAgo(i * 5 + 1) }));
}

// Map a (granular) descriptor category to a coherent dataset family.
function categoryData(category: string): Row[] {
  const c = category.toLowerCase();
  if (/account|invoic|tax|bookkeep|erp|billing|expense|proposal|quoting|factoring/.test(c)) return invoiceRows();
  if (/crm|sales|enrich|intelligence|lead|contact|prospect|outreach|recruit|ats|staffing|fundrais|donor/.test(c)) return contactRows();
  if (/commerce|retail|marketplace|shop|dropship|fulfillment|order|return|pos|wholesale|inventory/.test(c)) return orderRows();
  if (/payment|bank|spend|card|treasury|cashflow|payroll|wallet|psp|acquir|open banking|a2a|pisp|aisp/.test(c)) return transactionRows();
  if (/messag|support|help|ticket|inbox|chat|phone|call|telephony|cpaas|sms|email|newsletter|transactional|community/.test(c)) return messageRows();
  if (/schedul|calendar|book|appointment|event|reservation|time track/.test(c)) return eventRows();
  if (/hr|hris|people|benefit|coaching|fitness|wellness|salon|pet|membership|volunteer/.test(c)) return peopleRows();
  if (/logistic|shipping|freight|fleet|deliver|carrier|customs|route|supply|telematics|tracking/.test(c)) return shipmentRows();
  return genericRows();
}

// ── the generic simulator ────────────────────────────────────────────────────────

function lastSegment(path: string): string {
  const segs = path.replace(/\/+$/, '').split('/').filter(Boolean);
  return (segs[segs.length - 1] ?? 'data').replace(/\.(json|xml)$/i, '');
}
function looksLikeId(seg: string): boolean {
  return /\d/.test(seg) || /^[0-9a-f]{8,}$/i.test(seg) || seg.length > 24;
}

export function marketplaceSimulator(req: SimRequest): SimResponse {
  const d = descriptorFor(req);
  if (!d) return json(404, { error: 'not_found', message: `no marketplace descriptor for ${req.origin}` });
  if (!authValid(d, req)) return json(401, { error: 'unauthorized', message: `missing/invalid ${d.displayName} credentials` });

  // GraphQL providers: single POST, return a generic data envelope.
  if (d.graphql) {
    return json(200, { data: { result: categoryData(d.category) } });
  }

  const write = /^(POST|PUT|PATCH|DELETE)$/i.test(req.method);
  const segs = req.path.replace(/\/+$/, '').split('/').filter(Boolean);
  const last = lastSegment(req.path);

  if (write) {
    if (req.method.toUpperCase() === 'DELETE') return json(200, { id: segs[segs.length - 1] ?? token('mk_', 1, 10), deleted: true });
    const body = parseBody(req);
    return json(200, { id: token('mk_', 1, 12), ...body, createdAt: isoDaysAgo(0), status: 'active' });
  }

  // GET: single resource when the tail looks like an id; else a list under the
  // resource key (the prior segment), e.g. /v1/invoices → {invoices:[…]}.
  const rows = categoryData(d.category);
  if (segs.length >= 2 && looksLikeId(last)) {
    const resource = segs[segs.length - 2];
    return json(200, { ...(rows[0] ?? {}), id: last, _resource: resource });
  }
  const key = last && !looksLikeId(last) ? last : 'data';
  return json(200, { [key]: rows, object: 'list', has_more: false, total_count: rows.length, _company: OUR_COMPANY.name });
}
