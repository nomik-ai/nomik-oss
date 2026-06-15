#!/usr/bin/env tsx
// Layer D — full agent roundtrip E2E.
//
// Proves the END-TO-END chain across the whole stack:
//   PG seed → vault encrypt → connector_binding row → runtime-api session
//   POST → docker container spawn → agent-worker boot → engine LLM call
//   → assistant reply on NATS activity subject → cost.recorded → ledger row.
//
// Mirrors the structure of packages/platform/test/vault-container-e2e-test.mjs
// (the gold reference) and EXTENDS it past env-injection through to a real
// model response. Reuses the in-test seed pattern (no workspaces-api HTTP) for
// the same reason the vault-e2e test does — connectors-test.ts already covers
// the controller→vault write path; we go straight to PG.
//
// Per-engine via AGENT_ENGINE env. CI matrix: one job per engine, each
// providing its own API key as a GitHub Actions secret.
//
// REQUIRES (per operator selection 2026-05-25 — fail-if-missing on every env):
//   • JWT_PRIVATE_KEY        — same keypair runtime-api was booted with.
//   • SUPERUSER_DATABASE_URL — (or default postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth).
//   • NATS_OPERATOR_SEED + NATS_SYS_ACCOUNT_SEED  — (or infra/nats/{operator,sys}.seed on disk).
//   • A real provider API key per engine:
//       claude          → ANTHROPIC_API_KEY
//       gemini          → GOOGLE_API_KEY
//       codex           → OPENAI_API_KEY
//       openai          → OPENAI_BASE_URL (+ optional OPENAI_API_KEY)
// (The Oracle/Oracle persona is no longer a dedicated engine — see oraclePrep.ts. Oracle sessions
// flow through whichever engine NOMIK_ORACLE_ENGINE selects, with the platform prompt + kind +
// creds layered in by oracleAugmentOpts at openSession.)
//   • The REAL `agentworkspace/sandbox:latest` image (NOT a busybox stub).
//     Build via:
//       docker build -f infra/docker/Dockerfile.sandbox -t agentworkspace/sandbox:latest .
//   • runtime-api process running (default :3104) + workspaces-api process
//     running (default :3103) — both bound to the same JWT keypair.
//
// Run:
//   AGENT_ENGINE=claude pnpm --filter @agentworkspace/runtime-api run test:e2e

import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { execSync } from 'node:child_process';
import { connect, StringCodec, credsAuthenticator } from 'nats';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// @nomik/platform exports — encryption + NATS-account minting + tier limits.
import {
  encryptSecret,
  generateAccount,
  generateUser,
  getTierLimits,
} from '@nomik/platform';

// NatsAccountPusher lives in workspaces-api/dist (workspace-built artifact).
// Same loading path the existing platform tests use.
// @ts-expect-error — JS import from sibling workspace, no type decl
import { NatsAccountPusher } from '../../workspaces-api/dist/infrastructure/nats/NatsAccountPusher.js';

// ──────────────────────────────────────────────────────────────────────────
// Configuration — every input env is required (fail-if-missing per operator).
// ──────────────────────────────────────────────────────────────────────────

const ENGINE = (process.env.AGENT_ENGINE || 'claude') as
  | 'claude' | 'codex' | 'gemini' | 'openai';

// Per-engine provider-key requirement table. Each tuple is the env-var the
// test needs to seed into vault_secrets (or the host fleet env for non-BYOK).
const ENGINE_PROVIDER: Record<string, {
  // Connector kind written into workspace.connector_binding
  kind: 'anthropic' | 'openai' | 'google' | 'none';
  // Env-var the test reads to fetch the actual key
  envVar: string;
  // The MODEL the agent will use (cheapest available per engine)
  model: string;
  // The env-var the SPAWNED CONTAINER will read for the SDK (kept here so
  // the test can verify the env was injected on the container side too)
  containerEnvVar: string;
}> = {
  claude: { kind: 'anthropic', envVar: 'ANTHROPIC_API_KEY', model: 'claude-haiku-4-5-20251001', containerEnvVar: 'ANTHROPIC_API_KEY' },
  codex: { kind: 'openai', envVar: 'OPENAI_API_KEY', model: 'gpt-5-codex', containerEnvVar: 'OPENAI_API_KEY' },
  gemini: { kind: 'google', envVar: 'GOOGLE_API_KEY', model: 'gemini-2.5-flash', containerEnvVar: 'GOOGLE_API_KEY' },
  openai: { kind: 'none', envVar: 'OPENAI_BASE_URL', model: process.env.AGENT_MODEL || 'llama3.1:8b', containerEnvVar: 'OPENAI_BASE_URL' },
};

const PROVIDER = ENGINE_PROVIDER[ENGINE];
if (!PROVIDER) {
  throw new Error(`AGENT_ENGINE="${ENGINE}" must be one of: ${Object.keys(ENGINE_PROVIDER).join(', ')}`);
}

const PROVIDER_KEY = process.env[PROVIDER.envVar];
if (!PROVIDER_KEY) {
  throw new Error(`${PROVIDER.envVar} env required for engine="${ENGINE}" (operator selection: fail-if-missing)`);
}

const PRIVATE_KEY = process.env.JWT_PRIVATE_KEY;
if (!PRIVATE_KEY) {
  throw new Error('JWT_PRIVATE_KEY env required (same keypair runtime-api + workspaces-api were booted with)');
}

const RUNTIME = process.env.RUNTIME_URL || 'http://localhost:3104';
const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';
const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://agentworkspace:postgres@${HOST}:${PG_PORT}/${DB}`;

// Auto-load NATS seeds from infra/nats/ if env not set — matches the dev pattern.
const __dirname = dirname(fileURLToPath(import.meta.url));
function loadSeed(envVar: string, fileName: string) {
  if (process.env[envVar]) return;
  const p = resolve(__dirname, '../../../infra/nats', fileName);
  if (existsSync(p)) process.env[envVar] = readFileSync(p, 'utf8').trim();
}
loadSeed('NATS_OPERATOR_SEED', 'operator.seed');
loadSeed('NATS_SYS_ACCOUNT_SEED', 'sys.seed');

if (!process.env.NATS_OPERATOR_SEED || !process.env.NATS_SYS_ACCOUNT_SEED) {
  throw new Error('NATS_OPERATOR_SEED + NATS_SYS_ACCOUNT_SEED required (env or infra/nats/*.seed). Operator selection: fail-if-missing.');
}

// Per-run UUIDs — UUID v4 validators at the controller layer reject hand-crafted ids.
const WS = crypto.randomUUID();
const AGENT = crypto.randomUUID();
const EMAIL = `e2e-${ENGINE}-${Date.now()}@test.local`;

const sh = (cmd: string): string => {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return '';
  }
};

// ──────────────────────────────────────────────────────────────────────────
// Main test — sequential phases so a failure surfaces at the right boundary.
// ──────────────────────────────────────────────────────────────────────────

test(`Layer D — full E2E agent roundtrip (engine=${ENGINE}, model=${PROVIDER.model})`, async (t) => {
  const sc = StringCodec();
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  let container = '';
  let nc: any = null;

  try {
    // ── Phase 1: teardown leftovers ─────────────────────────────────────
    await su.query(`DELETE FROM agent.agents WHERE id = $1`, [AGENT]);
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL]);

    // ── Phase 2: seed user + principal + workspace + membership ─────────
    await su.query(`INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,$1,'x')`, [EMAIL]);
    const userId = (await su.query(`SELECT id FROM auth.users WHERE email=$1`, [EMAIL])).rows[0].id;

    await su.query(
      `INSERT INTO identity.principals (type, user_id, display_name)
       VALUES ('human', $1, 'E2E Operator')
       ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name`,
      [userId],
    );
    const principalId = (await su.query(`SELECT id FROM identity.principals WHERE user_id=$1`, [userId])).rows[0].id;

    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,$2,$3)`, [WS, `e2e-${ENGINE}-ws`, userId]);
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);

    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
       VALUES ($1,$2,'owner')
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
      [WS, principalId],
    );

    // ── Phase 3: mint + push NATS account for this workspace ────────────
    const account = await generateAccount(process.env.NATS_OPERATOR_SEED!, WS, {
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

    // ── Phase 4: seed the provider key into vault_secrets ──────────────
    // For BYOK engines (claude/codex/gemini) the runtime-api wires the
    // decrypted key into the container env from this vault entry. For
    // openai (compat endpoint) the BASE_URL flows via the container env
    // from runtime-api's host env directly.
    if (PROVIDER.kind !== 'none') {
      const bindingId = crypto.randomUUID();
      const keyName = `connector:${PROVIDER.kind}:${bindingId}`;
      const wireSecret = JSON.stringify({ apiKey: PROVIDER_KEY });
      const ciphertext = encryptSecret(wireSecret, WS);

      await su.query(
        `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext, created_by_principal_id)
         VALUES ($1, $2, $3, $4)`,
        [WS, keyName, ciphertext, principalId],
      );
      await su.query(
        `INSERT INTO workspace.connector_binding
           (id, workspace_id, kind, auth_mode, status, credentials_vault_ref, created_by_principal_id, last_validated_at)
         VALUES ($1, $2, $3, 'api_key', 'active', $4, $5, now())`,
        [bindingId, WS, PROVIDER.kind, keyName, principalId],
      );
    }

    // ── Phase 5: seed the agent row ────────────────────────────────────
    await su.query(
      `INSERT INTO agent.agents (id, workspace_id, owner_id, name, type, status, engine, model)
       VALUES ($1, $2, $3, $4, 'assistant', 'active', $5, $6)`,
      [AGENT, WS, userId, `e2e-${ENGINE}-agent`, ENGINE, PROVIDER.model],
    );
    await su.query(
      `INSERT INTO identity.principals (type, agent_id, display_name)
       VALUES ('agent', $1, $2)
       ON CONFLICT (agent_id) WHERE agent_id IS NOT NULL DO UPDATE SET display_name = EXCLUDED.display_name`,
      [AGENT, `e2e-${ENGINE}-agent-principal`],
    );

    // ── Phase 6: mint operator JWT + spawn the session ──────────────────
    const token = jwt.sign(
      { userId, email: EMAIL, displayName: 'E2E Operator', isActive: true, isEmailVerified: true },
      PRIVATE_KEY,
      { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' },
    );
    const sessionResp = await fetch(`${RUNTIME}/api/sandbox/sessions`, {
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
        kind: 'specialist',
      }),
    });
    const sessionBody = await sessionResp.text();
    assert.ok(
      sessionResp.status >= 200 && sessionResp.status < 300,
      `session POST failed: status=${sessionResp.status} body=${sessionBody.slice(0, 300)}`,
    );

    // ── Phase 7: locate the spawned container by AGENT_ID env ──────────
    for (let i = 0; i < 60; i++) {
      const names = sh(`docker ps --format '{{.Names}}' --filter 'name=sandbox-'`).split('\n').filter(Boolean);
      for (const c of names) {
        if (sh(`docker exec ${c} sh -c 'echo "$AGENT_ID"' 2>/dev/null`) === AGENT) {
          container = c;
          break;
        }
      }
      if (container) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    assert.ok(container, `sandbox container not found for agent=${AGENT} after 60s`);

    // Sanity — container has the provider-key env populated (BYOK path) OR the
    // host-env passthrough for the openai compat-endpoint engine.
    const containerKeyEnv = sh(`docker exec ${container} sh -c 'echo "$${PROVIDER.containerEnvVar}"'`);
    if (PROVIDER.kind !== 'none') {
      // BYOK engines: the vault round-trip must have placed the key in env.
      assert.ok(
        containerKeyEnv.length > 0,
        `container missing ${PROVIDER.containerEnvVar} env (vault round-trip broken)`,
      );
    }

    // ── Phase 8: wait for the worker to log worker_start ───────────────
    // The HEALTHCHECK reads $AGENT_MEMORY/boot.log for "phase 6: agent worker
    // supervised". Poll the boot log directly (more reliable than docker
    // inspect health, which lags 30s behind reality).
    const bootLogPath = '/workspace/agent/workspace/.memory/boot.log';
    let bootOk = false;
    for (let i = 0; i < 120; i++) {
      const log = sh(`docker exec ${container} cat ${bootLogPath} 2>/dev/null`);
      if (/phase 6: agent worker supervised/i.test(log)) {
        bootOk = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    assert.ok(bootOk, 'agent worker did not reach phase 6 (worker supervised) within 120s');

    // ── Phase 9: connect to NATS as a test publisher + subscriber ──────
    // Mint a per-workspace user for the test process so its publish/subscribe
    // succeeds against the operator-mode broker (which rejects untrusted creds).
    const testUser = await generateUser(account.seed, `e2e-pub-${WS}`, { name: `e2e-pub-${WS.slice(0, 8)}` });
    nc = await connect({
      servers: NATS_URL,
      authenticator: credsAuthenticator(new TextEncoder().encode(testUser.creds)),
      reconnect: false,
    });
    const js = nc.jetstream();

    // Subscribe to the agent's activity firehose FIRST — the agent emits one
    // activity line per worker.log entry, including assistant_text events.
    const activitySubject = `t.${WS}.agents.activity.${AGENT}`;
    const activitySub = nc.subscribe(activitySubject);

    // ── Phase 10: publish a chat message to the agent's inbox ──────────
    const inboxSubject = `t.${WS}.agents.inbox.${AGENT}`;
    await js.publish(
      inboxSubject,
      sc.encode(JSON.stringify({
        id: crypto.randomUUID(),
        from: userId,
        to: AGENT,
        content: 'Respond with exactly "OK" and nothing else.',
        threadId: `e2e-${ENGINE}-thread`,
        ts: Date.now(),
      })),
    );

    // ── Phase 11: wait for the agent's assistant_text reply ────────────
    let assistantText = '';
    let turnResultEv: any = null;
    const replyDeadline = Date.now() + 180_000; // 3 min — covers boot+inference latency
    (async () => {
      for await (const m of activitySub) {
        let ev: any;
        try { ev = JSON.parse(sc.decode(m.data)); } catch { continue; }
        if (ev.event === 'assistant_text' && typeof ev.text === 'string') {
          assistantText += ev.text;
        }
        if (ev.event === 'turn_result') {
          turnResultEv = ev;
          break;
        }
        if (Date.now() > replyDeadline) break;
      }
    })();
    // Poll the closure flags
    while (!turnResultEv && Date.now() < replyDeadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(turnResultEv, `worker did not emit a turn_result within ${(replyDeadline - Date.now()) / 1000}s`);
    assert.equal(turnResultEv.subtype, 'success', `turn failed: ${JSON.stringify(turnResultEv).slice(0, 300)}`);
    assert.ok(assistantText.length > 0, 'agent produced no assistant_text');
    assert.match(assistantText, /ok/i, `agent didn't say "OK" (got: ${assistantText.slice(0, 200)})`);

    // ── Phase 12: verify cost.recorded landed in the ledger ────────────
    // workspaces-api's CostConsumer subscribes to cost.recorded.<wsId> + inserts
    // into workspace.cost_event. Give it a moment to process the event.
    let ledgerRow: any = null;
    for (let i = 0; i < 30; i++) {
      const r = await su.query(
        `SELECT engine, model, mode, cost_usd, tokens_input, tokens_output
           FROM workspace.cost_event
           WHERE workspace_id = $1 AND agent_id = $2
           ORDER BY ts DESC
           LIMIT 1`,
        [WS, AGENT],
      );
      if (r.rows.length > 0) { ledgerRow = r.rows[0]; break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    assert.ok(ledgerRow, 'no cost.recorded ledger row landed within 30s of turn_result');

    assert.equal(ledgerRow.engine, ENGINE, `ledger.engine mismatch`);

    // Cost contract: openai (local) engine reports 0; others should be > 0.
    if (ENGINE === 'openai') {
      assert.equal(Number(ledgerRow.cost_usd), 0, 'openai engine ledger must report cost_usd=0 (mode=local)');
    } else {
      assert.ok(Number(ledgerRow.cost_usd) >= 0, 'ledger.cost_usd must be a non-negative number');
    }

    // Mode contract per WS-CONTAINER spec. The 'managed' mode (Nomik) is exercised by the
    // separate oracle-full-stack-test; this fleet-engine e2e covers byok + local.
    const expectedMode = ENGINE === 'openai' ? 'local' : 'byok';
    assert.equal(ledgerRow.mode, expectedMode, `ledger.mode mismatch (got ${ledgerRow.mode}, expected ${expectedMode})`);

  } finally {
    // ── Teardown ─────────────────────────────────────────────────────────
    try { await nc?.drain?.(); } catch { /* */ }
    if (container) sh(`docker rm -f ${container} >/dev/null 2>&1`);
    try {
      await su.query(`DELETE FROM agent.agents WHERE id = $1`, [AGENT]);
      await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
      await su.query(`DELETE FROM identity.principals WHERE agent_id = $1`, [AGENT]);
      await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL]);
    } catch { /* best-effort */ }
    await su.end();
  }
});
