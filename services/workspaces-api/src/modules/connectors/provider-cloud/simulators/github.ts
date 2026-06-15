// 🟣 PROVIDER-CLOUD — GitHub REST API simulator (api.github.com, REST v3).
//
// The real adapter is an @octokit/rest SDK PASSTHROUGH: the agent names a typed
// Octokit method ("rest.repos.listForOrg", "rest.issues.create", …) and Octokit
// turns it into a real HTTP request against https://api.github.com. Octokit v22 /
// @octokit/request v10 uses globalThis.fetch → caught by the UNDICI layer. So we
// route on the REAL wire shape Octokit produces (method + REST path), NOT on the
// SDK method name. Auth on the wire is `Authorization: token <oauth-token>` (NOT
// Bearer — that is the Octokit OAuth-token prefix), so we validate that scheme.
//
// Response envelopes match the REAL GitHub REST API exactly so the live Octokit
// parses them (a wrong shape throws → self-verifying):
//   • list endpoints return a PLAIN ARRAY (repos/issues/pulls/commits),
//   • single-resource GETs return the object,
//   • POST create returns the created object (201/200),
//   • PUT .../merge returns {sha, merged, message},
//   • errors are GitHub's `{message, documentation_url, status}` envelope.
// Writes MUTATE the per-workspace world so a follow-up read reflects them.
//
// Universe-coherent: repos/issues/PRs/commits are authored by our team (_seed
// PEOPLE) and reference our customers (_seed CUSTOMERS) — the SAME business as
// the money/CRM/comms connectors. Deterministic (no Date.now/Math.random).

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, parseBody, json } from '../helpers';
import { isoDaysAgo, token, PEOPLE, CUSTOMERS } from '../../mock/providers/_seed';

// ── Auth on the wire ──────────────────────────────────────────────────────────
// Octokit sends `Authorization: token <token>` for OAuth tokens (auth-token's
// withAuthorizationPrefix). Accept that (and Bearer, for forward-compat).
function hasGithubAuth(req: SimRequest): boolean {
  return /^(token|bearer)\s+\S+/i.test(req.headers['authorization'] ?? '');
}

// ── GitHub "Simple User" — the canonical embedded actor shape (REST v3) ────────
interface SimpleUser {
  login: string;
  id: number;
  node_id: string;
  avatar_url: string;
  gravatar_id: string;
  url: string;
  html_url: string;
  followers_url: string;
  following_url: string;
  gists_url: string;
  starred_url: string;
  subscriptions_url: string;
  organizations_url: string;
  repos_url: string;
  events_url: string;
  received_events_url: string;
  type: 'User' | 'Organization' | 'Bot';
  user_view_type: 'public';
  site_admin: boolean;
}
const API = 'https://api.github.com';

function ghLogin(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

interface UserBook {
  cache: Map<string, SimpleUser>;
  seq: number;
}
function userByLogin(book: UserBook, login: string, type: SimpleUser['type'] = 'User'): SimpleUser {
  const existing = book.cache.get(login);
  if (existing) return existing;
  const seq = ++book.seq;
  const id = 9_000_000 + seq;
  const nodePrefix = type === 'Organization' ? 'O_kgDO' : type === 'Bot' ? 'BOT_kgDO' : 'U_kgDOB';
  const u: SimpleUser = {
    login,
    id,
    node_id: token(nodePrefix, seq, 9),
    avatar_url: `https://avatars.githubusercontent.com/u/${id}?v=4`,
    gravatar_id: '',
    url: `${API}/users/${login}`,
    html_url: `https://github.com/${login}`,
    followers_url: `${API}/users/${login}/followers`,
    following_url: `${API}/users/${login}/following{/other_user}`,
    gists_url: `${API}/users/${login}/gists{/gist_id}`,
    starred_url: `${API}/users/${login}/starred{/owner}{/repo}`,
    subscriptions_url: `${API}/users/${login}/subscriptions`,
    organizations_url: `${API}/users/${login}/orgs`,
    repos_url: `${API}/users/${login}/repos`,
    events_url: `${API}/users/${login}/events{/privacy}`,
    received_events_url: `${API}/users/${login}/received_events`,
    type,
    user_view_type: 'public',
    site_admin: false,
  };
  book.cache.set(login, u);
  return u;
}

interface Label { id: number; node_id: string; url: string; name: string; color: string; description: string; default: boolean; }
type Row = Record<string, unknown>;

export interface GithubSimWorld {
  users: UserBook;
  repos: Row[];
  issues: Row[];
  pulls: Row[];
  commits: Row[];
  labels: Record<string, Label>;
  labelSeq: number;
}

function sha40(i: number): string { return token('', i, 40); }

function makeLabel(world: GithubSimWorld, name: string, color: string, description: string, isDefault: boolean): Label {
  const seq = ++world.labelSeq;
  return {
    id: 2_080_000_000 + seq,
    node_id: token('LA_kwDO', seq, 9),
    url: `${API}/repos/acme-corp/checkout-service/labels/${encodeURIComponent(name)}`,
    name, color, description, default: isDefault,
  };
}

export function initGithubWorld(): GithubSimWorld {
  const book: UserBook = { cache: new Map(), seq: 0 };
  const world: GithubSimWorld = { users: book, repos: [], issues: [], pulls: [], commits: [], labels: {}, labelSeq: 0 };

  const acme = userByLogin(book, 'acme-corp', 'Organization');
  const octo = userByLogin(book, 'octocat', 'User');
  // Universe team → github identities (authors / assignees).
  const DEV = PEOPLE.map((p) => ({ key: p.key, login: ghLogin(p.name), name: p.name, email: p.email }));
  for (const d of DEV) userByLogin(book, d.login);
  userByLogin(book, 'acme-bot');
  userByLogin(book, 'dependabot[bot]', 'Bot');
  const dev = (key: string) => DEV.find((d) => d.key === key) ?? DEV[0];

  world.labels = {
    bug: makeLabel(world, 'bug', 'd73a4a', "Something isn't working", true),
    P1: makeLabel(world, 'P1', 'b60205', 'High priority', false),
    enhancement: makeLabel(world, 'enhancement', 'a2eeef', 'New feature or request', true),
    ci: makeLabel(world, 'ci', 'fbca04', 'Continuous integration', false),
    docs: makeLabel(world, 'docs', '0075ca', 'Documentation', true),
  };

  // ── Repos ──────────────────────────────────────────────────────────────────
  interface RepoSeed { id: number; name: string; owner: SimpleUser; private: boolean; description: string | null; stars: number; language: string | null; forks: number; openIssues: number; defaultBranch: string; topics: string[]; createdDays: number; updatedDays: number; pushedDays: number; }
  const repoSeeds: RepoSeed[] = [
    { id: 590100001, name: 'checkout-service', owner: acme, private: true, description: 'Payments + checkout API', stars: 12, language: 'TypeScript', forks: 3, openIssues: 4, defaultBranch: 'main', topics: ['payments', 'checkout', 'typescript'], createdDays: 610, updatedDays: 2, pushedDays: 2 },
    { id: 590100002, name: 'marketing-site', owner: acme, private: false, description: 'Public marketing website', stars: 340, language: 'Astro', forks: 41, openIssues: 1, defaultBranch: 'main', topics: ['astro', 'website', 'marketing'], createdDays: 540, updatedDays: 6, pushedDays: 6 },
    { id: 590100003, name: 'infra-terraform', owner: acme, private: true, description: 'Infrastructure as code', stars: 4, language: 'HCL', forks: 1, openIssues: 1, defaultBranch: 'main', topics: ['terraform', 'aws', 'infrastructure'], createdDays: 470, updatedDays: 11, pushedDays: 11 },
    { id: 590100004, name: 'Hello-World', owner: octo, private: false, description: 'My first repository on GitHub!', stars: 80, language: 'C', forks: 9, openIssues: 0, defaultBranch: 'master', topics: [], createdDays: 900, updatedDays: 120, pushedDays: 120 },
    { id: 590100005, name: 'mobile-app', owner: acme, private: true, description: 'Android client', stars: 7, language: 'Kotlin', forks: 0, openIssues: 1, defaultBranch: 'main', topics: ['android', 'kotlin', 'mobile'], createdDays: 380, updatedDays: 4, pushedDays: 4 },
    { id: 590100006, name: 'data-pipeline', owner: acme, private: true, description: 'ETL + analytics jobs', stars: 5, language: 'Python', forks: 2, openIssues: 1, defaultBranch: 'main', topics: ['etl', 'analytics', 'python'], createdDays: 300, updatedDays: 9, pushedDays: 9 },
  ];
  world.repos = repoSeeds.map((r, i) => {
    const full = `${r.owner.login}/${r.name}`;
    return {
      id: r.id, node_id: token('R_kgD', i + 1, 12), name: r.name, full_name: full, private: r.private, owner: r.owner,
      html_url: `https://github.com/${full}`, description: r.description, fork: false, url: `${API}/repos/${full}`,
      forks_url: `${API}/repos/${full}/forks`, keys_url: `${API}/repos/${full}/keys{/key_id}`,
      collaborators_url: `${API}/repos/${full}/collaborators{/collaborator}`, hooks_url: `${API}/repos/${full}/hooks`,
      issues_url: `${API}/repos/${full}/issues{/number}`, pulls_url: `${API}/repos/${full}/pulls{/number}`,
      commits_url: `${API}/repos/${full}/commits{/sha}`, contents_url: `${API}/repos/${full}/contents/{+path}`,
      homepage: r.private ? null : `https://${r.name}.acme-corp.example`, size: 1024 + (i + 1) * 512,
      stargazers_count: r.stars, watchers_count: r.stars, watchers: r.stars, language: r.language, forks: r.forks,
      forks_count: r.forks, open_issues: r.openIssues, open_issues_count: r.openIssues, default_branch: r.defaultBranch,
      visibility: r.private ? 'private' : 'public', archived: false, disabled: false, topics: r.topics,
      has_issues: true, has_projects: true, has_wiki: true, has_pages: false, has_downloads: true, has_discussions: false,
      allow_forking: true, is_template: false, web_commit_signoff_required: false,
      license: null, mirror_url: null, fork_count: r.forks,
      created_at: isoDaysAgo(r.createdDays), updated_at: isoDaysAgo(r.updatedDays), pushed_at: isoDaysAgo(r.pushedDays),
    };
  });
  const repoByFull = (full: string): Row | null => world.repos.find((x) => x.full_name === full) ?? null;

  // ── Issues ───────────────────────────────────────────────────────────────────
  interface IssueSeed { repo: string; number: number; title: string; state: 'open' | 'closed'; reason: 'completed' | 'not_planned' | 'reopened' | null; labels: Label[]; user: string; assignee: string | null; comments: number; body: string; ageDays: number; updatedDays: number; closedDays: number | null }
  const L = world.labels;
  const issueSeeds: IssueSeed[] = [
    { repo: 'acme-corp/checkout-service', number: 142, title: 'Checkout times out on Safari', state: 'open', reason: null, labels: [L.bug, L.P1], user: dev('sofia').login, assignee: dev('priya').login, comments: 5, body: 'Users on Safari 17 see a 30s spinner then a timeout during the final confirm step.', ageDays: 9, updatedDays: 1, closedDays: null },
    { repo: 'acme-corp/checkout-service', number: 138, title: 'Add dark mode toggle', state: 'open', reason: null, labels: [L.enhancement], user: dev('dana').login, assignee: null, comments: 2, body: 'Customers have asked for a dark theme on the hosted checkout page.', ageDays: 14, updatedDays: 3, closedDays: null },
    { repo: 'acme-corp/checkout-service', number: 131, title: 'Migrate to Node 22', state: 'closed', reason: 'completed', labels: [L.enhancement], user: dev('priya').login, assignee: dev('priya').login, comments: 4, body: 'Bump the runtime to Node 22 LTS across CI and prod images.', ageDays: 40, updatedDays: 21, closedDays: 21 },
    { repo: 'acme-corp/checkout-service', number: 119, title: 'Flaky CI on macos runner', state: 'open', reason: null, labels: [L.bug, L.ci], user: dev('priya').login, assignee: null, comments: 7, body: 'The macos-14 runner intermittently fails the e2e suite with a port-in-use error.', ageDays: 28, updatedDays: 5, closedDays: null },
    { repo: 'acme-corp/marketing-site', number: 64, title: 'Hero image is blurry on retina', state: 'open', reason: null, labels: [L.bug], user: dev('marcus').login, assignee: dev('dana').login, comments: 3, body: 'The landing hero uses a 1x asset; need a 2x/3x srcset.', ageDays: 12, updatedDays: 2, closedDays: null },
    { repo: 'acme-corp/infra-terraform', number: 33, title: 'Pin provider versions', state: 'open', reason: null, labels: [L.ci], user: dev('sam').login, assignee: dev('priya').login, comments: 2, body: 'Unpinned AWS provider broke a plan after a minor release.', ageDays: 18, updatedDays: 4, closedDays: null },
    { repo: 'acme-corp/mobile-app', number: 21, title: 'Crash on cold start (Android 15)', state: 'open', reason: null, labels: [L.bug, L.P1], user: dev('sofia').login, assignee: dev('priya').login, comments: 9, body: 'NPE in the splash activity on a fresh install on Android 15.', ageDays: 6, updatedDays: 1, closedDays: null },
    // Customer-referencing escalations (shared universe CUSTOMERS).
    { repo: 'acme-corp/checkout-service', number: 149, title: `${CUSTOMERS[0].name} SSO: SAML assertion fails on checkout`, state: 'open', reason: null, labels: [L.bug, L.P1], user: dev('sofia').login, assignee: dev('priya').login, comments: 4, body: `${CUSTOMERS[0].name} (${CUSTOMERS[0].domain}) reports their SSO login fails at checkout: the SAML assertion is rejected with an audience mismatch. Reported by ${CUSTOMERS[0].contactName} <${CUSTOMERS[0].contactEmail}>. Blocking their rollout.`, ageDays: 4, updatedDays: 1, closedDays: null },
    { repo: 'acme-corp/data-pipeline', number: 41, title: `${CUSTOMERS[3].name} import: large CSV times out`, state: 'open', reason: null, labels: [L.bug], user: dev('priya').login, assignee: dev('sam').login, comments: 3, body: `${CUSTOMERS[3].name} (${CUSTOMERS[3].domain}) is importing a 1.2M-row CSV and the ETL job times out after 5 minutes. Need to stream the parse instead of buffering. Raised by ${CUSTOMERS[3].contactName}.`, ageDays: 7, updatedDays: 2, closedDays: null },
  ];
  world.issues = issueSeeds.map((s, i) => {
    const assignee = s.assignee ? userByLogin(book, s.assignee) : null;
    return {
      id: 1_480_000_000 + i, node_id: token('I_kwDO', i + 1, 9), number: s.number,
      repo: s.repo,
      url: `${API}/repos/${s.repo}/issues/${s.number}`, repository_url: `${API}/repos/${s.repo}`,
      labels_url: `${API}/repos/${s.repo}/issues/${s.number}/labels{/name}`,
      comments_url: `${API}/repos/${s.repo}/issues/${s.number}/comments`,
      events_url: `${API}/repos/${s.repo}/issues/${s.number}/events`,
      html_url: `https://github.com/${s.repo}/issues/${s.number}`,
      title: s.title, state: s.state, state_reason: s.reason, labels: s.labels, user: userByLogin(book, s.user),
      assignee, assignees: assignee ? [assignee] : [], milestone: null, comments: s.comments,
      locked: false, active_lock_reason: null, author_association: s.user === 'octocat' ? 'NONE' : 'MEMBER',
      body: s.body, reactions: { url: `${API}/repos/${s.repo}/issues/${s.number}/reactions`, total_count: 0, '+1': 0, '-1': 0, laugh: 0, hooray: 0, confused: 0, heart: 0, rocket: 0, eyes: 0 },
      timeline_url: `${API}/repos/${s.repo}/issues/${s.number}/timeline`,
      created_at: isoDaysAgo(s.ageDays), updated_at: isoDaysAgo(s.updatedDays),
      closed_at: s.closedDays === null ? null : isoDaysAgo(s.closedDays), closed_by: null,
    };
  });

  // ── Pull requests ────────────────────────────────────────────────────────────
  interface PullSeed { repo: string; number: number; title: string; state: 'open' | 'closed'; draft: boolean; merged: boolean; head: string; base: string; user: string; add: number; del: number; files: number; commits: number; mergeable: 'clean' | 'dirty' | 'blocked' | 'behind' | 'unstable' | 'unknown'; ageDays: number; updatedDays: number; mergedDays: number | null }
  const pullSeeds: PullSeed[] = [
    { repo: 'acme-corp/checkout-service', number: 145, title: 'feat: add Apple Pay to checkout', state: 'open', draft: false, merged: false, head: 'feat/apple-pay', base: 'main', user: dev('priya').login, add: 312, del: 44, files: 11, commits: 6, mergeable: 'clean', ageDays: 3, updatedDays: 1, mergedDays: null },
    { repo: 'acme-corp/checkout-service', number: 140, title: 'fix: null guard in cart reducer', state: 'closed', draft: false, merged: true, head: 'fix/cart-null', base: 'main', user: dev('priya').login, add: 18, del: 3, files: 1, commits: 1, mergeable: 'clean', ageDays: 10, updatedDays: 9, mergedDays: 9 },
    { repo: 'acme-corp/checkout-service', number: 133, title: 'chore: bump deps', state: 'open', draft: true, merged: false, head: 'chore/bump-deps', base: 'main', user: 'octocat', add: 9, del: 9, files: 2, commits: 1, mergeable: 'behind', ageDays: 7, updatedDays: 2, mergedDays: null },
    { repo: 'acme-corp/marketing-site', number: 71, title: 'feat: add testimonials section', state: 'open', draft: false, merged: false, head: 'feat/testimonials', base: 'main', user: dev('dana').login, add: 140, del: 6, files: 4, commits: 3, mergeable: 'clean', ageDays: 5, updatedDays: 1, mergedDays: null },
    { repo: 'acme-corp/marketing-site', number: 66, title: 'fix: blurry retina hero', state: 'closed', draft: false, merged: true, head: 'fix/retina-hero', base: 'main', user: dev('dana').login, add: 22, del: 4, files: 3, commits: 2, mergeable: 'clean', ageDays: 12, updatedDays: 11, mergedDays: 11 },
    { repo: 'acme-corp/mobile-app', number: 23, title: 'fix: guard splash activity NPE', state: 'closed', draft: false, merged: true, head: 'fix/splash-npe', base: 'main', user: dev('priya').login, add: 31, del: 7, files: 2, commits: 2, mergeable: 'clean', ageDays: 5, updatedDays: 4, mergedDays: 4 },
  ];
  world.pulls = pullSeeds.map((s, i) => {
    const repoObj = repoByFull(s.repo);
    const userObj = userByLogin(book, s.user);
    const ownerLogin = s.repo.split('/')[0];
    return {
      id: 2_100_000_000 + i, node_id: token('PR_kwDO', i + 1, 9), number: s.number, repo: s.repo,
      url: `${API}/repos/${s.repo}/pulls/${s.number}`, html_url: `https://github.com/${s.repo}/pull/${s.number}`,
      diff_url: `https://github.com/${s.repo}/pull/${s.number}.diff`, patch_url: `https://github.com/${s.repo}/pull/${s.number}.patch`,
      issue_url: `${API}/repos/${s.repo}/issues/${s.number}`, commits_url: `${API}/repos/${s.repo}/pulls/${s.number}/commits`,
      review_comments_url: `${API}/repos/${s.repo}/pulls/${s.number}/comments`, comments_url: `${API}/repos/${s.repo}/issues/${s.number}/comments`,
      statuses_url: `${API}/repos/${s.repo}/statuses/${sha40(700 + i)}`,
      title: s.title, state: s.state, locked: false, draft: s.draft, merged: s.merged,
      merged_at: s.mergedDays === null ? null : isoDaysAgo(s.mergedDays),
      merge_commit_sha: s.merged ? sha40(900 + i) : null,
      head: { label: `${ownerLogin}:${s.head}`, ref: s.head, sha: sha40(700 + i), user: userObj, repo: repoObj },
      base: { label: `${ownerLogin}:${s.base}`, ref: s.base, sha: sha40(800 + i), user: userByLogin(book, ownerLogin, ownerLogin === 'octocat' ? 'User' : 'Organization'), repo: repoObj },
      _links: {},
      user: userObj, assignee: null, assignees: [], requested_reviewers: [], requested_teams: [], labels: [], milestone: null,
      author_association: s.user === 'octocat' ? 'NONE' : 'MEMBER', auto_merge: null, active_lock_reason: null,
      body: s.title, additions: s.add, deletions: s.del, changed_files: s.files, commits: s.commits,
      review_comments: 0, maintainer_can_modify: false,
      mergeable: s.mergeable === 'dirty' || s.mergeable === 'blocked' ? false : true, rebaseable: true, mergeable_state: s.mergeable,
      merged_by: null, comments_count: 0,
      created_at: isoDaysAgo(s.ageDays), updated_at: isoDaysAgo(s.updatedDays),
      closed_at: s.state === 'closed' ? isoDaysAgo(s.mergedDays ?? s.updatedDays) : null,
    };
  });

  // ── Commits ──────────────────────────────────────────────────────────────────
  const commitMessages = [
    'fix: guard against empty cart on checkout', 'feat: wire Apple Pay session', 'chore: bump @stripe/stripe-js',
    'docs: add architecture diagram', 'refactor: extract payment client', 'test: cover Safari timeout path',
    'fix: null guard in cart reducer', 'feat: add dark mode toggle', 'ci: cache pnpm store on macos',
    'perf: memoize order summary', 'style: format with prettier 4', 'build: pin Node 22 in Dockerfile',
  ];
  const commitAuthors = [
    { login: dev('priya').login, name: dev('priya').name, email: dev('priya').email },
    { login: dev('dana').login, name: dev('dana').name, email: dev('dana').email },
    { login: dev('sam').login, name: dev('sam').name, email: dev('sam').email },
    { login: 'dependabot[bot]', name: 'dependabot[bot]', email: '49699333+dependabot[bot]@users.noreply.github.com' },
  ];
  const commitRepos = ['acme-corp/checkout-service', 'acme-corp/marketing-site', 'acme-corp/mobile-app', 'acme-corp/data-pipeline'];
  for (let i = 0; i < 20; i++) {
    const repo = commitRepos[i % commitRepos.length];
    const a = commitAuthors[(i + (i % 3)) % commitAuthors.length];
    const sha = sha40(i + 1);
    const date = isoDaysAgo(i * 2 + 1);
    const person = { name: a.name, email: a.email, date };
    const actor = a.login === 'dependabot[bot]' ? userByLogin(book, 'dependabot[bot]', 'Bot') : userByLogin(book, a.login);
    world.commits.push({
      sha, node_id: token('C_kwDO', i + 1, 16), repo, url: `${API}/repos/${repo}/commits/${sha}`,
      html_url: `https://github.com/${repo}/commit/${sha}`, comments_url: `${API}/repos/${repo}/commits/${sha}/comments`,
      commit: {
        url: `${API}/repos/${repo}/git/commits/${sha}`, author: person, committer: person,
        message: commitMessages[i % commitMessages.length], comment_count: 0,
        tree: { sha: sha40(i + 500), url: `${API}/repos/${repo}/git/trees/${sha40(i + 500)}` },
        verification: { verified: false, reason: 'unsigned', payload: null, signature: null, verified_at: null },
      },
      author: actor, committer: actor,
      parents: i === 19 ? [] : [{ sha: sha40(i + 2), url: `${API}/repos/${repo}/commits/${sha40(i + 2)}`, html_url: `https://github.com/${repo}/commit/${sha40(i + 2)}` }],
    });
  }

  return world;
}

// ── Error envelope ────────────────────────────────────────────────────────────
function ghErr(status: number, message: string, docPath: string): SimResponse {
  return json(status, { message, documentation_url: `https://docs.github.com/rest/${docPath}`, status: String(status) });
}
function authError(): SimResponse {
  return json(401, { message: 'Requires authentication', documentation_url: 'https://docs.github.com/rest', status: '401' });
}
function notFound(docPath = 'overview'): SimResponse {
  return ghErr(404, 'Not Found', docPath);
}

// Strip the mock-only `repo` discriminator before returning a record on the wire
// (the real GitHub objects don't carry a bare top-level `repo` string). The PR's
// nested head/base.repo are full objects, left intact.
function clean(row: Row): Row {
  const { repo, ...rest } = row;
  void repo;
  return rest;
}

function paginate<T>(items: T[], q: URLSearchParams): T[] {
  const perPage = Math.min(Math.max(Number(q.get('per_page') ?? 30) || 30, 1), 100);
  const page = Math.max(Number(q.get('page') ?? 1) || 1, 1);
  return items.slice((page - 1) * perPage, (page - 1) * perPage + perPage);
}

export function githubSimulator(req: SimRequest): SimResponse {
  if (!hasGithubAuth(req)) return authError();
  const w = getWorld(reqWorkspace(req), 'github', initGithubWorld);
  const { method, path, query } = req;
  const u = w.users;

  let m: RegExpMatchArray | null;

  // GET /user — the authenticated user (used by Octokit auth probes).
  if (method === 'GET' && path === '/user') {
    return json(200, userByLogin(u, 'acme-bot'));
  }

  // GET /orgs/{org}/repos  → plain array
  if (method === 'GET' && (m = path.match(/^\/orgs\/([^/]+)\/repos$/))) {
    const org = decodeURIComponent(m[1]);
    const repos = w.repos.filter((r) => (r.owner as SimpleUser).type === 'Organization' && (r.owner as SimpleUser).login === org).map(clean);
    return json(200, paginate(repos, query));
  }
  // GET /users/{username}/repos → plain array
  if (method === 'GET' && (m = path.match(/^\/users\/([^/]+)\/repos$/))) {
    const user = decodeURIComponent(m[1]);
    const repos = w.repos.filter((r) => (r.owner as SimpleUser).type !== 'Organization' && (r.owner as SimpleUser).login === user).map(clean);
    return json(200, paginate(repos, query));
  }

  // ── Repo-scoped routes ──────────────────────────────────────────────────────
  // GET /repos/{owner}/{repo}
  if (method === 'GET' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)$/))) {
    const full = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
    const r = w.repos.find((x) => x.full_name === full);
    return r ? json(200, clean(r)) : notFound('repos/repos#get-a-repository');
  }

  // GET /repos/{owner}/{repo}/issues  → plain array (newest first)
  if (method === 'GET' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/issues$/))) {
    const full = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
    let issues = w.issues.filter((x) => x.repo === full);
    const state = query.get('state') ?? 'open';
    if (state !== 'all') issues = issues.filter((x) => x.state === state);
    const labels = query.get('labels');
    if (labels) {
      const wanted = labels.split(',').map((l) => l.trim()).filter(Boolean);
      issues = issues.filter((x) => wanted.every((wl) => (x.labels as Label[]).some((l) => l.name === wl)));
    }
    issues = [...issues].sort((a, b) => (String(a.created_at) < String(b.created_at) ? 1 : -1));
    return json(200, paginate(issues.map(clean), query));
  }
  // GET /repos/{owner}/{repo}/issues/{issue_number}
  if (method === 'GET' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/))) {
    const full = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
    const issue = w.issues.find((x) => x.repo === full && x.number === Number(m![3]));
    return issue ? json(200, clean(issue)) : notFound('issues/issues#get-an-issue');
  }

  // GET /repos/{owner}/{repo}/pulls  → plain array
  if (method === 'GET' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls$/))) {
    const full = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
    let pulls = w.pulls.filter((x) => x.repo === full);
    const state = query.get('state') ?? 'open';
    if (state !== 'all') pulls = pulls.filter((x) => x.state === state);
    const base = query.get('base');
    if (base) pulls = pulls.filter((x) => (x.base as { ref: string }).ref === base);
    pulls = [...pulls].sort((a, b) => (String(a.created_at) < String(b.created_at) ? 1 : -1));
    return json(200, paginate(pulls.map(clean), query));
  }
  // GET /repos/{owner}/{repo}/pulls/{pull_number}
  if (method === 'GET' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/))) {
    const full = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
    const pr = w.pulls.find((x) => x.repo === full && x.number === Number(m![3]));
    return pr ? json(200, clean(pr)) : notFound('pulls/pulls#get-a-pull-request');
  }

  // GET /repos/{owner}/{repo}/commits  → plain array
  if (method === 'GET' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/commits$/))) {
    const full = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
    let commits = w.commits.filter((c) => c.repo === full);
    const author = query.get('author');
    if (author) commits = commits.filter((c) => (c.author as SimpleUser | null)?.login === author || (c.commit as { author: { email: string } }).author.email === author);
    const since = query.get('since');
    if (since) commits = commits.filter((c) => (c.commit as { author: { date: string } }).author.date >= since);
    const until = query.get('until');
    if (until) commits = commits.filter((c) => (c.commit as { author: { date: string } }).author.date <= until);
    commits = [...commits].sort((a, b) => ((a.commit as { author: { date: string } }).author.date < (b.commit as { author: { date: string } }).author.date ? 1 : -1));
    return json(200, paginate(commits.map(clean), query));
  }
  // GET /repos/{owner}/{repo}/commits/{ref}
  if (method === 'GET' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/commits\/([^/]+)$/))) {
    const full = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
    const c = w.commits.find((x) => x.repo === full && x.sha === m![3]);
    return c ? json(200, clean(c)) : notFound('commits/commits#get-a-commit');
  }

  // ── Writes ──────────────────────────────────────────────────────────────────
  // POST /repos/{owner}/{repo}/issues  → create issue (201)
  if (method === 'POST' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/issues$/))) {
    const full = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
    const r = w.repos.find((x) => x.full_name === full);
    if (!r) return notFound('issues/issues#create-an-issue');
    const b = parseBody(req);
    if (!b.title || typeof b.title !== 'string') {
      return json(422, { message: 'Validation Failed', documentation_url: 'https://docs.github.com/rest/issues/issues#create-an-issue', status: '422', errors: [{ resource: 'Issue', field: 'title', code: 'missing_field' }] });
    }
    const existing = [...w.issues.filter((x) => x.repo === full).map((x) => x.number as number), ...w.pulls.filter((x) => x.repo === full).map((x) => x.number as number)];
    const nextNumber = (existing.length ? Math.max(...existing) : 0) + 1;
    const seq = w.issues.length + 1;
    const labelNames = Array.isArray(b.labels) ? (b.labels as unknown[]).map(String) : [];
    const labelRefs: Label[] = labelNames.map((name) => w.labels[name] ?? makeLabel(w, name, 'cccccc', '', false));
    const assigneeNames = Array.isArray(b.assignees) ? (b.assignees as unknown[]).map(String) : [];
    const assigneeUsers = assigneeNames.map((a) => userByLogin(u, a));
    const now = isoDaysAgo(0);
    const issue: Row = {
      id: 1_490_000_000 + seq, node_id: token('I_kwDO', 9000 + seq, 9), number: nextNumber, repo: full,
      url: `${API}/repos/${full}/issues/${nextNumber}`, repository_url: `${API}/repos/${full}`,
      labels_url: `${API}/repos/${full}/issues/${nextNumber}/labels{/name}`,
      comments_url: `${API}/repos/${full}/issues/${nextNumber}/comments`,
      events_url: `${API}/repos/${full}/issues/${nextNumber}/events`,
      html_url: `https://github.com/${full}/issues/${nextNumber}`,
      title: String(b.title), state: 'open', state_reason: null, labels: labelRefs, user: userByLogin(u, 'acme-bot'),
      assignee: assigneeUsers[0] ?? null, assignees: assigneeUsers, milestone: null, comments: 0,
      locked: false, active_lock_reason: null, author_association: 'MEMBER', body: (b.body as string) ?? null,
      reactions: { url: `${API}/repos/${full}/issues/${nextNumber}/reactions`, total_count: 0, '+1': 0, '-1': 0, laugh: 0, hooray: 0, confused: 0, heart: 0, rocket: 0, eyes: 0 },
      timeline_url: `${API}/repos/${full}/issues/${nextNumber}/timeline`,
      created_at: now, updated_at: now, closed_at: null, closed_by: null,
    };
    w.issues.push(issue);
    r.open_issues_count = (r.open_issues_count as number) + 1;
    r.open_issues = (r.open_issues as number) + 1;
    return json(201, clean(issue));
  }

  // POST /repos/{owner}/{repo}/issues/{issue_number}/comments  → create comment (201)
  if (method === 'POST' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/))) {
    const full = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
    const issueNum = Number(m[3]);
    const issue = w.issues.find((x) => x.repo === full && x.number === issueNum);
    if (!issue) return notFound('issues/comments#create-an-issue-comment');
    const b = parseBody(req);
    issue.comments = (issue.comments as number) + 1;
    const seq = 1 + w.issues.reduce((acc, x) => acc + (x.comments as number), 0);
    const id = 3_010_000_000 + seq;
    const now = isoDaysAgo(0);
    const comment = {
      id, node_id: token('IC_kwDO', seq + 1, 9), url: `${API}/repos/${full}/issues/comments/${id}`,
      html_url: `https://github.com/${full}/issues/${issueNum}#issuecomment-${id}`,
      issue_url: `${API}/repos/${full}/issues/${issueNum}`,
      body: String(b.body ?? ''), user: userByLogin(u, 'acme-bot'),
      created_at: now, updated_at: now, author_association: 'MEMBER',
      reactions: { url: `${API}/repos/${full}/issues/comments/${id}/reactions`, total_count: 0, '+1': 0, '-1': 0, laugh: 0, hooray: 0, confused: 0, heart: 0, rocket: 0, eyes: 0 },
    };
    return json(201, comment);
  }

  // POST /repos/{owner}/{repo}/pulls  → create PR (201)
  if (method === 'POST' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls$/))) {
    const ownerLogin = decodeURIComponent(m[1]);
    const full = `${ownerLogin}/${decodeURIComponent(m[2])}`;
    const r = w.repos.find((x) => x.full_name === full);
    if (!r) return notFound('pulls/pulls#create-a-pull-request');
    const b = parseBody(req);
    const existing = [...w.issues.filter((x) => x.repo === full).map((x) => x.number as number), ...w.pulls.filter((x) => x.repo === full).map((x) => x.number as number)];
    const nextNumber = (existing.length ? Math.max(...existing) : 0) + 1;
    const seq = w.pulls.length + 1;
    const author = userByLogin(u, 'acme-bot');
    const head = String(b.head ?? '');
    const base = String(b.base ?? 'main');
    const headRef = head.includes(':') ? head.split(':')[1] : head;
    const now = isoDaysAgo(0);
    const pr: Row = {
      id: 2_200_000_000 + seq, node_id: token('PR_kwDO', 9000 + seq, 9), number: nextNumber, repo: full,
      url: `${API}/repos/${full}/pulls/${nextNumber}`, html_url: `https://github.com/${full}/pull/${nextNumber}`,
      diff_url: `https://github.com/${full}/pull/${nextNumber}.diff`, patch_url: `https://github.com/${full}/pull/${nextNumber}.patch`,
      issue_url: `${API}/repos/${full}/issues/${nextNumber}`, commits_url: `${API}/repos/${full}/pulls/${nextNumber}/commits`,
      review_comments_url: `${API}/repos/${full}/pulls/${nextNumber}/comments`, comments_url: `${API}/repos/${full}/issues/${nextNumber}/comments`,
      statuses_url: `${API}/repos/${full}/statuses/${sha40(seq * 3 + 1)}`,
      title: String(b.title ?? ''), state: 'open', locked: false, draft: Boolean(b.draft), merged: false, merged_at: null, merge_commit_sha: null,
      head: { label: `${ownerLogin}:${headRef}`, ref: headRef, sha: sha40(seq * 3 + 1), user: author, repo: r },
      base: { label: `${ownerLogin}:${base}`, ref: base, sha: sha40(seq * 3 + 2), user: r.owner, repo: r },
      _links: {},
      user: author, assignee: null, assignees: [], requested_reviewers: [], requested_teams: [], labels: [], milestone: null,
      author_association: 'MEMBER', auto_merge: null, active_lock_reason: null, body: (b.body as string) ?? null,
      additions: 0, deletions: 0, changed_files: 0, commits: 0, review_comments: 0, maintainer_can_modify: true,
      mergeable: true, rebaseable: true, mergeable_state: 'clean', merged_by: null, comments_count: 0,
      created_at: now, updated_at: now, closed_at: null,
    };
    w.pulls.push(pr);
    return json(201, clean(pr));
  }

  // PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge  → merge PR
  if (method === 'PUT' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/merge$/))) {
    const full = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
    const pr = w.pulls.find((x) => x.repo === full && x.number === Number(m![3]));
    if (!pr) return notFound('pulls/pulls#merge-a-pull-request');
    if (pr.merged) return ghErr(405, 'Pull Request is not mergeable', 'pulls/pulls#merge-a-pull-request');
    if (pr.state === 'closed') return ghErr(405, 'Pull Request is not mergeable', 'pulls/pulls#merge-a-pull-request');
    const mergeSha = sha40(Number(m![3]) * 5 + 9);
    const now = isoDaysAgo(0);
    pr.merged = true; pr.merged_at = now; pr.merge_commit_sha = mergeSha;
    pr.state = 'closed'; pr.closed_at = now; pr.mergeable = null; pr.mergeable_state = 'unknown';
    return json(200, { sha: mergeSha, merged: true, message: 'Pull Request successfully merged' });
  }

  return notFound();
}
