// 🟣 PROVIDER-CLOUD — Jira Cloud REST API v3 simulator (api.atlassian.com gateway).
//
// REST routing strategy, behind the Atlassian Cloud OAuth gateway: the real
// adapter's jira.js Version3Client targets host
//   https://api.atlassian.com/ex/jira/<cloudid>
// and appends paths like `/rest/api/3/search`, so every request arrives here as
//   /ex/jira/<cloudid>/rest/api/3/...
// We strip the `/ex/jira/<cloudid>` tenant prefix and route on the inner path.
//
// Transport: jira.js wraps axios (node http/https) → caught by the NOCK layer.
// Auth on the wire is `Authorization: Bearer <access_token>` (oauth2 access
// token); the SDK's BaseClient throws an HttpException on any non-2xx, so a
// wrong shape / wrong status makes the REAL SDK throw — self-verifying.
//
// Faithful to developer.atlassian.com/cloud/jira/platform/rest/v3:
//   • GET  /rest/api/3/search                          → SearchResults envelope
//     {expand, startAt, maxResults, total, issues:[Issue]}.
//   • GET  /rest/api/3/issue/{idOrKey}                 → full Issue {id, key, self, fields}.
//   • POST /rest/api/3/issue                           → {id, key, self} (201 Created).
//   • GET  /rest/api/3/issue/{idOrKey}/transitions     → {expand, transitions:[…]}.
//   • POST /rest/api/3/issue/{idOrKey}/transitions     → empty body (204 No Content).
//   • POST /rest/api/3/issue/{idOrKey}/comment         → the created Comment object (201).
//   • GET  /rest/api/3/project/{idOrKey}               → full Project resource.
//   • errors → the Jira {errorMessages:[…], errors:{…}} body with the real status.
//
// Each issue → {id (numeric STRING), key ("PROJ-123"), self (URL), fields:{…}}.
// description is ADF; status carries the full {self,id,name,statusCategory:{…}};
// assignee/reporter are full user objects; created/updated use Jira's
// `yyyy-MM-dd'T'HH:mm:ss.SSSZ` form ("…+0000", NOT "…Z"). Writes MUTATE the
// per-workspace world so a follow-up read sees them. Universe-coherent: issues
// reference OUR real PEOPLE + CUSTOMERS (mock/providers/_seed.ts → Northwind).
// Determinism: NO Date.now()/Math.random() — ids/dates derive from fixed seeds.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import { isoDaysAgo, dateDaysAhead, pick, PEOPLE, CUSTOMERS } from '../../mock/providers/_seed';

// The mock cloud site every `self`/avatar/content URL is anchored to.
const SITE = 'https://acme.atlassian.net';
const restBase = `${SITE}/rest/api/3`;
// A fixed mock cloudid — the credential's cloudid; the prefix the SDK puts on the wire.
const CLOUD_ID = '11111111-2222-3333-4444-555555555555';

// ── ADF (Atlassian Document Format) ──────────────────────────────────────────
interface ADFNode { type: string; version?: 1; content?: ADFNode[]; text?: string }
interface ADF { type: 'doc'; version: 1; content: ADFNode[] }
const adf = (text: string): ADF => ({
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] }],
});
function isADF(v: unknown): v is ADF {
  return !!v && typeof v === 'object' && (v as ADF).type === 'doc' && (v as ADF).version === 1 && Array.isArray((v as ADF).content);
}

// ── Avatar URLs (Jira returns the full 16/24/32/48 set per user) ─────────────
const avatarUrls = (accountId: string) => {
  const u = (s: string) => `${SITE}/rest/api/3/universal_avatar/view/type/project/avatar/${accountId}?size=${s}`;
  return { '48x48': u('xxlarge'), '24x24': u('small'), '16x16': u('xsmall'), '32x32': u('medium') };
};
interface JiraUser {
  self: string;
  accountId: string;
  emailAddress?: string;
  displayName: string;
  active: boolean;
  timeZone: string;
  accountType: 'atlassian';
  avatarUrls: Record<string, string>;
}
const user = (accountId: string, displayName: string, emailAddress?: string): JiraUser => ({
  self: `${restBase}/user?accountId=${accountId}`,
  accountId,
  ...(emailAddress ? { emailAddress } : {}),
  displayName,
  active: true,
  timeZone: 'America/Los_Angeles',
  accountType: 'atlassian',
  avatarUrls: avatarUrls(accountId),
});

// ── Status + statusCategory (real ids/keys/colorNames) ───────────────────────
interface StatusDef { id: string; name: string; categoryId: number; category: 'new' | 'indeterminate' | 'done' }
const STATUSES: StatusDef[] = [
  { id: '10000', name: 'To Do', categoryId: 2, category: 'new' },
  { id: '10001', name: 'In Progress', categoryId: 4, category: 'indeterminate' },
  { id: '10002', name: 'In Review', categoryId: 4, category: 'indeterminate' },
  { id: '10003', name: 'Done', categoryId: 3, category: 'done' },
];
const CAT_KEY: Record<StatusDef['category'], string> = { new: 'new', indeterminate: 'indeterminate', done: 'done' };
const CAT_NAME: Record<StatusDef['category'], string> = { new: 'To Do', indeterminate: 'In Progress', done: 'Done' };
const CAT_COLOR: Record<StatusDef['category'], string> = { new: 'blue-gray', indeterminate: 'yellow', done: 'green' };
const statusCategory = (def: StatusDef) => ({
  self: `${restBase}/statuscategory/${def.categoryId}`,
  id: def.categoryId,
  key: CAT_KEY[def.category],
  colorName: CAT_COLOR[def.category],
  name: CAT_NAME[def.category],
});
const statusObj = (def: StatusDef) => ({
  self: `${restBase}/status/${def.id}`,
  description: '',
  iconUrl: `${SITE}/`,
  name: def.name,
  id: def.id,
  statusCategory: statusCategory(def),
});
const statusByName = (name: string): StatusDef => STATUSES.find((s) => s.name === name) ?? STATUSES[0];

// ── Priority + issue type (real ids/icons) ───────────────────────────────────
const PRIORITY_IDS: Record<string, string> = { Highest: '1', High: '2', Medium: '3', Low: '4', Lowest: '5' };
const priorityObj = (name: string) => {
  const id = PRIORITY_IDS[name] ?? '3';
  return { self: `${restBase}/priority/${id}`, iconUrl: `${SITE}/images/icons/priorities/${name.toLowerCase()}.svg`, name, id };
};
const ISSUETYPE_IDS: Record<string, string> = { Epic: '10000', Story: '10001', Task: '10002', Bug: '10003', Subtask: '10004' };
const issuetypeObj = (name: string) => {
  const id = ISSUETYPE_IDS[name] ?? '10002';
  return {
    self: `${restBase}/issuetype/${id}`,
    id,
    description: name,
    iconUrl: `${SITE}/rest/api/2/universal_avatar/view/type/issuetype/avatar/${id}?size=medium`,
    name,
    subtask: name === 'Subtask',
    hierarchyLevel: name === 'Epic' ? 1 : name === 'Subtask' ? -1 : 0,
  };
};

const PRIORITIES = ['Highest', 'High', 'Medium', 'Low', 'Lowest'];
const LABELS = ['backend', 'frontend', 'security', 'tech-debt', 'customer-reported'];
const COMPONENTS = ['Auth', 'Billing', 'Search', 'Notifications', 'API'];

// ── Jira date format: `yyyy-MM-dd'T'HH:mm:ss.SSSZ` → "…+0000", NOT toISOString's "…Z" ─
const jiraDate = (iso: string): string => iso.replace(/\.(\d{3})Z$/, '.$1+0000').replace(/Z$/, '.000+0000');

// ── Seed people (universe-aligned + a few external collaborators) ────────────
interface SeedPerson { accountId: string; displayName: string; emailAddress?: string }
const ASSIGNEES: (SeedPerson | null)[] = [
  { accountId: '5b10a2844c20165700ede21g', displayName: 'Jordan Lee', emailAddress: 'jordan.lee@acme.io' },
  { accountId: '5b10a2844c20165700ede21h', displayName: 'Priya Nair', emailAddress: 'priya@nimbusdata.com' },
  { accountId: '5b10a2844c20165700ede21j', displayName: 'Marcus Bell', emailAddress: 'marcus.bell@brightfin.co' },
  null,
];
const SAM = { accountId: '5b10a2844c20165700ede21k', displayName: 'Sam Rivera', emailAddress: 'sam@northwind.example' };

// ── Internal world shape (storage) — projected to the faithful API shape on read ─
interface StoredComment { id: string; bodyText: string; author: JiraUser; created: string; updated: string }
interface StoredIssue {
  id: string;
  key: string;
  summary: string;
  descriptionText: string;
  statusName: string;
  priorityName: string;
  issuetypeName: string;
  projectKey: string;
  assignee: JiraUser | null;
  reporter: JiraUser;
  created: string;
  updated: string;
  duedate: string | null;
  labels: string[];
  components: { name: string }[];
  comments: StoredComment[];
}
interface Project { id: string; key: string; name: string }
export interface JiraWorld { issues: StoredIssue[]; projects: Project[]; commentSeq: number; issueSeq: number }

// Curated seed: summary, projectKey, issuetype, status, priority.
const SEED: { summary: string; pk: string; type: string; status: string; priority: string }[] = [
  { summary: 'User cannot reset password via email link', pk: 'PROJ', type: 'Bug', status: 'To Do', priority: 'Highest' },
  { summary: 'Implement SSO with Okta', pk: 'CP', type: 'Story', status: 'In Progress', priority: 'High' },
  { summary: 'Upgrade Postgres 15→17', pk: 'DI', type: 'Task', status: 'In Progress', priority: 'Medium' },
  { summary: 'Checkout 500 on expired coupon', pk: 'PROJ', type: 'Bug', status: 'Done', priority: 'High' },
  { summary: 'Epic: Self-serve onboarding', pk: 'CP', type: 'Epic', status: 'In Progress', priority: 'High' },
  { summary: 'Add audit log export', pk: 'PROJ', type: 'Story', status: 'To Do', priority: 'Low' },
  { summary: 'Flaky CI on integration suite', pk: 'DI', type: 'Bug', status: 'In Review', priority: 'Medium' },
  { summary: 'Localize French strings', pk: 'MOB', type: 'Task', status: 'To Do', priority: 'Lowest' },
];
const FILLER = [
  'Add rate-limit headers to public API', 'Migrate icons to lucide set', 'Investigate memory leak in worker',
  'Write runbook for incident response', 'Add pagination to /orders', 'Refactor auth middleware',
  'Cache geo lookups', 'Improve empty-state for search', 'Tighten CSP headers', 'Add dark theme tokens',
  'Backfill missing invoice numbers', 'Reduce bundle size on dashboard',
];

// Universe-coherent issues: real PEOPLE as assignee/reporter, summaries naming real CUSTOMERS.
const UNIVERSE_SEED: { customerKey: string; tail: string; pk: string; type: string; status: string; priority: string; assigneeKey: string; reporterKey: string }[] = [
  { customerKey: 'acme', tail: 'SSO integration (SAML) for their workspace', pk: 'CP', type: 'Story', status: 'In Progress', priority: 'High', assigneeKey: 'priya', reporterKey: 'marcus' },
  { customerKey: 'nimbus', tail: 'data migration blocker on bulk import', pk: 'DI', type: 'Bug', status: 'In Progress', priority: 'Highest', assigneeKey: 'priya', reporterKey: 'sofia' },
  { customerKey: 'castello', tail: 'invoice export bug (INV-2005 PDF garbled)', pk: 'PROJ', type: 'Bug', status: 'To Do', priority: 'High', assigneeKey: 'sam', reporterKey: 'sofia' },
  { customerKey: 'brightfin', tail: 'onboarding API rate limits too aggressive', pk: 'CP', type: 'Task', status: 'In Review', priority: 'Medium', assigneeKey: 'marcus', reporterKey: 'priya' },
  { customerKey: 'helia', tail: 'HIPAA audit log export for their tenant', pk: 'PROJ', type: 'Story', status: 'To Do', priority: 'High', assigneeKey: 'jordan', reporterKey: 'sam' },
  { customerKey: 'toroni', tail: 'webhook retries dropping on 5xx', pk: 'DI', type: 'Bug', status: 'Done', priority: 'Medium', assigneeKey: 'priya', reporterKey: 'marcus' },
];

export function initJiraWorld(): JiraWorld {
  const projects: Project[] = [
    { id: '10000', key: 'PROJ', name: 'Apollo Platform' },
    { id: '10001', key: 'CP', name: 'Customer Portal' },
    { id: '10002', key: 'DI', name: 'Data Infra' },
    { id: '10003', key: 'MOB', name: 'Mobile' },
  ];
  const issues: StoredIssue[] = [];
  const counters: Record<string, number> = { PROJ: 100, CP: 200, DI: 300, MOB: 400 };
  let idSeq = 10042;
  const total = SEED.length + FILLER.length * 2; // ~32
  for (let i = 0; i < total; i++) {
    const seed = i < SEED.length ? SEED[i] : null;
    const summary = seed ? seed.summary : pick(FILLER, i - SEED.length);
    const pk = seed ? seed.pk : pick(['PROJ', 'CP', 'DI', 'MOB'], i);
    counters[pk] += 1;
    const key = `${pk}-${counters[pk]}`;
    const id = String(idSeq++);
    const type = seed ? seed.type : pick(['Story', 'Task', 'Bug'], i);
    const status = seed ? seed.status : pick(STATUSES, i).name;
    const priority = seed ? seed.priority : pick(PRIORITIES, i);
    const a = pick(ASSIGNEES, i);
    const isDone = status === 'Done';
    issues.push({
      id, key,
      summary,
      descriptionText: `${summary}. Reported in triage; acceptance criteria in the linked epic.`,
      statusName: status,
      priorityName: priority,
      issuetypeName: type,
      projectKey: pk,
      assignee: a ? user(a.accountId, a.displayName, a.emailAddress) : null,
      reporter: user(SAM.accountId, SAM.displayName, SAM.emailAddress),
      created: jiraDate(isoDaysAgo(i * 2 + 1)),
      updated: jiraDate(isoDaysAgo(i)),
      duedate: isDone || i % 3 === 2 ? null : dateDaysAhead((i % 21) + 3),
      labels: [pick(LABELS, i), pick(LABELS, i + 2)].filter((v, idx, arr) => arr.indexOf(v) === idx),
      components: [{ name: pick(COMPONENTS, i) }],
      comments: [],
    });
  }
  const personByKey = new Map(PEOPLE.map((p) => [p.key, p]));
  const customerByKey = new Map(CUSTOMERS.map((c) => [c.key, c]));
  UNIVERSE_SEED.forEach((u, j) => {
    const i = total + j;
    counters[u.pk] += 1;
    const key = `${u.pk}-${counters[u.pk]}`;
    const id = String(idSeq++);
    const assignee = personByKey.get(u.assigneeKey)!;
    const reporter = personByKey.get(u.reporterKey)!;
    const customer = customerByKey.get(u.customerKey)!;
    const summary = `${customer.name} — ${u.tail}`;
    const isDone = u.status === 'Done';
    issues.push({
      id, key,
      summary,
      descriptionText: `${summary}. Customer-facing work tracked against the ${customer.name} account; acceptance criteria in the linked epic.`,
      statusName: u.status,
      priorityName: u.priority,
      issuetypeName: u.type,
      projectKey: u.pk,
      assignee: user(`acc_nw_${assignee.key}`, assignee.name, assignee.email),
      reporter: user(`acc_nw_${reporter.key}`, reporter.name, reporter.email),
      created: jiraDate(isoDaysAgo(i * 2 + 1)),
      updated: jiraDate(isoDaysAgo(j)),
      duedate: isDone || j % 3 === 2 ? null : dateDaysAhead((j % 21) + 3),
      labels: ['customer-reported'],
      components: [{ name: pick(COMPONENTS, i) }],
      comments: [],
    });
  });
  return { issues, projects, commentSeq: 0, issueSeq: 0 };
}

const find = (w: JiraWorld, k: string) => w.issues.find((x) => x.id === k || x.key === k);
const projLookup = (w: JiraWorld, k: string) => w.projects.find((p) => p.key === k || p.id === k);

// ── Faithful projection: StoredIssue + world → the real Jira issue resource ──
function commentResource(issue: StoredIssue, c: StoredComment) {
  return {
    self: `${restBase}/issue/${issue.id}/comment/${c.id}`,
    id: c.id,
    author: c.author,
    body: adf(c.bodyText),
    updateAuthor: c.author,
    created: c.created,
    updated: c.updated,
    jsdPublic: true,
  };
}

function toIssue(w: JiraWorld, x: StoredIssue, fieldsParam?: string[]) {
  const proj = projLookup(w, x.projectKey);
  const statusDef = statusByName(x.statusName);
  const allFields: Record<string, unknown> = {
    summary: x.summary,
    description: adf(x.descriptionText),
    status: statusObj(statusDef),
    priority: priorityObj(x.priorityName),
    issuetype: issuetypeObj(x.issuetypeName),
    project: proj
      ? { self: `${restBase}/project/${proj.id}`, id: proj.id, key: proj.key, name: proj.name, projectTypeKey: 'software', simplified: false }
      : { key: x.projectKey, name: x.projectKey },
    assignee: x.assignee,
    reporter: x.reporter,
    created: x.created,
    updated: x.updated,
    duedate: x.duedate,
    labels: x.labels,
    components: x.components.map((c, i) => ({ self: `${restBase}/component/${1000 + i}`, id: String(1000 + i), name: c.name })),
    comment: {
      comments: x.comments.map((c) => commentResource(x, c)),
      maxResults: x.comments.length,
      total: x.comments.length,
      startAt: 0,
    },
  };
  let fields = allFields;
  if (fieldsParam && fieldsParam.length > 0 && !fieldsParam.includes('*all')) {
    const want = new Set(fieldsParam);
    fields = Object.fromEntries(Object.entries(allFields).filter(([k]) => want.has(k)));
  }
  return {
    expand: 'operations,versionedRepresentations,editmeta,changelog,renderedFields',
    id: x.id,
    self: `${restBase}/issue/${x.id}`,
    key: x.key,
    fields,
  };
}

function projectResource(w: JiraWorld, p: Project) {
  return {
    self: `${restBase}/project/${p.id}`,
    id: p.id,
    key: p.key,
    name: p.name,
    projectTypeKey: 'software',
    simplified: false,
    style: 'classic',
    isPrivate: false,
    properties: {},
    lead: user(SAM.accountId, SAM.displayName, SAM.emailAddress),
    avatarUrls: avatarUrls(p.id),
    components: [],
    issueTypes: ['Epic', 'Story', 'Task', 'Bug', 'Subtask'].map((t) => issuetypeObj(t)),
  };
}

// ── Error shapes (the Jira {errorMessages, errors} body; real status codes) ──
function jiraError(status: number, messages: string[], errors: Record<string, string> = {}): SimResponse {
  return json(status, { errorMessages: messages, errors });
}
function unauthorized(): SimResponse {
  // Jira returns 401 with a bare `message` for a missing/invalid bearer.
  return json(401, { message: 'Unauthorized; scope does not match', 'status-code': 401 });
}

// Strip the gateway tenant prefix `/ex/jira/<cloudid>` so we can route on the
// inner REST path (the host the SDK targets is api.atlassian.com/ex/jira/<id>).
function innerPath(path: string): string {
  return path.replace(/^\/ex\/jira\/[^/]+/, '');
}

export function jiraSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return unauthorized();
  const w = getWorld(reqWorkspace(req), 'jira', initJiraWorld);
  const { method } = req;
  const path = innerPath(req.path);

  // GET /rest/api/3/search — JQL search → SearchResults envelope.
  if (method === 'GET' && path === '/rest/api/3/search') {
    const jql = req.query.get('jql') ?? '';
    const startAt = Number(req.query.get('startAt') ?? '0') || 0;
    const maxResults = Number(req.query.get('maxResults') ?? '50') || 50;
    const fieldsParam = req.query.get('fields');
    const fields = fieldsParam ? fieldsParam.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const clauses = [...jql.matchAll(/(\w+)\s*=\s*"([^"]+)"|(\w+)\s*=\s*([^\s]+)/g)].map((m) => ({
      field: (m[1] ?? m[3]).toLowerCase(), value: (m[2] ?? m[4]).replace(/^["']|["']$/g, ''),
    }));
    let rows = w.issues;
    for (const c of clauses) {
      rows = rows.filter((x) => {
        switch (c.field) {
          case 'project': return x.projectKey.toLowerCase() === c.value.toLowerCase();
          case 'status': return x.statusName.toLowerCase() === c.value.toLowerCase();
          case 'priority': return x.priorityName.toLowerCase() === c.value.toLowerCase();
          case 'type': case 'issuetype': return x.issuetypeName.toLowerCase() === c.value.toLowerCase();
          case 'assignee': return (x.assignee?.displayName ?? '').toLowerCase().includes(c.value.toLowerCase());
          default: return true;
        }
      });
    }
    rows = [...rows].sort((a, b) => (a.created < b.created ? 1 : -1));
    const total = rows.length;
    const page = rows.slice(startAt, startAt + maxResults);
    return json(200, {
      expand: 'names,schema',
      startAt,
      maxResults,
      total,
      issues: page.map((x) => toIssue(w, x, fields)),
    });
  }

  // GET /rest/api/3/issue/{idOrKey}/transitions — available workflow transitions.
  const transM = path.match(/^\/rest\/api\/3\/issue\/([^/]+)\/transitions$/);
  if (transM && method === 'GET') {
    const x = find(w, decodeURIComponent(transM[1]));
    if (!x) return jiraError(404, ['Issue does not exist or you do not have permission to see it.']);
    const transitions = STATUSES
      .filter((s) => s.name !== x.statusName)
      .map((s, i) => ({
        id: String(i + 11),
        name: s.name,
        to: statusObj(s),
        hasScreen: false,
        isGlobal: true,
        isInitial: false,
        isAvailable: true,
        isConditional: false,
        isLooped: false,
      }));
    return json(200, { expand: 'transitions', transitions });
  }
  // POST /rest/api/3/issue/{idOrKey}/transitions — perform a transition (204 No Content).
  if (transM && method === 'POST') {
    const x = find(w, decodeURIComponent(transM[1]));
    if (!x) return jiraError(404, ['Issue does not exist or you do not have permission to see it.']);
    const body = parseBody(req);
    const transition = body.transition as { id?: string } | undefined;
    const candidates = STATUSES.filter((s) => s.name !== x.statusName);
    const idx = Number(transition?.id) - 11;
    const target = candidates[idx];
    if (!target) return jiraError(400, [], { transition: `Transition '${transition?.id ?? ''}' is not valid for the current state.` });
    x.statusName = target.name;
    x.updated = jiraDate(isoDaysAgo(0));
    return json(204, '');
  }

  // POST /rest/api/3/issue/{idOrKey}/comment — add a comment (201 Created).
  const commentM = path.match(/^\/rest\/api\/3\/issue\/([^/]+)\/comment$/);
  if (commentM && method === 'POST') {
    const x = find(w, decodeURIComponent(commentM[1]));
    if (!x) return jiraError(404, ['Issue does not exist or you do not have permission to see it.']);
    const body = parseBody(req);
    const raw = body.body;
    const bodyText = isADF(raw)
      ? raw.content.flatMap((n) => n.content ?? []).map((t) => t.text ?? '').join('')
      : (typeof raw === 'string' ? raw : '');
    const now = jiraDate(isoDaysAgo(0));
    const comment: StoredComment = {
      id: String(10000 + (w.commentSeq += 1)),
      bodyText,
      author: user('acc_agent', 'Nomik Agent', undefined),
      created: now,
      updated: now,
    };
    x.comments.push(comment);
    x.updated = now;
    return json(201, commentResource(x, comment));
  }

  // GET /rest/api/3/issue/{idOrKey} — one issue resource.
  const issueM = path.match(/^\/rest\/api\/3\/issue\/([^/]+)$/);
  if (issueM && method === 'GET') {
    const x = find(w, decodeURIComponent(issueM[1]));
    if (!x) return jiraError(404, ['Issue does not exist or you do not have permission to see it.']);
    const fieldsParam = req.query.get('fields');
    const fields = fieldsParam ? fieldsParam.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    return json(200, toIssue(w, x, fields));
  }

  // POST /rest/api/3/issue — create an issue (201 Created → {id, key, self}).
  if (method === 'POST' && path === '/rest/api/3/issue') {
    const body = parseBody(req);
    const fields = (body.fields ?? {}) as {
      project?: { key?: string; id?: string };
      summary?: string;
      issuetype?: { name?: string; id?: string };
      priority?: { name?: string };
      description?: string | Record<string, unknown>;
      labels?: string[];
      assignee?: { accountId?: string };
      duedate?: string;
    };
    const projRef = fields.project?.key ?? fields.project?.id;
    const proj = projRef ? projLookup(w, projRef) : undefined;
    if (!proj) return jiraError(400, [], { project: 'project is required.' });
    if (!fields.summary) return jiraError(400, [], { summary: 'You must specify a summary of the issue.' });
    if (!fields.issuetype?.name && !fields.issuetype?.id) return jiraError(400, [], { issuetype: 'issue type is required' });
    const num = w.issues.filter((x) => x.projectKey === proj.key)
      .reduce((m, x) => Math.max(m, Number(x.key.split('-')[1]) || 0), 0) + 1;
    const key = `${proj.key}-${num}`;
    const id = String(20000 + (w.issueSeq += 1));
    const now = jiraDate(isoDaysAgo(0));
    const issuetypeName =
      fields.issuetype?.name ??
      (Object.entries(ISSUETYPE_IDS).find(([, v]) => v === fields.issuetype?.id)?.[0] ?? 'Task');
    const descriptionText = isADF(fields.description)
      ? fields.description.content.flatMap((n) => n.content ?? []).map((t) => t.text ?? '').join('')
      : (typeof fields.description === 'string' ? fields.description : '');
    w.issues.push({
      id, key,
      summary: fields.summary,
      descriptionText,
      statusName: 'To Do',
      priorityName: fields.priority?.name ?? 'Medium',
      issuetypeName,
      projectKey: proj.key,
      assignee: fields.assignee?.accountId ? user(fields.assignee.accountId, 'Assignee') : null,
      reporter: user('acc_agent', 'Nomik Agent', undefined),
      created: now,
      updated: now,
      duedate: fields.duedate ?? null,
      labels: fields.labels ?? [],
      components: [],
      comments: [],
    });
    return json(201, { id, key, self: `${restBase}/issue/${id}` });
  }

  // GET /rest/api/3/project/{idOrKey} — one project resource.
  const projM = path.match(/^\/rest\/api\/3\/project\/([^/]+)$/);
  if (projM && method === 'GET') {
    const p = projLookup(w, decodeURIComponent(projM[1]));
    if (!p) return jiraError(404, ['No project could be found with key or id.']);
    return json(200, projectResource(w, p));
  }

  // GET /rest/api/3/myself — the authenticated account (whoami).
  if (method === 'GET' && path === '/rest/api/3/myself') {
    return json(200, user('acc_agent', 'Nomik Agent', 'agent@northwind.example'));
  }

  return jiraError(404, [`Unrecognized request URL (${method}: ${path}).`]);
}

// The fixed cloudid this simulator answers for — tests put it on the credential
// so the SDK's host matches the registered origin's `/ex/jira/<cloudid>` prefix.
export const JIRA_MOCK_CLOUD_ID = CLOUD_ID;
