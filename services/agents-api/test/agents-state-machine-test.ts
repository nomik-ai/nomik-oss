#!/usr/bin/env tsx
// agents-api HTTP smoke — in-process boot of AgentServiceApp on a random
// port, focused on the surfaces that today have ZERO coverage at the
// service level:
//
//   - state-machine reject paths (start in 'error' state, etc.)
//   - validation regressions R2-F4 (name pattern, 400 not 500) and R2-F5
//     (tags > 20, 400 not OOM)
//   - listing + filtering (type, status) + pagination
//   - update with both valid and invalid renames
//   - 404 for non-existent UUIDs (RLS-scoped lookup)
//   - missing X-Workspace-Id → 400 (NOT a 500 or silent default)
//
// Companion to packages/platform/test/http-cross-tenant-test.mjs (which
// proves the cross-tenant 403/404 + start/stop happy paths). This suite
// fills in the module-internal business rules that smoke can't cover.
//
// Pattern mirrors services/workspaces-api/test/connectors-test.ts:
//   - generate RSA keypair, set as JWT_{PUBLIC,PRIVATE}_KEY pre-import
//   - real Postgres via SUPERUSER seed/teardown
//   - tiny in-process mock runtime-api on :3104 so /start / /stop don't
//     502 with RuntimeProvisioningError (no real runtime-api in this step)
//
// Usage: pnpm --filter @agentworkspace/agents-api run test:agents-state
// Env:   SUPERUSER_DATABASE_URL  (postgres superuser; bypasses RLS)
//        PGHOST/PGPORT/CONSOLIDATED_DB (defaults: localhost:15432, …_auth)

import pg from 'pg';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import nodeHttp from 'http';

// Generate keypair BEFORE importing the server (JwtTokenService reads at
// container init time).
const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.JWT_PRIVATE_KEY = TEST_PRIVATE_KEY;
process.env.JWT_PUBLIC_KEY = TEST_PUBLIC_KEY;
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-at-least-32-chars-long';
// Point RuntimeApiClient at our in-process mock (bound below). RuntimeApiClient
// reads RUNTIME_API_URL at module load; we set the env var BEFORE importing the
// server so the DI container's binding picks it up.
const RUNTIME_PORT = parseInt(process.env.RUNTIME_API_MOCK_PORT || '3104', 10);
process.env.RUNTIME_API_URL = `http://127.0.0.1:${RUNTIME_PORT}`;
// agents-api uses unqualified table refs (relies on search_path) — match the
// pattern other CI steps that boot agents-api use (e.g. http-cross-tenant).
process.env.DB_SEARCH_PATH = process.env.DB_SEARCH_PATH || 'agent';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const WS = '11111111-2222-3333-4444-555555555555';
const EMAIL = 'agents-state-test@test.local';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

function mintToken(userId: string, email: string) {
  return jwt.sign(
    { userId, email, displayName: email, isEmailVerified: true, isActive: true, sessionId: userId },
    TEST_PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' },
  );
}

// Mock runtime-api — fulfils RuntimeApiClient's s2s contract (POST + DELETE on
// /api/sandbox/_s2s/sessions). Same shape as the http-cross-tenant mock.
function startMockRuntime() {
  const calls = { createSession: 0, terminateSession: 0 };
  const server = nodeHttp.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/sandbox/_s2s/sessions') {
      calls.createSession += 1;
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: { sessionId: `mock-${calls.createSession}`, containerId: `mock-c-${calls.createSession}` } }));
      return;
    }
    if (req.method === 'DELETE' && req.url?.startsWith('/api/sandbox/_s2s/sessions/')) {
      calls.terminateSession += 1;
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise<{ server: nodeHttp.Server; calls: typeof calls }>((resolve) =>
    server.listen(RUNTIME_PORT, () => resolve({ server, calls })));
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Clean prior fixture leftovers.
  await su.query(`DELETE FROM agent.agents WHERE workspace_id = $1`, [WS]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.query(
    `DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email = $1)`,
    [EMAIL],
  );
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL]);

  // Seed user + principal + workspace + owner membership.
  const u = await su.query<{ id: string }>(
    `INSERT INTO auth.users (email, display_name, password_hash, is_active)
     VALUES ($1, $1, 'x', true) RETURNING id`,
    [EMAIL],
  );
  const userId = u.rows[0].id;
  const p = await su.query<{ id: string }>(
    `INSERT INTO identity.principals (type, user_id, display_name)
     VALUES ('human', $1, $2) RETURNING id`,
    [userId, EMAIL],
  );
  const principalId = p.rows[0].id;
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'agents-state-ws', $2)`,
    [WS, userId],
  );
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
     VALUES ($1, $2, 'owner')`,
    [WS, principalId],
  );

  const token = mintToken(userId, EMAIL);

  const { server: mockRuntime, calls: mockCalls } = await startMockRuntime();
  void mockCalls;

  // Boot AgentServiceApp in-process.
  const { AgentServiceApp } = await import('../src/server');
  const svc = new AgentServiceApp();
  await svc.initialize();
  const server = nodeHttp.createServer(svc.getApp());
  await new Promise<void>((r) => server.listen(0, () => r()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  const req = async (method: string, path: string, body?: unknown, opts?: { workspaceId?: string | null }) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    if (opts?.workspaceId !== null) headers['X-Workspace-Id'] = opts?.workspaceId ?? WS;
    return fetch(`${base}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  };

  try {
    // ────────────────────────────────────────────────────────────────────────
    // T1 — Create happy: 201 with unified { agents: [...] } shape.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT1 — create: happy path, unified { agents } shape');
    let r = await req('POST', '/api/agents', { name: 'state-agent-1', type: 'assistant' });
    check('POST /api/agents → 201', r.status === 201, r.status);
    const t1 = (await r.json()) as { data?: { agents?: Array<{ id: string; status: string; name: string }> } };
    check('response shape = { agents: [...] }', Array.isArray(t1.data?.agents) && t1.data!.agents.length === 1);
    const agent1Id = t1.data!.agents![0].id;
    check('default status = active', t1.data?.agents?.[0].status === 'active');

    // ────────────────────────────────────────────────────────────────────────
    // T2 — Missing X-Workspace-Id → 400 (NOT 500 or silent default).
    //
    // The middleware uses requireRole(member) which depends on workspaceContext
    // having set req.ctx.workspaceId; without the header it surfaces a 400.
    // Either 400 or 401 is acceptable — anything that's NOT 2xx and NOT 500.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT2 — create without X-Workspace-Id → 4xx (never 2xx, never 500)');
    r = await req('POST', '/api/agents', { name: 'no-ws', type: 'assistant' }, { workspaceId: null });
    check('POST /api/agents (no X-Workspace-Id) → 4xx', r.status >= 400 && r.status < 500, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T3 — R2-F4 regression: malicious name → 422 (not 500). Pre-fix, the
    //      entity threw inside the use case and the controller's generic
    //      catch returned 500. Zod pre-validates now; the entity-thrown
    //      messages are also mapped to 422 (D-B: request validation is 422).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT3 — R2-F4 regression: <script> name → 422 (NOT 500)');
    r = await req('POST', '/api/agents', { name: '<script>alert(1)</script>', type: 'assistant' });
    check('POST /api/agents (script name) → 422', r.status === 422, r.status);

    // 1-char name (below min:2) → 422.
    r = await req('POST', '/api/agents', { name: 'x', type: 'assistant' });
    check('POST /api/agents (1-char name) → 422', r.status === 422, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T4 — R2-F5 regression: tags > 20 → 422 (was unbounded → 34KB OOM surface).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT4 — R2-F5 regression: 21 tags → 422 (bound is 20)');
    const tooManyTags = Array.from({ length: 21 }, (_, i) => `t${i}`);
    r = await req('POST', '/api/agents', { name: 'too-tagged', type: 'assistant', tags: tooManyTags });
    check('POST /api/agents (21 tags) → 422', r.status === 422, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T5 — GET happy + 404 on unknown UUID. Cross-tenant isolation is locked
    //      by the platform's http-cross-tenant gate; here we just verify the
    //      single-workspace lookup works and unknown IDs 404 (not 500).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT5 — read: happy + 404');
    r = await req('GET', `/api/agents/${agent1Id}`);
    check('GET /api/agents/<id> → 200', r.status === 200, r.status);
    // A valid-shape v4 UUID (validates past the regex gate) that doesn't
    // exist in the DB. The all-zeros UUID would 400 on the UUID-validation
    // regex (v1-v5 only); we want the controller's "not found" path here.
    r = await req('GET', `/api/agents/deadbeef-dead-4dad-bead-deadbeefcafe`);
    check('GET /api/agents/<unknown valid-shape UUID> → 404', r.status === 404, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T6 — Update: valid rename → 200; invalid rename → 422 (not 500).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT6 — update: valid 200 / invalid 422');
    r = await req('PUT', `/api/agents/${agent1Id}`, { name: 'renamed-state-agent-1' });
    check('PUT /api/agents/<id> (valid name) → 200', r.status === 200, r.status);

    r = await req('PUT', `/api/agents/${agent1Id}`, { name: 'bad<>name' });
    check('PUT /api/agents/<id> (bad chars) → 422 (NOT 500)', r.status === 422, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T7 — List + filtering + pagination.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT7 — list: type filter + pagination');
    // Seed a second agent with a different type so the filter has signal.
    r = await req('POST', '/api/agents', { name: 'state-agent-2', type: 'monitor' });
    check('seed second agent (monitor) → 201', r.status === 201, r.status);

    r = await req('GET', '/api/agents');
    check('GET /api/agents → 200', r.status === 200, r.status);
    const listAll = (await r.json()) as { data?: { agents: Array<{ id: string; type: string }>; pagination: { total: number } } };
    check('list returns ≥ 2 agents in this workspace',
      (listAll.data?.agents?.length ?? 0) >= 2, listAll.data?.agents?.length);
    check('pagination.total ≥ 2', (listAll.data?.pagination?.total ?? 0) >= 2);

    r = await req('GET', '/api/agents?type=monitor');
    const listMon = (await r.json()) as { data?: { agents: Array<{ type: string }> } };
    check('GET /api/agents?type=monitor → only monitor type',
      (listMon.data?.agents ?? []).every((a) => a.type === 'monitor') &&
      (listMon.data?.agents?.length ?? 0) >= 1, listMon.data?.agents?.map((a) => a.type));

    r = await req('GET', '/api/agents?limit=1');
    const listLim = (await r.json()) as { data?: { agents: unknown[]; pagination: { limit: number; hasMore: boolean } } };
    check('GET /api/agents?limit=1 → exactly 1 agent returned',
      (listLim.data?.agents?.length ?? 0) === 1, listLim.data?.agents?.length);
    check('  ↳ pagination.limit reflects the request', listLim.data?.pagination?.limit === 1);

    // ────────────────────────────────────────────────────────────────────────
    // T8 — State-transition reject: start an agent whose status was forced
    //      to 'error' must surface "Cannot start agent in error state"
    //      (entity throws, controller's TRANSITION_MESSAGE_ALLOWLIST maps to
    //      409 with the safe message; per R2 §F1 NOT a 500 with raw SQL).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT8 — state-machine: start in error state → 409 with allowlisted msg');
    // Force agent1 into 'error' state directly in DB.
    await su.query(`UPDATE agent.agents SET status = 'error' WHERE id = $1`, [agent1Id]);
    r = await req('POST', `/api/agents/${agent1Id}/start`);
    check('POST /api/agents/<id>/start (error state) → 409', r.status === 409, r.status);
    // RFC 9457 problem body (D-C) — the allowlisted message rides `detail`.
    const t8 = (await r.json()) as { detail?: string };
    check('  ↳ problem detail = "Cannot start agent in error state" (allowlisted)',
      t8.detail === 'Cannot start agent in error state', t8.detail);
    // Reset for downstream tests.
    await su.query(`UPDATE agent.agents SET status = 'active' WHERE id = $1`, [agent1Id]);

    // ────────────────────────────────────────────────────────────────────────
    // T9 — Stop on a never-started agent: 200 (best-effort, no runtime call).
    //      StopAgentUseCase only calls runtime-api when runtimeSessionId is
    //      set; for a freshly-created agent it just marks stopped + returns.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT9 — stop: never-started agent → 200 (no runtime call)');
    const beforeStop = mockCalls.terminateSession;
    // Need to clear runtimeSessionId in case T8's state churn touched it.
    await su.query(`UPDATE agent.agents SET runtime_session_id = NULL WHERE id = $1`, [agent1Id]);
    r = await req('POST', `/api/agents/${agent1Id}/stop`);
    check('POST /api/agents/<id>/stop (never started) → 200', r.status === 200, r.status);
    check('  ↳ runtime-api terminateSession NOT called', mockCalls.terminateSession === beforeStop);

    // ────────────────────────────────────────────────────────────────────────
    // T10 — Delete: 200 + GET-after-delete → 404.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT10 — delete: 200 + 404 after');
    r = await req('DELETE', `/api/agents/${agent1Id}`);
    check('DELETE /api/agents/<id> → 200', r.status === 200, r.status);
    r = await req('GET', `/api/agents/${agent1Id}`);
    check('GET after DELETE → 404', r.status === 404, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T11 — Anon baseline on the create/list surfaces (defense-in-depth).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT11 — anon baselines');
    const anonRes = await fetch(`${base}/api/agents`, { method: 'GET', headers: { 'X-Workspace-Id': WS } });
    check('anon → GET /api/agents → 401', anonRes.status === 401, anonRes.status);
    const anonPost = await fetch(`${base}/api/agents`, {
      method: 'POST',
      headers: { 'X-Workspace-Id': WS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'anon', type: 'assistant' }),
    });
    check('anon → POST /api/agents → 401', anonPost.status === 401, anonPost.status);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => mockRuntime.close(() => resolve()));
    await su.query(`DELETE FROM agent.agents WHERE workspace_id = $1`, [WS]);
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(
      `DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email = $1)`,
      [EMAIL],
    );
    await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL]);
    await su.end();
  }

  if (failures > 0) {
    console.error(`\n❌ agents-api HTTP smoke FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ agents-api HTTP smoke holds: validation, listing, pagination, state-machine, lifecycle all locked');
  // Explicit success exit — the in-process service boot leaves live handles
  // (platform Redis clients / PG pools with keepalive) that hold the event
  // loop open after every check passes; relying on natural exit hangs the CI
  // step until the job timeout. Same convention as the other service-boot
  // gates (pool-e2e / c6-erase-guard / gdpr / cross-tenant-channels).
  process.exit(0);
}

main().catch((e) => {
  console.error('agents-state-machine-test error:', e?.stack || e?.message || e);
  process.exit(1);
});
