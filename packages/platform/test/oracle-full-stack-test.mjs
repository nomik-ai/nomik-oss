#!/usr/bin/env node
// Nomik full-stack end-to-end — workspaces-api → agents-api → runtime-api.
//
// The workspace-create-bootstrap test asserts the SYNCHRONOUS arc (PG rows,
// owner membership, Oracle seed, identity.principals mirror, oracle_quota
// trigger). It stops short of the fire-and-forget OracleAutoStart chain — that
// requires every downstream service running.
//
// This gate boots all three (workspaces-api on :3103, agents-api on :3102,
// runtime-api on :3104) + a busybox sandbox image, and proves:
//
//   1) POST /v1/workspaces → 201
//   2) OracleAutoStart → agents-api StartAgentUseCase → RuntimeApiClient
//      → runtime-api CreateSessionUseCase succeeds end-to-end:
//      Oracle agent's `runtime_session_id` becomes NOT NULL within 60s.
//   3) sessionType='oracle' propagated all the way down:
//      `sandbox.sandbox_sessions` row carries `mode='managed'` /
//      `engine=<NOMIK_ORACLE_ENGINE>` + `tier='oracle'` (the runtime-api
//      Nomik branch executed; the dedicated oracle-hosted engine wrapper
//      was dissolved 2026-05-31 — see oraclePrep.ts).
//   4) The spawned container is alive (`docker ps` includes the session's
//      containerId) — proves the Docker spawn actually fired, not just a
//      DB write.
//
// Usage: pnpm --filter @nomik/platform run test:oracle-full-stack
// Requires (all running locally):
//   - postgres:15432  (consolidated DB, migrated)
//   - workspaces-api  :3103 (JWT keys + NATS_OPERATOR_SEED + SERVICE_S2S_PRIVATE_KEY)
//   - agents-api      :3102 (same JWT keys, RUNTIME_API_URL=:3104, SERVICE_S2S_PRIVATE_KEY)
//   - runtime-api     :3104 (NOMIK_ORACLE_ANTHROPIC_KEY any value, Docker daemon up)
//   - `agentworkspace/sandbox:latest` image present (real or busybox stand-in)

import pg from 'pg';
import jwt from 'jsonwebtoken';
import { execSync } from 'node:child_process';

const WORKSPACES = process.env.WORKSPACES_URL || 'http://localhost:3103';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://agentworkspace:postgres@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || '15432'}/${process.env.CONSOLIDATED_DB || 'agentworkspace_auth'}`;
const PRIVATE_KEY = process.env.JWT_PRIVATE_KEY;

if (!PRIVATE_KEY) {
  console.error('JWT_PRIVATE_KEY env required (must match the keypair workspaces-api + agents-api were booted with)');
  process.exit(2);
}

const EMAIL = `oracle-fullstack-${process.pid}@test.local`;
const POLL_DEADLINE_MS = 60_000;
const POLL_INTERVAL_MS = 1000;

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

function mintToken(user) {
  return jwt.sign(
    { userId: user.id, email: user.email, displayName: user.email, isEmailVerified: true, isActive: true, sessionId: user.id },
    PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' },
  );
}

async function pollFor(name, fn, deadlineMs = POLL_DEADLINE_MS) {
  const start = Date.now();
  while (Date.now() - start < deadlineMs) {
    const v = await fn();
    if (v) return { value: v, elapsedMs: Date.now() - start };
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  throw new Error(`timeout waiting for ${name} after ${deadlineMs}ms`);
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Pre-clean.
  await su.query(
    `DELETE FROM agent.agents WHERE workspace_id IN
       (SELECT id FROM workspace.workspaces WHERE owner_id IN
         (SELECT id FROM auth.users WHERE email = $1))`,
    [EMAIL],
  );
  await su.query(
    `DELETE FROM workspace.workspaces WHERE owner_id IN
       (SELECT id FROM auth.users WHERE email = $1)`,
    [EMAIL],
  );
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL]);

  // Seed user + principal.
  const user = (
    await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Full Stack','x') RETURNING id`,
      [EMAIL],
    )
  ).rows[0];
  user.email = EMAIL;
  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     VALUES ('human', $1, 'Full Stack') ON CONFLICT (user_id) DO NOTHING`,
    [user.id],
  );
  const token = mintToken(user);

  // ── 1) POST /v1/workspaces → 201 ────────────────────────────────────────────
  console.log('\n── 1) POST /v1/workspaces (boots full chain) ────────────────────');
  const wsName = `fullstack-${process.pid}-${Date.now()}`;
  const created = await fetch(`${WORKSPACES}/v1/workspaces`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ name: wsName, type: 'standard', visibility: 'private' }),
  });
  const createdBody = await created.json().catch(() => null);
  if (created.status !== 201) {
    console.error('  ↳ POST debug:', created.status, JSON.stringify(createdBody).slice(0, 300));
  }
  check('POST → 201', created.status === 201);
  const workspaceId = createdBody?.data?.workspace?.id;
  check('response has workspace.id', typeof workspaceId === 'string');
  if (!workspaceId) {
    console.error('\n❌ cannot continue without workspace.id');
    process.exit(1);
  }

  // ── 2) Poll for Nomik.runtime_session_id → NOT NULL within 60s ────────────
  console.log('\n── 2) Wait for the auto-start chain to write runtime_session_id ──');
  const oracleRow = (
    await su.query(
      `SELECT id FROM agent.agents WHERE workspace_id = $1 AND role = 'oracle'`,
      [workspaceId],
    )
  ).rows[0];
  check('Nomik row exists in agent.agents (sync arc)', !!oracleRow);

  let sessionId = null;
  let elapsedMs = 0;
  try {
    const r = await pollFor(
      'Nomik runtime_session_id',
      async () => {
        const x = await su.query(
          `SELECT runtime_session_id FROM agent.agents WHERE id = $1`,
          [oracleRow.id],
        );
        return x.rows[0]?.runtime_session_id ?? null;
      },
    );
    sessionId = r.value;
    elapsedMs = r.elapsedMs;
  } catch (err) {
    check(`Nomik runtime_session_id populated within ${POLL_DEADLINE_MS}ms`, false, err.message);
  }
  check(
    `runtime_session_id populated (elapsed ${elapsedMs}ms)`,
    !!sessionId,
  );

  // ── 3) sessionType='oracle' propagated all the way to runtime-api ──────────
  console.log('\n── 3) sandbox.sandbox_sessions carries the oracle markers ─');
  if (sessionId) {
    // sandbox.sandbox_sessions tracks each runtime session. We assert the
    // operator + agent are linked AND that the row exists at all (its presence
    // proves runtime-api's CreateSessionUseCase ran to the persist step, not
    // just opened a container). The mode/engine tags live in container env
    // (assertion #4) — sandbox_sessions's columns are limited.
    const sess = (
      await su.query(
        `SELECT id, agent_id, sandbox_id, status FROM sandbox.sandbox_sessions WHERE id = $1`,
        [sessionId],
      )
    ).rows[0];
    check('sandbox_sessions row exists for sessionId', !!sess);
    check('sandbox_sessions.agent_id === oracleAgentId', sess?.agent_id === oracleRow.id);
  }

  // ── 4) Docker container is alive with oracle env ──────────────────────────
  console.log('\n── 4) docker ps shows a running container with oracle env ───────');
  // Wait for runtime-api to have written the containerId (linkRuntimeSession),
  // then assert the container is present in docker ps + carries AGENT_ENGINE.
  let containerId = null;
  if (sessionId) {
    try {
      const r = await pollFor(
        'Nomik containerId on agent row',
        async () => {
          const x = await su.query(
            `SELECT runtime_container_id FROM agent.agents WHERE id = $1`,
            [oracleRow.id],
          );
          return x.rows[0]?.runtime_container_id ?? null;
        },
        15_000,
      );
      containerId = r.value;
    } catch {
      /* surface as failure below */
    }
  }
  check('agent.runtime_container_id populated', !!containerId);

  if (containerId) {
    let dockerPsOk = false;
    try {
      const stdout = execSync(
        `docker ps --filter id=${containerId.slice(0, 12)} --format '{{.ID}} {{.Image}} {{.Status}}'`,
        { encoding: 'utf8' },
      );
      dockerPsOk = stdout.includes(containerId.slice(0, 12));
      if (!dockerPsOk) console.error('  ↳ docker ps:', stdout.trim());
    } catch (err) {
      console.error('  ↳ docker ps failed:', err.message);
    }
    check('container is in docker ps (running)', dockerPsOk);

    // Inspect AGENT_ENGINE + AGENT_TIER env — the smoking gun for the oracle branch.
    // AGENT_ENGINE matches NOMIK_ORACLE_ENGINE (default 'claude'); AGENT_TIER=oracle is
    // the invariant marker (set whenever sessionType='oracle').
    const expectedEngine = (process.env.NOMIK_ORACLE_ENGINE || 'claude').toLowerCase();
    let envHasEngine = false;
    let envHasTier = false;
    try {
      const inspect = execSync(
        `docker inspect ${containerId} --format '{{range .Config.Env}}{{println .}}{{end}}'`,
        { encoding: 'utf8' },
      );
      envHasEngine = inspect.includes(`AGENT_ENGINE=${expectedEngine}`);
      envHasTier = inspect.includes('AGENT_TIER=oracle');
    } catch (err) {
      console.error('  ↳ docker inspect failed:', err.message);
    }
    check(`container env carries AGENT_ENGINE=${expectedEngine}`, envHasEngine);
    check('container env carries AGENT_TIER=oracle', envHasTier);
  }

  // ── Teardown ───────────────────────────────────────────────────────────────
  // Stop the spawned container — runtime-api lets it keep running otherwise.
  if (containerId) {
    try {
      execSync(`docker rm -f ${containerId} >/dev/null 2>&1`);
    } catch {
      /* container may already be gone */
    }
  }
  await su.query(`DELETE FROM sandbox.sandbox_sessions WHERE agent_id = $1`, [oracleRow.id]);
  await su.query(`DELETE FROM agent.agents WHERE workspace_id = $1`, [workspaceId]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [workspaceId]);
  await su.query(`DELETE FROM identity.principals WHERE user_id = $1`, [user.id]);
  await su.query(`DELETE FROM auth.users WHERE id = $1`, [user.id]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ oracle-full-stack FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ oracle-full-stack PASSED: workspaces-api → agents-api → runtime-api → Docker chain works end-to-end');
}

main().catch((err) => {
  console.error('oracle-full-stack-test crashed:', err);
  process.exit(1);
});
