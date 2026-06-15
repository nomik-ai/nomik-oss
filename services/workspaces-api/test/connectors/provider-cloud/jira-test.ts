// 🟣 PROVIDER-CLOUD — Jira simulator end-to-end proof.
//
// node:test (tsx --test), NOT jest: undici's global dispatcher + nock need the
// real Node runtime (jest's vm sandbox breaks global-dispatcher symbol sharing).
//
// Runs the REAL jira adapter (real jira.js Version3Client, real axios transport,
// real Bearer auth, real response parse) against the simulated Atlassian Cloud
// gateway. The SDK's BaseClient throws an HttpException on any non-2xx or a
// missing body, so a green run proves the wire shapes are production-faithful.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { jiraSimulator, JIRA_MOCK_CLOUD_ID } from '../../../src/modules/connectors/provider-cloud/simulators/jira';
import { jiraApiAction } from '../../../src/modules/connectors/adapters/jira/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://api.atlassian.com';

// The real OAuth credential shape getJiraClient reads: { access_token, cloudid }.
// The token carries the workspace (mockToken) so the simulator scopes the world.
const jiraCred = (ws: string) => ({
  access_token: mockToken('jira_oauth', ws, 'jira'),
  cloudid: JIRA_MOCK_CLOUD_ID,
});
const ctx = (ws: string): ConnectorActionContext => ({
  bindingId: 'b',
  workspaceId: 'ws',
  principalId: 'p',
  credential: jiraCred(ws),
});

function setup(): void {
  installInterceptor();
  registerSimulator(ORIGIN, jiraSimulator);
}
function cleanup(): void {
  uninstallInterceptor();
  clearWorlds();
}

interface IssueShape {
  id: string;
  key: string;
  self: string;
  fields: {
    summary: string;
    status: { name: string; statusCategory: { key: string; colorName: string } };
    priority: { name: string; id: string };
    issuetype: { name: string; id: string };
    project: { key: string; name: string };
    assignee: { displayName: string; accountId: string } | null;
    reporter: { displayName: string };
    description: { type: string; version: number; content: unknown[] };
  };
}
interface SearchShape { expand: string; startAt: number; maxResults: number; total: number; issues: IssueShape[] }

test('jira search (GET /search → SearchResults): real SDK parses the envelope, universe-coherent', async () => {
  setup();
  try {
    const res = await jiraApiAction.handler(
      { method: 'issueSearch.searchForIssuesUsingJql', params: { jql: 'project = CP', maxResults: 50 } },
      ctx('ws1'),
    );
    const data = res.data as SearchShape;
    assert.equal(data.expand, 'names,schema');
    assert.ok(data.total > 0, 'CP project has issues');
    assert.ok(data.issues.length > 0);
    const first = data.issues[0];
    assert.match(first.id, /^\d+$/, 'issue id is a numeric string');
    assert.match(first.key, /^CP-\d+$/, 'issue key is PROJECT-NUMBER');
    assert.ok(first.self.startsWith('https://'), 'self is a URL');
    assert.equal(first.fields.project.key, 'CP');
    assert.equal(first.fields.description.type, 'doc', 'description is ADF');
    assert.equal(first.fields.description.version, 1);
    // Universe coherence: an Acme-account SSO story lives in CP, assigned to a real person.
    const acme = data.issues.find((i) => i.fields.summary.includes('Acme Robotics'));
    assert.ok(acme, 'an Acme Robotics issue is present (shared universe)');
    assert.equal(acme!.fields.assignee?.displayName, 'Priya Nair');
  } finally {
    cleanup();
  }
});

test('jira get_issue (GET /issue/{key}): real SDK parses the full issue resource', async () => {
  setup();
  try {
    // Discover a real key via search, then fetch it directly.
    const search = await jiraApiAction.handler(
      { method: 'issueSearch.searchForIssuesUsingJql', params: { jql: 'project = PROJ' } },
      ctx('ws1'),
    );
    const key = (search.data as SearchShape).issues[0].key;
    const res = await jiraApiAction.handler(
      { method: 'issues.getIssue', params: { issueIdOrKey: key } },
      ctx('ws1'),
    );
    const issue = res.data as IssueShape;
    assert.equal(issue.key, key);
    assert.ok(issue.fields.status.name.length > 0);
    assert.ok(['new', 'indeterminate', 'done'].includes(issue.fields.status.statusCategory.key));
    assert.ok(issue.fields.reporter.displayName.length > 0);
  } finally {
    cleanup();
  }
});

test('jira get_issue 404: a missing issue makes the REAL SDK throw (Jira error body)', async () => {
  setup();
  try {
    await assert.rejects(
      () => jiraApiAction.handler({ method: 'issues.getIssue', params: { issueIdOrKey: 'NOPE-9999' } }, ctx('ws1')),
      (err: Error) => /404|does not exist|Request failed/i.test(err.message),
    );
  } finally {
    cleanup();
  }
});

test('jira create_issue (POST /issue) → {id,key,self}; a follow-up search reads it back (world mutated via the wire)', async () => {
  setup();
  try {
    const created = await jiraApiAction.handler(
      {
        method: 'issues.createIssue',
        params: { fields: { project: { key: 'PROJ' }, summary: 'Wire-mock created issue', issuetype: { name: 'Task' } } },
      },
      ctx('ws1'),
    );
    const out = created.data as { id: string; key: string; self: string };
    assert.match(out.id, /^\d+$/);
    assert.match(out.key, /^PROJ-\d+$/);
    assert.ok(out.self.includes(`/issue/${out.id}`));

    // Read it back by key (proves the POST mutated the per-workspace world).
    const got = await jiraApiAction.handler(
      { method: 'issues.getIssue', params: { issueIdOrKey: out.key } },
      ctx('ws1'),
    );
    const issue = got.data as IssueShape;
    assert.equal(issue.fields.summary, 'Wire-mock created issue');
    assert.equal(issue.fields.status.name, 'To Do');
  } finally {
    cleanup();
  }
});

test('jira add_comment (POST /comment) → created Comment; the comment is read back on the issue', async () => {
  setup();
  try {
    const search = await jiraApiAction.handler(
      { method: 'issueSearch.searchForIssuesUsingJql', params: { jql: 'project = DI' } },
      ctx('ws1'),
    );
    const key = (search.data as SearchShape).issues[0].key;
    const res = await jiraApiAction.handler(
      { method: 'issueComments.addComment', params: { issueIdOrKey: key, comment: 'Following up here — Nomik' } },
      ctx('ws1'),
    );
    const comment = res.data as { id: string; self: string; body: { type: string; content: unknown[] }; author: { displayName: string } };
    assert.match(comment.id, /^\d+$/);
    assert.ok(comment.self.includes(`/comment/${comment.id}`));
    assert.equal(comment.body.type, 'doc', 'comment body is ADF');

    // Read it back via the embedded comment container on the issue.
    const got = await jiraApiAction.handler({ method: 'issues.getIssue', params: { issueIdOrKey: key } }, ctx('ws1'));
    const container = (got.data as { fields: { comment: { total: number; comments: Array<{ id: string }> } } }).fields.comment;
    assert.equal(container.total, 1);
    assert.equal(container.comments[0].id, comment.id, 'added comment is read back on the issue');
  } finally {
    cleanup();
  }
});

test('jira transitions (GET then POST /transitions): move status; a follow-up get reflects it', async () => {
  setup();
  try {
    // Pick a To Do issue we can move.
    const search = await jiraApiAction.handler(
      { method: 'issueSearch.searchForIssuesUsingJql', params: { jql: 'status = "To Do"' } },
      ctx('ws1'),
    );
    const target = (search.data as SearchShape).issues[0];
    const key = target.key;

    const trans = await jiraApiAction.handler({ method: 'issues.getTransitions', params: { issueIdOrKey: key } }, ctx('ws1'));
    const transitions = (trans.data as { transitions: Array<{ id: string; name: string }> }).transitions;
    assert.ok(transitions.length > 0);
    const toDone = transitions.find((t) => t.name === 'Done')!;

    // doTransition returns 204 No Content → empty body; the SDK must not throw.
    await jiraApiAction.handler(
      { method: 'issues.doTransition', params: { issueIdOrKey: key, transition: { id: toDone.id } } },
      ctx('ws1'),
    );

    const got = await jiraApiAction.handler({ method: 'issues.getIssue', params: { issueIdOrKey: key } }, ctx('ws1'));
    assert.equal((got.data as IssueShape).fields.status.name, 'Done', 'status moved to Done (world mutated via the wire)');
  } finally {
    cleanup();
  }
});

test('jira get_project (GET /project/{key}): real SDK parses the project resource', async () => {
  setup();
  try {
    const res = await jiraApiAction.handler({ method: 'projects.getProject', params: { projectIdOrKey: 'PROJ' } }, ctx('ws1'));
    const p = res.data as { id: string; key: string; name: string; projectTypeKey: string; issueTypes: Array<{ name: string }> };
    assert.equal(p.key, 'PROJ');
    assert.equal(p.name, 'Apollo Platform');
    assert.equal(p.projectTypeKey, 'software');
    assert.ok(p.issueTypes.some((t) => t.name === 'Bug'));
  } finally {
    cleanup();
  }
});

test('jira tenancy isolation: an issue created in ws1 is invisible to ws2 (world keyed by token-derived workspace)', async () => {
  setup();
  try {
    const created = await jiraApiAction.handler(
      {
        method: 'issues.createIssue',
        params: { fields: { project: { key: 'MOB' }, summary: 'ws1-only issue', issuetype: { name: 'Task' } } },
      },
      ctx('ws1'),
    );
    const key = (created.data as { key: string }).key;

    // ws2 fetching the same key must 404 (its own fresh world has no such issue).
    await assert.rejects(
      () => jiraApiAction.handler({ method: 'issues.getIssue', params: { issueIdOrKey: key } }, ctx('ws2')),
      (err: Error) => /404|does not exist|Request failed/i.test(err.message),
    );
  } finally {
    cleanup();
  }
});

test('jira auth on the wire: a missing bearer makes the REAL SDK throw (401)', async () => {
  setup();
  try {
    await assert.rejects(
      () => jiraApiAction.handler(
        { method: 'projects.getProject', params: { projectIdOrKey: 'PROJ' } },
        { bindingId: 'b', workspaceId: 'ws', principalId: 'p', credential: { access_token: '', cloudid: JIRA_MOCK_CLOUD_ID } },
      ),
      // getJiraClient rejects an empty access_token before the wire; either way it throws.
      /access_token|401|Unauthorized|Request failed/i,
    );
  } finally {
    cleanup();
  }
});
