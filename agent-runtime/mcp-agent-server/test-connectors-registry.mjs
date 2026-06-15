#!/usr/bin/env node
// WS-CONNECTORS-MARKETPLACE §5.2 — connectors-registry contract test.
//
// Locks the action-registry hot-load surface: fetch-active-connections shape,
// register-from-bindings logic, dispatch envelope, hot-reload subject naming.
// All pure — no real NATS, no real HTTP; deps are injected.
//
// Run: node test-connectors-registry.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchActiveConnections,
  registerConnectorTools,
  buildActionDispatcher,
  buildUmbrellaDispatcher,
  loadActiveConnectorTools,
  hotReloadSubjects,
} from './connectors-registry.js';

const WS_ID = '11111111-1111-4111-8111-111111111111';
const API = 'http://localhost:9999';
const TOKEN = 'test-token';

function makeFetchStub(routes) {
  return async (url, init) => {
    for (const [pattern, respond] of routes) {
      if (typeof pattern === 'string' ? url === pattern : pattern.test(url)) {
        const r = await respond(url, init);
        return new Response(JSON.stringify(r.body), {
          status: r.status,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    return new Response('not stubbed', { status: 500 });
  };
}

// ── fetchActiveConnections ────────────────────────────────────────────────

test('fetchActiveConnections: throws on missing deps', async () => {
  await assert.rejects(() => fetchActiveConnections({ workspacesApiUrl: '', agentApiToken: 't', workspaceId: WS_ID }), /workspacesApiUrl/);
  await assert.rejects(() => fetchActiveConnections({ workspacesApiUrl: API, agentApiToken: '', workspaceId: WS_ID }), /agentApiToken/);
  await assert.rejects(() => fetchActiveConnections({ workspacesApiUrl: API, agentApiToken: 't', workspaceId: '' }), /workspaceId/);
});

test('fetchActiveConnections: hits the right URL with bearer auth', async () => {
  let seenUrl = null;
  let seenAuth = null;
  const fetchImpl = makeFetchStub([
    [/\/v1\/workspaces\/.+\/connectors\?status=active/, (url, init) => {
      seenUrl = url;
      seenAuth = (init.headers || {}).Authorization;
      return { status: 200, body: { data: { bindings: [] } } };
    }],
  ]);
  const r = await fetchActiveConnections({ workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.deepEqual(r.bindings, []);
  assert.equal(seenUrl, `${API}/v1/workspaces/${WS_ID}/connectors?status=active`);
  assert.equal(seenAuth, `Bearer ${TOKEN}`);
});

test('fetchActiveConnections: returns bindings array from envelope', async () => {
  const bindings = [
    { id: 'b1', kind: 'anthropic', authMode: 'api_key', status: 'active', credentialsVaultRef: 'connector:anthropic:b1' },
    { id: 'b2', kind: 'github', authMode: 'oauth', status: 'active', credentialsVaultRef: 'connector:github:b2' },
  ];
  const fetchImpl = makeFetchStub([
    [/\/connectors\?status=active/, () => ({ status: 200, body: { data: { bindings } } })],
  ]);
  const r = await fetchActiveConnections({ workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl });
  assert.deepEqual(r.bindings, bindings);
});

test('fetchActiveConnections: non-2xx returns ok=false + empty bindings (non-fatal)', async () => {
  const fetchImpl = makeFetchStub([
    [/connectors/, () => ({ status: 403, body: { error: 'forbidden' } })],
  ]);
  const r = await fetchActiveConnections({ workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.status, 403);
  assert.deepEqual(r.bindings, []);
});

test('fetchActiveConnections: network error returns ok=false + status=0', async () => {
  const fetchImpl = async () => { throw new Error('econn-refused'); };
  const r = await fetchActiveConnections({ workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.status, 0);
  assert.match(r.error, /econn-refused/);
});

test('fetchActiveConnections: missing data.bindings still safe', async () => {
  const fetchImpl = makeFetchStub([[/connectors/, () => ({ status: 200, body: { data: {} } })]]);
  const r = await fetchActiveConnections({ workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl });
  assert.equal(r.ok, true);
  assert.deepEqual(r.bindings, []);
});

// ── registerConnectorTools ─────────────────────────────────────────────────

function makeServerStub() {
  const defs = [];
  const handlers = {};
  return {
    addToolDef: (d) => defs.push(d),
    addToolHandler: (name, h) => { handlers[name] = h; },
    defs, handlers,
  };
}

test('registerConnectorTools: empty bindings → nothing registered', () => {
  const server = makeServerStub();
  const r = registerConnectorTools(server, [], {}, { workspacesApiUrl: API, agentApiToken: TOKEN });
  assert.deepEqual(r.registered, []);
  assert.deepEqual(r.skipped, []);
});

test('registerConnectorTools: unknown connector kind → skipped with reason', () => {
  const server = makeServerStub();
  const r = registerConnectorTools(
    server,
    [{ id: 'b1', kind: 'not-a-kind', status: 'active' }],
    {},
    { workspacesApiUrl: API, agentApiToken: TOKEN },
  );
  assert.equal(r.registered.length, 0);
  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0].reason, 'unknown-connector');
});

test('registerConnectorTools: connector with no actions[] (v1 SaaS) → skipped no-actions-declared', () => {
  const server = makeServerStub();
  const r = registerConnectorTools(
    server,
    [{ id: 'b1', kind: 'hubspot', status: 'active' }],
    { hubspot: { /* no actions */ } },
    { workspacesApiUrl: API, agentApiToken: TOKEN },
  );
  assert.equal(r.registered.length, 0);
  assert.match(r.skipped[0].reason, /no-actions-declared/);
});

// CONNECTOR-PLANE-V2 §4 — v1 registered every action as its own top-level tool. v2 registers
// ONE umbrella `<kind>_action` per active binding + the per-eager-action top-level tools listed
// in connector.eagerActions. Updated tests verify the new shape.
test('registerConnectorTools: connector with actions → umbrella `<kind>_action` + eagerActions', () => {
  const server = makeServerStub();
  const r = registerConnectorTools(
    server,
    [{ id: 'b1', kind: 'github', status: 'active' }],
    { github: {
      displayName: 'GitHub',
      actions: [
        { name: 'create_pr', description: 'Open a PR', inputSchema: { type: 'object', properties: { repo: { type: 'string' } } } },
        { name: 'list_issues', description: 'List repo issues', inputSchema: { type: 'object', properties: {} } },
      ],
      eagerActions: ['create_pr'],
    } },
    { workspacesApiUrl: API, agentApiToken: TOKEN },
  );
  // Umbrella always; per-eager-action only for the operator-curated allowlist.
  assert.deepEqual(r.registered, ['github_action', 'github_create_pr']);
  assert.equal(server.defs.length, 2);
  // Umbrella shape carries the action enum.
  assert.equal(server.defs[0].name, 'github_action');
  assert.equal(server.defs[0].inputSchema.required[0], 'action');
  assert.deepEqual(server.defs[0].inputSchema.properties.action.enum, ['create_pr', 'list_issues']);
  // Per-eager-action mirrors the v1 shape so the model still gets the inline inputSchema.
  assert.equal(server.defs[1].name, 'github_create_pr');
  assert.equal(server.defs[1].description, 'Open a PR');
  assert.equal(typeof server.handlers['github_action'], 'function');
  assert.equal(typeof server.handlers['github_create_pr'], 'function');
});

test('registerConnectorTools: no eagerActions → umbrella only (no per-action tool)', () => {
  const server = makeServerStub();
  const r = registerConnectorTools(
    server,
    [{ id: 'b1', kind: 'github', status: 'active' }],
    { github: { actions: [
      { name: 'create_pr', description: 'Open a PR', inputSchema: { type: 'object', properties: {} } },
    ] } },
    { workspacesApiUrl: API, agentApiToken: TOKEN },
  );
  assert.deepEqual(r.registered, ['github_action']);
});

test('registerConnectorTools: malformed action (no name) → filtered out, umbrella still registers others', () => {
  const server = makeServerStub();
  const r = registerConnectorTools(
    server,
    [{ id: 'b1', kind: 'github', status: 'active' }],
    { github: { actions: [{ description: 'no name' }, { name: 'list_issues', description: 'L', inputSchema: { type: 'object', properties: {} } }] } },
    { workspacesApiUrl: API, agentApiToken: TOKEN },
  );
  // Surviving action still gets the umbrella; the malformed one is silently filtered (no skip
  // reason emitted — v2 collapses per-action registration into the umbrella where the action
  // enum is the gate). If ALL actions are malformed, the all-actions-missing-name skip fires.
  assert.deepEqual(r.registered, ['github_action']);
});

// CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-1 — the headline D1 bug: two
// bindings of the SAME kind (a workspace gmail + a member's personal gmail, both
// kind=google_workspace) MUST register exactly ONE `<kind>_action` tool. Pre-fix the
// per-binding loop registered it twice → the name-keyed tool Map (register-or-replace)
// silently dropped the first, baking ONE binding.id into dispatch; "fetch my email"
// was unreachable when a workspace binding coexisted. The tool is now by-kind: the
// acting principal selects the binding server-side at call time.
test('registerConnectorTools: two bindings of the SAME kind → ONE umbrella tool (D-CPBH-1, no collision)', () => {
  const server = makeServerStub();
  const r = registerConnectorTools(
    server,
    [
      { id: 'b-workspace', kind: 'google_workspace', status: 'active' },
      { id: 'b-personal', kind: 'google_workspace', status: 'active' },
    ],
    { google_workspace: { displayName: 'Google Workspace', actions: [
      { name: 'gmail_api', description: 'Gmail', inputSchema: { type: 'object', properties: {} } },
    ], eagerActions: [] } },
    { workspacesApiUrl: API, agentApiToken: TOKEN },
  );
  // Exactly one umbrella — NOT one per binding.
  assert.deepEqual(r.registered, ['google_workspace_action']);
  assert.equal(server.defs.length, 1, 'two same-kind bindings must not register two tools');
  // The dispatch handler closes over the KIND, not a baked binding.id — assert the URL is by-kind.
  let seenUrl = null;
  const fetchImpl = makeFetchStub([
    [/\/connectors\/google_workspace\/actions\/gmail_api/, (url) => { seenUrl = url; return { status: 200, body: { success: true, data: {}, metadata: {} } }; }],
  ]);
  const dispatch = buildActionDispatcher('google_workspace', { name: 'gmail_api' }, { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl });
  return dispatch({}).then(() => {
    assert.equal(seenUrl, `${API}/v1/workspaces/${WS_ID}/connectors/google_workspace/actions/gmail_api`, 'dispatch URL is by-kind (no binding.id)');
  });
});

// ── buildActionDispatcher ──────────────────────────────────────────────────

test('buildActionDispatcher: success path returns JSON data as text content', async () => {
  let seenUrl = null;
  let seenBody = null;
  const fetchImpl = makeFetchStub([
    [/\/v1\/workspaces\/.+\/connectors\/github\/actions\/create_pr/, (url, init) => {
      seenUrl = url;
      seenBody = JSON.parse(init.body);
      return { status: 200, body: { data: { prUrl: 'https://github.com/org/repo/pull/42' } } };
    }],
  ]);
  const dispatch = buildActionDispatcher(
    'github',
    { name: 'create_pr' },
    { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl },
  );
  const out = await dispatch({ repo: 'org/repo', title: 'fix' });
  assert.equal(seenUrl, `${API}/v1/workspaces/${WS_ID}/connectors/github/actions/create_pr`);
  assert.deepEqual(seenBody, { input: { repo: 'org/repo', title: 'fix' } });
  assert.equal(out.content[0].type, 'text');
  assert.match(out.content[0].text, /pull\/42/);
});

test('buildActionDispatcher: 4xx returns isError + tagged failure text (does NOT throw to SDK)', async () => {
  // 4xx without a problem-details `code` falls back to the http_<status> tag.
  const fetchImpl = makeFetchStub([
    [/actions/, () => ({ status: 422, body: { detail: 'rate-limited' } })],
  ]);
  const dispatch = buildActionDispatcher(
    'github',
    { name: 'create_pr' },
    { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl },
  );
  const out = await dispatch({});
  assert.equal(out.isError, true, 'must surface as MCP isError so the engine sees a failure block');
  assert.match(out.content[0].text, /^\[http_422\]/);
  assert.match(out.content[0].text, /github\.create_pr failed/);
  assert.match(out.content[0].text, /rate-limited/);
});

test('buildActionDispatcher: 401 with body.code tags tool error with [auth_required]', async () => {
  // The platform returns RFC 9457 problem-details with a machine `code`. The
  // dispatcher extracts it and tags the MCP tool error so Oracle's prompt
  // recognizes the failure class instead of confabulating one.
  // See docs/specs/IDENTITY-UNIFICATION.md §1.6.
  const fetchImpl = makeFetchStub([
    [/actions/, () => ({
      status: 401,
      body: {
        type: 'authentication-required',
        title: 'Authentication Required',
        status: 401,
        detail: 'auth required',
        code: 'auth_required',
      },
    })],
  ]);
  const dispatch = buildActionDispatcher(
    'github',
    { name: 'list_repositories' },
    { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl },
  );
  const out = await dispatch({});
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /^\[auth_required\]/);
  assert.match(out.content[0].text, /github\.list_repositories failed/);
});

test('buildActionDispatcher: 403 with code:agent_forbidden tags the tool error verbatim', async () => {
  const fetchImpl = makeFetchStub([
    [/actions/, () => ({
      status: 403,
      body: {
        type: 'forbidden',
        title: 'Forbidden',
        status: 403,
        detail: 'This action is restricted to human operators',
        code: 'agent_forbidden',
      },
    })],
  ]);
  const dispatch = buildActionDispatcher(
    'github',
    { name: 'list_repositories' },
    { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl },
  );
  const out = await dispatch({});
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /^\[agent_forbidden\]/);
  assert.match(out.content[0].text, /restricted to human operators/);
});

test('buildActionDispatcher: 5xx without code falls back to http_<status>', async () => {
  const fetchImpl = makeFetchStub([
    [/actions/, () => ({ status: 503, body: null })],
  ]);
  const dispatch = buildActionDispatcher(
    'github',
    { name: 'list_repositories' },
    { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl },
  );
  const out = await dispatch({});
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /^\[http_503\]/);
  assert.match(out.content[0].text, /HTTP 503/);
});

test('buildActionDispatcher: 202 pending_approval strips channelId from input, forwards it, emits the inline card', async () => {
  // ACTION-APPROVAL-GATE.md P3 — a held connector action: the worker injects
  // channelId into args; the dispatcher must (a) NOT leak channelId into the
  // action input, (b) forward channelId top-level so workspaces-api routes the
  // approval, (c) emit a card.approval into the channel pointing at the
  // workspaces-api resolve path, (d) return a non-error "held" result so the
  // agent leaves the loop.
  let seenBody = null;
  const fetchImpl = makeFetchStub([
    [/\/connectors\/[^/]+\/actions\/api/, (url, init) => {
      seenBody = JSON.parse(init.body);
      // The controller returns ApiResponse.success(...) — the held payload is
      // UNDER `data`, not at the top level. The dispatcher must read it there.
      return { status: 202, body: { success: true, data: { status: 'pending_approval', approvalId: 'a-123', riskCategory: 'release', message: 'held for release approval' }, metadata: {} } };
    }],
  ]);
  const emitted = [];
  const server = { emitApprovalWidget: async (approval, channelId, opts) => { emitted.push({ approval, channelId, opts }); } };
  const dispatch = buildActionDispatcher(
    'github',
    { name: 'api' },
    { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl },
    server,
  );
  const out = await dispatch({ method: 'rest.search.code', params: { q: 'x' }, channelId: 'channel.general' });

  // (a) channelId NOT in the action input; (b) forwarded top-level.
  assert.deepEqual(seenBody, { input: { method: 'rest.search.code', params: { q: 'x' } }, channelId: 'channel.general' });
  // (c) card emitted to the channel, pointing at the workspaces-api resolve base.
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].channelId, 'channel.general');
  assert.equal(emitted[0].approval.id, 'a-123');
  assert.equal(emitted[0].approval.risk_category, 'release');
  assert.equal(emitted[0].opts.resolveBase, `/v1/workspaces/${WS_ID}/approvals`);
  // (d) non-error held result so the agent stops chasing the tool.
  assert.notEqual(out.isError, true);
  assert.match(out.content[0].text, /Held for approval/);
  assert.match(out.content[0].text, /a-123/);
});

test('buildActionDispatcher: 202 without a server (or channelId) still returns the held result, no throw', async () => {
  const fetchImpl = makeFetchStub([
    [/\/actions\/api/, () => ({ status: 202, body: { success: true, data: { status: 'pending_approval', approvalId: 'a-9', riskCategory: 'money' }, metadata: {} } })],
  ]);
  const dispatch = buildActionDispatcher(
    'stripe',
    { name: 'api' },
    { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl },
    // no server
  );
  const out = await dispatch({ method: 'charges.create' }); // no channelId
  assert.notEqual(out.isError, true);
  assert.match(out.content[0].text, /Held for approval/);
});

test('buildActionDispatcher: CONNECTOR-PRINCIPAL-BINDING §7.3 — wakerAssertion rides as the X-Waker-Assertion HEADER and is stripped from the action input', async () => {
  // The worker (asTools) injects the run-scoped, runtime-api-signed assertion as `wakerAssertion`.
  // The dispatcher must (a) attach it as the X-Waker-Assertion HEADER (so workspaces-api can pick
  // the caller's PERSONAL binding) and (b) NEVER leak it into the action input the connector sees.
  let seenInit = null;
  const fetchImpl = makeFetchStub([
    [/\/connectors\/[^/]+\/actions\/api/, (url, init) => {
      seenInit = init;
      return { status: 200, body: { success: true, data: { ok: true }, metadata: {} } };
    }],
  ]);
  const dispatch = buildActionDispatcher(
    'google_workspace',
    { name: 'api' },
    { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl },
  );
  const out = await dispatch({ method: 'gmail.list', params: { q: 'is:unread' }, channelId: 'channel.dm', wakerAssertion: 'signed.waker.jwt' });
  assert.notEqual(out.isError, true);
  // (a) header attached.
  assert.equal(seenInit.headers['X-Waker-Assertion'], 'signed.waker.jwt');
  assert.equal(seenInit.headers.Authorization, `Bearer ${TOKEN}`);
  // (b) assertion NOT in the body; channelId still forwarded top-level; input clean.
  const body = JSON.parse(seenInit.body);
  assert.deepEqual(body, { input: { method: 'gmail.list', params: { q: 'is:unread' } }, channelId: 'channel.dm' });
  assert.equal('wakerAssertion' in body, false);
  assert.equal('wakerAssertion' in body.input, false);
});

test('buildActionDispatcher: no wakerAssertion ⇒ no X-Waker-Assertion header (workspace-scope dispatch unchanged)', async () => {
  let seenInit = null;
  const fetchImpl = makeFetchStub([
    [/\/actions\/api/, (url, init) => { seenInit = init; return { status: 200, body: { success: true, data: {}, metadata: {} } }; }],
  ]);
  const dispatch = buildActionDispatcher(
    'stripe',
    { name: 'api' },
    { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl },
  );
  await dispatch({ method: 'charges.list' });
  assert.equal('X-Waker-Assertion' in seenInit.headers, false);
});

test('buildUmbrellaDispatcher: CONNECTOR-PRINCIPAL-BINDING §7.3 — a model-NESTED params.wakerAssertion is STRIPPED (never reaches the header) when the turn has no trusted assertion', async () => {
  // Defense-in-depth: asTools overwrites the TOP-LEVEL wakerAssertion, but `params` is model-controlled.
  // A prompt-injected `params.wakerAssertion` must NOT survive into the X-Waker-Assertion header.
  let seenInit = null;
  const fetchImpl = makeFetchStub([
    [/\/connectors\/[^/]+\/actions\/api/, (url, init) => { seenInit = init; return { status: 200, body: { success: true, data: {}, metadata: {} } }; }],
  ]);
  const umbrella = buildUmbrellaDispatcher(
    'google_workspace',
    [{ name: 'api' }],
    { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl },
  );
  // No top-level wakerAssertion (autonomous turn); model tries to smuggle a forged one via params.
  await umbrella({ action: 'api', params: { method: 'gmail.list', wakerAssertion: 'FORGED' } });
  assert.equal('X-Waker-Assertion' in seenInit.headers, false); // forged value dropped, not on the wire
  const body = JSON.parse(seenInit.body);
  assert.equal('wakerAssertion' in body.input, false); // and not leaked into the action input either
});

test('buildUmbrellaDispatcher: the runtime-injected top-level wakerAssertion DOES ride as the header', async () => {
  let seenInit = null;
  const fetchImpl = makeFetchStub([
    [/\/connectors\/[^/]+\/actions\/api/, (url, init) => { seenInit = init; return { status: 200, body: { success: true, data: {}, metadata: {} } }; }],
  ]);
  const umbrella = buildUmbrellaDispatcher(
    'google_workspace',
    [{ name: 'api' }],
    { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl },
  );
  // asTools injects wakerAssertion at the TOP level; a forged nested one must be overridden/ignored.
  await umbrella({ action: 'api', params: { method: 'gmail.list', wakerAssertion: 'FORGED' }, wakerAssertion: 'trusted.signed.jwt' });
  assert.equal(seenInit.headers['X-Waker-Assertion'], 'trusted.signed.jwt');
  assert.equal('wakerAssertion' in JSON.parse(seenInit.body).input, false);
});

// ── loadActiveConnectorTools (C2 orchestration: bindings → catalog → register) ──

test('loadActiveConnectorTools: fetches catalog per active kind + registers umbrella + eagerActions', async () => {
  const server = makeServerStub();
  let catalogFetches = 0;
  const fetchImpl = makeFetchStub([
    [/\/connectors\?status=active/, () => ({ status: 200, body: { data: { bindings: [
      { id: 'b1', kind: 'linear', status: 'active' },
      { id: 'b3', kind: 'github', status: 'active' },
    ] } } })],
    [/\/connectors\/linear\/actions/, () => { catalogFetches++; return { status: 200, body: { data: {
      displayName: 'Linear',
      actions: [
        { name: 'create_issue', description: 'Create a Linear issue', inputSchema: { type: 'object', properties: { title: { type: 'string' } } } },
        { name: 'list_teams', description: 'List teams', inputSchema: { type: 'object', properties: {} } },
      ],
      eagerActions: [],
    } } }; }],
    [/\/connectors\/github\/actions/, () => { catalogFetches++; return { status: 200, body: { data: {
      displayName: 'GitHub',
      actions: [{ name: 'create_pr', description: 'Open a PR', inputSchema: { type: 'object', properties: {} } }],
      eagerActions: ['create_pr'],
    } } }; }],
  ]);
  const r = await loadActiveConnectorTools({ server, deps: { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl } });
  assert.equal(r.ok, true);
  // CONNECTOR-PLANE-V2 §4: each kind gets ONE umbrella; eagerActions promote select actions
  // to their own top-level tool. Linear (no eagerActions) → 1 tool. Github (eagerActions:create_pr)
  // → 2 tools.
  assert.deepEqual(r.registered.sort(), ['github_action', 'github_create_pr', 'linear_action']);
  assert.equal(catalogFetches, 2, 'one catalog fetch per DISTINCT active kind');
  assert.equal(typeof server.handlers['linear_action'], 'function');
  assert.equal(typeof server.handlers['github_create_pr'], 'function');
  assert.ok(server.defs.find((d) => d.name === 'linear_action'));
});

test('loadActiveConnectorTools: two bindings of the SAME kind → one catalog fetch', async () => {
  // Multi-connection-per-kind is deferred (Q-Connectors-1); the tool name is <kind>.<action> (no
  // bindingId), so same-kind bindings share the tool. What we lock here is the fetch optimization:
  // distinct kinds drive catalog fetches, not binding count.
  const server = makeServerStub();
  let catalogFetches = 0;
  const fetchImpl = makeFetchStub([
    [/\/connectors\?status=active/, () => ({ status: 200, body: { data: { bindings: [
      { id: 'b1', kind: 'linear', status: 'active' },
      { id: 'b2', kind: 'linear', status: 'active' },
    ] } } })],
    [/\/connectors\/linear\/actions/, () => { catalogFetches++; return { status: 200, body: { data: { actions: [
      { name: 'list_teams', description: 'List teams', inputSchema: { type: 'object', properties: {} } },
    ] } } }; }],
  ]);
  await loadActiveConnectorTools({ server, deps: { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl } });
  assert.equal(catalogFetches, 1, 'two same-kind bindings → still one catalog fetch');
});

test('loadActiveConnectorTools: bindings fetch fails → ok=false, nothing registered', async () => {
  const server = makeServerStub();
  const fetchImpl = makeFetchStub([[/\/connectors\?status=active/, () => ({ status: 503, body: { error: 'down' } })]]);
  const r = await loadActiveConnectorTools({ server, deps: { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl } });
  assert.equal(r.ok, false);
  assert.deepEqual(r.registered, []);
  assert.equal(server.defs.length, 0);
});

test('loadActiveConnectorTools: a kind whose catalog 500s is skipped, others still register', async () => {
  const server = makeServerStub();
  const fetchImpl = makeFetchStub([
    [/\/connectors\?status=active/, () => ({ status: 200, body: { data: { bindings: [
      { id: 'b1', kind: 'linear', status: 'active' },
      { id: 'b2', kind: 'github', status: 'active' },
    ] } } })],
    [/\/connectors\/linear\/actions/, () => ({ status: 500, body: { error: 'boom' } })],
    [/\/connectors\/github\/actions/, () => ({ status: 200, body: { data: {
      displayName: 'GitHub',
      actions: [{ name: 'create_pr', description: 'Open a PR', inputSchema: { type: 'object', properties: {} } }],
      eagerActions: [],
    } } })],
  ]);
  const r = await loadActiveConnectorTools({ server, deps: { workspacesApiUrl: API, agentApiToken: TOKEN, workspaceId: WS_ID, fetchImpl } });
  assert.equal(r.ok, true);
  // V2 §4: github registers an umbrella tool (no eagerActions). linear's catalog 500d → skipped.
  assert.deepEqual(r.registered, ['github_action']);
});

// ── hotReloadSubjects ──────────────────────────────────────────────────────

test('hotReloadSubjects: produces canonical per-workspace subject names', () => {
  const s = hotReloadSubjects(WS_ID);
  // Aligned to workspaces-api ConnectorActivationPublisher.connectorActivatedSubject —
  // `connector.activated` (singular). Pre-fix this asserted `connections.activated`
  // (plural) which silently locked in the dead-bus bug.
  assert.equal(s.activated, `t.${WS_ID}.connector.activated`);
  assert.equal(s.revoked, `t.${WS_ID}.connector.revoked`);
});
