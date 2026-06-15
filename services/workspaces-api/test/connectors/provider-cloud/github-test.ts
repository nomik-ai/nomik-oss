// 🟣 PROVIDER-CLOUD — GitHub simulator verified through the REAL @octokit/rest adapter.
//
// The live Octokit SDK builds the request, fetches our simulator (undici layer),
// and PARSES the response. A wrong shape throws → these assertions are the
// correctness gate. We exercise reads (list/get) AND writes (create issue/comment/
// PR, merge), and assert a write reads back via a follow-up read.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { githubSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/github';
import { githubActions } from '../../../src/modules/connectors/adapters/github/actions';

const ORIGIN = 'https://api.github.com';
const action = githubActions[0]; // github.api passthrough

function ctx(ws = 'ws1') {
  return {
    bindingId: 'b',
    workspaceId: 'ws',
    principalId: 'p',
    credential: { access_token: mockToken('gho_', ws, 'github') },
  } as const;
}

async function call(method: string, params: Record<string, unknown>, ws = 'ws1') {
  const res = await action.handler({ method, params } as never, ctx(ws) as never);
  return (res as { data: unknown }).data;
}

// Generic positional `request` form — bypasses the adapter's repo-scope guard for
// org-scoped routes like GET /orgs/{org}/repos (rest.repos.listForOrg is in the
// adapter's REPO_SCOPED_PREFIXES and would falsely demand owner+repo).
async function request(route: string, params: Record<string, unknown>, ws = 'ws1') {
  const res = await action.handler({ method: 'request', args: [route, params] } as never, ctx(ws) as never);
  return (res as { data: unknown }).data;
}

function setup() {
  installInterceptor();
  registerSimulator(ORIGIN, githubSimulator);
}
function teardown() {
  uninstallInterceptor();
  clearWorlds();
}

test('GET /orgs/{org}/repos → plain array of full repo objects (universe-coherent)', async () => {
  setup();
  try {
    const repos = (await request('GET /orgs/{org}/repos', { org: 'acme-corp' })) as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(repos), 'list endpoint must return a plain array');
    assert.ok(repos.length >= 5);
    const checkout = repos.find((r) => r.name === 'checkout-service');
    assert.ok(checkout, 'seed repo checkout-service present');
    assert.equal(checkout!.full_name, 'acme-corp/checkout-service');
    assert.equal((checkout!.owner as { login: string }).login, 'acme-corp');
    assert.equal((checkout!.owner as { type: string }).type, 'Organization');
    assert.equal(typeof checkout!.id, 'number');
    assert.equal(typeof checkout!.node_id, 'string');
    assert.equal(checkout!.default_branch, 'main');
  } finally {
    teardown();
  }
});

test('rest.repos.get → single repository object', async () => {
  setup();
  try {
    const repo = (await call('rest.repos.get', { owner: 'acme-corp', repo: 'checkout-service' })) as Record<string, unknown>;
    assert.equal(repo.full_name, 'acme-corp/checkout-service');
    assert.equal(repo.private, true);
    assert.equal(repo.language, 'TypeScript');
  } finally {
    teardown();
  }
});

test('rest.issues.listForRepo → universe customers + team appear', async () => {
  setup();
  try {
    const issues = (await call('rest.issues.listForRepo', { owner: 'acme-corp', repo: 'checkout-service', state: 'open' })) as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(issues));
    assert.ok(issues.length >= 1);
    // Acme Robotics SSO escalation references the shared-universe customer.
    const sso = issues.find((i) => String(i.title).includes('Acme Robotics'));
    assert.ok(sso, 'customer-referencing issue present');
    assert.ok(String(sso!.body).includes('ap@acme.io'));
    assert.equal((sso!.user as { login: string }).login, 'sofia-romano');
    assert.equal(typeof sso!.number, 'number');
  } finally {
    teardown();
  }
});

test('rest.pulls.list + rest.repos.listCommits → arrays of full objects', async () => {
  setup();
  try {
    const pulls = (await call('rest.pulls.list', { owner: 'acme-corp', repo: 'checkout-service', state: 'open' })) as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(pulls) && pulls.length >= 1);
    const applePay = pulls.find((p) => String(p.title).includes('Apple Pay'));
    assert.ok(applePay);
    assert.equal((applePay!.head as { ref: string }).ref, 'feat/apple-pay');
    assert.equal((applePay!.base as { ref: string }).ref, 'main');

    const commits = (await call('rest.repos.listCommits', { owner: 'acme-corp', repo: 'checkout-service' })) as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(commits) && commits.length >= 1);
    assert.equal(typeof (commits[0].commit as { message: string }).message, 'string');
    assert.equal(typeof commits[0].sha, 'string');
  } finally {
    teardown();
  }
});

test('write: create_issue then read it back', async () => {
  setup();
  try {
    const created = (await call('rest.issues.create', {
      owner: 'acme-corp', repo: 'checkout-service', title: 'Investigate flaky webhook retries', body: 'Seen in prod logs.', labels: ['bug'],
    })) as Record<string, unknown>;
    assert.equal(created.title, 'Investigate flaky webhook retries');
    assert.equal(created.state, 'open');
    assert.equal(typeof created.number, 'number');
    assert.equal((created.labels as Array<{ name: string }>)[0].name, 'bug');
    const num = created.number as number;

    // Read it back via a separate GET (same workspace world).
    const fetched = (await call('rest.issues.get', { owner: 'acme-corp', repo: 'checkout-service', issue_number: num })) as Record<string, unknown>;
    assert.equal(fetched.number, num);
    assert.equal(fetched.title, 'Investigate flaky webhook retries');
    assert.equal(fetched.body, 'Seen in prod logs.');

    // And appears in the list.
    const list = (await call('rest.issues.listForRepo', { owner: 'acme-corp', repo: 'checkout-service', state: 'open' })) as Array<Record<string, unknown>>;
    assert.ok(list.some((i) => i.number === num), 'created issue appears in list');
  } finally {
    teardown();
  }
});

test('write: create_issue_comment increments + create_pull_request reads back', async () => {
  setup();
  try {
    const comment = (await call('rest.issues.createComment', {
      owner: 'acme-corp', repo: 'checkout-service', issue_number: 142, body: 'Reproduced on Safari 17.5.',
    })) as Record<string, unknown>;
    assert.equal(comment.body, 'Reproduced on Safari 17.5.');
    assert.equal((comment.user as { login: string }).login, 'acme-bot');
    assert.match(String(comment.html_url), /#issuecomment-/);

    const pr = (await call('rest.pulls.create', {
      owner: 'acme-corp', repo: 'checkout-service', title: 'fix: webhook retry backoff', head: 'fix/webhook-retry', base: 'main', body: 'Adds exponential backoff.',
    })) as Record<string, unknown>;
    assert.equal(pr.title, 'fix: webhook retry backoff');
    assert.equal(pr.state, 'open');
    assert.equal((pr.head as { ref: string }).ref, 'fix/webhook-retry');
    const prNum = pr.number as number;

    const fetched = (await call('rest.pulls.get', { owner: 'acme-corp', repo: 'checkout-service', pull_number: prNum })) as Record<string, unknown>;
    assert.equal(fetched.number, prNum);
    assert.equal(fetched.title, 'fix: webhook retry backoff');
    assert.equal(fetched.merged, false);
  } finally {
    teardown();
  }
});

test('write: merge_pull_request → {sha, merged, message} and the PR flips merged', async () => {
  setup();
  try {
    const merge = (await call('rest.pulls.merge', { owner: 'acme-corp', repo: 'checkout-service', pull_number: 145 })) as Record<string, unknown>;
    assert.equal(merge.merged, true);
    assert.equal(typeof merge.sha, 'string');
    assert.equal(merge.message, 'Pull Request successfully merged');

    const pr = (await call('rest.pulls.get', { owner: 'acme-corp', repo: 'checkout-service', pull_number: 145 })) as Record<string, unknown>;
    assert.equal(pr.merged, true);
    assert.equal(pr.state, 'closed');
  } finally {
    teardown();
  }
});

test('error shape: get a missing repo → Octokit throws a 404 (real envelope)', async () => {
  setup();
  try {
    await assert.rejects(
      () => call('rest.repos.get', { owner: 'acme-corp', repo: 'does-not-exist' }),
      (err: unknown) => {
        assert.equal((err as { status?: number }).status, 404);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('tenancy: workspaces have isolated worlds', async () => {
  setup();
  try {
    await call('rest.issues.create', { owner: 'acme-corp', repo: 'checkout-service', title: 'ws1-only issue' }, 'ws1');
    const ws2 = (await call('rest.issues.listForRepo', { owner: 'acme-corp', repo: 'checkout-service', state: 'all' }, 'ws2')) as Array<Record<string, unknown>>;
    assert.ok(!ws2.some((i) => i.title === 'ws1-only issue'), 'ws2 must not see ws1 write');
  } finally {
    teardown();
  }
});
