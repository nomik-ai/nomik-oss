// 🟣 PROVIDER-CLOUD — Linear simulator verified by the REAL @linear/sdk adapter.
//
// The gate: the real `linearGraphqlAction.handler` builds a LinearClient, fires a
// `POST https://api.linear.app/graphql` over global fetch (undici layer), and
// PARSES the JSON. @linear/sdk's rawRequest throws unless the reply is HTTP 200 +
// `{ data: <truthy> }` with no `errors` — so a green test proves wire fidelity.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { linearSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/linear';
import { linearGraphqlAction } from '../../../src/modules/connectors/adapters/linear/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://api.linear.app';

function ctx(): ConnectorActionContext {
  return {
    bindingId: 'b',
    workspaceId: 'ws',
    principalId: 'p',
    // Real OAuth credential shape; token embeds the workspace for tenancy.
    credential: { access_token: mockToken('lin_oauth', 'ws1', 'linear') },
  };
}

function setup() {
  installInterceptor();
  registerSimulator(ORIGIN, linearSimulator);
}
function teardown() {
  uninstallInterceptor();
  clearWorlds();
}

test('viewer query → real-shaped authenticated user', async () => {
  setup();
  try {
    const res = await linearGraphqlAction.handler(
      { query: 'query { viewer { id name email displayName } }' },
      ctx(),
    );
    const data = res.data as { viewer: { id: string; name: string; email: string } };
    assert.ok(data.viewer, 'viewer present');
    assert.match(data.viewer.id, /^[0-9a-f-]{36}$/, 'viewer id is uuid-shaped');
    assert.ok(data.viewer.email.endsWith('@northwind.example'), 'viewer email is universe-coherent');
  } finally {
    teardown();
  }
});

test('issues query → connection shape, universe-coherent, paginates', async () => {
  setup();
  try {
    const res = await linearGraphqlAction.handler(
      {
        query:
          'query Issues($first: Int) { issues(first: $first) { nodes { id identifier title state { name type } team { key } assignee { name email } } pageInfo { hasNextPage endCursor } } }',
        variables: { first: 5 },
      },
      ctx(),
    );
    const data = res.data as {
      issues: {
        nodes: Array<{ id: string; identifier: string; title: string; team: { key: string }; assignee: { email: string } | null }>;
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    };
    assert.ok(Array.isArray(data.issues.nodes), 'nodes is an array');
    assert.equal(data.issues.nodes.length, 5, 'page size honoured');
    assert.equal(data.issues.pageInfo.hasNextPage, true, 'more pages exist');
    assert.match(data.issues.nodes[0].identifier, /^[A-Z]+-\d+$/, "identifier like 'ENG-123'");
    // Universe coherence: at least one assignee is one of OUR people.
    const emails = data.issues.nodes.map((n) => n.assignee?.email).filter(Boolean) as string[];
    assert.ok(
      emails.some((e) => e.endsWith('@northwind.example')),
      'an assignee is one of OUR people',
    );
  } finally {
    teardown();
  }
});

test('issues filter by team key (variable-driven IssueFilter)', async () => {
  setup();
  try {
    const res = await linearGraphqlAction.handler(
      {
        query:
          'query Issues($filter: IssueFilter, $first: Int) { issues(filter: $filter, first: $first) { nodes { identifier team { key } } } }',
        variables: { filter: { team: { key: { eq: 'ENG' } } }, first: 50 },
      },
      ctx(),
    );
    const nodes = (res.data as { issues: { nodes: Array<{ team: { key: string } }> } }).issues.nodes;
    assert.ok(nodes.length > 0, 'ENG team has issues');
    assert.ok(nodes.every((n) => n.team.key === 'ENG'), 'every node is in ENG');
  } finally {
    teardown();
  }
});

test('issueCreate mutation persists, then a read reflects the write', async () => {
  setup();
  try {
    // 1) Create an issue.
    const created = await linearGraphqlAction.handler(
      {
        query:
          'mutation Create($input: IssueCreateInput!) { issueCreate(input: $input) { success lastSyncId issue { id identifier title state { type } } } }',
        variables: { input: { title: 'Provider-cloud smoke test issue', teamKey: 'ENG', priority: 2 } },
      },
      ctx(),
    );
    const payload = (created.data as {
      issueCreate: { success: boolean; lastSyncId: number; issue: { id: string; identifier: string; title: string } };
    }).issueCreate;
    assert.equal(payload.success, true, 'IssuePayload.success true');
    assert.ok(typeof payload.lastSyncId === 'number', 'lastSyncId present');
    const newId = payload.issue.id;
    assert.equal(payload.issue.title, 'Provider-cloud smoke test issue', 'created title echoed');

    // 2) Read it back by id — proves the world mutated.
    const fetched = await linearGraphqlAction.handler(
      { query: 'query($id: String!) { issue(id: $id) { id identifier title } }', variables: { id: newId } },
      ctx(),
    );
    const issue = (fetched.data as { issue: { id: string; title: string } }).issue;
    assert.equal(issue.id, newId, 'read-back id matches');
    assert.equal(issue.title, 'Provider-cloud smoke test issue', 'read-back title matches the write');
  } finally {
    teardown();
  }
});

test('commentCreate mutation persists onto an existing issue', async () => {
  setup();
  try {
    // Grab a real issue id first.
    const list = await linearGraphqlAction.handler(
      { query: 'query { issues(first: 1) { nodes { id } } }' },
      ctx(),
    );
    const issueId = (list.data as { issues: { nodes: Array<{ id: string }> } }).issues.nodes[0].id;

    const res = await linearGraphqlAction.handler(
      {
        query:
          'mutation Comment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id body } } }',
        variables: { input: { issueId, body: 'Triaged by the agent.' } },
      },
      ctx(),
    );
    const payload = (res.data as { commentCreate: { success: boolean; comment: { id: string; body: string } } }).commentCreate;
    assert.equal(payload.success, true, 'comment created');
    assert.equal(payload.comment.body, 'Triaged by the agent.', 'comment body echoed');

    // Read the issue back; the comment is attached.
    const fetched = await linearGraphqlAction.handler(
      { query: 'query($id: String!) { issue(id: $id) { comments { nodes { body } } } }', variables: { id: issueId } },
      ctx(),
    );
    const bodies = (fetched.data as { issue: { comments: { nodes: Array<{ body: string }> } } }).issue.comments.nodes.map(
      (c) => c.body,
    );
    assert.ok(bodies.includes('Triaged by the agent.'), 'comment is read back on the issue');
  } finally {
    teardown();
  }
});

test('unknown bearer-less request throws (auth enforced on the wire)', async () => {
  setup();
  try {
    await assert.rejects(
      () =>
        linearGraphqlAction.handler(
          { query: 'query { viewer { id } }' },
          { bindingId: 'b', workspaceId: 'ws', principalId: 'p', credential: { access_token: '' } },
        ),
      /missing access_token|authenticate|Authentication/i,
      'empty token rejected',
    );
  } finally {
    teardown();
  }
});
