// 🟣 PROVIDER-CLOUD — Notion public-API simulator (api.notion.com/v1).
//
// SDK-passthrough strategy. The REAL @notionhq/client (v5.x, transport = global
// fetch → caught by the UNDICI MockAgent) builds every request: the agent calls
// `notion.api {method, params}`, the SDK turns that into an HTTP call, and PARSES
// our JSON reply (`await res.text()` → `JSON.parse`; `!res.ok` → buildRequestError
// reads `{code, message}`). A wrong-shaped reply makes the SDK throw — that is the
// correctness gate. Real-shaped envelopes (list/page/database/user objects, the
// Notion error object), Bearer-token validation on the wire, a mutable
// per-workspace world (create_page / append mutate; a follow-up read sees them),
// and a real 404 error object on unmodelled routes (never empty-OK).
//
// Wire map (developers.notion.com/reference, SDK default Notion-Version 2025-09-03):
//   POST   /v1/search                              → search           → list envelope
//   POST   /v1/pages                               → pages.create     → page object
//   GET    /v1/pages/{id}                          → pages.retrieve   → page object
//   PATCH  /v1/pages/{id}                          → pages.update     → page object
//   GET    /v1/databases/{id}                      → databases.retrieve → database object
//   POST   /v1/data_sources/{id}/query             → dataSources.query→ list of pages
//   PATCH  /v1/blocks/{id}/children                → blocks.children.append → list (block)
//   GET    /v1/users                               → users.list       → list of users
//   GET    /v1/users/me                            → users.me         → bot user object
//
// Coherent with the shared business universe (_seed.ts: Northwind Trading Co.,
// CUSTOMERS, INVOICES INV-2001…2010, PEOPLE) so the Customers/AR databases here
// reference the SAME accounts a Stripe charge / QuickBooks invoice / bank deposit do.
// Determinism (_seed §): NO Date.now()/Math.random() — ids/timestamps derive from
// fixed seeds; two fresh workspaces seed byte-identically.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import {
  CUSTOMERS,
  INVOICES,
  PEOPLE,
  customerByKey,
  isoDaysAgo,
  searchScore,
} from '../../mock/providers/_seed';

// ── Internal world shape (compact; rendered into real wire shapes below) ────────

interface PropTitle { type: 'title'; text: string }
interface PropRich { type: 'rich_text'; text: string }
interface PropNumber { type: 'number'; number: number | null }
interface PropSelect { type: 'select'; name: string | null; color: string }
interface PropStatus { type: 'status'; name: string | null; color: string }
interface PropMulti { type: 'multi_select'; options: { name: string; color: string }[] }
interface PropDate { type: 'date'; start: string | null }
interface PropPeople { type: 'people'; names: string[] }
type Prop = PropTitle | PropRich | PropNumber | PropSelect | PropStatus | PropMulti | PropDate | PropPeople;

interface Page {
  id: string;
  created_time: string;
  last_edited_time: string;
  parent: { type: 'database_id'; database_id: string } | { type: 'page_id'; page_id: string } | { type: 'workspace'; workspace: true };
  archived: boolean;
  icon: { type: 'emoji'; emoji: string } | null;
  url: string;
  // Free-text wiki body (markdown-ish) kept for search/get/append parity.
  content: string;
  properties: Record<string, Prop>;
}

interface DataSource {
  id: string;
  name: string;
  // Schema: property-name → config (select/status options etc.).
  properties: Record<string, { type: string; options?: { name: string; color: string }[] }>;
}

interface Database {
  id: string;
  created_time: string;
  title: string;
  url: string;
  // 2025-09-03: a database carries one or more data sources; rows live under a
  // data source and `dataSources.query` is the query surface. We model 1:1.
  data_source: DataSource;
}

export interface NotionWorld {
  pages: Page[];
  databases: Database[];
  seq: number;
}

// ── Prop builders ───────────────────────────────────────────────────────────────

const ttl = (text: string): PropTitle => ({ type: 'title', text });
const rich = (text: string): PropRich => ({ type: 'rich_text', text });
const num = (n: number): PropNumber => ({ type: 'number', number: n });
const sel = (name: string, color: string): PropSelect => ({ type: 'select', name, color });
const stat = (name: string, color: string): PropStatus => ({ type: 'status', name, color });
const multi = (options: { name: string; color: string }[]): PropMulti => ({ type: 'multi_select', options });
const dt = (start: string): PropDate => ({ type: 'date', start });
const ppl = (...names: string[]): PropPeople => ({ type: 'people', names });

const ICONS = ['📄', '📝', '🚀', '🧭', '📊', '🐛', '🎯', '🗂️', '📌', '💡'];

// ── Deterministic dashed-uuid helpers ──────────────────────────────────────────
// FNV-1a → hex sliced into uuid groups; no randomness, stable across runs.

function nameUuid(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const hex = (n: number, len: number) => (n >>> 0).toString(16).padStart(8, '0').slice(0, len);
  const a = hex(h, 8);
  const b = hex(Math.imul(h, 0x9e3779b1), 4);
  const c = hex(Math.imul(h, 0x85ebca6b), 3);
  const d = hex(Math.imul(h, 0xc2b2ae35), 3);
  const e = hex(Math.imul(h, 0x27d4eb2f), 8) + hex(Math.imul(h ^ 0x5bd1e995, 1), 4);
  return `${a}-${b}-4${c}-a${d}-${e.slice(0, 12)}`;
}
const optionId = (name: string): string => nameUuid(`opt:${name}`);
const propertyId = (name: string, type: string): string => (type === 'title' ? 'title' : nameUuid(`prop:${name}`).slice(0, 4));

// A fixed synthetic "integration bot" — every created_by/last_edited_by is this
// bot (the connection's own integration), like a real Notion integration appears.
const BOT_USER = { object: 'user', id: 'bot00000-0000-4000-a000-000000000000' } as const;

const DEFAULT_ANNOTATIONS = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' } as const;

/** A real Notion rich-text array from a plain string (one `text` run, no link). */
function richTextArray(plain: string): unknown[] {
  if (!plain) return [];
  return [{ type: 'text', text: { content: plain, link: null }, annotations: { ...DEFAULT_ANNOTATIONS }, plain_text: plain, href: null }];
}

function userRef(name: string): unknown {
  return { object: 'user', id: nameUuid(`person:${name}`), name };
}

// ── World seed (Northwind Trading Co.) ──────────────────────────────────────────

function dsId(slug: string): string { return nameUuid(`ds:${slug}`); }

function initNotionWorld(): NotionWorld {
  const pages: Page[] = [];
  let seq = 0;
  const pgId = (n: number) => nameUuid(`seedpage:${n}`);

  // ── Data sources (== databases, 1 ds each) ────────────────────────────────────
  const roadmapDs: DataSource = {
    id: dsId('roadmap'), name: 'Product Roadmap',
    properties: {
      Name: { type: 'title' },
      Status: { type: 'status', options: [{ name: 'Backlog', color: 'gray' }, { name: 'In progress', color: 'blue' }, { name: 'In review', color: 'yellow' }, { name: 'Shipped', color: 'green' }] },
      Owner: { type: 'people' },
      Priority: { type: 'select', options: [{ name: 'P0', color: 'red' }, { name: 'P1', color: 'orange' }, { name: 'P2', color: 'gray' }] },
      'Target date': { type: 'date' },
      Effort: { type: 'number' },
    },
  };
  const customersDs: DataSource = {
    id: dsId('customers'), name: 'Customers',
    properties: {
      Name: { type: 'title' },
      Status: { type: 'select', options: [{ name: 'Active', color: 'green' }, { name: 'Prospect', color: 'blue' }, { name: 'Churned', color: 'red' }] },
      'Contact person': { type: 'rich_text' },
      Email: { type: 'rich_text' },
      Country: { type: 'select', options: [{ name: 'US', color: 'blue' }, { name: 'IT', color: 'green' }, { name: 'DE', color: 'orange' }] },
    },
  };
  const arDs: DataSource = {
    id: dsId('ar'), name: 'Accounts Receivable',
    properties: {
      'Invoice #': { type: 'title' },
      Customer: { type: 'rich_text' },
      Amount: { type: 'number' },
      Status: { type: 'status', options: [{ name: 'Paid', color: 'green' }, { name: 'Open', color: 'blue' }, { name: 'Overdue', color: 'red' }] },
    },
  };

  const databases: Database[] = [
    { id: nameUuid('db:roadmap'), created_time: isoDaysAgo(180), title: 'Product Roadmap', url: `https://www.notion.so/${nameUuid('db:roadmap').replace(/-/g, '')}`, data_source: roadmapDs },
    { id: nameUuid('db:customers'), created_time: isoDaysAgo(160), title: 'Customers', url: `https://www.notion.so/${nameUuid('db:customers').replace(/-/g, '')}`, data_source: customersDs },
    { id: nameUuid('db:ar'), created_time: isoDaysAgo(70), title: 'Accounts Receivable', url: `https://www.notion.so/${nameUuid('db:ar').replace(/-/g, '')}`, data_source: arDs },
  ];

  // ── Wiki pages (free text, parent=workspace) ──────────────────────────────────
  const wiki = (title: string, content: string, days: number): void => {
    const id = pgId(seq);
    pages.push({
      id, created_time: isoDaysAgo(days), last_edited_time: isoDaysAgo(Math.max(0, days - 7)),
      parent: { type: 'workspace', workspace: true }, archived: false,
      icon: { type: 'emoji', emoji: ICONS[seq % ICONS.length] },
      url: `https://www.notion.so/${id.replace(/-/g, '')}`, content,
      properties: { Name: ttl(title) },
    });
    seq += 1;
  };
  wiki('Q3 Launch Plan', 'Goals, timeline, owners, and the go-to-market checklist for the Q3 release.', 40);
  wiki('Engineering Onboarding Guide', 'Local setup, repo tour, on-call rotation, and the deploy runbook.', 120);
  wiki('2026 OKRs', 'Company objectives and key results for FY2026, by quarter.', 160);
  wiki('Incident Postmortem — Payments Outage', 'Timeline, root cause (Stripe webhook retries), impact, and action items.', 18);
  wiki('Weekly Sync Notes — 2026-06-01', 'Agenda, decisions, and action items from the weekly leadership sync.', 2);
  wiki('Vendor Security Review', 'SOC2 status, data residency, and risk notes for our top vendors.', 75);

  // ── Database rows (pages whose parent is a database; properties typed) ─────────
  const row = (db: Database, props: Record<string, Prop>, days: number): void => {
    const id = pgId(seq);
    pages.push({
      id, created_time: isoDaysAgo(days), last_edited_time: isoDaysAgo(Math.max(0, days - 3)),
      parent: { type: 'database_id', database_id: db.id }, archived: false, icon: null,
      url: `https://www.notion.so/${id.replace(/-/g, '')}`, content: '', properties: props,
    });
    seq += 1;
  };

  // Product Roadmap rows
  ([
    ['Multi-account connector bindings', 'In progress', 'blue', 'P0', 'red', 20, 8],
    ['Mandate Center UI', 'In review', 'yellow', 'P0', 'red', 12, 5],
    ['Dark mode for settings', 'Backlog', 'gray', 'P2', 'gray', 35, 3],
    ['Voice channel rooms', 'Shipped', 'green', 'P1', 'orange', 4, 13],
  ] as const).forEach(([name, st, sc, pr, pc, target, effort], i) =>
    row(databases[0], {
      Name: ttl(name), Status: stat(st, sc), Owner: ppl(PEOPLE[i % PEOPLE.length].name),
      Priority: sel(pr, pc), 'Target date': dt(isoDaysAgo(-target).slice(0, 10)), Effort: num(effort),
    }, 60 + i));

  // Customers rows — one per universe CUSTOMER (matches QuickBooks/Stripe/CRM).
  CUSTOMERS.forEach((c, i) => {
    const hasInvoice = INVOICES.some((inv) => inv.customerKey === c.key);
    const [statusName, statusColor] = hasInvoice ? ['Active', 'green'] : ['Prospect', 'blue'];
    const countryColor = c.country === 'US' ? 'blue' : c.country === 'IT' ? 'green' : 'orange';
    row(databases[1], {
      Name: ttl(c.name), Status: sel(statusName, statusColor),
      'Contact person': rich(c.contactName), Email: rich(c.contactEmail), Country: sel(c.country, countryColor),
    }, 150 - i * 4);
  });

  // Accounts Receivable rows — the canonical AR ledger (INV-2001…2010), amounts/
  // statuses match QuickBooks. Amount in dollars (DB number format = dollar).
  INVOICES.forEach((inv) => {
    const cust = customerByKey(inv.customerKey);
    const [statusName, statusColor] =
      inv.status === 'paid' ? ['Paid', 'green'] : inv.status === 'open' ? ['Open', 'blue'] : ['Overdue', 'red'];
    row(databases[2], {
      'Invoice #': ttl(inv.number), Customer: rich(cust.name),
      Amount: num(inv.amountCents / 100), Status: stat(statusName, statusColor),
    }, inv.issuedDaysAgo);
  });

  return { pages, databases, seq };
}

// ── Wire rendering (compact internal → REAL Notion JSON) ────────────────────────

function renderProp(name: string, p: Prop): unknown {
  const id = propertyId(name, p.type);
  switch (p.type) {
    case 'title':
      return { id, type: 'title', title: richTextArray(p.text) };
    case 'rich_text':
      return { id, type: 'rich_text', rich_text: richTextArray(p.text) };
    case 'number':
      return { id, type: 'number', number: p.number };
    case 'select':
      return { id, type: 'select', select: p.name ? { id: optionId(p.name), name: p.name, color: p.color } : null };
    case 'status':
      return { id, type: 'status', status: p.name ? { id: optionId(p.name), name: p.name, color: p.color } : null };
    case 'multi_select':
      return { id, type: 'multi_select', multi_select: p.options.map((o) => ({ id: optionId(o.name), name: o.name, color: o.color })) };
    case 'date':
      return { id, type: 'date', date: p.start ? { start: p.start, end: null, time_zone: null } : null };
    case 'people':
      return { id, type: 'people', people: p.names.map((n) => userRef(n)) };
  }
}

function pageTitle(p: Page): string {
  const t = Object.values(p.properties).find((v) => v.type === 'title') as PropTitle | undefined;
  return t?.text ?? '';
}

function renderPage(p: Page): unknown {
  const properties: Record<string, unknown> = {};
  // A page always exposes a title property (Notion invariant).
  const hasTitle = Object.values(p.properties).some((v) => v.type === 'title');
  const props: Record<string, Prop> = hasTitle ? p.properties : { Name: ttl(''), ...p.properties };
  for (const [name, prop] of Object.entries(props)) properties[name] = renderProp(name, prop);
  return {
    object: 'page',
    id: p.id,
    created_time: p.created_time,
    last_edited_time: p.last_edited_time,
    created_by: { ...BOT_USER },
    last_edited_by: { ...BOT_USER },
    cover: null,
    icon: p.icon,
    parent: p.parent,
    archived: p.archived,
    in_trash: p.archived,
    properties,
    url: p.url,
    public_url: null,
  };
}

function renderDataSourceSchema(ds: DataSource): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [name, cfg] of Object.entries(ds.properties)) {
    const id = propertyId(name, cfg.type);
    const base: Record<string, unknown> = { id, name, type: cfg.type };
    if (cfg.type === 'select' || cfg.type === 'status') {
      base[cfg.type] = { options: (cfg.options ?? []).map((o) => ({ id: optionId(o.name), name: o.name, color: o.color })) };
    } else if (cfg.type === 'multi_select') {
      base.multi_select = { options: (cfg.options ?? []).map((o) => ({ id: optionId(o.name), name: o.name, color: o.color })) };
    } else {
      base[cfg.type] = {};
    }
    properties[name] = base;
  }
  return properties;
}

function renderDatabase(d: Database): unknown {
  return {
    object: 'database',
    id: d.id,
    created_time: d.created_time,
    last_edited_time: d.created_time,
    created_by: { ...BOT_USER },
    last_edited_by: { ...BOT_USER },
    title: richTextArray(d.title),
    description: [],
    icon: null,
    cover: null,
    parent: { type: 'workspace', workspace: true },
    url: d.url,
    public_url: null,
    archived: false,
    in_trash: false,
    is_inline: false,
    // 2025-09-03 surfaces the database's data sources (id + name).
    data_sources: [{ id: d.data_source.id, name: d.data_source.name }],
    properties: renderDataSourceSchema(d.data_source),
  };
}

/** The REAL Notion paginated list envelope. `objectType` selects the discriminator
 *  + its (empty) companion key. */
function listEnvelope(results: unknown[], objectType: 'page_or_database' | 'block' | 'user', nextCursor: string | null): unknown {
  return {
    object: 'list',
    results,
    next_cursor: nextCursor,
    has_more: nextCursor !== null,
    type: objectType,
    [objectType]: {},
    request_id: nameUuid(`req:${objectType}:${results.length}`),
  };
}

// ── Errors (real Notion error object; SDK reads `{code, message}`) ───────────────

type NotionErrorCode = 'object_not_found' | 'validation_error' | 'invalid_request' | 'unauthorized';
const ERROR_STATUS: Record<NotionErrorCode, number> = {
  object_not_found: 404, validation_error: 400, invalid_request: 400, unauthorized: 401,
};
function notionError(code: NotionErrorCode, message: string): SimResponse {
  return json(ERROR_STATUS[code], { object: 'error', status: ERROR_STATUS[code], code, message, request_id: nameUuid(`err:${code}:${message}`) });
}

// ── Universe people → real Notion "user" objects (users.list / users.me) ────────

function renderUser(name: string, email: string, type: 'person' | 'bot'): unknown {
  if (type === 'bot') {
    return {
      object: 'user', id: BOT_USER.id, name: 'Northwind Integration', avatar_url: null,
      type: 'bot', bot: { owner: { type: 'workspace', workspace: true }, workspace_name: 'Northwind Trading Co.' },
    };
  }
  return { object: 'user', id: nameUuid(`person:${name}`), name, avatar_url: null, type: 'person', person: { email } };
}

// ── Search / query helpers ──────────────────────────────────────────────────────

function propPlain(p: Prop | undefined): string {
  if (!p) return '';
  switch (p.type) {
    case 'title': return p.text;
    case 'rich_text': return p.text;
    case 'select': return p.name ?? '';
    case 'status': return p.name ?? '';
    case 'multi_select': return p.options.map((o) => o.name).join(',');
    case 'number': return p.number === null ? '' : String(p.number);
    case 'date': return p.start ?? '';
    case 'people': return p.names.join(',');
  }
}

// ── The simulator ────────────────────────────────────────────────────────────────

export function notionSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return notionError('unauthorized', 'API token is invalid.');
  const w = getWorld<NotionWorld>(reqWorkspace(req), 'notion', initNotionWorld);
  const { method, path } = req;

  // POST /v1/search
  if (method === 'POST' && path === '/v1/search') {
    const b = parseBody(req) as {
      query?: string;
      filter?: { property?: string; value?: 'page' | 'database' };
      sort?: { timestamp?: 'last_edited_time'; direction?: 'ascending' | 'descending' };
      start_cursor?: string;
      page_size?: number;
    };
    const objFilter = b.filter?.value;
    const q = b.query ?? '';
    const matchAll = q.trim() === '';
    const scored: { score: number; editedAt: string; item: unknown }[] = [];
    if (!objFilter || objFilter === 'page') {
      for (const p of w.pages) {
        const score = matchAll ? 1 : searchScore(`${pageTitle(p)}\n${p.content}`, q);
        if (score > 0) scored.push({ score, editedAt: p.last_edited_time, item: renderPage(p) });
      }
    }
    if (!objFilter || objFilter === 'database') {
      for (const d of w.databases) {
        const score = matchAll ? 1 : searchScore(d.title, q);
        if (score > 0) scored.push({ score, editedAt: d.created_time, item: renderDatabase(d) });
      }
    }
    if (b.sort) {
      const dir = b.sort.direction === 'ascending' ? 1 : -1;
      scored.sort((a, c) => dir * (a.editedAt < c.editedAt ? -1 : a.editedAt > c.editedAt ? 1 : 0));
    } else {
      scored.sort((a, c) => c.score - a.score);
    }
    return json(200, paginate(scored.map((s) => s.item), b.start_cursor, b.page_size, 'page_or_database'));
  }

  // POST /v1/pages — create a page
  if (method === 'POST' && path === '/v1/pages') {
    const b = parseBody(req) as { parent?: { database_id?: string; page_id?: string; type?: string }; properties?: Record<string, unknown>; icon?: Page['icon'] };
    const parentDb = b.parent?.database_id;
    const parentPage = b.parent?.page_id;
    const resolvedParent: Page['parent'] = parentDb
      ? { type: 'database_id', database_id: parentDb }
      : parentPage
        ? { type: 'page_id', page_id: parentPage }
        : { type: 'workspace', workspace: true };
    if (resolvedParent.type === 'database_id' && !w.databases.find((d) => d.id === resolvedParent.database_id)) {
      return notionError('validation_error', `Could not find database with ID: ${resolvedParent.database_id}. Make sure the relevant pages and databases are shared with your integration.`);
    }
    const props = parseProperties(b.properties);
    const id = nameUuid(`newpage:${reqWorkspace(req)}:${w.seq}`);
    w.seq += 1;
    const now = SEED_NOW;
    const page: Page = {
      id, created_time: now, last_edited_time: now, parent: resolvedParent,
      archived: false, icon: b.icon ?? null, url: `https://www.notion.so/${id.replace(/-/g, '')}`,
      content: '', properties: props,
    };
    w.pages.push(page);
    return json(200, renderPage(page));
  }

  // GET /v1/pages/{id}
  const getPage = path.match(/^\/v1\/pages\/([^/]+)$/);
  if (method === 'GET' && getPage) {
    const p = w.pages.find((x) => x.id === getPage[1]);
    return p ? json(200, renderPage(p)) : notionError('object_not_found', `Could not find page with ID: ${getPage[1]}. Make sure the relevant pages and databases are shared with your integration.`);
  }

  // PATCH /v1/pages/{id} — update properties / archive
  if (method === 'PATCH' && getPage) {
    const p = w.pages.find((x) => x.id === getPage[1]);
    if (!p) return notionError('object_not_found', `Could not find page with ID: ${getPage[1]}.`);
    const b = parseBody(req) as { properties?: Record<string, unknown>; archived?: boolean; in_trash?: boolean };
    if (b.properties) {
      const updates = parseProperties(b.properties);
      for (const [k, v] of Object.entries(updates)) p.properties[k] = v;
    }
    if (typeof b.archived === 'boolean') p.archived = b.archived;
    if (typeof b.in_trash === 'boolean') p.archived = b.in_trash;
    p.last_edited_time = SEED_NOW;
    return json(200, renderPage(p));
  }

  // GET /v1/databases/{id}
  const getDb = path.match(/^\/v1\/databases\/([^/]+)$/);
  if (method === 'GET' && getDb) {
    const d = w.databases.find((x) => x.id === getDb[1] || x.data_source.id === getDb[1]);
    return d ? json(200, renderDatabase(d)) : notionError('object_not_found', `Could not find database with ID: ${getDb[1]}. Make sure the relevant pages and databases are shared with your integration.`);
  }

  // POST /v1/data_sources/{id}/query
  const queryDs = path.match(/^\/v1\/data_sources\/([^/]+)\/query$/);
  if (method === 'POST' && queryDs) {
    const db = w.databases.find((x) => x.data_source.id === queryDs[1] || x.id === queryDs[1]);
    if (!db) return notionError('object_not_found', `Could not find data source with ID: ${queryDs[1]}. Make sure the relevant pages and databases are shared with your integration.`);
    const b = parseBody(req) as {
      filter?: { property?: string; [k: string]: unknown };
      sorts?: { property?: string; direction?: 'ascending' | 'descending' }[];
      start_cursor?: string;
      page_size?: number;
    };
    let rows = w.pages.filter((p) => p.parent.type === 'database_id' && p.parent.database_id === db.id);
    // Filter: support {property, <type>:{equals}} and a flat {property, equals}.
    if (b.filter?.property) {
      const f = b.filter as Record<string, unknown> & { property: string };
      const eq = extractEquals(f);
      if (eq !== undefined) rows = rows.filter((p) => propPlain(p.properties[f.property]) === eq);
    }
    if (b.sorts?.length && b.sorts[0].property) {
      const s = b.sorts[0];
      const prop = s.property as string;
      rows = [...rows].sort((a, c) => {
        const av = propPlain(a.properties[prop]); const cv = propPlain(c.properties[prop]);
        const cmp = av < cv ? -1 : av > cv ? 1 : 0;
        return s.direction === 'descending' ? -cmp : cmp;
      });
    }
    return json(200, paginate(rows.map((p) => renderPage(p)), b.start_cursor, b.page_size, 'page_or_database'));
  }

  // PATCH /v1/blocks/{id}/children — append blocks to a page
  const append = path.match(/^\/v1\/blocks\/([^/]+)\/children$/);
  if (method === 'PATCH' && append) {
    const p = w.pages.find((x) => x.id === append[1]);
    if (!p) return notionError('object_not_found', `Could not find block with ID: ${append[1]}.`);
    const b = parseBody(req) as { children?: unknown[] };
    const children = Array.isArray(b.children) ? b.children : [];
    const now = SEED_NOW;
    const results = children.map((child, i) => {
      const text = extractBlockText(child);
      if (text) p.content = p.content ? `${p.content}\n${text}` : text;
      const blockId = nameUuid(`block:${p.id}:${w.seq}:${i}`);
      return {
        object: 'block', id: blockId, parent: { type: 'page_id', page_id: p.id },
        type: 'paragraph', created_time: now, last_edited_time: now,
        created_by: { ...BOT_USER }, last_edited_by: { ...BOT_USER },
        has_children: false, archived: false, in_trash: false,
        paragraph: { rich_text: richTextArray(text), color: 'default' },
      };
    });
    w.seq += 1;
    p.last_edited_time = now;
    return json(200, listEnvelope(results, 'block', null));
  }

  // GET /v1/users/me — the integration bot
  if (method === 'GET' && path === '/v1/users/me') {
    return json(200, renderUser('Northwind Integration', '', 'bot'));
  }

  // GET /v1/users — workspace members (our PEOPLE) + the integration bot
  if (method === 'GET' && path === '/v1/users') {
    const users = [
      ...PEOPLE.map((p) => renderUser(p.name, p.email, 'person')),
      renderUser('Northwind Integration', '', 'bot'),
    ];
    return json(200, listEnvelope(users, 'user', null));
  }

  return notionError('invalid_request', `Invalid request URL. (${method} ${path})`);
}

const SEED_NOW = new Date(Date.parse('2026-06-01T12:00:00.000Z')).toISOString();

/** Offset-based pagination matching the action-mock convention (cursor = offset). */
function paginate(all: unknown[], startCursor: string | undefined, pageSize: number | undefined, type: 'page_or_database'): unknown {
  const start = startCursor ? Math.max(0, parseInt(startCursor, 10) || 0) : 0;
  const size = pageSize ?? all.length;
  const slice = all.slice(start, start + size);
  const nextCursor = start + size < all.length ? String(start + size) : null;
  return listEnvelope(slice, type, nextCursor);
}

/** Pull the `equals` target out of a Notion property filter
 *  ({property, status:{equals}} / {property, select:{equals}} / {property, title:{equals}}
 *  / a flat {property, equals}). Returns undefined when no equals condition. */
function extractEquals(f: Record<string, unknown> & { property: string }): string | undefined {
  if (typeof f.equals === 'string') return f.equals;
  for (const [k, v] of Object.entries(f)) {
    if (k === 'property') continue;
    if (v && typeof v === 'object' && typeof (v as { equals?: unknown }).equals === 'string') {
      return (v as { equals: string }).equals;
    }
  }
  return undefined;
}

/** Parse a Notion `properties` write payload (real typed-value wire shape) into the
 *  compact internal Prop map. Handles title/rich_text/number/select/status/
 *  multi_select/date/people, the forms the agent actually sends on create/update. */
function parseProperties(raw: Record<string, unknown> | undefined): Record<string, Prop> {
  const out: Record<string, Prop> = {};
  if (!raw) return out;
  for (const [name, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object') continue;
    const v = value as Record<string, unknown>;
    if (Array.isArray(v.title)) {
      out[name] = ttl(plainFromRichText(v.title));
    } else if (Array.isArray(v.rich_text)) {
      out[name] = rich(plainFromRichText(v.rich_text));
    } else if (typeof v.number === 'number') {
      out[name] = num(v.number);
    } else if (v.select && typeof v.select === 'object') {
      const s = v.select as { name?: string; color?: string };
      out[name] = sel(s.name ?? '', s.color ?? 'default');
    } else if (v.status && typeof v.status === 'object') {
      const s = v.status as { name?: string; color?: string };
      out[name] = stat(s.name ?? '', s.color ?? 'default');
    } else if (Array.isArray(v.multi_select)) {
      out[name] = multi((v.multi_select as { name?: string; color?: string }[]).map((o) => ({ name: o.name ?? '', color: o.color ?? 'default' })));
    } else if (v.date && typeof v.date === 'object') {
      const d = v.date as { start?: string };
      out[name] = dt(d.start ?? '');
    } else if (Array.isArray(v.people)) {
      out[name] = ppl(...(v.people as { name?: string }[]).map((o) => o.name ?? ''));
    }
  }
  return out;
}

/** Plain text from a Notion rich-text array ([{text:{content}, plain_text}]). */
function plainFromRichText(arr: unknown[]): string {
  return arr
    .map((r) => {
      const o = r as { plain_text?: string; text?: { content?: string } };
      return o.plain_text ?? o.text?.content ?? '';
    })
    .join('');
}

/** Extract the paragraph text from an appended block child (the agent sends a real
 *  block shape: {paragraph:{rich_text:[{text:{content}}]}} or {type, <type>:…}). */
function extractBlockText(child: unknown): string {
  if (!child || typeof child !== 'object') return '';
  const c = child as Record<string, unknown>;
  const type = (typeof c.type === 'string' ? c.type : 'paragraph') as string;
  const block = c[type] as { rich_text?: unknown[] } | undefined;
  if (block && Array.isArray(block.rich_text)) return plainFromRichText(block.rich_text);
  if (c.paragraph && typeof c.paragraph === 'object') {
    const para = c.paragraph as { rich_text?: unknown[] };
    if (Array.isArray(para.rich_text)) return plainFromRichText(para.rich_text);
  }
  return '';
}
