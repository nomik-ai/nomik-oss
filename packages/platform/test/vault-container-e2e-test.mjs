#!/usr/bin/env node
// Vault → runtime-api → live container env-var injection e2e gate.
//
// What this proves (the half NOT covered by services/workspaces-api/test/
// connectors-test.ts — which locks the controller→vault write path):
//   1. WorkspaceVaultReader reads workspace.connector_binding, finds the
//      active api_key binding, looks up workspace.vault_secrets by key_name.
//   2. decryptSecret(ciphertext, workspaceId) round-trips (AAD-bound).
//      Cross-tenant copies of the row CANNOT decrypt — proven separately by
//      test:vault-crypto.
//   3. extractApiKey unwraps the JSON `{ apiKey: '...' }` payload shape.
//   4. CreateSessionUseCase.buildContainerEnvironment threads the plaintext
//      into the docker-run `Env` array as ANTHROPIC_API_KEY.
//   5. The spawned container actually receives that env var (verified via
//      `docker exec <container> sh -c 'echo $ANTHROPIC_API_KEY'`).
//
// Seed strategy: write the prerequisite rows (user, principal, workspace,
// member, vault_secrets, connector_binding, agent.agents) DIRECTLY via the
// superuser connection. We don't drive the workspaces-api half because:
//   - connectors-test.ts already covers it (65 checks across 13 scenarios).
//   - Skipping it lets this test run with no fetch stubbing — the D57 live-
//     validate is bypassed by going straight to PG.
//
// Image requirement: `agentworkspace/sandbox:latest` must exist locally. In
// CI a minimal busybox-based image is built ahead of this step and tagged
// with that name; locally the real agent-runtime image is already there
// from `docker build -f infra/docker/Dockerfile.sandbox -t agentworkspace/sandbox .`.
// The test only needs the container to stay alive long enough for one
// `docker exec` — the heavy agent-worker bring-up is not exercised here.
//
// Usage: pnpm --filter @nomik/platform run test:vault-container-e2e
// Env required:
//   JWT_PRIVATE_KEY      — PEM; the runtime-api process must have been booted
//                          with the matching JWT_PUBLIC_KEY.
//   SUPERUSER_DATABASE_URL — seed/teardown (defaults to local).
//   RUNTIME_URL          — runtime-api base (default http://localhost:3104).

import pg from 'pg';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { execSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  encryptSecret,
  generateAccount,
  getTierLimits,
} from '../dist/index.js';
// NatsAccountPusher lives in workspaces-api (not @nomik/platform) — mirrors
// runtime-cross-tenant-channels-test.mjs:56 which loads it from the same
// compiled location. Requires `pnpm --filter @agentworkspace/workspaces-api run build`
// (CI runs this for sibling tests; locally tsx --watch keeps dist hot).
import { NatsAccountPusher } from '../../../services/workspaces-api/dist/infrastructure/nats/NatsAccountPusher.js';

// Auto-load both NATS seeds from the dev-default location so the test works
// against `pnpm dev` without manual env wiring. CI sets these explicitly via
// the nats-bootstrap step. Matches the pattern in runtime-cross-tenant-channels-test.mjs.
const __dirname = dirname(fileURLToPath(import.meta.url));
function loadSeed(envVar, fileName) {
  if (process.env[envVar]) return;
  const p = resolve(__dirname, '../../../infra/nats', fileName);
  if (existsSync(p)) process.env[envVar] = readFileSync(p, 'utf8').trim();
}
loadSeed('NATS_OPERATOR_SEED', 'operator.seed');
loadSeed('NATS_SYS_ACCOUNT_SEED', 'sys.seed');

const RUNTIME = process.env.RUNTIME_URL || 'http://localhost:3104';
const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';
const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://agentworkspace:postgres@${HOST}:${PG_PORT}/${DB}`;
const PRIVATE_KEY = process.env.JWT_PRIVATE_KEY;

if (!PRIVATE_KEY) {
  console.error('JWT_PRIVATE_KEY env required (same keypair runtime-api was booted with)');
  process.exit(2);
}

// Random UUIDs per run — sandboxSessions etc. validate v4 strictly; hand-crafted
// constants like 'cccc9999-…' fail the version-bit check at the controller layer.
// Random ids also avoid contention with parallel CI runs of this same gate.
const WS = crypto.randomUUID();
const AGENT = crypto.randomUUID();
const EMAIL = `vault-e2e-${Date.now()}@test.local`;

// Stamp the test payload with a high-entropy fingerprint so the env-var check
// can't be satisfied by something residual on the container/image.
const FP = crypto.randomBytes(6).toString('hex'); // 12 hex chars
const TEST_KEY = `sk-ant-fake-vault-e2e-${FP}-` + 'X'.repeat(60); // 109 chars total

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

const sh = (cmd) => {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return '';
  }
};

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // ─── Teardown any prior fixture leftovers ──────────────────────────────
  await su.query(`DELETE FROM agent.agents WHERE id = $1`, [AGENT]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL]);

  // ─── Seed user + principal + workspace + membership ────────────────────
  await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,$1,'x')`,
    [EMAIL],
  );
  const userId = (await su.query(`SELECT id FROM auth.users WHERE email=$1`, [EMAIL])).rows[0].id;

  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     VALUES ('human', $1, 'Vault E2E')
     ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name`,
    [userId],
  );
  const principalId = (await su.query(
    `SELECT id FROM identity.principals WHERE user_id=$1`, [userId]
  )).rows[0].id;

  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,$2,$3)`,
    [WS, 'vault-e2e-ws', userId],
  );
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);

  // ─── Mint + push the workspace's NATS account ─────────────────────────
  // runtime-api's CreateSessionUseCase mints per-principal NATS creds at
  // session-create time, and the broker rejects them with AUTHORIZATION_VIOLATION
  // unless the workspace's account JWT has been pushed via $SYS.REQ.CLAIMS.UPDATE.
  // workspaces-api does this at workspace-create on the HTTP path; here we
  // seeded the workspace directly, so we replicate that step. Mirrors the
  // `ensureWorkspaceWithNatsAccount` helper in runtime-cross-tenant-channels-test.mjs.
  if (!process.env.NATS_OPERATOR_SEED) {
    console.error('NATS_OPERATOR_SEED required (set or place infra/nats/operator.seed). Skipping live e2e.');
    process.exit(2);
  }
  const account = await generateAccount(process.env.NATS_OPERATOR_SEED, WS, {
    limits: getTierLimits('free'),
  });
  const seedCiphertext = encryptSecret(account.seed, WS);
  await su.query(
    `UPDATE workspace.workspaces
        SET nats_account_public_key      = $1,
            nats_account_jwt             = $2,
            nats_account_seed_ciphertext = $3
        WHERE id = $4`,
    [account.publicKey, account.jwt, seedCiphertext, WS],
  );
  const pusher = new NatsAccountPusher(null, NATS_URL, {
    systemAccountSeed: process.env.NATS_SYS_ACCOUNT_SEED,
  });
  await pusher.pushOne(account.jwt, WS);

  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
     VALUES ($1,$2,'owner')
     ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
    [WS, principalId],
  );

  // ─── Seed vault_secrets with REAL encryptSecret ciphertext ─────────────
  // Same payload shape as the paste flow: JSON-encoded `{ apiKey: '...' }`,
  // AAD-bound to workspaceId. WorkspaceVaultReader.extractApiKey unwraps the
  // JSON; the unwrapped value lands in $ANTHROPIC_API_KEY.
  const bindingId = crypto.randomUUID();
  const keyName = `connector:anthropic:${bindingId}`;
  const wireSecret = JSON.stringify({ apiKey: TEST_KEY });
  const ciphertext = encryptSecret(wireSecret, WS);

  await su.query(
    `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext, created_by_principal_id)
     VALUES ($1, $2, $3, $4)`,
    [WS, keyName, ciphertext, principalId],
  );
  await su.query(
    `INSERT INTO workspace.connector_binding
       (id, workspace_id, kind, auth_mode, status, credentials_vault_ref, created_by_principal_id, last_validated_at)
     VALUES ($1, $2, 'anthropic', 'api_key', 'active', $3, $4, now())`,
    [bindingId, WS, keyName, principalId],
  );

  // ─── Seed agent.agents (engine=claude so the worker reads ANTHROPIC_API_KEY) ─
  await su.query(
    `INSERT INTO agent.agents (id, workspace_id, owner_id, name, type, status, engine, model)
     VALUES ($1, $2, $3, 'vault-e2e-agent', 'assistant', 'active', 'claude', 'claude-haiku-4-5-20251001')`,
    [AGENT, WS, userId],
  );

  // The agent's identity principal — runtime-api's AGENT_WORKSPACE_RESOLVER
  // expects this row to exist (it's used downstream by the chat/auth surface,
  // not directly by session creation; seed for completeness).
  await su.query(
    `INSERT INTO identity.principals (type, agent_id, display_name)
     VALUES ('agent', $1, 'vault-e2e-agent-principal')
     ON CONFLICT (agent_id) WHERE agent_id IS NOT NULL DO UPDATE SET display_name = EXCLUDED.display_name`,
    [AGENT],
  );

  // ─── Mint user JWT (runtime-api was booted with the matching public key) ─
  const token = jwt.sign(
    // sessionId mirrors the real JwtTokenService token shape — verifyJwt now
    // rejects tokens carrying neither sessionId nor jti (revocation-by-omission).
    { userId, email: EMAIL, displayName: 'Vault E2E', isActive: true, isEmailVerified: true, sessionId: crypto.randomUUID() },
    PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' },
  );

  // ─── POST runtime-api to spawn the session ─────────────────────────────
  console.log(`\nT — POST ${RUNTIME}/api/sandbox/sessions`);
  const r = await fetch(`${RUNTIME}/api/sandbox/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Workspace-Id': WS,
    },
    body: JSON.stringify({
      agentId: AGENT,
      workspaceId: WS,
      userId,
      autonomous: true,
      sessionType: 'fleet',
    }),
  });
  const sessionBody = await r.text();
  check('session POST → 2xx', r.status >= 200 && r.status < 300, `status=${r.status} body=${sessionBody.slice(0, 300)}`);

  // ─── Find the spawned container ────────────────────────────────────────
  // The runtime-api spawns containers via dockerode; we identify ours by the
  // AGENT_ID env var (set on every sandbox container).
  let container = '';
  for (let i = 0; i < 30; i++) {
    const candidates = sh(`docker ps --format '{{.Names}}' --filter 'name=sandbox-'`).split('\n').filter(Boolean);
    for (const c of candidates) {
      const agentEnv = sh(`docker exec ${c} sh -c 'echo "$AGENT_ID"' 2>/dev/null`);
      if (agentEnv === AGENT) { container = c; break; }
    }
    if (container) break;
    await new Promise((res) => setTimeout(res, 1000));
  }
  check('sandbox container exists for the seeded agent', !!container, `agent=${AGENT}`);

  if (container) {
    // ─── Verify ANTHROPIC_API_KEY is the decrypted key ───────────────────
    const envKey = sh(`docker exec ${container} sh -c 'echo "$ANTHROPIC_API_KEY"'`);
    check('ANTHROPIC_API_KEY env var is non-empty', envKey.length > 0);
    check('ANTHROPIC_API_KEY starts with sk-ant-', envKey.startsWith('sk-ant-'),
      `got=${envKey ? '…' + envKey.slice(-12) : '(empty)'}`);
    check('ANTHROPIC_API_KEY contains the seeded fingerprint',
      envKey.includes(FP),
      `got=…${envKey.slice(-20)} expected fingerprint=${FP}`);
    check('ANTHROPIC_API_KEY equals the seeded key (full round-trip)',
      envKey === TEST_KEY);

    // ─── Sanity: workspace/operator context also threaded ──────────────
    const wsEnv = sh(`docker exec ${container} sh -c 'echo "$WORKSPACE_ID"'`);
    check('WORKSPACE_ID env matches seeded workspace', wsEnv === WS);
    // OPERATOR_USER_ID carries the unified PRINCIPAL id (the discriminated
    // {human|agent} identity used by SandboxSessionController +
    // CreateSessionUseCase) — NOT the auth.users.id. For a human caller the
    // principal id = identity.principals.id, the row we seeded above.
    const opEnv = sh(`docker exec ${container} sh -c 'echo "$OPERATOR_USER_ID"'`);
    check('OPERATOR_USER_ID env matches seeded principal', opEnv === principalId);

    // ─── Cleanup the container so a re-run doesn't hit the per-agent
    //     uniqueness constraint or leak processes between test runs.
    sh(`docker rm -f ${container} >/dev/null 2>&1`);
  }

  // ─── Teardown DB ───────────────────────────────────────────────────────
  await su.query(`DELETE FROM agent.agents WHERE id = $1`, [AGENT]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.query(`DELETE FROM identity.principals WHERE user_id = $1 OR agent_id = $2`, [userId, AGENT]);
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL]);
  await su.end();

  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('fatal:', e);
  process.exit(2);
});
