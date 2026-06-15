// 🟣 PROVIDER-CLOUD — Cloudflare API v4 simulator (api.cloudflare.com/client/v4).
//
// Raw-fetch REST passthrough (the path IS the wire path: /client/v4/...). The REAL
// cloudflare adapter (adapters/cloudflare/client.ts) `fetch`es
// https://api.cloudflare.com/client/v4{path} with `Authorization: Bearer <apiToken>`
// and `parseCfResponse` THROWS unless the body is the v4 envelope
// `{ success:true, errors:[], messages:[], result, result_info? }` (or HTTP-2xx with
// success!==false). A wrong shape ⇒ the adapter throws ⇒ self-verifying.
//
// Coverage (the cloudflare action-mock's operations, reads + writes):
//   GET    /client/v4/zones                               → list zones
//   GET    /client/v4/zones/{id}                          → get zone
//   GET    /client/v4/zones/{zid}/dns_records             → list DNS records
//   GET    /client/v4/zones/{zid}/dns_records/{rid}       → get DNS record
//   POST   /client/v4/zones/{zid}/dns_records             → create DNS record (write)
//   PATCH/PUT /client/v4/zones/{zid}/dns_records/{rid}    → update DNS record (write)
//   DELETE /client/v4/zones/{zid}/dns_records/{rid}       → delete DNS record (write)
//   GET    /client/v4/accounts/{aid}/workers/scripts      → list Worker scripts
//   PUT    /client/v4/accounts/{aid}/workers/scripts/{n}  → upload/deploy Worker (write)
//   GET    /client/v4/accounts/{aid}/storage/kv/namespaces→ list KV namespaces
//
// World is drawn from the shared universe (_seed.ts): OUR company zone
// (northwind.example) + managed customer zones (acme.io, nimbusdata.com,
// toroni.com) + acme.* demo zones, with coherent DNS, Workers, KV. Writes mutate
// the per-workspace world so a follow-up read sees them. Errors use the real
// Cloudflare error codes (1003 invalid zone, 81044 record missing, 81057 dup).

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import { OUR_COMPANY, CUSTOMERS, isoDaysAgo, token, detInt } from '../../mock/providers/_seed';

// ── Real Cloudflare v4 shapes ────────────────────────────────────────────────
type ZoneStatus = 'initializing' | 'pending' | 'active' | 'moved';
type ZoneType = 'full' | 'partial' | 'secondary' | 'internal';
type DnsType = 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX' | 'NS' | 'CAA';

interface Account { id: string; name: string; }
interface Plan { id: string; name: string; }
interface Zone {
  id: string; name: string; status: ZoneStatus;
  paused: boolean; type: ZoneType; development_mode: number;
  name_servers: string[]; original_name_servers: string[] | null;
  account: Account; plan: Plan;
  created_on: string; modified_on: string; activated_on: string | null;
}
interface DnsRecord {
  id: string; zone_id: string; zone_name: string; type: DnsType;
  name: string; content: string; ttl: number; proxiable: boolean; proxied: boolean;
  priority?: number; comment: string | null; tags: string[];
  settings: Record<string, never>;
  meta: { auto_added: boolean; managed_by_apps: boolean; managed_by_argo_tunnel: boolean };
  created_on: string; modified_on: string;
}
interface WorkerScript {
  id: string; created_on: string; modified_on: string; etag: string;
  usage_model: 'standard' | 'bundled' | 'unbound'; compatibility_date: string;
  compatibility_flags: string[]; logpush: boolean; placement_mode: string | null;
  last_deployed_from: string | null; routes: Array<{ pattern: string; zone_name: string }>;
}
interface KvNamespace { id: string; title: string; supports_url_encoding: boolean; }

export interface CloudflareWorld {
  account: Account;
  zones: Zone[];
  dnsRecords: DnsRecord[];
  workers: WorkerScript[];
  kvNamespaces: KvNamespace[];
  seq: number;
}

function hex32(i: number): string { return token('', i, 32); }

// Exported so tests + provisioning can scope inline (account/zone ids are the
// resource selectors the real REST passthrough puts in the path).
export const CF_ACCOUNT_ID = hex32(900);
export const CF_ACME_ZONE_ID = hex32(101);
export const CF_NORTHWIND_ZONE_ID = hex32(110);

const ACCOUNT: Account = { id: CF_ACCOUNT_ID, name: `${OUR_COMPANY.name} Account` };
// ~3 customer domains from the shared universe we host as Cloudflare zones for them.
const MANAGED_CUSTOMERS = [CUSTOMERS[0], CUSTOMERS[3], CUSTOMERS[6]] as const; // acme.io, nimbusdata.com, toroni.com

function planFor(name: string): Plan {
  const ids: Record<string, number> = { 'Free Website': 810, 'Pro Website': 811, 'Business Website': 812, 'Enterprise Website': 813 };
  return { id: hex32(ids[name] ?? 810), name };
}

/** CNAME/A/AAAA are proxiable; TXT/MX/NS/CAA are not. */
function makeRecord(
  id: string, zone_id: string, zone_name: string,
  s: { type: DnsType; name: string; content: string; ttl: number; proxied: boolean; priority?: number; comment?: string | null },
  when: string,
): DnsRecord {
  const proxiable = s.type === 'A' || s.type === 'AAAA' || s.type === 'CNAME';
  return {
    id, zone_id, zone_name, type: s.type, name: s.name, content: s.content,
    ttl: s.ttl, proxiable, proxied: proxiable && s.proxied,
    ...(s.priority !== undefined ? { priority: s.priority } : {}),
    comment: s.comment ?? null, tags: [], settings: {},
    meta: { auto_added: false, managed_by_apps: false, managed_by_argo_tunnel: false },
    created_on: when, modified_on: when,
  };
}

export function initCloudflareWorld(): CloudflareWorld {
  const zoneSeeds: Array<{ id: string; name: string; status: ZoneStatus; paused: boolean; type: ZoneType; plan: string; ns: string[]; createdAgo: number; activatedAgo: number | null }> = [
    { id: CF_ACME_ZONE_ID, name: 'acme.com', status: 'active', paused: false, type: 'full', plan: 'Pro Website', ns: ['bob.ns.cloudflare.com', 'lola.ns.cloudflare.com'], createdAgo: 610, activatedAgo: 609 },
    { id: hex32(102), name: 'acme.dev', status: 'active', paused: false, type: 'full', plan: 'Free Website', ns: ['kirk.ns.cloudflare.com', 'uma.ns.cloudflare.com'], createdAgo: 420, activatedAgo: 419 },
    { id: hex32(103), name: 'staging-acme.net', status: 'pending', paused: false, type: 'full', plan: 'Free Website', ns: ['ns1.cloudflare.com', 'ns2.cloudflare.com'], createdAgo: 12, activatedAgo: null },
    { id: hex32(104), name: 'legacy-acme.io', status: 'moved', paused: true, type: 'partial', plan: 'Free Website', ns: ['tim.ns.cloudflare.com', 'vera.ns.cloudflare.com'], createdAgo: 900, activatedAgo: 880 },
    { id: CF_NORTHWIND_ZONE_ID, name: OUR_COMPANY.domain, status: 'active', paused: false, type: 'full', plan: 'Business Website', ns: ['gina.ns.cloudflare.com', 'noah.ns.cloudflare.com'], createdAgo: 730, activatedAgo: 729 },
    ...MANAGED_CUSTOMERS.map((c, i) => ({
      id: hex32(111 + i), name: c.domain, status: 'active' as ZoneStatus, paused: false, type: 'full' as ZoneType,
      plan: i === 0 ? 'Pro Website' : 'Free Website', ns: ['gina.ns.cloudflare.com', 'noah.ns.cloudflare.com'],
      createdAgo: 360 - i * 45, activatedAgo: 359 - i * 45,
    })),
  ];
  const zones: Zone[] = zoneSeeds.map((s) => ({
    id: s.id, name: s.name, status: s.status, paused: s.paused, type: s.type, development_mode: 0,
    name_servers: s.ns, original_name_servers: s.type === 'partial' ? null : ['ns1.registrar.example', 'ns2.registrar.example'],
    account: ACCOUNT, plan: planFor(s.plan),
    created_on: isoDaysAgo(s.createdAgo),
    modified_on: isoDaysAgo(s.activatedAgo ?? s.createdAgo),
    activated_on: s.activatedAgo === null ? null : isoDaysAgo(s.activatedAgo),
  }));

  const recSeeds: Array<{ type: DnsType; name: string; content: string; ttl: number; proxied: boolean; priority?: number; comment: string }> = [
    { type: 'A', name: 'acme.com', content: '198.51.100.4', ttl: 1, proxied: true, comment: 'apex' },
    { type: 'A', name: 'api.acme.com', content: '203.0.113.10', ttl: 300, proxied: false, comment: 'API origin' },
    { type: 'A', name: 'app.acme.com', content: '198.51.100.5', ttl: 1, proxied: true, comment: 'dashboard' },
    { type: 'AAAA', name: 'acme.com', content: '2606:4700:3033::6815:1', ttl: 1, proxied: true, comment: 'apex v6' },
    { type: 'CNAME', name: 'www.acme.com', content: 'acme.com', ttl: 1, proxied: true, comment: 'www redirect' },
    { type: 'CNAME', name: 'blog.acme.com', content: 'acme.ghost.io', ttl: 1, proxied: false, comment: 'hosted blog' },
    { type: 'CNAME', name: 'docs.acme.com', content: 'acme.mintlify.app', ttl: 1, proxied: true, comment: 'docs' },
    { type: 'TXT', name: 'acme.com', content: 'v=spf1 include:_spf.google.com ~all', ttl: 1, proxied: false, comment: 'SPF' },
    { type: 'TXT', name: '_dmarc.acme.com', content: 'v=DMARC1; p=reject; rua=mailto:dmarc@acme.com', ttl: 1, proxied: false, comment: 'DMARC' },
    { type: 'MX', name: 'acme.com', content: 'aspmx.l.google.com', ttl: 1, proxied: false, priority: 1, comment: 'Google MX primary' },
    { type: 'MX', name: 'acme.com', content: 'alt1.aspmx.l.google.com', ttl: 1, proxied: false, priority: 5, comment: 'Google MX alt' },
    { type: 'CAA', name: 'acme.com', content: '0 issue "letsencrypt.org"', ttl: 1, proxied: false, comment: 'CAA' },
  ];
  const dnsRecords: DnsRecord[] = recSeeds.map((s, i) => makeRecord(hex32(200 + i), CF_ACME_ZONE_ID, 'acme.com', s, isoDaysAgo(540 - i * 7)));

  // Universe-coherent DNS on OUR company zone + each managed customer zone.
  const nwd = OUR_COMPANY.domain;
  type RecSeed = { zone_id: string; zone_name: string; type: DnsType; name: string; content: string; ttl: number; proxied: boolean; priority?: number; comment: string };
  const extraSeeds: RecSeed[] = [
    { zone_id: CF_NORTHWIND_ZONE_ID, zone_name: nwd, type: 'A', name: nwd, content: '198.51.100.20', ttl: 1, proxied: true, comment: 'apex' },
    { zone_id: CF_NORTHWIND_ZONE_ID, zone_name: nwd, type: 'CNAME', name: `www.${nwd}`, content: nwd, ttl: 1, proxied: true, comment: 'www redirect' },
    { zone_id: CF_NORTHWIND_ZONE_ID, zone_name: nwd, type: 'MX', name: nwd, content: 'aspmx.l.google.com', ttl: 1, proxied: false, priority: 1, comment: 'Google MX primary' },
    { zone_id: CF_NORTHWIND_ZONE_ID, zone_name: nwd, type: 'TXT', name: nwd, content: 'v=spf1 include:_spf.google.com ~all', ttl: 1, proxied: false, comment: 'SPF' },
  ];
  MANAGED_CUSTOMERS.forEach((c, ci) => {
    const zid = hex32(111 + ci);
    extraSeeds.push(
      { zone_id: zid, zone_name: c.domain, type: 'A', name: c.domain, content: `203.0.113.${20 + ci}`, ttl: 1, proxied: true, comment: 'apex' },
      { zone_id: zid, zone_name: c.domain, type: 'TXT', name: c.domain, content: `v=spf1 include:_spf.${nwd} ~all`, ttl: 1, proxied: false, comment: 'SPF (delegated to us)' },
    );
  });
  extraSeeds.forEach((s, i) => dnsRecords.push(makeRecord(hex32(250 + i), s.zone_id, s.zone_name, s, isoDaysAgo(300 - i * 5))));

  const workerSeeds: Array<{ id: string; usage: WorkerScript['usage_model']; routes: Array<{ pattern: string; zone_name: string }> }> = [
    { id: 'api-router', usage: 'standard', routes: [{ pattern: 'api.acme.com/*', zone_name: 'acme.com' }] },
    { id: 'image-resizer', usage: 'unbound', routes: [{ pattern: 'acme.com/cdn-cgi/image/*', zone_name: 'acme.com' }] },
    { id: 'auth-edge', usage: 'bundled', routes: [{ pattern: 'app.acme.com/auth/*', zone_name: 'acme.com' }] },
    { id: 'ab-test-splitter', usage: 'bundled', routes: [{ pattern: 'acme.com/*', zone_name: 'acme.com' }] },
  ];
  const workers: WorkerScript[] = workerSeeds.map((s, i) => ({
    id: s.id, created_on: isoDaysAgo(300 - i * 20), modified_on: isoDaysAgo(10 + i * 3), etag: token('', 400 + i, 32),
    usage_model: s.usage, compatibility_date: '2026-01-01', compatibility_flags: [], logpush: false,
    placement_mode: null, last_deployed_from: 'api', routes: s.routes,
  }));

  const kvNamespaces: KvNamespace[] = ['session-cache', 'feature-flags', 'rate-limit-counters', 'edge-config'].map((title, i) => ({ id: hex32(500 + i), title, supports_url_encoding: true }));

  void detInt; // (kept available for future jitter; not used by the simulator paths)
  return { account: ACCOUNT, zones, dnsRecords, workers, kvNamespaces, seq: 0 };
}

// ── v4 envelope builders (exactly what parseCfResponse expects) ───────────────
interface ResultInfo { page: number; per_page: number; count: number; total_count: number; total_pages: number; }

function ok(result: unknown, result_info?: ResultInfo): SimResponse {
  return json(200, { success: true, errors: [], messages: [], result, ...(result_info ? { result_info } : {}) });
}
/** Paginate (real defaults page=1, per_page=20; clamp 1..1000) + list envelope. */
function okList(items: unknown[], q: URLSearchParams): SimResponse {
  const total = items.length;
  const pp = Math.min(Math.max(Math.trunc(Number(q.get('per_page')) || 20) || 20, 1), 1000);
  const totalPages = total === 0 ? 0 : Math.ceil(total / pp);
  const pg = Math.min(Math.max(Math.trunc(Number(q.get('page')) || 1) || 1, 1), totalPages || 1);
  const slice = items.slice((pg - 1) * pp, pg * pp);
  return ok(slice, { page: pg, per_page: pp, count: slice.length, total_count: total, total_pages: totalPages });
}
/** Cloudflare error: HTTP code + {success:false, errors:[{code,message}]}. The
 *  adapter's parseCfResponse throws on success:false → faithful failure. */
function cfErr(httpStatus: number, code: number, message: string): SimResponse {
  return json(httpStatus, { success: false, errors: [{ code, message }], messages: [], result: null });
}
function authErr(): SimResponse {
  // Real CF: HTTP 400 with code 6003 for a malformed/absent token on the v4 surface.
  return cfErr(400, 6003, 'Invalid request headers');
}

function applyOrder<T>(items: T[], key: ((x: T) => string | number) | undefined, direction?: string | null): T[] {
  if (!key) return items;
  const dir = direction === 'desc' ? -1 : 1;
  return [...items].sort((a, b) => {
    const ka = key(a); const kb = key(b);
    return (ka < kb ? -1 : ka > kb ? 1 : 0) * dir;
  });
}

export function cloudflareSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return authErr();
  const w = getWorld(reqWorkspace(req), 'cloudflare', initCloudflareWorld);
  const { method, query } = req;
  // Strip the /client/v4 prefix → resource path the routing below matches on.
  const path = req.path.replace(/^\/client\/v4/, '');

  // ── Zones ──────────────────────────────────────────────────────────────────
  if (method === 'GET' && path === '/zones') {
    let zones = w.zones;
    const name = query.get('name');
    const status = query.get('status');
    if (name) zones = zones.filter((z) => z.name === name);
    if (status) zones = zones.filter((z) => z.status === status);
    const order = query.get('order') as 'name' | 'status' | null;
    zones = applyOrder(zones, order ? (z) => z[order] : undefined, query.get('direction'));
    return okList(zones, query);
  }
  const zoneId = path.match(/^\/zones\/([^/]+)$/);
  if (method === 'GET' && zoneId) {
    const z = w.zones.find((x) => x.id === zoneId[1]);
    return z ? ok(z) : cfErr(404, 1003, 'Invalid or missing zone id.');
  }

  // ── DNS records ──────────────────────────────────────────────────────────────
  const dnsList = path.match(/^\/zones\/([^/]+)\/dns_records$/);
  if (dnsList) {
    const zid = dnsList[1];
    if (!w.zones.find((z) => z.id === zid)) return cfErr(404, 1003, 'Invalid or missing zone id.');
    if (method === 'GET') {
      let records = w.dnsRecords.filter((r) => r.zone_id === zid);
      const type = query.get('type'); const name = query.get('name'); const content = query.get('content');
      if (type) records = records.filter((r) => r.type === type);
      if (name) records = records.filter((r) => r.name === name);
      if (content) records = records.filter((r) => r.content === content);
      const order = query.get('order');
      const keyFor = (r: DnsRecord): string | number =>
        order === 'ttl' ? r.ttl : order === 'proxied' ? (r.proxied ? 1 : 0) : order ? (r[order as keyof DnsRecord] as string) : '';
      records = applyOrder(records, order ? keyFor : undefined, query.get('direction'));
      return okList(records, query);
    }
    if (method === 'POST') {
      const b = parseBody(req) as { type?: DnsType; name?: string; content?: string; ttl?: number; proxied?: boolean; priority?: number; comment?: string };
      const zone = w.zones.find((z) => z.id === zid)!;
      if (!b.type || !b.name || b.content === undefined) return cfErr(400, 9000, 'Invalid DNS record: type, name and content are required.');
      if (w.dnsRecords.some((r) => r.zone_id === zid && r.type === b.type && r.name === b.name && r.content === b.content)) {
        return cfErr(409, 81057, 'Record already exists.');
      }
      const record = makeRecord(
        hex32(600 + ++w.seq), zid, zone.name,
        { type: b.type, name: b.name, content: b.content, ttl: b.ttl ?? 1, proxied: b.proxied ?? false, priority: b.priority, comment: b.comment ?? null },
        isoDaysAgo(0),
      );
      w.dnsRecords.push(record);
      return ok(record);
    }
  }
  const dnsRec = path.match(/^\/zones\/([^/]+)\/dns_records\/([^/]+)$/);
  if (dnsRec) {
    const [, zid, rid] = dnsRec;
    if (!w.zones.find((z) => z.id === zid)) return cfErr(404, 1003, 'Invalid or missing zone id.');
    const record = w.dnsRecords.find((r) => r.id === rid && r.zone_id === zid);
    if (method === 'GET') {
      return record ? ok(record) : cfErr(404, 81044, 'Record does not exist. (81044)');
    }
    if (method === 'PATCH' || method === 'PUT') {
      if (!record) return cfErr(404, 81044, 'Record does not exist. (81044)');
      const b = parseBody(req) as { type?: DnsType; name?: string; content?: string; proxied?: boolean; ttl?: number; comment?: string; priority?: number };
      if (b.type !== undefined) record.type = b.type;
      if (b.name !== undefined) record.name = b.name;
      if (b.content !== undefined) record.content = b.content;
      if (b.proxied !== undefined) record.proxied = record.proxiable && b.proxied;
      if (b.ttl !== undefined) record.ttl = b.ttl;
      if (b.comment !== undefined) record.comment = b.comment;
      if (b.priority !== undefined) record.priority = b.priority;
      record.modified_on = isoDaysAgo(0);
      return ok(record);
    }
    if (method === 'DELETE') {
      const idx = w.dnsRecords.findIndex((r) => r.id === rid && r.zone_id === zid);
      if (idx === -1) return cfErr(404, 81044, 'Record does not exist. (81044)');
      w.dnsRecords.splice(idx, 1);
      // Real CF delete returns result: { id } only.
      return ok({ id: rid });
    }
  }

  // ── Workers scripts ──────────────────────────────────────────────────────────
  const wkList = path.match(/^\/accounts\/([^/]+)\/workers\/scripts$/);
  if (method === 'GET' && wkList) {
    return ok(w.workers);
  }
  const wkScript = path.match(/^\/accounts\/([^/]+)\/workers\/scripts\/([^/]+)$/);
  if (wkScript) {
    const name = wkScript[2];
    if (method === 'GET') {
      const s = w.workers.find((x) => x.id === name);
      return s ? ok(s) : cfErr(404, 10007, 'workers.api.error.script_not_found');
    }
    if (method === 'PUT') {
      // Upload/deploy a script (write). The real upload is multipart; for the
      // mock we accept any body and key off the path's script name.
      const when = isoDaysAgo(0);
      const etag = hex32(700 + ++w.seq);
      const existing = w.workers.find((x) => x.id === name);
      if (existing) {
        existing.modified_on = when;
        existing.etag = etag;
        return ok(existing);
      }
      const worker: WorkerScript = {
        id: name, created_on: when, modified_on: when, etag, usage_model: 'standard',
        compatibility_date: '2026-01-01', compatibility_flags: [], logpush: false,
        placement_mode: null, last_deployed_from: 'api', routes: [],
      };
      w.workers.push(worker);
      return ok(worker);
    }
  }

  // ── Workers KV namespaces ─────────────────────────────────────────────────────
  const kvList = path.match(/^\/accounts\/([^/]+)\/storage\/kv\/namespaces$/);
  if (method === 'GET' && kvList) {
    const order = query.get('order') as 'id' | 'title' | null;
    const ns = applyOrder(w.kvNamespaces, order ? (n) => n[order] : undefined, query.get('direction'));
    return okList(ns, query);
  }

  // Unmodelled route → real CF 404 envelope (never empty-OK).
  return cfErr(404, 7000, `No route for that URI (${method} ${req.path})`);
}
