// 🟣 PROVIDER-CLOUD — Zendesk Support REST API simulator (<subdomain>.zendesk.com/api/v2).
//
// SDK-PASSTHROUGH provider: the real adapter dispatches `node-zendesk` sub-client
// methods (tickets.list/show/create/update, users.list/show/create,
// organizations.list/show, search.query). node-zendesk's transport is `cross-fetch`
// → global `fetch` → caught by the undici MockAgent layer. It builds REST URLs of
// the form `https://<subdomain>.zendesk.com/api/v2/<path>.json[?query]`, sends
// `Authorization: Bearer <token>` (useOAuth:true), and parses the JSON envelope:
//   - list (getAll)  → reads `{ <plural>: [...], next_page }` and FLATTENS the
//                       plural array (pagination stops when next_page === null).
//   - show / create / update (get/post/put) → reads the singular wrapper and
//                       extracts it via jsonAPINames (`{ticket}` → the ticket).
//   - search.query   → reads `{ results: [...] }` (jsonAPINames=["results"]).
// node-zendesk THROWS on any of 400/401/403/404/422/429/500/503, so a wrong shape
// or a wrong status makes the real SDK throw — that is the correctness gate.
//
// Real-shaped envelopes + error bodies, Bearer validation on the wire, a mutable
// per-workspace world (POST/PUT mutate so a follow-up read sees the write), and
// 404 RecordNotFound on unmodelled ids/routes (never empty-OK). Data is drawn from
// the shared business universe (_seed.ts: Northwind customers raise the support
// tickets they also owe invoices on) so cross-connector work stays coherent.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import { isoDaysAgo, pick, detInt, CUSTOMERS, INVOICES } from '../../mock/providers/_seed';

const SUBDOMAIN = 'northwind';
const API_BASE = `https://${SUBDOMAIN}.zendesk.com/api/v2`;
// Fixed "now" for writes (determinism — no Date.now()).
const SEED_NOW_ISO = '2026-06-01T12:00:00.000Z';

type TicketStatus = 'new' | 'open' | 'pending' | 'hold' | 'solved' | 'closed';

interface Via {
  channel: 'web' | 'email' | 'api' | 'web_widget' | 'rule';
  source: { from: Record<string, unknown>; to: Record<string, unknown>; rel: string | null };
}

interface Comment {
  id: number;
  type: 'Comment' | 'VoiceComment';
  author_id: number;
  body: string;
  html_body: string;
  plain_body: string;
  public: boolean;
  created_at: string;
  attachments: unknown[];
  audit_id: number;
  via: Via;
}

interface Ticket {
  id: number;
  url: string;
  subject: string;
  raw_subject: string;
  description: string;
  status: TicketStatus;
  priority: 'urgent' | 'high' | 'normal' | 'low';
  type: 'problem' | 'incident' | 'question' | 'task';
  requester_id: number;
  submitter_id: number;
  assignee_id: number | null;
  organization_id: number | null;
  group_id: number;
  collaborator_ids: number[];
  follower_ids: number[];
  email_cc_ids: number[];
  tags: string[];
  via: Via;
  custom_fields: Array<{ id: number; value: unknown }>;
  satisfaction_rating: { score: string } | null;
  has_incidents: boolean;
  is_public: boolean;
  allow_channelback: boolean;
  created_at: string;
  updated_at: string;
  comments: Comment[];
}

interface User {
  id: number;
  url: string;
  name: string;
  email: string;
  role: 'end-user' | 'agent' | 'admin';
  organization_id: number | null;
  phone: string | null;
  shared_phone_number: boolean | null;
  verified: boolean;
  active: boolean;
  suspended: boolean;
  time_zone: string;
  iana_time_zone: string;
  locale: string;
  locale_id: number;
  external_id: string | null;
  details: string;
  notes: string;
  tags: string[];
  photo: null;
  two_factor_auth_enabled: boolean;
  created_at: string;
  updated_at: string;
  last_login_at: string | null;
}

interface Organization {
  id: number;
  url: string;
  name: string;
  domain_names: string[];
  details: string;
  notes: string;
  tags: string[];
  external_id: string | null;
  group_id: number | null;
  shared_tickets: boolean;
  shared_comments: boolean;
  organization_fields: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

interface ZendeskWorld {
  tickets: Ticket[];
  users: User[];
  organizations: Organization[];
}

const TICKET_BASE = 35436;
const STATUSES: TicketStatus[] = ['new', 'open', 'pending', 'hold', 'solved', 'closed'];
const PRIORITIES: Ticket['priority'][] = ['urgent', 'high', 'normal', 'low'];
const TYPES: Ticket['type'][] = ['problem', 'incident', 'question', 'task'];
const CHANNELS: Array<'web' | 'email' | 'api'> = ['web', 'email', 'api'];
const TAG_POOL = ['billing', 'bug', 'onboarding', 'vip', 'escalation', 'feature-request'];
const SUBJECTS = [
  'Help, my printer is on fire!',
  'Login fails after password reset',
  'Invoice discrepancy on March statement',
  'Bulk export feature request',
  'Thanks, all resolved!',
  'Dashboard slow on Safari',
  'API returns 500 on expired token',
  'Cannot upload attachments over 5MB',
  'Billing charged twice this month',
  'How do I add a teammate?',
  'Webhook deliveries stopped overnight',
  'Mobile app crashes on iOS 18',
];

const TZ_LABEL = 'Pacific Time (US & Canada)';
const TZ_IANA = 'America/Los_Angeles';

function viaFor(channel: Via['channel']): Via {
  if (channel === 'web_widget') return { channel: 'web', source: { from: {}, to: {}, rel: 'web_widget' } };
  if (channel === 'web') return { channel: 'web', source: { from: {}, to: {}, rel: null } };
  return { channel, source: { from: {}, to: {}, rel: null } };
}

// Seed users present in BOTH the curated queue and the universe (agents/admins).
const USER_SEED: Array<{ name: string; email: string; role: User['role']; org: number }> = [
  { name: 'Jordan Lee', email: 'jordan.lee@acme.io', role: 'end-user', org: 0 },
  { name: 'Priya Nair', email: 'priya.nair@nimbusdata.com', role: 'end-user', org: 1 },
  { name: 'Marcus Bell', email: 'marcus.bell@brightfin.co', role: 'end-user', org: 2 },
  { name: 'Sofia Romano', email: 'sofia.romano@castellomoda.it', role: 'end-user', org: 0 },
  { name: 'Aisha Khan', email: 'aisha.khan@northwind.co', role: 'end-user', org: 2 },
  { name: 'Tom Müller', email: 'tom.muller@acme.io', role: 'end-user', org: 0 },
  { name: 'Noah Williams', email: 'noah.williams@nimbusdata.com', role: 'end-user', org: 1 },
  { name: 'Maria Gomez', email: 'maria.gomez@brightfin.co', role: 'end-user', org: 2 },
  { name: 'Dana Okafor', email: 'dana.okafor@support.example.com', role: 'agent', org: 0 },
  { name: 'Sam Rivera', email: 'sam.rivera@support.example.com', role: 'agent', org: 0 },
  { name: 'Lena Vogel', email: 'lena.vogel@support.example.com', role: 'agent', org: 0 },
  { name: 'Diego Fuentes', email: 'diego.fuentes@support.example.com', role: 'admin', org: 0 },
  { name: 'Grace Lee', email: 'grace.lee@support.example.com', role: 'admin', org: 0 },
];

const ORG_SEED: Array<{ name: string; domains: string[]; details: string }> = [
  { name: 'Acme Robotics', domains: ['acme.io'], details: 'Enterprise plan — priority support' },
  { name: 'Nimbus Data', domains: ['nimbusdata.com'], details: 'Pro plan' },
  { name: 'BrightFin Capital', domains: ['brightfin.co'], details: 'Enterprise plan' },
];

function initZendeskWorld(): ZendeskWorld {
  const organizations: Organization[] = ORG_SEED.map((o, i) => ({
    id: 9000 + i,
    url: `${API_BASE}/organizations/${9000 + i}.json`,
    name: o.name,
    domain_names: o.domains,
    details: o.details,
    notes: '',
    tags: i === 0 ? ['vip'] : [],
    external_id: null,
    group_id: null,
    shared_tickets: false,
    shared_comments: false,
    organization_fields: {},
    created_at: isoDaysAgo(700 - i * 30),
    updated_at: isoDaysAgo(700 - i * 30),
  }));

  const users: User[] = USER_SEED.map((u, i) => {
    const created = isoDaysAgo(detInt(i, 60, 600));
    return {
      id: 700 + i,
      url: `${API_BASE}/users/${700 + i}.json`,
      name: u.name,
      email: u.email,
      role: u.role,
      organization_id: organizations[u.org % organizations.length].id,
      phone: i % 3 === 0 ? `+1${String(2025550000 + i * 211).slice(-10)}` : null,
      shared_phone_number: i % 3 === 0 ? false : null,
      verified: true,
      active: true,
      suspended: false,
      time_zone: TZ_LABEL,
      iana_time_zone: TZ_IANA,
      locale: 'en-US',
      locale_id: 1,
      external_id: null,
      details: '',
      notes: '',
      tags: [],
      photo: null,
      two_factor_auth_enabled: false,
      created_at: created,
      updated_at: created,
      last_login_at: u.role === 'end-user' ? null : isoDaysAgo(detInt(i, 0, 14)),
    };
  });

  // ── Universe-customer support queue (additive) ───────────────────────────────
  // The SAME customers that owe invoices in stripe/quickbooks/the bank raise the
  // support tickets here — one org + one requester per universe customer.
  const uniOrgs: Organization[] = CUSTOMERS.map((c, i) => ({
    id: 9100 + i,
    url: `${API_BASE}/organizations/${9100 + i}.json`,
    name: c.name,
    domain_names: [c.domain],
    details: `Universe customer — ${c.city}, ${c.country}`,
    notes: '',
    tags: ['universe'],
    external_id: c.key,
    group_id: null,
    shared_tickets: false,
    shared_comments: false,
    organization_fields: {},
    created_at: isoDaysAgo(detInt(100 + i, 200, 700)),
    updated_at: isoDaysAgo(detInt(100 + i, 0, 60)),
  }));

  const uniUsers: User[] = CUSTOMERS.map((c, i) => {
    const created = isoDaysAgo(detInt(200 + i, 60, 600));
    return {
      id: 800 + i,
      url: `${API_BASE}/users/${800 + i}.json`,
      name: c.contactName,
      email: c.contactEmail,
      role: 'end-user' as const,
      organization_id: uniOrgs[i].id,
      phone: i % 3 === 0 ? `+1${String(2025551000 + i * 173).slice(-10)}` : null,
      shared_phone_number: i % 3 === 0 ? false : null,
      verified: true,
      active: true,
      suspended: false,
      time_zone: TZ_LABEL,
      iana_time_zone: TZ_IANA,
      locale: 'en-US',
      locale_id: 1,
      external_id: c.key,
      details: '',
      notes: '',
      tags: ['universe'],
      photo: null,
      two_factor_auth_enabled: false,
      created_at: created,
      updated_at: created,
      last_login_at: null,
    };
  });

  organizations.push(...uniOrgs);
  users.push(...uniUsers);

  const endUsers = users.filter((u) => u.role === 'end-user');
  const agents = users.filter((u) => u.role === 'agent');

  const tickets: Ticket[] = [];
  for (let i = 0; i < 25; i++) {
    const requester = endUsers[i % endUsers.length];
    const status = pick(STATUSES, i);
    const assignee = status === 'new' ? null : agents[i % agents.length];
    const created = isoDaysAgo(detInt(i, 1, 120));
    const updated = isoDaysAgo(detInt(i, 0, 110));
    const subject = pick(SUBJECTS, i);
    const isSolved = status === 'solved' || status === 'closed';
    const ttype = pick(TYPES, i);
    const channel = pick(CHANNELS, i);
    const comments: Comment[] = [
      {
        id: 1000 + i * 10,
        type: 'Comment',
        author_id: requester.id,
        body: subject,
        html_body: `<p>${subject}</p>`,
        plain_body: subject,
        public: true,
        created_at: created,
        attachments: [],
        audit_id: 1000 + i * 10,
        via: viaFor(channel),
      },
    ];
    if (assignee) {
      const reply = 'Thanks for reaching out — looking into this now.';
      comments.push({
        id: 1000 + i * 10 + 1,
        type: 'Comment',
        author_id: assignee.id,
        body: reply,
        html_body: `<p>${reply}</p>`,
        plain_body: reply,
        public: true,
        created_at: updated,
        attachments: [],
        audit_id: 1000 + i * 10 + 1,
        via: viaFor('web'),
      });
    }
    tickets.push({
      id: TICKET_BASE + i,
      url: `${API_BASE}/tickets/${TICKET_BASE + i}.json`,
      subject,
      raw_subject: subject,
      description: subject,
      status,
      priority: pick(PRIORITIES, i),
      type: ttype,
      requester_id: requester.id,
      submitter_id: requester.id,
      assignee_id: assignee ? assignee.id : null,
      organization_id: requester.organization_id,
      group_id: 5001,
      collaborator_ids: [],
      follower_ids: [],
      email_cc_ids: [],
      tags: i % 2 === 0 ? [pick(TAG_POOL, i)] : [],
      via: viaFor(channel),
      custom_fields: [],
      satisfaction_rating: isSolved && i % 3 === 0 ? { score: pick(['good', 'bad', 'offered'], i) } : null,
      has_incidents: false,
      is_public: comments.some((c) => c.public),
      allow_channelback: false,
      created_at: created,
      updated_at: updated,
      comments,
    });
  }

  // Each universe customer files a ticket — overdue-invoice customers a billing
  // ticket naming the INV number, the rest a product/support ticket.
  const overdueByCustomer = new Map<string, string>();
  for (const inv of INVOICES) {
    if (inv.status === 'overdue' && !overdueByCustomer.has(inv.customerKey)) {
      overdueByCustomer.set(inv.customerKey, inv.number);
    }
  }
  const PRODUCT_SUBJECTS = [
    'SSO login loops back to the sign-in page',
    'CSV export is missing the last column',
    'Webhook retries stopped after the weekend',
    'Need to add two more seats to our plan',
    'Dashboard charts not loading on Firefox',
  ];
  const UNI_TICKET_BASE = 36001;
  CUSTOMERS.forEach((c, i) => {
    const requester = uniUsers[i];
    const overdueInv = overdueByCustomer.get(c.key);
    const isBilling = Boolean(overdueInv);
    const subject = isBilling ? `Question about invoice ${overdueInv}` : pick(PRODUCT_SUBJECTS, i);
    const body = isBilling
      ? `Hi — we received a reminder about invoice ${overdueInv} and want to confirm the amount and remittance details before we pay. Can you re-send the statement?`
      : `Hi — ${subject.toLowerCase()}. Could you take a look? This is affecting our team today.`;
    const status: TicketStatus = i % 3 === 0 ? 'open' : 'solved';
    const priority: Ticket['priority'] = isBilling ? 'high' : i % 2 === 0 ? 'normal' : 'low';
    const ttype: Ticket['type'] = isBilling ? 'question' : 'problem';
    const assignee = status === 'open' ? agents[i % agents.length] : agents[(i + 1) % agents.length];
    const created = isoDaysAgo(detInt(300 + i, 1, 28));
    const updated = isoDaysAgo(detInt(310 + i, 0, 20));
    const tags = isBilling ? ['billing', 'universe'] : ['universe'];
    const channel: 'web' | 'email' = isBilling ? 'email' : 'web';

    const comments: Comment[] = [
      {
        id: 2000 + i * 10,
        type: 'Comment',
        author_id: requester.id,
        body,
        html_body: `<p>${body}</p>`,
        plain_body: body,
        public: true,
        created_at: created,
        attachments: [],
        audit_id: 2000 + i * 10,
        via: viaFor(channel),
      },
    ];
    const reply = isBilling
      ? `Thanks ${c.contactName.split(' ')[0]} — re-sending the statement for ${overdueInv} now. Let us know if the totals don't match.`
      : `Thanks ${c.contactName.split(' ')[0]} — we're looking into this and will follow up shortly.`;
    comments.push({
      id: 2000 + i * 10 + 1,
      type: 'Comment',
      author_id: assignee.id,
      body: reply,
      html_body: `<p>${reply}</p>`,
      plain_body: reply,
      public: true,
      created_at: updated,
      attachments: [],
      audit_id: 2000 + i * 10 + 1,
      via: viaFor('web'),
    });

    tickets.push({
      id: UNI_TICKET_BASE + i,
      url: `${API_BASE}/tickets/${UNI_TICKET_BASE + i}.json`,
      subject,
      raw_subject: subject,
      description: body,
      status,
      priority,
      type: ttype,
      requester_id: requester.id,
      submitter_id: requester.id,
      assignee_id: assignee.id,
      organization_id: requester.organization_id,
      group_id: 5001,
      collaborator_ids: [],
      follower_ids: [],
      email_cc_ids: [],
      tags,
      via: viaFor(channel),
      custom_fields: [],
      satisfaction_rating: status === 'solved' && i % 2 === 0 ? { score: 'good' } : null,
      has_incidents: false,
      is_public: true,
      allow_channelback: false,
      created_at: created,
      updated_at: updated,
      comments,
    });
  });

  return { tickets, users, organizations };
}

// ── Wire envelopes ─────────────────────────────────────────────────────────────
// The real Zendesk Ticket object never embeds `comments` inline (those come from
// the Ticket Comments endpoint or an `include=comments` sideload).
function ticketSummary(t: Ticket): Omit<Ticket, 'comments'> {
  const { comments: _comments, ...rest } = t;
  return rest;
}

/** Zendesk offset list envelope: `{ <plural>: [...], count, next_page, previous_page }`.
 *  next_page MUST be null so node-zendesk's getAll stops paginating after page 1. */
function listEnvelope(plural: string, rows: unknown[]): Record<string, unknown> {
  return { [plural]: rows, count: rows.length, next_page: null, previous_page: null };
}

// ── Error bodies (status code drives node-zendesk's throw) ───────────────────────
function recordNotFound(): SimResponse {
  return json(404, { error: 'RecordNotFound', description: 'Not found' });
}
function authError(): SimResponse {
  return json(401, { error: { title: 'Couldn\'t authenticate you' } });
}
function recordInvalid(field: string, description: string): SimResponse {
  return json(422, {
    error: 'RecordInvalid',
    description: 'RecordValidation errors',
    details: { [field]: [{ error: 'BlankValue', description }] },
  });
}

const NEXT_TICKET_ID = (tickets: Ticket[]): number =>
  tickets.reduce((m, t) => Math.max(m, t.id), TICKET_BASE) + 1;
const NEXT_USER_ID = (users: User[]): number => users.reduce((m, u) => Math.max(m, u.id), 700) + 1;

// ── Search (Zendesk query syntax over the ticket/user/organization corpora) ──────
function runSearch(w: ZendeskWorld, query: string): Array<Record<string, unknown>> {
  let resource: 'ticket' | 'user' | 'organization' = 'ticket';
  const filters: Array<{ key: string; val: string }> = [];
  const freeText: string[] = [];
  for (const tk of query.trim().split(/\s+/).filter(Boolean)) {
    const m = /^([a-z_]+):(.+)$/.exec(tk);
    if (m) {
      const [, key, val] = m;
      if (key === 'type' && (val === 'user' || val === 'organization' || val === 'ticket')) {
        resource = val;
        continue;
      }
      filters.push({ key, val });
    } else {
      freeText.push(tk.toLowerCase());
    }
  }

  if (resource === 'user') {
    let rows = w.users.filter((u) =>
      filters.every((f) => String((u as unknown as Record<string, unknown>)[f.key]) === f.val),
    );
    if (freeText.length) rows = rows.filter((u) => freeText.every((f) => `${u.name} ${u.email}`.toLowerCase().includes(f)));
    return rows.map((u) => ({ result_type: 'user' as const, ...u }));
  }
  if (resource === 'organization') {
    let rows = w.organizations.filter((o) =>
      filters.every((f) => String((o as unknown as Record<string, unknown>)[f.key]) === f.val),
    );
    if (freeText.length) rows = rows.filter((o) => freeText.every((f) => o.name.toLowerCase().includes(f)));
    return rows.map((o) => ({ result_type: 'organization' as const, ...o }));
  }
  // ticket (default)
  let rows = [...w.tickets].sort((a, b) => b.id - a.id);
  for (const f of filters) {
    if (f.key === 'tags') {
      rows = rows.filter((t) => t.tags.includes(f.val));
      continue;
    }
    rows = rows.filter((t) => String((t as unknown as Record<string, unknown>)[f.key]) === f.val);
  }
  if (freeText.length) rows = rows.filter((t) => freeText.every((f) => t.subject.toLowerCase().includes(f)));
  return rows.map((t) => ({ result_type: 'ticket' as const, ...ticketSummary(t) }));
}

export function zendeskSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return authError();
  const w = getWorld(reqWorkspace(req), 'zendesk', initZendeskWorld);
  const { method } = req;
  // Strip the trailing `.json` node-zendesk appends so route matching is clean.
  const path = req.path.replace(/\.json$/, '');

  // ── Tickets ────────────────────────────────────────────────────────────────
  if (path === '/api/v2/tickets') {
    if (method === 'GET') return json(200, listEnvelope('tickets', w.tickets.map(ticketSummary)));
    if (method === 'POST') {
      const b = parseBody(req).ticket as Record<string, unknown> | undefined;
      if (!b || typeof b !== 'object') return recordInvalid('base', 'Ticket: is missing');
      const subject = String(b.subject ?? '');
      const comment = (b.comment ?? {}) as Record<string, unknown>;
      const commentBody = String(comment.body ?? '');
      if (!commentBody.trim() && !subject.trim()) return recordInvalid('base', 'Description: cannot be blank');
      const id = NEXT_TICKET_ID(w.tickets);
      const requesterId = Number(b.requester_id ?? 0) || null;
      const requester = w.users.find((u) => u.id === requesterId);
      const t: Ticket = {
        id,
        url: `${API_BASE}/tickets/${id}.json`,
        subject,
        raw_subject: subject,
        description: commentBody || subject,
        status: 'new',
        priority: (b.priority as Ticket['priority']) ?? 'normal',
        type: (b.type as Ticket['type']) ?? 'question',
        requester_id: requesterId ?? 0,
        submitter_id: requesterId ?? 0,
        assignee_id: b.assignee_id != null ? Number(b.assignee_id) : null,
        organization_id: requester?.organization_id ?? null,
        group_id: 5001,
        collaborator_ids: [],
        follower_ids: [],
        email_cc_ids: [],
        tags: Array.isArray(b.tags) ? (b.tags as string[]) : [],
        via: viaFor('api'),
        custom_fields: [],
        satisfaction_rating: null,
        has_incidents: false,
        is_public: comment.public != null ? Boolean(comment.public) : true,
        allow_channelback: false,
        created_at: SEED_NOW_ISO,
        updated_at: SEED_NOW_ISO,
        comments: [
          {
            id: id * 10,
            type: 'Comment',
            author_id: requesterId ?? 0,
            body: commentBody,
            html_body: `<p>${commentBody}</p>`,
            plain_body: commentBody,
            public: comment.public != null ? Boolean(comment.public) : true,
            created_at: SEED_NOW_ISO,
            attachments: [],
            audit_id: id * 10,
            via: viaFor('api'),
          },
        ],
      };
      w.tickets.push(t);
      return json(201, { ticket: ticketSummary(t) });
    }
    return recordNotFound();
  }

  const tIdMatch = /^\/api\/v2\/tickets\/(\d+)$/.exec(path);
  if (tIdMatch) {
    const id = Number(tIdMatch[1]);
    const t = w.tickets.find((x) => x.id === id);
    if (!t) return recordNotFound();
    if (method === 'GET') return json(200, { ticket: ticketSummary(t) });
    if (method === 'PUT') {
      const b = (parseBody(req).ticket ?? {}) as Record<string, unknown>;
      if (b.status) t.status = b.status as TicketStatus;
      if (b.assignee_id !== undefined) t.assignee_id = b.assignee_id === null ? null : Number(b.assignee_id);
      if (b.priority) t.priority = b.priority as Ticket['priority'];
      if (Array.isArray(b.tags)) t.tags = b.tags as string[];
      const comment = b.comment as Record<string, unknown> | undefined;
      if (comment && typeof comment === 'object') {
        const isPublic = comment.public != null ? Boolean(comment.public) : true;
        t.comments.push({
          id: t.id * 10 + t.comments.length,
          type: 'Comment',
          author_id: t.assignee_id ?? t.requester_id,
          body: String(comment.body ?? ''),
          html_body: `<p>${String(comment.body ?? '')}</p>`,
          plain_body: String(comment.body ?? ''),
          public: isPublic,
          created_at: SEED_NOW_ISO,
          attachments: [],
          audit_id: t.id * 10 + t.comments.length,
          via: viaFor('web'),
        });
        if (isPublic) t.is_public = true;
      }
      t.updated_at = SEED_NOW_ISO;
      return json(200, { ticket: ticketSummary(t) });
    }
    if (method === 'DELETE') {
      w.tickets = w.tickets.filter((x) => x.id !== id);
      return json(200, {});
    }
    return recordNotFound();
  }

  // Ticket comments sideload endpoint: GET /tickets/{id}/comments
  const tCommentsMatch = /^\/api\/v2\/tickets\/(\d+)\/comments$/.exec(path);
  if (tCommentsMatch && method === 'GET') {
    const t = w.tickets.find((x) => x.id === Number(tCommentsMatch[1]));
    if (!t) return recordNotFound();
    return json(200, { comments: t.comments, count: t.comments.length, next_page: null, previous_page: null });
  }

  // ── Users ────────────────────────────────────────────────────────────────────
  if (path === '/api/v2/users') {
    if (method === 'GET') return json(200, listEnvelope('users', w.users));
    if (method === 'POST') {
      const b = (parseBody(req).user ?? {}) as Record<string, unknown>;
      const name = String(b.name ?? '');
      if (!name.trim()) return recordInvalid('name', 'Name: cannot be blank');
      const id = NEXT_USER_ID(w.users);
      const u: User = {
        id,
        url: `${API_BASE}/users/${id}.json`,
        name,
        email: typeof b.email === 'string' ? b.email : '',
        role: (b.role as User['role']) ?? 'end-user',
        organization_id: b.organization_id != null ? Number(b.organization_id) : null,
        phone: typeof b.phone === 'string' ? b.phone : null,
        shared_phone_number: null,
        verified: false,
        active: true,
        suspended: false,
        time_zone: TZ_LABEL,
        iana_time_zone: TZ_IANA,
        locale: 'en-US',
        locale_id: 1,
        external_id: typeof b.external_id === 'string' ? b.external_id : null,
        details: '',
        notes: '',
        tags: [],
        photo: null,
        two_factor_auth_enabled: false,
        created_at: SEED_NOW_ISO,
        updated_at: SEED_NOW_ISO,
        last_login_at: null,
      };
      w.users.push(u);
      return json(201, { user: u });
    }
    return recordNotFound();
  }

  if (path === '/api/v2/users/me' && method === 'GET') {
    // node-zendesk users.auth() — return the authenticated agent identity.
    const me = w.users.find((u) => u.role === 'admin') ?? w.users[0];
    return json(200, { user: me });
  }

  const uIdMatch = /^\/api\/v2\/users\/(\d+)$/.exec(path);
  if (uIdMatch) {
    const u = w.users.find((x) => x.id === Number(uIdMatch[1]));
    if (!u) return recordNotFound();
    if (method === 'GET') return json(200, { user: u });
    if (method === 'PUT') {
      const b = (parseBody(req).user ?? {}) as Record<string, unknown>;
      if (typeof b.name === 'string') u.name = b.name;
      if (typeof b.email === 'string') u.email = b.email;
      if (typeof b.phone === 'string') u.phone = b.phone;
      if (typeof b.notes === 'string') u.notes = b.notes;
      u.updated_at = SEED_NOW_ISO;
      return json(200, { user: u });
    }
    return recordNotFound();
  }

  // ── Organizations ────────────────────────────────────────────────────────────
  if (path === '/api/v2/organizations') {
    if (method === 'GET') return json(200, listEnvelope('organizations', w.organizations));
    if (method === 'POST') {
      const b = (parseBody(req).organization ?? {}) as Record<string, unknown>;
      const name = String(b.name ?? '');
      if (!name.trim()) return recordInvalid('name', 'Name: cannot be blank');
      const id = w.organizations.reduce((m, o) => Math.max(m, o.id), 9000) + 1;
      const o: Organization = {
        id,
        url: `${API_BASE}/organizations/${id}.json`,
        name,
        domain_names: Array.isArray(b.domain_names) ? (b.domain_names as string[]) : [],
        details: typeof b.details === 'string' ? b.details : '',
        notes: '',
        tags: [],
        external_id: typeof b.external_id === 'string' ? b.external_id : null,
        group_id: null,
        shared_tickets: false,
        shared_comments: false,
        organization_fields: {},
        created_at: SEED_NOW_ISO,
        updated_at: SEED_NOW_ISO,
      };
      w.organizations.push(o);
      return json(201, { organization: o });
    }
    return recordNotFound();
  }

  const oIdMatch = /^\/api\/v2\/organizations\/(\d+)$/.exec(path);
  if (oIdMatch && method === 'GET') {
    const o = w.organizations.find((x) => x.id === Number(oIdMatch[1]));
    return o ? json(200, { organization: o }) : recordNotFound();
  }

  // ── Search ───────────────────────────────────────────────────────────────────
  if (path === '/api/v2/search' && method === 'GET') {
    const query = req.query.get('query') ?? '';
    const results = runSearch(w, query);
    return json(200, { results, facets: null, count: results.length, next_page: null, previous_page: null });
  }
  if (path === '/api/v2/search/count' && method === 'GET') {
    const query = req.query.get('query') ?? '';
    return json(200, { count: runSearch(w, query).length });
  }

  return recordNotFound();
}
