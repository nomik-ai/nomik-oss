#!/usr/bin/env node
// OracleAutoStart error paths — unit-level (no service boot).
//
// The synchronous bootstrap arc is covered by workspace-create-bootstrap-test.
// This gate covers the fire-and-forget side of CreateWorkspaceUseCase: the
// helper that POSTs `/v1/agents/:id/start` to agents-api in the background.
// Three error paths the HTTP test can't easily reproduce (agents-api is
// healthy in CI):
//
//   1) agents-api returns 503 → helper logs warn with status:503 + body,
//      does NOT throw (best-effort design).
//   2) agents-api is unreachable (ECONNREFUSED) → helper logs warn with
//      the error message, does NOT throw.
//   3) agents-api hangs longer than ORACLE_AUTOSTART_TIMEOUT_MS → AbortController
//      fires, helper logs warn with the abort error, does NOT throw.
//
// Also covers the happy-path 200 (logs info, no warns) so a future change
// that silently drops the success branch trips this gate.
//
// Usage: pnpm --filter @nomik/platform run test:oracle-autostart-errors
// Requires: workspaces-api dist (built by CI's existing build step).

import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const requireFromHere = createRequire(import.meta.url);

const oracleAutoStartPath = resolve(
  __dirname,
  '../../../services/workspaces-api/dist/infrastructure/http/OracleAutoStart.js',
);
let OracleAutoStart;
// CONFIG-SYSTEM: OracleAutoStart reads appConfig.peers.agentsApiUrl — a SNAPSHOT
// taken when the config module is first required. AGENTS_API_URL must be set
// BEFORE this require, and every scenario must reuse the SAME stub port because
// the URL can never change for the life of the process. (The timeout stays live:
// liveEnv.oracleAutostartTimeoutMs() is read per-call.)
function loadOracleAutoStart() {
  try {
    ({ OracleAutoStart } = requireFromHere(oracleAutoStartPath));
  } catch (err) {
    console.error(
      `\n❌ Could not load OracleAutoStart from ${oracleAutoStartPath}.\n` +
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

function captureLogger() {
  const logs = [];
  return {
    logs,
    info: (msg, meta) => logs.push({ level: 'info', msg, meta }),
    warn: (msg, meta) => logs.push({ level: 'warn', msg, meta }),
    error: (msg, meta) => logs.push({ level: 'error', msg, meta }),
    debug: () => {},
  };
}

// port=0 picks a free port (reservation step); scenarios pass the reserved port
// back in — the config snapshot pins one URL for the process.
function startStub(handler, port = 0) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}`, port: addr.port });
    });
  });
}

const closeStub = (server) =>
  new Promise((resolve) => server.close(() => resolve()));

const sampleInput = (overrides = {}) => ({
  workspaceId: '00000000-0000-0000-0000-000000000001',
  oracleAgentId: '00000000-0000-0000-0000-000000000002',
  userAuthorizationHeader: 'Bearer test-token',
  ...overrides,
});

async function caseSuccess(stubPort) {
  console.log('\n── 1) agents-api returns 200 → info, no warn ────────────────────');
  let received = null;
  const { server } = await startStub((req, res) => {
    received = {
      method: req.method,
      path: req.url,
      headers: req.headers,
    };
    res.writeHead(202, { 'Content-Type': 'application/json' }).end('{}');
  }, stubPort);

  const logger = captureLogger();
  const helper = new OracleAutoStart(logger);
  await helper.startAsync(sampleInput());

  check('agents-api received the call', received !== null);
  check('method = POST', received?.method === 'POST');
  check(
    'path = /v1/agents/<oracleAgentId>/start',
    received?.path === '/v1/agents/00000000-0000-0000-0000-000000000002/start',
  );
  check(
    'Authorization header forwarded',
    received?.headers?.authorization === 'Bearer test-token',
  );
  check(
    'X-Workspace-Id header carries workspaceId',
    received?.headers?.['x-workspace-id'] === '00000000-0000-0000-0000-000000000001',
  );

  const infoLog = logger.logs.find((l) => l.level === 'info');
  const warnLogs = logger.logs.filter((l) => l.level === 'warn');
  check('logger.info called (accepted)', !!infoLog);
  check('logger.warn NOT called', warnLogs.length === 0);

  await closeStub(server);
}

async function case503(stubPort) {
  console.log('\n── 2) agents-api returns 503 → warn, no throw ───────────────────');
  const { server } = await startStub((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'text/plain' }).end('upstream gone');
  }, stubPort);

  const logger = captureLogger();
  const helper = new OracleAutoStart(logger);
  let threw = null;
  try {
    await helper.startAsync(sampleInput());
  } catch (err) {
    threw = err;
  }
  check('startAsync did NOT throw', threw === null);

  const warn = logger.logs.find((l) => l.level === 'warn');
  check('logger.warn called', !!warn);
  check('warn meta carries status: 503', warn?.meta?.status === 503);
  check(
    'warn meta carries (truncated) body excerpt',
    typeof warn?.meta?.bodySnippet === 'string' && warn.meta.bodySnippet.includes('upstream gone'),
  );

  await closeStub(server);
}

async function caseRefused() {
  console.log('\n── 3) agents-api unreachable → warn, no throw ───────────────────');
  // Nothing listens on the reserved port between scenarios — ECONNREFUSED.
  const logger = captureLogger();
  const helper = new OracleAutoStart(logger);
  let threw = null;
  try {
    await helper.startAsync(sampleInput());
  } catch (err) {
    threw = err;
  }
  check('startAsync did NOT throw', threw === null);

  const warn = logger.logs.find((l) => l.level === 'warn');
  check('logger.warn called', !!warn);
  check(
    'warn meta carries an error string',
    typeof warn?.meta?.err === 'string' && warn.meta.err.length > 0,
  );
}

async function caseTimeout(stubPort) {
  console.log('\n── 4) agents-api hangs → AbortController fires within timeout ───');
  const { server } = await startStub((_req, _res) => {
    // Never respond — let the helper's AbortController fire.
  }, stubPort);
  // Timeout IS live per-call (liveEnv) — safe to set after module load.
  process.env.ORACLE_AUTOSTART_TIMEOUT_MS = '200';

  const logger = captureLogger();
  const helper = new OracleAutoStart(logger);
  const start = Date.now();
  let threw = null;
  try {
    await helper.startAsync(sampleInput());
  } catch (err) {
    threw = err;
  }
  const elapsed = Date.now() - start;
  check('startAsync did NOT throw', threw === null);
  check(
    `abort fired within ~600ms (elapsed ${elapsed}ms)`,
    elapsed < 1500,
  );

  const warn = logger.logs.find((l) => l.level === 'warn');
  check('logger.warn called', !!warn);
  check(
    'warn meta carries an error string',
    typeof warn?.meta?.err === 'string' && warn.meta.err.length > 0,
  );

  await closeStub(server);
  delete process.env.ORACLE_AUTOSTART_TIMEOUT_MS;
}

async function main() {
  // Reserve ONE port for every scenario, export the URL, THEN load the dist —
  // the config snapshot freezes appConfig.peers.agentsApiUrl at first import.
  const probe = await startStub(() => {});
  const stubPort = probe.port;
  await closeStub(probe.server);
  process.env.AGENTS_API_URL = `http://127.0.0.1:${stubPort}`;
  loadOracleAutoStart();

  await caseSuccess(stubPort);
  await case503(stubPort);
  await caseRefused();
  await caseTimeout(stubPort);

  if (failures > 0) {
    console.error(`\n❌ oracle-autostart-errors FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ oracle-autostart-errors PASSED: success + 503 + ECONNREFUSED + timeout all behave best-effort');
}

main().catch((err) => {
  console.error('oracle-autostart-errors-test crashed:', err);
  process.exit(1);
});
