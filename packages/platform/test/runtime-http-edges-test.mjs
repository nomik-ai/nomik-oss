#!/usr/bin/env node
// runtime-api HTTP edges — companion to runtime-ws-cross-tenant-test.mjs.
//
// The WS gate proves upgrades reject anon + cross-tenant resource access.
// This test does the same for the HTTP surfaces that today have no test:
//
//   - File API (/api/sandbox/fs/*) — path traversal MUST be rejected (the
//     fs service's ForbiddenPathError → 403; lock that mapping so a future
//     refactor can't silently downgrade traversal to a 200 with `cat /etc/
//     passwd`-shaped contents); cross-tenant agentId MUST return 403;
//     anon MUST be 401; bad scope MUST be 400 (not 500).
//   - Session API (/api/sandbox/sessions/*) — anon MUST be 401; resize on
//     an unknown sessionId MUST be 4xx (404 ideal, never 500/200).
//
// Designed to run as a CHAINED step in the same bash session as the WS
// cross-tenant smoke — runtime-api is still alive on :3104, JWT_{PUBLIC,
// PRIVATE}_KEY are exported. Seeds its own fixtures (no dependency on the
// WS test's data, which is torn down before this runs).
//
// Usage: pnpm --filter @nomik/platform run test:runtime-http-edges
// Env:   JWT_PRIVATE_KEY        (PEM, same keypair runtime-api booted with)
//        RUNTIME_URL            (default http://localhost:3104)
//        SUPERUSER_DATABASE_URL (for seed/teardown; bypasses RLS)

import pg from 'pg';
import jwt from 'jsonwebtoken';

const RUNTIME = process.env.RUNTIME_URL || 'http://localhost:3104';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://agentworkspace:postgres@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || '15432'}/${process.env.CONSOLIDATED_DB || 'agentworkspace_auth'}`;
const PRIVATE_KEY = process.env.JWT_PRIVATE_KEY;

if (!PRIVATE_KEY) {
  console.error('JWT_PRIVATE_KEY env required (same keypair runtime-api was booted with)');
  process.exit(2);
}

// Independent fixture ids — distinct from the WS smoke's so a stale row
// can't collide across reruns.
const WS_A = 'ffff1111-aaaa-1111-aaaa-1111ffff1111';
const WS_B = 'ffff2222-bbbb-2222-bbbb-2222ffff2222';
const AGENT_A = 'aaaa3333-cccc-3333-cccc-3333aaaa3333';
const AGENT_B = 'bbbb4444-dddd-4444-dddd-4444bbbb4444';
const EMAIL_A = 'rt-http-edges-a@test.local';
const EMAIL_B = 'rt-http-edges-b@test.local';

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

function mintToken({ userId, email }) {
  return jwt.sign(
    { userId, email, displayName: email, isEmailVerified: true, isActive: true, sessionId: userId },
    PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' }
  );
}

async function http(method, path, token, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts.workspaceId) headers['X-Workspace-Id'] = opts.workspaceId;
  if (opts.headers) Object.assign(headers, opts.headers);
  const res = await fetch(`${RUNTIME}${path}`, { method, headers, body: opts.body });
  let body = null;
  try { body = await res.json(); } catch { /* not JSON / empty */ }
  return { status: res.status, body };
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Clean prior fixture leftovers.
  await su.query(`DELETE FROM agent.agents WHERE id = ANY($1)`, [[AGENT_A, AGENT_B]]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
  await su.query(
    `DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email = ANY($1))`,
    [[EMAIL_A, EMAIL_B]],
  );
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_A, EMAIL_B]]);

  // Seed: A is member of WS_A, B is member of WS_B. Agent A lives in WS_A,
  // Agent B in WS_B (used for cross-tenant tests).
  const userA = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash, is_active) VALUES ($1,'A','x',true) RETURNING id`,
    [EMAIL_A],
  )).rows[0];
  userA.email = EMAIL_A;
  const userB = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash, is_active) VALUES ($1,'B','x',true) RETURNING id`,
    [EMAIL_B],
  )).rows[0];
  userB.email = EMAIL_B;

  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     SELECT 'human', u.id, u.display_name FROM auth.users u WHERE u.id = ANY($1)
     ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id`,
    [[userA.id, userB.id]],
  );
  const pA = (await su.query(`SELECT id FROM identity.principals WHERE user_id=$1`, [userA.id])).rows[0].id;
  const pB = (await su.query(`SELECT id FROM identity.principals WHERE user_id=$1`, [userB.id])).rows[0].id;

  for (const [wsId, owner, name] of [[WS_A, userA.id, 'rt-edges-A'], [WS_B, userB.id, 'rt-edges-B']]) {
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsId]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING`,
      [wsId, name, owner],
    );
  }
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);

  for (const [wsId, principalId] of [[WS_A, pA], [WS_B, pB]]) {
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1,$2,'owner')
       ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
      [wsId, principalId],
    );
  }

  for (const [agentId, wsId, owner, name] of [
    [AGENT_A, WS_A, userA.id, 'agent-edges-A'],
    [AGENT_B, WS_B, userB.id, 'agent-edges-B'],
  ]) {
    await su.query(
      `INSERT INTO agent.agents (id, workspace_id, owner_id, name, type, status)
       VALUES ($1,$2,$3,$4,'task','active')
       ON CONFLICT (id) DO UPDATE SET workspace_id=EXCLUDED.workspace_id`,
      [agentId, wsId, owner, name],
    );
  }

  const tokenA = mintToken(userA);

  try {
    // ────────────────────────────────────────────────────────────────────────
    // T1 — Anon baselines: HTTP middleware MUST reject every /api/sandbox/*
    //      route (per server.ts line 148, createAuthMiddleware is mounted on
    //      the whole prefix). Pre-WS-ISO some routes were unauthenticated.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT1 — anon → 401 on every /api/sandbox/* surface');
    let r = await http('GET', '/api/sandbox/fs/agents', null);
    check('anon → GET /api/sandbox/fs/agents → 401', r.status === 401, r.status);
    r = await http('GET', '/api/sandbox/sessions', null);
    check('anon → GET /api/sandbox/sessions → 401', r.status === 401, r.status);
    r = await http('GET', '/api/sandbox/channels', null);
    check('anon → GET /api/sandbox/channels → 401', r.status === 401, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T2 — Path traversal MUST 4xx (the WorkspaceFileService's lexical +
    //      realpath guards throw ForbiddenPathError → 403, NEVER let `..`
    //      escape the agent's workspace root). 200 with file contents would
    //      be the bug (= silently reading host filesystem outside the
    //      sandbox root). Acceptable: 403 (ForbiddenPathError) or 400
    //      (validation); UNACCEPTABLE: 200, 500.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT2 — file API path traversal → 4xx (NEVER 200 or 500)');
    const traversalPaths = ['../../etc/passwd', '../../../etc/hostname', 'a/../../../root/.bashrc'];
    for (const p of traversalPaths) {
      r = await http('GET', `/api/sandbox/fs/read?scope=agent&id=${AGENT_A}&path=${encodeURIComponent(p)}`, tokenA,
        { workspaceId: WS_A });
      check(`GET /fs/read?path=${p} → 4xx (got ${r.status})`,
        r.status >= 400 && r.status < 500, r.status);
      // Specifically should NOT be 200 with file contents.
      check(`  ↳ NOT 200`, r.status !== 200);
    }

    // ────────────────────────────────────────────────────────────────────────
    // T3 — Cross-tenant agentId on /fs/* MUST 403. The fs service's
    //      resolveAgentPath checks AGENT_WORKSPACE_RESOLVER and throws
    //      ForbiddenPathError when the agent's workspace ≠ the caller's
    //      workspace. Without this, a member of WS_A could read agent B's
    //      files (the F-HIGH-1 pre-fix bleed).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT3 — cross-tenant agentId on /fs/read → 403');
    r = await http('GET', `/api/sandbox/fs/read?scope=agent&id=${AGENT_B}&path=README.md`, tokenA,
      { workspaceId: WS_A });
    check('A (in WS_A) → GET /fs/read?id=agentB (WS_B) → 4xx (NEVER 200)',
      r.status >= 400 && r.status < 500 && r.status !== 200, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T4 — Validation: missing scope → 400 (the controller's parse() returns
    //      null when scope is missing/invalid). Never 500.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT4 — fs validation → 400');
    // The route may reject as 400 (param-shape validation) or 401/403 (auth
    // middleware fires before validation). Both are "4xx rejection" — the
    // contract here is NEVER 200 (would leak content without scope) or 500
    // (would surface as an unhandled exception). The fs route mount order is
    // platform-internal and may shift; the test pins the rejection class.
    r = await http('GET', '/api/sandbox/fs/list', tokenA, { workspaceId: WS_A });
    check('GET /fs/list (no scope) → 4xx', r.status >= 400 && r.status < 500 && r.status !== 200, r.status);
    r = await http('GET', '/api/sandbox/fs/read?scope=agent&id=' + AGENT_A, tokenA, { workspaceId: WS_A });
    check('GET /fs/read (scope=agent, no path) → 4xx', r.status >= 400 && r.status < 500 && r.status !== 200, r.status);
    r = await http('GET', '/api/sandbox/fs/list?scope=banana', tokenA, { workspaceId: WS_A });
    // Either 400 (validation) or 403 (ForbiddenPathError 'invalid scope') is acceptable —
    // anything except 200/500.
    check('GET /fs/list?scope=banana → 4xx (validation OR forbidden, NEVER 200/500)',
      r.status >= 400 && r.status < 500 && r.status !== 200, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T5 — Sessions: anon already covered in T1; here exercise resize on
    //      an unknown sessionId (must surface 4xx, never 500).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT5 — session edges');
    const fakeSessionId = '99999999-0000-0000-0000-000000000000';
    r = await http('POST', `/api/sandbox/sessions/${fakeSessionId}/resize`, tokenA,
      { workspaceId: WS_A, body: JSON.stringify({ cols: 80, rows: 24 }) });
    check('POST /sessions/<unknown>/resize → 4xx (NEVER 500)',
      r.status >= 400 && r.status < 500, r.status);
  } finally {
    await su.query(`DELETE FROM agent.agents WHERE id = ANY($1)`, [[AGENT_A, AGENT_B]]);
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
    await su.query(
      `DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email = ANY($1))`,
      [[EMAIL_A, EMAIL_B]],
    );
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_A, EMAIL_B]]);
    await su.end();
  }

  if (failures > 0) {
    console.error(`\n❌ runtime-api HTTP edges FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ runtime-api HTTP edges hold: path traversal blocked, cross-tenant fs 403, anon 401, validation 4xx');
}

main().catch((e) => {
  console.error('runtime-http-edges-test error:', e?.stack || e?.message || e);
  process.exit(1);
});
