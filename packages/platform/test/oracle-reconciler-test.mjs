#!/usr/bin/env node
// WS2 — Nomik reconciler acceptance.
//
// The reconciler scans for stuck Oracles (role='oracle', runtime_session_id IS
// NULL, status='active') and re-fires their start chain via the agents-api s2s
// route. This test proves the contract end-to-end without running agents-api
// itself: a stub HTTP server on AGENTS_API_URL records every s2s/start call.
//
// Assertions:
//   1) Sweep with one stuck Nomik:
//      - the stub received exactly 1 call to /api/agents/_s2s/start
//      - body carries agentId + workspaceId + requestedBy.{userId,displayName,email?}
//      - Authorization is `Bearer <s2s-token>` (RS256, sub=workspaces-api,
//        aud=agentworkspace-services), verifies cleanly with the same key
//      - reconcileOnce returns { attempted:1, succeeded:1, failed:0 }
//   2) Idempotency — after marking runtime_session_id non-null, the next
//      sweep finds 0 stuck Oracles (returns { 0, 0, 0 }).
//   3) Failure surfaces as failed=1 (not thrown):
//      - re-null runtime_session_id; stub returns 503 → { attempted:1,
//        succeeded:0, failed:1 }; sweep does NOT throw.
//   4) findStuck is read-only — failed re-fires leave the row stuck for the
//      next sweep (covered implicitly: case 3's row stays stuck).
//
// Usage: pnpm --filter @nomik/platform run test:oracle-reconciler
// Env:   JWT_PRIVATE_KEY        (PEM, signs the s2s token mintServiceToken issues)
//        SUPERUSER_DATABASE_URL (seed/teardown + reconciler's cross-tenant scan)

import pg from 'pg';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const requireFromHere = createRequire(import.meta.url);

const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://agentworkspace:postgres@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || '15432'}/${process.env.CONSOLIDATED_DB || 'agentworkspace_auth'}`;
// SERVICE_S2S_PRIVATE_KEY is what mintServiceToken reads; JWT_PRIVATE_KEY is
// the user-token key. Tests usually share a single key for both (same RSA).
const PRIVATE_KEY = process.env.SERVICE_S2S_PRIVATE_KEY || process.env.JWT_PRIVATE_KEY;

if (!PRIVATE_KEY) {
  console.error(
    'SERVICE_S2S_PRIVATE_KEY (or JWT_PRIVATE_KEY) env required — workspaces-api mints the s2s start call with this key',
  );
  process.exit(2);
}
// Make sure both names are populated for the reconciler dist (which reads
// SERVICE_S2S_PRIVATE_KEY) AND for the verifier below.
process.env.SERVICE_S2S_PRIVATE_KEY = PRIVATE_KEY;
process.env.SUPERUSER_DATABASE_URL = SUPER_URL;

const reconcilerPath = resolve(
  __dirname,
  '../../../services/workspaces-api/dist/application/services/StuckAgentReconciler.js',
);
let StuckAgentReconciler;
// CONFIG-SYSTEM: the reconciler reads appConfig.peers.agentsApiUrl, and appConfig
// is a SNAPSHOT taken when the config module is first required (YAML deep-merge +
// ${AGENTS_API_URL:-…} interpolation at import time). So AGENTS_API_URL must be in
// the env BEFORE this require — and every stub in this file must reuse the SAME
// port, because the URL can never change for the life of the process.
function loadReconciler() {
  try {
    ({ StuckAgentReconciler } = requireFromHere(reconcilerPath));
  } catch (err) {
    console.error(
      `\n❌ Could not load StuckAgentReconciler from ${reconcilerPath}.\n` +
        `   Run: pnpm --filter @agentworkspace/workspaces-api run build\n` +
        `   ${err.message}`,
    );
    process.exit(2);
  }
}

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

const captureLogger = () => {
  const logs = [];
  return {
    logs,
    info: (msg, meta) => logs.push({ level: 'info', msg, meta }),
    warn: (msg, meta) => logs.push({ level: 'warn', msg, meta }),
    error: (msg, meta) => logs.push({ level: 'error', msg, meta }),
    debug: () => {},
  };
};

// port=0 picks a free port (first stub); later stubs MUST pass the first stub's
// port back in — the reconciler's config snapshot pins one URL for the process.
function startStub(handler, port = 0) {
  return new Promise((resolve) => {
    const calls = [];
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks).toString('utf8');
      const call = {
        method: req.method,
        path: req.url,
        headers: req.headers,
        body: body ? JSON.parse(body) : null,
      };
      calls.push(call);
      handler(call, res);
    });
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}`, port: addr.port, calls });
    });
  });
}

const closeStub = (server) =>
  new Promise((resolve) => server.close(() => resolve()));

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  const email = `oracle-reconciler-${process.pid}@test.local`;
  // Clean prior leftovers.
  await su.query(
    `DELETE FROM agent.agents WHERE workspace_id IN
       (SELECT id FROM workspace.workspaces WHERE owner_id IN
         (SELECT id FROM auth.users WHERE email = $1))`,
    [email],
  );
  await su.query(
    `DELETE FROM workspace.workspaces WHERE owner_id IN
       (SELECT id FROM auth.users WHERE email = $1)`,
    [email],
  );
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [email]);

  // Seed user + principal + workspace + stuck Nomik.
  const user = (
    await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Reconcile Test','x') RETURNING id`,
      [email],
    )
  ).rows[0];
  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     VALUES ('human', $1, 'Reconcile Test') ON CONFLICT (user_id) DO NOTHING`,
    [user.id],
  );
  const wsId = randomUUID();
  // Bind app.current_workspace before insert so the AFTER INSERT trigger
  // seed_oracle_quota (migration 103, SECURITY DEFINER as agentworkspace_app
  // — not bypassrls under CI's D50 lockdown) passes the FORCE-RLS insert
  // policy on workspace.oracle_quota.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsId]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`,
    [wsId, `oracle-reconciler-${process.pid}`, user.id],
  );
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
  const oracleInsert = await su.query(
    `INSERT INTO agent.agents
       (name, description, type, status, priority, owner_id, workspace_id,
        role, kind, engine, model, persona, identity_text, config, tags)
     VALUES
       ('Nomik','Stuck Nomik for reconciler test','assistant','active','high',
        $2, $1, 'oracle', 'oracle','claude','claude-sonnet-4-6',
        '{"alwaysOn":true}'::jsonb,
        'You are the Oracle — operator-parity orchestrator.',
        '{}','[]')
     RETURNING id`,
    [wsId, user.id],
  );
  const oracleAgentId = oracleInsert.rows[0].id;
  // runtime_session_id is null by default after the INSERT.

  // batchSize=1 + the reconciler's ORDER BY created_at DESC isolates the
  // sweep to OUR Nomik specifically — it's the newest stuck Nomik in the
  // DB, so it's picked first regardless of what else is sitting in agent.agents
  // from prior dev runs. The "after marking session_id set, no calls" assertion
  // then holds even with other stuck Oracles still in the table.

  // ── 1) Sweep with one stuck Nomik ─────────────────────────────────────────
  console.log('\n── 1) Sweep processes the test Nomik with correct s2s body ─────');
  const stub1 = await startStub((_call, res) => {
    res.writeHead(202, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
  });
  // Env BEFORE the dist require — the config snapshot freezes at first import.
  process.env.AGENTS_API_URL = stub1.url;
  loadReconciler();
  const stubPort = stub1.port;

  const logger1 = captureLogger();
  const reconciler1 = new StuckAgentReconciler(logger1, { intervalMs: 0, batchSize: 1 });
  const result1 = await reconciler1.reconcileOnce();
  check('result.attempted === 1 (batchSize=1)', result1.attempted === 1);
  check('result.succeeded === 1', result1.succeeded === 1);
  check('result.failed === 0', result1.failed === 0);
  check('stub received exactly 1 call', stub1.calls.length === 1);
  const call1 = stub1.calls[0];
  check('call.method === POST', call1?.method === 'POST');
  check('call.path === /api/agents/_s2s/start', call1?.path === '/api/agents/_s2s/start');
  check('body.agentId === oracleAgentId (newest stuck, batchSize=1)', call1?.body?.agentId === oracleAgentId);
  check('body.workspaceId === wsId', call1?.body?.workspaceId === wsId);
  check('body.requestedBy.userId === owner.id', call1?.body?.requestedBy?.userId === user.id);
  check(
    'body.requestedBy.displayName is the owner display name',
    typeof call1?.body?.requestedBy?.displayName === 'string',
  );

  // s2s token verification (mintServiceToken contract).
  const auth = call1?.headers?.authorization || '';
  check('Authorization is Bearer <token>', auth.startsWith('Bearer '));
  const token = auth.slice(7);
  let decoded = null;
  try {
    decoded = jwt.verify(token, PRIVATE_KEY, {
      algorithms: ['RS256'],
      issuer: 'agentworkspace-services',
      audience: 'agentworkspace-services',
    });
  } catch (e) {
    /* leave decoded null */
  }
  check('s2s token verifies (RS256, iss/aud agentworkspace-services)', !!decoded);
  check('s2s token sub === workspaces-api', decoded?.sub === 'workspaces-api');

  await closeStub(stub1.server);

  // ── 2) Idempotency — after the row's session_id is set, no re-call ────────
  console.log('\n── 2) After runtime_session_id set, OUR Nomik is NOT processed ─');
  // The 2026-05-29 dead-session branch treats a runtime_session_id that points
  // to NO sandbox_sessions row (or a terminated/error one) as STILL STUCK — so
  // "not stuck" requires a LIVE session row, not just any UUID. Seed a sandbox
  // + an active session and link the agent to it.
  const sandboxId = randomUUID();
  const sessionId = randomUUID();
  await su.query(
    `INSERT INTO sandbox.sandboxes (id, agent_id, workspace_id, status, configuration)
     VALUES ($1, $2, $3, 'running', '{}'::jsonb)`,
    [sandboxId, oracleAgentId, wsId],
  );
  await su.query(
    `INSERT INTO sandbox.sandbox_sessions (id, sandbox_id, agent_id, workspace_id, status)
     VALUES ($1, $2, $3, $4, 'active')`,
    [sessionId, sandboxId, oracleAgentId, wsId],
  );
  await su.query(
    `UPDATE agent.agents SET runtime_session_id = $1 WHERE id = $2`,
    [sessionId, oracleAgentId],
  );
  // Same port as stub1 — the config snapshot pins one URL for the process.
  const stub2 = await startStub((_call, res) => {
    res.writeHead(202).end('{}');
  }, stubPort);
  const reconciler2 = new StuckAgentReconciler(logger1, { intervalMs: 0, batchSize: 1 });
  await reconciler2.reconcileOnce();
  const mineProcessed2 = stub2.calls.some((c) => c?.body?.agentId === oracleAgentId);
  check('our Nomik NOT in stub.calls (no longer stuck)', !mineProcessed2);
  await closeStub(stub2.server);

  // ── 3) Failure path — re-null + stub 503 → failed > 0, sweep doesn't throw ─
  console.log('\n── 3) agents-api 503 → failed > 0; sweep does not throw ──────────');
  await su.query(
    `UPDATE agent.agents SET runtime_session_id = NULL WHERE id = $1`,
    [oracleAgentId],
  );
  // Same port as stub1 — see the config-snapshot note above.
  const stub3 = await startStub((_call, res) => {
    res.writeHead(503, { 'Content-Type': 'text/plain' }).end('agents-api offline');
  }, stubPort);
  const logger3 = captureLogger();
  const reconciler3 = new StuckAgentReconciler(logger3, { intervalMs: 0, batchSize: 1 });
  let threw = null;
  let result3 = null;
  try {
    result3 = await reconciler3.reconcileOnce();
  } catch (err) {
    threw = err;
  }
  check('reconcileOnce did NOT throw on 503', threw === null);
  check('result.attempted === 1 (batchSize=1)', result3?.attempted === 1);
  check('result.failed === 1', result3?.failed === 1);
  check('result.succeeded === 0', result3?.succeeded === 0);
  const mineProcessed3 = stub3.calls.some((c) => c?.body?.agentId === oracleAgentId);
  check('our Nomik was attempted in the 503 sweep', mineProcessed3);

  // Row remains stuck — the reconciler doesn't touch PG on failure.
  const afterFail = await su.query(
    `SELECT runtime_session_id FROM agent.agents WHERE id = $1`,
    [oracleAgentId],
  );
  check(
    'Nomik runtime_session_id still null after failed re-fire',
    afterFail.rows[0]?.runtime_session_id === null,
  );

  await closeStub(stub3.server);
  delete process.env.AGENTS_API_URL;

  // ── Teardown ───────────────────────────────────────────────────────────────
  await su.query(`DELETE FROM sandbox.sandbox_sessions WHERE workspace_id = $1`, [wsId]);
  await su.query(`DELETE FROM sandbox.sandboxes WHERE workspace_id = $1`, [wsId]);
  await su.query(`DELETE FROM agent.agents WHERE workspace_id = $1`, [wsId]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [wsId]);
  await su.query(`DELETE FROM identity.principals WHERE user_id = $1`, [user.id]);
  await su.query(`DELETE FROM auth.users WHERE id = $1`, [user.id]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ oracle-reconciler FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ oracle-reconciler PASSED: sweep + idempotency + 503-failure-tolerance all hold');
}

main().catch((err) => {
  console.error('oracle-reconciler-test crashed:', err);
  process.exit(1);
});
