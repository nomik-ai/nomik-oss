// 🟣 PROVIDER-CLOUD — Linear GraphQL simulator (api.linear.app/graphql).
//
// Transport: @linear/sdk's LinearGraphQLClient.rawRequest → a SINGLE
// `POST https://api.linear.app/graphql` over global `fetch` (undici layer) with
// body `{ query, variables }` and `Authorization: Bearer <accessToken>`. Linear
// has NO REST surface — GraphQL is the whole API — so routing switches on the
// top-level operation FIELD parsed out of the GraphQL document, not on the path.
//
// SDK contract (graphql-client.ts `rawRequest`): success ⇔ HTTP 200 +
// `Content-Type: application/json` + body `{ data: <truthy> }` with NO `errors`
// key; anything else throws. So every modelled op returns `json(200, { data })`
// and unmodelled/erroring ops return `{ errors:[…] }` (Linear's real GraphQL
// error envelope), which makes the real SDK throw — the correctness gate.
//
// Mutable per-workspace world drawn from the shared universe (_seed.ts): issues
// titled after OUR customers, assigned to OUR people, so a Linear read lines up
// with the same business the money/CRM connectors see. Writes (issueCreate /
// issueUpdate / commentCreate) MUTATE the world so a follow-up read reflects them.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, parseBody, json } from '../helpers';
import {
  isoDaysAgo,
  dateDaysAhead,
  pick,
  detInt,
  uuidLike,
  PEOPLE,
  CUSTOMERS,
  OUR_COMPANY,
} from '../../mock/providers/_seed';

// ── World shapes (faithful to Linear's GraphQL scalar/relation types) ─────────
interface WorkflowState { id: string; name: string; type: string; color: string }
interface Team { id: string; key: string; name: string }
interface Project { id: string; name: string; state: string; progress: number; targetDate: string | null }
interface LinearUser { id: string; name: string; email: string; displayName: string; active: boolean }
interface IssueLabel { id: string; name: string; color: string }
interface Comment { id: string; body: string; createdAt: string; user: LinearUser | null }
interface Issue {
  id: string;
  identifier: string;
  number: number;
  title: string;
  description: string;
  priority: number;
  priorityLabel: string;
  state: WorkflowState;
  assignee: LinearUser | null;
  team: Team;
  project: { id: string; name: string } | null;
  labels: IssueLabel[];
  estimate: number | null;
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
  url: string;
  comments: Comment[];
}
interface LinearWorld {
  viewer: LinearUser;
  organizationName: string;
  issues: Issue[];
  states: WorkflowState[];
  teams: Team[];
  projects: Project[];
  labels: IssueLabel[];
  users: LinearUser[];
  seq: number;
}

const STATE_DEFS: { name: string; type: string; color: string }[] = [
  { name: 'Backlog', type: 'backlog', color: '#bec2c8' },
  { name: 'Todo', type: 'unstarted', color: '#e2e2e2' },
  { name: 'In Progress', type: 'started', color: '#f2c94c' },
  { name: 'In Review', type: 'started', color: '#5e6ad2' },
  { name: 'Done', type: 'completed', color: '#4cb782' },
  { name: 'Canceled', type: 'canceled', color: '#95a2b3' },
];
const PRIORITY_LABEL = ['No priority', 'Urgent', 'High', 'Medium', 'Low'];
const LABEL_DEFS: { name: string; color: string }[] = [
  { name: 'Bug', color: '#eb5757' },
  { name: 'Feature', color: '#bb87fc' },
  { name: 'Improvement', color: '#4ea7fc' },
  { name: 'Performance', color: '#f2c94c' },
  { name: 'Customer', color: '#4cb782' },
  { name: 'Tech Debt', color: '#95a2b3' },
];
const ASSIGNEE_KEYS: (string | null)[] = ['jordan', 'priya', 'marcus', 'dana', null, 'sofia'];

function userFromPersonKey(key: string | null): LinearUser | null {
  if (!key) return null;
  const p = PEOPLE.find((x) => x.key === key);
  if (!p) return null;
  return { id: uuidLike(600 + PEOPLE.indexOf(p)), name: p.name, email: p.email, displayName: p.name.split(' ')[0], active: true };
}

const SEED_ISSUES: { title: string; state: string; priority: number; estimate: number | null }[] = [
  { title: 'Fix OAuth token refresh on cold load', state: 'In Progress', priority: 1, estimate: 3 },
  { title: 'Add dark mode to settings panel', state: 'Todo', priority: 3, estimate: 2 },
  { title: 'Migrate billing to Stripe v2 API', state: 'In Review', priority: 2, estimate: 5 },
  { title: 'Investigate p95 latency spike on /search', state: 'Backlog', priority: 2, estimate: null },
  { title: 'Onboarding tooltip copy polish', state: 'Done', priority: 4, estimate: 1 },
  { title: 'Drop legacy webhook retries', state: 'Canceled', priority: 0, estimate: null },
  { title: 'Spike: evaluate Linear vs Jira import', state: 'Backlog', priority: 4, estimate: null },
  { title: 'Dashboard pagination off-by-one', state: 'Todo', priority: 3, estimate: 2 },
];
const FILLER_TITLES = [
  'Add retry budget to NATS consumer', 'Polish empty-state illustrations', 'Cache workspace membership lookups',
  'Audit RLS policies on connectors', 'Flaky e2e: voice room token', 'Reduce cold-start on agent worker',
  'Surface mandate meter in sidebar', 'Document the migration runner', 'Tidy up Tailwind v4 tokens',
  'Wire knowledge recall floor', 'Add CSV export to tables', 'Refactor gateway god-file',
];
const UNIVERSE_ISSUES: {
  title: string; customerKey: string; personKey: string; teamKey: 'ENG' | 'PLT' | 'GRO' | 'DES';
  state: string; priority: number; estimate: number | null;
}[] = [
  { title: 'Acme Robotics — webhook retries dropping deliveries', customerKey: 'acme', personKey: 'priya', teamKey: 'PLT', state: 'In Progress', priority: 1, estimate: 5 },
  { title: 'Nimbus Data — onboarding CSV import fails on large files', customerKey: 'nimbus', personKey: 'priya', teamKey: 'ENG', state: 'In Review', priority: 2, estimate: 3 },
  { title: 'Helia Health — HIPAA audit log export for compliance', customerKey: 'helia', personKey: 'jordan', teamKey: 'PLT', state: 'Todo', priority: 1, estimate: 8 },
  { title: 'Verdant Farms Co — churn-risk dashboard for CS', customerKey: 'verdant', personKey: 'marcus', teamKey: 'GRO', state: 'Backlog', priority: 3, estimate: null },
  { title: 'BrightFin Capital — SSO (SAML) onboarding blocker', customerKey: 'brightfin', personKey: 'dana', teamKey: 'DES', state: 'Backlog', priority: 2, estimate: 2 },
  { title: 'Toroni Logistics — shipment tracking sync regression', customerKey: 'toroni', personKey: 'sofia', teamKey: 'ENG', state: 'Done', priority: 4, estimate: 1 },
];

export function initLinearWorld(): LinearWorld {
  const states: WorkflowState[] = STATE_DEFS.map((s, i) => ({ id: uuidLike(900 + i), ...s }));
  const stateByName = new Map(states.map((s) => [s.name, s]));
  const labels: IssueLabel[] = LABEL_DEFS.map((l, i) => ({ id: uuidLike(850 + i), ...l }));
  const teams: Team[] = [
    { id: uuidLike(800), key: 'ENG', name: 'Engineering' },
    { id: uuidLike(801), key: 'DES', name: 'Design' },
    { id: uuidLike(802), key: 'GRO', name: 'Growth' },
    { id: uuidLike(803), key: 'PLT', name: 'Platform' },
  ];
  const projects: Project[] = [
    { id: uuidLike(700), name: 'Q3 Performance Sprint', state: 'started', progress: 0.4, targetDate: dateDaysAhead(30) },
    { id: uuidLike(701), name: 'Mobile App v1', state: 'planned', progress: 0, targetDate: dateDaysAhead(90) },
    { id: uuidLike(702), name: 'Billing Revamp', state: 'started', progress: 0.7, targetDate: dateDaysAhead(20) },
    { id: uuidLike(703), name: 'Design System 2.0', state: 'paused', progress: 0.25, targetDate: null },
  ];
  const users: LinearUser[] = PEOPLE.map((p) => userFromPersonKey(p.key)!).filter(Boolean);
  // The authenticated bot/integration user (real Linear `viewer`).
  const viewer: LinearUser = { id: uuidLike(500), name: 'Nomik', email: OUR_COMPANY.email, displayName: 'Nomik', active: true };

  const issues: Issue[] = [];
  const counters: Record<string, number> = { ENG: 100, DES: 40, GRO: 30, PLT: 60 };
  const total = SEED_ISSUES.length + FILLER_TITLES.length * 2; // ~32
  for (let i = 0; i < total; i++) {
    const seed = i < SEED_ISSUES.length ? SEED_ISSUES[i] : null;
    const title = seed ? seed.title : pick(FILLER_TITLES, i - SEED_ISSUES.length);
    const state = stateByName.get(seed ? seed.state : STATE_DEFS[i % STATE_DEFS.length].name)!;
    const priority = seed ? seed.priority : i % 5;
    const team = pick(teams, i);
    counters[team.key] += 1;
    const number = counters[team.key];
    const assignee = state.type === 'backlog' && i % 3 === 0 ? null : userFromPersonKey(pick(ASSIGNEE_KEYS, i));
    const project = i % 4 === 3 ? null : pick(projects, i);
    const estimate = seed ? seed.estimate : i % 3 === 0 ? null : (i % 5) + 1;
    const hasDue = priority <= 2 && state.type !== 'completed' && state.type !== 'canceled';
    const issueLabels = i % 2 === 0 ? [pick(labels, i), pick(labels, i + 3)] : [pick(labels, i)];
    const createdAt = isoDaysAgo(i * 2 + 1);
    issues.push({
      id: uuidLike(i + 1),
      identifier: `${team.key}-${number}`,
      number,
      title,
      description: `## Context\n${title}.\n\nReported via triage; see linked threads for repro steps.`,
      priority,
      priorityLabel: PRIORITY_LABEL[priority],
      state,
      assignee,
      team,
      project: project ? { id: project.id, name: project.name } : null,
      labels: issueLabels,
      estimate,
      dueDate: hasDue ? dateDaysAhead(detInt(i, 3, 28)) : null,
      createdAt,
      updatedAt: isoDaysAgo(Math.max(0, i * 2 + 1 - detInt(i, 0, 3))),
      url: `https://linear.app/northwind/issue/${team.key}-${number}`,
      comments: [],
    });
  }

  // Universe-coherent customer issues (appended after seed/filler, non-colliding ids).
  const teamByKey = new Map(teams.map((t) => [t.key, t]));
  const labelByName = new Map(labels.map((l) => [l.name, l]));
  const universeNumber: Record<string, number> = { ENG: 900, PLT: 900, GRO: 900, DES: 900 };
  UNIVERSE_ISSUES.forEach((u, j) => {
    const idx = 950 + j;
    const team = teamByKey.get(u.teamKey)!;
    const state = stateByName.get(u.state)!;
    const person = PEOPLE.find((p) => p.key === u.personKey)!;
    const customer = CUSTOMERS.find((c) => c.key === u.customerKey)!;
    universeNumber[u.teamKey] += 1;
    const number = universeNumber[u.teamKey];
    const hasDue = u.priority <= 2 && state.type !== 'completed' && state.type !== 'canceled';
    issues.push({
      id: uuidLike(idx),
      identifier: `${team.key}-${number}`,
      number,
      title: u.title,
      description: `## Context\n${u.title}.\n\nCustomer: ${customer.name} (${customer.contactName}, ${customer.contactEmail}). Owner: ${person.name} <${person.email}>. See linked threads for repro steps.`,
      priority: u.priority,
      priorityLabel: PRIORITY_LABEL[u.priority],
      state,
      assignee: userFromPersonKey(u.personKey),
      team,
      project: null,
      labels: [labelByName.get('Customer')!, pick(labels, idx)],
      estimate: u.estimate,
      dueDate: hasDue ? dateDaysAhead(detInt(idx, 3, 28)) : null,
      createdAt: isoDaysAgo(j * 2 + 2),
      updatedAt: isoDaysAgo(Math.max(0, j * 2 + 2 - detInt(idx, 0, 2))),
      url: `https://linear.app/northwind/issue/${team.key}-${number}`,
      comments: [],
    });
  });

  return { viewer, organizationName: OUR_COMPANY.name, issues, states, teams, projects, labels, users, seq: 0 };
}

// ── GraphQL response views (the exact node shapes the real API returns) ───────
function userView(u: LinearUser | null): { id: string; name: string; email: string; displayName: string; active: boolean } | null {
  if (!u) return null;
  return { id: u.id, name: u.name, email: u.email, displayName: u.displayName, active: u.active };
}
function stateView(s: WorkflowState): { id: string; name: string; type: string; color: string } {
  return { id: s.id, name: s.name, type: s.type, color: s.color };
}
function teamView(t: Team): { id: string; key: string; name: string } {
  return { id: t.id, key: t.key, name: t.name };
}
function labelsConnection(ls: IssueLabel[]) {
  return { nodes: ls.map((l) => ({ id: l.id, name: l.name, color: l.color })) };
}
function commentsConnection(cs: Comment[]) {
  return { nodes: cs.map((c) => ({ id: c.id, body: c.body, createdAt: c.createdAt, user: userView(c.user) })) };
}
function issueNode(x: Issue): { id: string } & Record<string, unknown> {
  return {
    id: x.id,
    identifier: x.identifier,
    number: x.number,
    title: x.title,
    description: x.description,
    priority: x.priority,
    priorityLabel: x.priorityLabel,
    estimate: x.estimate,
    dueDate: x.dueDate,
    createdAt: x.createdAt,
    updatedAt: x.updatedAt,
    url: x.url,
    state: stateView(x.state),
    assignee: userView(x.assignee),
    team: teamView(x.team),
    project: x.project,
    labels: labelsConnection(x.labels),
    comments: commentsConnection(x.comments),
  };
}

/** Linear cursor-pagination connection envelope `{ nodes, pageInfo }`. */
function connection<T extends { id: string }>(nodes: T[], hasNextPage: boolean) {
  return {
    nodes,
    pageInfo: {
      hasNextPage,
      hasPreviousPage: false,
      startCursor: nodes.length > 0 ? nodes[0].id : null,
      endCursor: nodes.length > 0 ? nodes[nodes.length - 1].id : null,
    },
  };
}

/** A Linear-shaped GraphQL error envelope. The SDK throws when `errors` is present. */
function gqlError(
  status: number,
  type: 'authentication error' | 'invalid input' | 'feature not accessible',
  message: string,
  userPresentableMessage?: string,
): SimResponse {
  return json(status, {
    errors: [
      {
        message,
        extensions: { type, userPresentableMessage: userPresentableMessage ?? message },
      },
    ],
  });
}

/** The top-level operation field name in a GraphQL document (first field inside the
 *  outermost selection set, skipping the `query`/`mutation` keyword + operation name +
 *  variable defs). Aliases (`a: issues`) resolve to the underlying field. */
function topLevelField(query: string): string {
  // Strip the operation header up to the first `{`, then the first field token.
  const braceAt = query.indexOf('{');
  if (braceAt < 0) return '';
  const afterBrace = query.slice(braceAt + 1);
  // First identifier (optionally `alias:` form → take the part after the colon).
  const m = /([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*([A-Za-z_][A-Za-z0-9_]*))?/.exec(afterBrace);
  if (!m) return '';
  return (m[2] ?? m[1]).trim();
}

type Vars = Record<string, unknown>;

export function linearSimulator(req: SimRequest): SimResponse {
  // Single endpoint — anything else is a 404-shaped GraphQL error.
  if (req.method !== 'POST' || !req.path.replace(/\/+$/, '').endsWith('/graphql')) {
    return gqlError(404, 'invalid input', 'Not found');
  }
  if (!/^Bearer\s+\S+/i.test(req.headers['authorization'] ?? '')) {
    return gqlError(
      401,
      'authentication error',
      'Authentication required - no authentication token provided',
      'You need to authenticate to access this resource.',
    );
  }

  const w = getWorld(reqWorkspace(req), 'linear', initLinearWorld);
  const body = parseBody(req);
  const query = String(body.query ?? '');
  const vars: Vars = (body.variables && typeof body.variables === 'object' ? body.variables : {}) as Vars;
  if (!query) return gqlError(400, 'invalid input', 'No query document provided');

  const field = topLevelField(query);

  // Helper: find an issue by uuid id OR human identifier ('ENG-123').
  const findIssue = (key: string | undefined) =>
    key ? w.issues.find((i) => i.id === key || i.identifier === key) : undefined;
  const nextId = () => uuidLike(20000 + ++w.seq);

  switch (field) {
    // ── Queries ───────────────────────────────────────────────────────────
    case 'viewer':
      return json(200, { data: { viewer: userView(w.viewer) } });

    case 'organization':
      return json(200, {
        data: { organization: { id: uuidLike(400), name: w.organizationName, urlKey: 'northwind', userCount: w.users.length } },
      });

    case 'issues': {
      // Args may be inline literals or via variables. We read variables first, then
      // fall back to inline-literal extraction for `first`.
      const first = readInt(vars.first) ?? readInlineInt(query, 'first') ?? 50;
      const after = readStr(vars.after) ?? readInlineStr(query, 'after');
      const filter = (vars.filter && typeof vars.filter === 'object' ? vars.filter : undefined) as
        | { team?: { key?: { eq?: string; in?: string[] } }; state?: { type?: { eq?: string; in?: string[] } } }
        | undefined;
      let rows = [...w.issues].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      const teamEq = filter?.team?.key?.eq;
      const teamIn = filter?.team?.key?.in;
      if (teamEq) rows = rows.filter((x) => x.team.key === teamEq);
      if (teamIn) rows = rows.filter((x) => teamIn.includes(x.team.key));
      const stateEq = filter?.state?.type?.eq;
      const stateIn = filter?.state?.type?.in;
      if (stateEq) rows = rows.filter((x) => x.state.type === stateEq);
      if (stateIn) rows = rows.filter((x) => stateIn.includes(x.state.type));
      if (after) {
        const at = rows.findIndex((x) => x.id === after);
        if (at >= 0) rows = rows.slice(at + 1);
      }
      const hasNextPage = rows.length > first;
      const page = rows.slice(0, first).map(issueNode);
      return json(200, { data: { issues: connection(page, hasNextPage) } });
    }

    case 'issue': {
      const key = readStr(vars.id) ?? readInlineStr(query, 'id');
      const x = findIssue(key);
      if (!x) return gqlError(400, 'invalid input', `Entity not found: Issue - ${key ?? ''}`, 'Could not find the requested issue.');
      return json(200, { data: { issue: issueNode(x) } });
    }

    case 'teams':
      return json(200, { data: { teams: connection(w.teams.map(teamView), false) } });

    case 'team': {
      const key = readStr(vars.id) ?? readInlineStr(query, 'id');
      const t = w.teams.find((x) => x.id === key || x.key === key) ?? w.teams[0];
      return json(200, { data: { team: teamView(t) } });
    }

    case 'projects':
      return json(200, {
        data: {
          projects: connection(
            w.projects.map((p) => ({ id: p.id, name: p.name, state: p.state, progress: p.progress, targetDate: p.targetDate })),
            false,
          ),
        },
      });

    case 'workflowStates':
      return json(200, { data: { workflowStates: connection(w.states.map(stateView), false) } });

    case 'users':
      return json(200, { data: { users: connection(w.users.map((u) => userView(u)!), false) } });

    case 'issueLabels':
      return json(200, {
        data: { issueLabels: connection(w.labels.map((l) => ({ id: l.id, name: l.name, color: l.color })), false) },
      });

    // ── Mutations ─────────────────────────────────────────────────────────
    case 'issueCreate': {
      const input = (vars.input && typeof vars.input === 'object' ? vars.input : {}) as Record<string, unknown>;
      const title = String(input.title ?? '');
      if (!title) return gqlError(400, 'invalid input', 'title is required', 'A title is required to create an issue.');
      const team =
        w.teams.find((t) => t.id === input.teamId) ?? w.teams.find((t) => t.key === input.teamKey) ?? w.teams[0];
      const state =
        w.states.find((s) => s.id === input.stateId) ?? w.states.find((s) => s.type === 'backlog')!;
      const project = input.projectId ? w.projects.find((p) => p.id === input.projectId) : null;
      const number = w.issues.filter((x) => x.team.key === team.key).reduce((m, x) => Math.max(m, x.number), 100) + 1;
      const p = typeof input.priority === 'number' ? input.priority : 0;
      const assignee = input.assigneeId ? w.users.find((u) => u.id === input.assigneeId) ?? null : null;
      const ts = isoDaysAgo(0);
      const issue: Issue = {
        id: nextId(),
        identifier: `${team.key}-${number}`,
        number,
        title,
        description: typeof input.description === 'string' ? input.description : '',
        priority: p,
        priorityLabel: PRIORITY_LABEL[p] ?? PRIORITY_LABEL[0],
        state,
        assignee,
        team,
        project: project ? { id: project.id, name: project.name } : null,
        labels: [],
        estimate: typeof input.estimate === 'number' ? input.estimate : null,
        dueDate: typeof input.dueDate === 'string' ? input.dueDate : null,
        createdAt: ts,
        updatedAt: ts,
        url: `https://linear.app/northwind/issue/${team.key}-${number}`,
        comments: [],
      };
      w.issues.push(issue);
      return json(200, { data: { issueCreate: { success: true, lastSyncId: ++w.seq, issue: issueNode(issue) } } });
    }

    case 'issueUpdate': {
      const id = readStr(vars.id) ?? readInlineStr(query, 'id');
      const input = (vars.input && typeof vars.input === 'object' ? vars.input : {}) as Record<string, unknown>;
      const issue = findIssue(id);
      if (!issue) return gqlError(400, 'invalid input', `Entity not found: Issue - ${id ?? ''}`, 'Could not find the requested issue.');
      if (typeof input.title === 'string') issue.title = input.title;
      if (typeof input.description === 'string') issue.description = input.description;
      if (input.stateId) {
        const st = w.states.find((s) => s.id === input.stateId);
        if (!st) return gqlError(400, 'invalid input', `Entity not found: WorkflowState - ${String(input.stateId)}`);
        issue.state = st;
      }
      if (typeof input.priority === 'number') {
        issue.priority = input.priority;
        issue.priorityLabel = PRIORITY_LABEL[input.priority] ?? PRIORITY_LABEL[0];
      }
      if (input.assigneeId !== undefined) {
        issue.assignee = input.assigneeId ? w.users.find((u) => u.id === input.assigneeId) ?? null : null;
      }
      if (typeof input.estimate === 'number') issue.estimate = input.estimate;
      issue.updatedAt = isoDaysAgo(0);
      return json(200, { data: { issueUpdate: { success: true, lastSyncId: ++w.seq, issue: issueNode(issue) } } });
    }

    case 'commentCreate': {
      const input = (vars.input && typeof vars.input === 'object' ? vars.input : {}) as Record<string, unknown>;
      const issueId = String(input.issueId ?? '');
      const issue = findIssue(issueId);
      if (!issue) return gqlError(400, 'invalid input', `Entity not found: Issue - ${issueId}`, 'Could not find the requested issue.');
      const comment: Comment = {
        id: nextId(),
        body: String(input.body ?? ''),
        createdAt: isoDaysAgo(0),
        user: w.viewer,
      };
      issue.comments.push(comment);
      return json(200, {
        data: {
          commentCreate: {
            success: true,
            lastSyncId: ++w.seq,
            comment: { id: comment.id, body: comment.body, createdAt: comment.createdAt, user: userView(comment.user) },
          },
        },
      });
    }

    // Schema introspection — minimal but valid so the SDK doesn't throw.
    case '__schema':
    case '__type':
      return json(200, { data: { __schema: { queryType: { name: 'Query' } } } });

    default:
      return gqlError(
        400,
        'invalid input',
        `Cannot query field "${field}" on type "Query".`,
        'That operation is not supported by this mock.',
      );
  }
}

// ── Tiny arg readers (variables OR inline literals) ───────────────────────────
function readInt(v: unknown): number | undefined {
  return typeof v === 'number' ? v : undefined;
}
function readStr(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}
/** Pull `name: 123` from an inline GraphQL document (non-variable literal). */
function readInlineInt(query: string, name: string): number | undefined {
  const m = new RegExp(`\\b${name}\\s*:\\s*(\\d+)`).exec(query);
  return m ? Number(m[1]) : undefined;
}
/** Pull `name: "value"` from an inline GraphQL document (non-variable literal). */
function readInlineStr(query: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}\\s*:\\s*"([^"]*)"`).exec(query);
  return m ? m[1] : undefined;
}
