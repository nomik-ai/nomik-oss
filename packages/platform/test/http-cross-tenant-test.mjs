#!/usr/bin/env node
// WS-ISO cross-tenant — END-TO-END HTTP gate. The other tests prove the
// MIDDLEWARE functions deny cross-tenant; this proves ROUTES actually MOUNT
// the middleware (a new endpoint added without requireRole would slip past
// middleware-only tests; here it can't).
//
// Service of record: agents-api (port 3102). To keep the surface small the
// test seeds users/principals/workspace/memberships directly via pg, mints
// JWTs locally with jsonwebtoken using the same RSA private key agents-api
// was booted with (its JWT_PUBLIC_KEY verifies them) — no accounts-api or
// workspaces-api boot required.
//
// Usage: pnpm --filter @nomik/platform run test:http-cross-tenant
// Env:   JWT_PRIVATE_KEY (PEM, same keypair agents-api uses for verification)
//        AGENTS_URL (default http://localhost:3102)
//        SUPERUSER_DATABASE_URL (for seed/teardown; bypasses RLS)

import pg from 'pg';
import jwt from 'jsonwebtoken';
import nodeHttp from 'http';

const AGENTS = process.env.AGENTS_URL || 'http://localhost:3102';
// agents-api reads RUNTIME_API_URL at module load; the http step in CI doesn't
// boot runtime-api, so /start would 502 (RuntimeProvisioningError). A tiny
// in-process mock on :3104 satisfies the s2s create/terminate contract so we
// can prove the happy path end-to-end (auth gate + use case + serialize) too.
const RUNTIME_PORT = parseInt(process.env.RUNTIME_API_MOCK_PORT || '3104', 10);
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://agentworkspace:postgres@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || '15432'}/${process.env.CONSOLIDATED_DB || 'agentworkspace_auth'}`;
const PRIVATE_KEY = process.env.JWT_PRIVATE_KEY;

if (!PRIVATE_KEY) {
  console.error('JWT_PRIVATE_KEY env required (same keypair agents-api was booted with)');
  process.exit(2);
}

const WS = 'aaaa1111-aaaa-1111-aaaa-1111aaaa1111';
const EMAIL_A = 'http-a@test.local';
const EMAIL_B = 'http-b@test.local';

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`);
    failures++;
  }
}

function mintToken(user) {
  return jwt.sign(
    { userId: user.id, email: user.email, displayName: user.email, isEmailVerified: true, isActive: true, sessionId: user.id },
    PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' }
  );
}

async function http(method, path, token, body) {
  const headers = { 'Content-Type': 'application/json', 'X-Workspace-Id': WS };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${AGENTS}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// Minimal mock runtime-api — fulfils RuntimeApiClient's s2s contract
// (POST /api/sandbox/_s2s/sessions, DELETE /api/sandbox/_s2s/sessions/:id).
// Counts invocations so we can assert idempotency / not-called-twice. JWT not
// validated here — the agents-api side mints with mintServiceToken; this test
// proves the AUTH GATE on agents-api fires, the use case wiring works, and
// the response is serialized; the s2s verify itself is locked by test:s2s-auth.
function startMockRuntime() {
  const calls = { createSession: 0, terminateSession: 0 };
  const server = nodeHttp.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/sandbox/_s2s/sessions') {
      calls.createSession += 1;
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: { sessionId: 'mock-session-id', containerId: 'mock-container-id' } }));
      return;
    }
    if (req.method === 'DELETE' && req.url.startsWith('/api/sandbox/_s2s/sessions/')) {
      calls.terminateSession += 1;
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(RUNTIME_PORT, () => resolve({ server, calls })));
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Seed: A is member of WS; B is not. Both have principals (D8 invariant).
  const userA = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'A','x')
     ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`,
    [EMAIL_A]
  )).rows[0];
  userA.email = EMAIL_A;
  const userB = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'B','x')
     ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`,
    [EMAIL_B]
  )).rows[0];
  userB.email = EMAIL_B;

  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     SELECT 'human', u.id, u.display_name FROM auth.users u WHERE u.id = ANY($1)
     ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id`,
    [[userA.id, userB.id]]
  );
  const pA = (await su.query(`SELECT id FROM identity.principals WHERE user_id=$1`, [userA.id])).rows[0].id;

  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,'http-test-ws',$2)
     ON CONFLICT (id) DO NOTHING`,
    [WS, userA.id]
  );
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1,$2,'owner')
     ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
    [WS, pA]
  );

  const tokenA = mintToken(userA);
  const tokenB = mintToken(userB);

  // Mock runtime-api on :3104 so the lifecycle tests below can prove the
  // happy path; without this, /start would 502 because no runtime-api is up.
  const { server: mockRuntime, calls: mockCalls } = await startMockRuntime();

  // Positive baseline — A can create + read agents in its own workspace.
  const create = await http('POST', '/api/agents', tokenA, { name: 'http-test-agent', description: 'cross-tenant http', type: 'assistant' });
  if (create.status !== 201) console.error('  ↳ POST debug:', create.status, JSON.stringify(create.body).slice(0, 200));
  check('A (member) → POST /api/agents → 201', create.status === 201);
  const agentId = create.body?.data?.id;

  if (agentId) {
    const read = await http('GET', `/api/agents/${agentId}`, tokenA);
    check('A (member) → GET /api/agents/<id> → 200', read.status === 200);
  }

  // Cross-tenant negatives — B is authenticated but NOT a member of WS.
  // requireRole(member) on the route must 403 before the controller runs.
  // 403 (denied) and 404 (not-found masking) are both acceptable; 2xx is the bug.
  const ok = (s) => [403, 404].includes(s);
  check('B (non-member) → POST /api/agents → 403/404', ok((await http('POST', '/api/agents', tokenB, { name: 'x', type: 'assistant' })).status));
  check('B (non-member) → GET  /api/agents → 403/404', ok((await http('GET', '/api/agents', tokenB)).status));
  if (agentId) {
    check('B (non-member) → GET    /api/agents/<id> → 403/404', ok((await http('GET', `/api/agents/${agentId}`, tokenB)).status));
    check('B (non-member) → PUT    /api/agents/<id> → 403/404', ok((await http('PUT', `/api/agents/${agentId}`, tokenB, { name: 'hijacked' })).status));
    check('B (non-member) → DELETE /api/agents/<id> → 403/404', ok((await http('DELETE', `/api/agents/${agentId}`, tokenB)).status));
    check('B (non-member) → POST   /api/agents/<id>/start → 403/404', ok((await http('POST', `/api/agents/${agentId}/start`, tokenB)).status));
  }

  // Unauthenticated baseline — no token must 401, never accidentally 200.
  check('anon → GET /api/agents → 401', (await http('GET', '/api/agents', null)).status === 401);

  // Lifecycle happy paths — exercise the full StartAgent/StopAgent use cases
  // including the s2s call out to the mock runtime. Pre-mock, these endpoints
  // had ZERO positive coverage; only the cross-tenant 403/404 leg was tested.
  if (agentId) {
    const beforeCreate = mockCalls.createSession;
    const startRes = await http('POST', `/api/agents/${agentId}/start`, tokenA);
    if (startRes.status !== 200) console.error('  ↳ /start debug:', startRes.status, JSON.stringify(startRes.body).slice(0, 200));
    check('A (member) → POST /api/agents/<id>/start → 200', startRes.status === 200);
    check('  ↳ runtime-api createSession called once', mockCalls.createSession === beforeCreate + 1);
    check('  ↳ response carries runtime sessionId from mock',
      startRes.body?.data?.runtimeSessionId === 'mock-session-id');

    // R2-F6 idempotency — second start short-circuits (no second container).
    const beforeIdempotent = mockCalls.createSession;
    const startAgain = await http('POST', `/api/agents/${agentId}/start`, tokenA);
    check('A (member) → POST /api/agents/<id>/start again → 200 (idempotent)', startAgain.status === 200);
    check('  ↳ runtime-api NOT called a second time (R2-F6 idempotency)',
      mockCalls.createSession === beforeIdempotent);

    const beforeTerminate = mockCalls.terminateSession;
    const stopRes = await http('POST', `/api/agents/${agentId}/stop`, tokenA);
    check('A (member) → POST /api/agents/<id>/stop → 200', stopRes.status === 200);
    check('  ↳ runtime-api terminateSession called once', mockCalls.terminateSession === beforeTerminate + 1);
  }

  await new Promise((resolve) => mockRuntime.close(resolve));

  // Teardown — agent cascades nowhere, so delete it explicitly. Workspace +
  // members cascade through the FK; users + principals stay (used by other tests).
  if (agentId) await su.query(`DELETE FROM agent.agents WHERE id = $1`, [agentId]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ HTTP cross-tenant FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ HTTP cross-tenant holds: routes mount the gate (live agents-api proves end-to-end)');
}

main().catch((e) => {
  console.error('http-cross-tenant-test error:', e.message);
  process.exit(1);
});
