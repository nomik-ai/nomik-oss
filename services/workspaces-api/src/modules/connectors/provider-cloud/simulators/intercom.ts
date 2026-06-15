// 🟣 PROVIDER-CLOUD — Intercom REST simulator (api.intercom.io, version 2.x).
//
// REST routing strategy (caught by the undici/fetch layer — intercom-client@7 is a
// Fern SDK on global `fetch`). The real adapter is a full SDK passthrough
// (`intercom api {method}`), so the SDK builds the request and PARSES the response:
//   • contacts.search       → POST /contacts/search   ({type:'list', data, total_count, pages})
//   • conversations.list     → GET  /conversations     ({type:'conversation.list', conversations, total_count, pages})
//   • conversations.find     → GET  /conversations/{id} (full Conversation incl. conversation_parts)
//   • contacts.find          → GET  /contacts/{id}     (full Contact)
//   • contacts.create        → POST /contacts          (full Contact — write, mutates world)
//   • conversations.reply    → POST /conversations/{id}/reply (updated Conversation — write, mutates world)
// Bearer-key auth on the wire; 404 error-list envelope on unmodelled routes (never
// empty-OK). The SDK's pagination Page reads `response.pages.next.starting_after`
// (null ⇒ single page) and `response.data` / `response.conversations` for items, so
// the envelopes below are exact. Universe-coherent: contacts/conversations are the
// shared Northwind customers (CUSTOMERS) chatting with support — the SAME names,
// emails and INV numbers seen in stripe/quickbooks/gmail.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import { CUSTOMERS, PEOPLE, epochSecDaysAgo, token } from '../../mock/providers/_seed';

const SEED_NOW = Math.floor(Date.parse('2026-06-01T12:00:00Z') / 1000);

// Real Intercom workspace_id is a short opaque app id (not "mock_workspace").
const WORKSPACE_ID = 'ecahpwf5';
// Admins map to Northwind support teammates (the universe PEOPLE support staff).
const ADMINS: ReadonlyArray<{ id: string; name: string; email: string }> = [
  { id: '8010101', name: 'Sofia Romano', email: 'sofia@northwind.example' },
  { id: '8010102', name: 'Marcus Bell', email: 'marcus@northwind.example' },
  { id: '8010103', name: 'Priya Nair', email: 'priya@northwind.example' },
];

type Row = Record<string, unknown>;

function hexId(i: number): string {
  return token('', i * 13 + 7, 24);
}

function adminById(id: string): { type: 'admin'; id: string; name: string; email: string } {
  const a = ADMINS.find((x) => x.id === id) ?? ADMINS[0];
  return { type: 'admin', id: a.id, name: a.name, email: a.email };
}

interface IntercomContact extends Row {
  type: 'contact';
  id: string;
  external_id: string | null;
  workspace_id: string;
  role: 'user' | 'lead';
  email: string;
  phone: string | null;
  name: string | null;
  owner_id: number | null;
  created_at: number;
  updated_at: number;
  signed_up_at: number | null;
  last_seen_at: number | null;
}

interface ConversationPart extends Row {
  type: 'conversation_part';
  id: string;
  part_type: string;
  body: string | null;
  created_at: number;
  updated_at: number;
  notified_at: number;
  assigned_to: null;
  author: { type: string; id: string; name: string | null; email: string | null };
  attachments: unknown[];
  external_id: string | null;
  redacted: boolean;
}

interface Conversation extends Row {
  type: 'conversation';
  id: string;
  created_at: number;
  updated_at: number;
  waiting_since: number | null;
  snoozed_until: number | null;
  open: boolean;
  state: 'open' | 'snoozed' | 'closed';
  read: boolean;
  priority: string;
  admin_assignee_id: number | null;
  team_assignee_id: number | null;
  source: Row;
  contacts: { type: 'contact.list'; contacts: Array<{ type: 'contact'; id: string }> };
  conversation_parts: { type: 'conversation_part.list'; conversation_parts: ConversationPart[]; total_count: number };
}

export interface IntercomWorld {
  contacts: IntercomContact[];
  conversations: Conversation[];
}

function makeContact(opts: {
  i: number;
  role: 'user' | 'lead';
  email: string;
  name: string;
  phone: string | null;
  ownerId: number | null;
  createdAt: number;
  lastSeenAt: number | null;
  externalId?: string | null;
}): IntercomContact {
  const domain = opts.email.includes('@') ? opts.email.split('@')[1] : '';
  return {
    type: 'contact',
    id: hexId(opts.i),
    external_id: opts.externalId ?? null,
    workspace_id: WORKSPACE_ID,
    role: opts.role,
    email: opts.email,
    phone: opts.phone,
    name: opts.name,
    avatar: null,
    owner_id: opts.ownerId,
    email_domain: domain,
    has_hard_bounced: false,
    marked_email_as_spam: false,
    unsubscribed_from_emails: false,
    created_at: opts.createdAt,
    updated_at: opts.lastSeenAt ?? opts.createdAt,
    signed_up_at: opts.role === 'user' ? opts.createdAt : null,
    last_seen_at: opts.lastSeenAt,
    last_replied_at: opts.role === 'user' ? opts.lastSeenAt : null,
    last_contacted_at: opts.lastSeenAt,
    language_override: null,
    browser: 'chrome',
    browser_version: '124.0.0',
    browser_language: 'en-US',
    os: 'Mac OS X',
    location: { type: 'location', country: 'United States', region: null, city: null },
    custom_attributes: { email_domain: domain },
    tags: { type: 'list', data: [], total_count: 0, has_more: false, url: `/contacts/${hexId(opts.i)}/tags` },
    notes: { type: 'list', data: [], total_count: 0, has_more: false, url: `/contacts/${hexId(opts.i)}/notes` },
    companies: { type: 'list', data: [], total_count: 0, has_more: false, url: `/contacts/${hexId(opts.i)}/companies` },
    social_profiles: { type: 'list', data: [] },
  };
}

function makePart(opts: {
  id: string;
  partType: string;
  body: string | null;
  createdAt: number;
  author: ConversationPart['author'];
}): ConversationPart {
  return {
    type: 'conversation_part',
    id: opts.id,
    part_type: opts.partType,
    body: opts.body,
    created_at: opts.createdAt,
    updated_at: opts.createdAt,
    notified_at: opts.createdAt,
    assigned_to: null,
    author: opts.author,
    attachments: [],
    external_id: null,
    redacted: false,
  };
}

// Shared-universe support inbox: each Northwind CUSTOMER chats with support, so a
// thread references the SAME customer (name + email + INV number) seen in
// stripe/quickbooks/gmail. Deterministic; matches the action-mock's universe threads.
const UNIVERSE_THREADS: ReadonlyArray<{
  key: string;
  role: 'user' | 'lead';
  state: 'open' | 'snoozed' | 'closed';
  priority: boolean;
  body: string;
  reply: string;
}> = [
  { key: 'acme', role: 'user', state: 'open', priority: true,
    body: 'Hi — INV-2006 still shows as overdue on our portal even though I queued the payment last week. Can you check what happened?',
    reply: "<p>Thanks for flagging — I can see INV-2006 here and I'm looking into the payment status now.</p>" },
  { key: 'nimbus', role: 'user', state: 'open', priority: false,
    body: "We just signed up for the second seat block (INV-2010). What's the best way to onboard our new analysts onto the workspace?",
    reply: '' },
  { key: 'helia', role: 'user', state: 'closed', priority: false,
    body: 'Could you send a copy of the receipt for INV-2009? Our finance team needs it for reconciliation.',
    reply: "<p>Of course — I've attached the receipt for INV-2009. Let me know if you need anything else!</p>" },
  { key: 'brightfin', role: 'user', state: 'open', priority: false,
    body: 'Feature idea: can we get scheduled CSV exports of our usage report emailed weekly? Would save our ops team a lot of time.',
    reply: '' },
  { key: 'castello', role: 'user', state: 'closed', priority: false,
    body: "The billing panel won't load for us this morning. Is this a known issue?",
    reply: "<p>This was a transient outage on our side and it's now resolved — thanks for your patience!</p>" },
  { key: 'verdant', role: 'user', state: 'open', priority: true,
    body: "We're on the Starter plan and keep hitting limits. Before we look elsewhere — what would an upgrade actually get us?",
    reply: "<p>I'd love to keep you with us — let me walk you through the Pro tier and how it fits your usage.</p>" },
];

export function initIntercomWorld(): IntercomWorld {
  const contacts: IntercomContact[] = [];
  const conversations: Conversation[] = [];

  UNIVERSE_THREADS.forEach((t, n) => {
    const cust = CUSTOMERS.find((c) => c.key === t.key) ?? CUSTOMERS[0];
    const createdAt = epochSecDaysAgo(14 - n * 2);
    const custCreatedAt = epochSecDaysAgo(150 - n * 10);
    const admin = ADMINS[n % ADMINS.length];
    const contact = makeContact({
      i: 90000 + n,
      role: t.role,
      email: cust.contactEmail,
      name: cust.contactName,
      phone: null,
      ownerId: Number(admin.id),
      createdAt: custCreatedAt,
      lastSeenAt: createdAt,
    });
    contacts.push(contact);

    const parts: ConversationPart[] = [
      makePart({
        id: hexId(95000 + n * 10),
        partType: 'comment',
        body: `<p>${t.body}</p>`,
        createdAt: createdAt + 600,
        author: { type: t.role, id: contact.id, name: cust.contactName, email: cust.contactEmail },
      }),
    ];
    if (t.reply) {
      parts.push(makePart({
        id: hexId(95000 + n * 10 + 1),
        partType: 'comment',
        body: t.reply,
        createdAt: createdAt + 4200,
        author: adminById(admin.id),
      }));
    }
    if (t.state === 'closed') {
      parts.push(makePart({
        id: hexId(95000 + n * 10 + 2),
        partType: 'close',
        body: null,
        createdAt: createdAt + 7800,
        author: adminById(admin.id),
      }));
    }
    const lastPartAt = parts[parts.length - 1].created_at;
    conversations.push({
      type: 'conversation',
      id: String(2_000_000 + n * 37),
      title: null,
      created_at: createdAt,
      updated_at: lastPartAt,
      waiting_since: t.state === 'open' ? createdAt + 600 : null,
      snoozed_until: null,
      open: t.state !== 'closed',
      state: t.state,
      read: t.state === 'closed',
      priority: t.priority ? 'priority' : 'not_priority',
      admin_assignee_id: Number(admin.id),
      team_assignee_id: null,
      source: {
        type: 'conversation',
        id: hexId(96000 + n),
        delivered_as: 'customer_initiated',
        subject: '',
        body: `<p>${t.body}</p>`,
        author: { type: t.role, id: contact.id, name: cust.contactName, email: cust.contactEmail },
        attachments: [],
        url: null,
        redacted: false,
      },
      contacts: { type: 'contact.list', contacts: [{ type: 'contact', id: contact.id }] },
      teammates: { type: 'admin.list', teammates: [{ type: 'admin', id: admin.id }] },
      custom_attributes: {},
      first_contact_reply: { created_at: createdAt + 600, type: 'conversation', url: null },
      tags: { type: 'tag.list', tags: [] },
      conversation_rating: null,
      conversation_parts: { type: 'conversation_part.list', conversation_parts: parts, total_count: parts.length },
    });
  });

  // A couple of internal teammates as leads-of-record so search-by-role has a mix.
  PEOPLE.slice(0, 2).forEach((p, k) => {
    contacts.push(makeContact({
      i: 91000 + k,
      role: 'lead',
      email: p.email,
      name: p.name,
      phone: null,
      ownerId: null,
      createdAt: epochSecDaysAgo(200),
      lastSeenAt: epochSecDaysAgo(30),
    }));
  });

  return { contacts, conversations };
}

// ── Envelope + error helpers (faithful to Intercom's REST shapes) ──────────────

/** Intercom's `pages` object. Single in-memory page ⇒ next:null (the SDK's
 *  pagination Page reads `pages.next.starting_after`; null/absent ⇒ no next page). */
function pages(total: number, perPage: number): Row {
  const pp = perPage > 0 ? perPage : total || 1;
  return { type: 'pages', next: null, page: 1, per_page: pp, total_pages: Math.max(1, Math.ceil(total / pp)) };
}

function authError(): SimResponse {
  return json(401, { type: 'error.list', request_id: token('req_', 1, 24), errors: [{ code: 'unauthorized', message: 'Access Token Invalid' }] });
}

function notFound(message: string): SimResponse {
  return json(404, { type: 'error.list', request_id: token('req_', 2, 24), errors: [{ code: 'not_found', message }] });
}

/** One Intercom search predicate against a contact (supports the documented
 *  operators = != ~ !~ ^ $ > < IN NIN). `value` may be string or number. */
function matchField(c: IntercomContact, field: string, operator: string, value: unknown): boolean {
  const raw = field === 'email_domain'
    ? (c as Row).email_domain
    : (c as Row)[field];
  if (operator === '>' || operator === '<') {
    const n = typeof raw === 'number' ? raw : Number(raw);
    const v = typeof value === 'number' ? value : Number(value);
    if (Number.isNaN(n) || Number.isNaN(v)) return false;
    return operator === '>' ? n > v : n < v;
  }
  const fv = raw == null ? '' : String(raw);
  const vs = String(value);
  switch (operator) {
    case '=': return fv === vs;
    case '!=': return fv !== vs;
    case '~': return fv.toLowerCase().includes(vs.toLowerCase());
    case '!~': return !fv.toLowerCase().includes(vs.toLowerCase());
    case '^': return fv.toLowerCase().startsWith(vs.toLowerCase());
    case '$': return fv.toLowerCase().endsWith(vs.toLowerCase());
    case 'IN': return vs.split(',').map((s) => s.trim()).includes(fv);
    case 'NIN': return !vs.split(',').map((s) => s.trim()).includes(fv);
    default: return fv === vs;
  }
}

/** Recursively evaluate Intercom's search `query` tree ({field,operator,value} leaf,
 *  or {operator:'AND'|'OR', value:[…]} node). Omitted ⇒ match all. */
function evalQuery(c: IntercomContact, q: unknown): boolean {
  if (!q || typeof q !== 'object') return true;
  const node = q as Row;
  const op = String(node.operator ?? '');
  if (op === 'AND' || op === 'OR') {
    const subs = Array.isArray(node.value) ? node.value : [];
    if (subs.length === 0) return true;
    return op === 'AND' ? subs.every((s) => evalQuery(c, s)) : subs.some((s) => evalQuery(c, s));
  }
  if (typeof node.field === 'string') {
    return matchField(c, node.field, op || '=', node.value);
  }
  return true;
}

export function intercomSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return authError();
  const w = getWorld(reqWorkspace(req), 'intercom', initIntercomWorld);
  const { method, path } = req;

  // POST /contacts/search → list envelope {type:'list', data, total_count, pages}.
  if (method === 'POST' && path === '/contacts/search') {
    const b = parseBody(req);
    let matched = w.contacts;
    if (b.query) matched = matched.filter((c) => evalQuery(c, b.query));
    const perPage = Number(((b.pagination as Row | undefined)?.per_page) ?? 0) || 0;
    const data = perPage > 0 ? matched.slice(0, perPage) : matched;
    return json(200, { type: 'list', data, total_count: matched.length, pages: pages(matched.length, perPage || data.length) });
  }

  // POST /contacts → create contact (write).
  if (method === 'POST' && path === '/contacts') {
    const b = parseBody(req);
    const role = b.role === 'lead' ? 'lead' : 'user';
    const c = makeContact({
      i: w.contacts.length + 200000,
      role,
      email: String(b.email ?? ''),
      name: b.name != null ? String(b.name) : '',
      phone: b.phone != null ? String(b.phone) : null,
      ownerId: b.owner_id != null ? Number(b.owner_id) : null,
      createdAt: SEED_NOW,
      lastSeenAt: SEED_NOW,
      externalId: b.external_id != null ? String(b.external_id) : null,
    });
    w.contacts.push(c);
    return json(200, c);
  }

  // GET /contacts/{id} → one contact.
  const contactId = path.match(/^\/contacts\/([^/]+)$/);
  if (method === 'GET' && contactId) {
    const c = w.contacts.find((x) => x.id === contactId[1] || x.external_id === contactId[1]);
    return c ? json(200, c) : notFound('Contact Not Found');
  }

  // GET /conversations → {type:'conversation.list', conversations, total_count, pages}.
  if (method === 'GET' && path === '/conversations') {
    const perPage = Number(req.query.get('per_page') ?? 0) || 0;
    const sorted = [...w.conversations].sort((a, b) => b.created_at - a.created_at);
    const list = perPage > 0 ? sorted.slice(0, perPage) : sorted;
    // Real Intercom omits conversation_parts on list; mirror that.
    const summaries = list.map(({ conversation_parts: _omit, ...rest }) => rest);
    return json(200, { type: 'conversation.list', conversations: summaries, total_count: w.conversations.length, pages: pages(w.conversations.length, perPage || summaries.length) });
  }

  // POST /conversations/{id}/reply → updated conversation (write).
  const replyId = path.match(/^\/conversations\/([^/]+)\/reply$/);
  if (method === 'POST' && replyId) {
    const c = w.conversations.find((x) => x.id === replyId[1]);
    if (!c) return notFound('Conversation Not Found');
    const b = parseBody(req);
    const adminId = b.admin_id != null ? String(b.admin_id) : ADMINS[0].id;
    const body = b.body != null ? String(b.body) : '';
    const author: ConversationPart['author'] =
      b.type === 'user' || b.type === 'lead'
        ? { type: String(b.type), id: String(b.intercom_user_id ?? b.user_id ?? ''), name: null, email: b.email != null ? String(b.email) : null }
        : adminById(adminId);
    c.conversation_parts.conversation_parts.push(makePart({
      id: hexId(700000 + c.conversation_parts.conversation_parts.length),
      partType: 'comment',
      body,
      createdAt: SEED_NOW,
      author,
    }));
    c.conversation_parts.total_count = c.conversation_parts.conversation_parts.length;
    c.read = true;
    c.waiting_since = null;
    c.updated_at = SEED_NOW;
    if (author.type === 'admin') c.admin_assignee_id = Number(adminId) || c.admin_assignee_id;
    return json(200, c);
  }

  // GET /conversations/{id} → full conversation incl. conversation_parts.
  const convId = path.match(/^\/conversations\/([^/]+)$/);
  if (method === 'GET' && convId) {
    const c = w.conversations.find((x) => x.id === convId[1]);
    return c ? json(200, c) : notFound('Conversation Not Found');
  }

  return notFound(`Resource Not Found (${method} ${path})`);
}
