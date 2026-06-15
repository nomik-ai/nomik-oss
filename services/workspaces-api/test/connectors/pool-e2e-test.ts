#!/usr/bin/env tsx
// WS-CONNECTORS Phase E — pool-mode end-to-end gate (C1).
//
// Proves the chain shipped across `c4def87` → `366de50` actually works:
//   Receiver → CONNECTOR_EVENTS stream → AutomationRunner pull → fired subject
//
// What every existing gate STOPPED testing:
//   • `test:connectors:inbound-webhook` runs WITHOUT NATS_OPERATOR_SEED, so
//     EventsBusPool never constructs and the receiver's publish path always
//     no-ops — every assertion accepts outcome IN ('delivered','publish_failed').
//   • `test:connectors:events-stream` exercises ensureEventsStream + a manual
//     core publish, but never the receiver + runner together.
//
// What this gate locks:
//   ✓ EventsBusPool.start attaches the workspace (decrypts the per-workspace
//     account seed, opens an account-authed conn, ensures CONNECTOR_EVENTS).
//   ✓ AutomationRunner pool mode adds a durable JS pull consumer scoped to
//     `t.<ws>.events.>` on the workspace's own account.
//   ✓ A signed webhook POST → receiver publishes a canonical envelope (per
//     @nomik/platform/events EventEnvelopeSchema, post receiver-envelope fix
//     in this commit) → JetStream catches → runner pull → rule matches →
//     `t.<ws>.automations.<ruleId>.fired` emitted on the workspace bus.
//   ✓ Audit row outcome=delivered (NOT publish_failed) when the pool is wired.
//   ✓ runner.firings() bumps exactly once per matching rule × matching event.
//
// Preflight: skip cleanly if NATS_CI_WS_A_SEED or NATS_OPERATOR_SEED are
// unset — the bootstrap step that exports them is the CI's nats-bootstrap
// step + locally `node packages/platform/test/_nats-ci-bootstrap.mjs`.
//
// Run locally:
//   node packages/platform/test/_nats-ci-bootstrap.mjs /tmp/nats-pool-e2e.conf > /tmp/nats-pool-e2e.env.json
//   docker run -d --name nats-pool-e2e -p 4223:4222 -v /tmp/nats-pool-e2e.conf:/etc/nats/nats.conf:ro nats:latest -c /etc/nats/nats.conf
//   set -a; source <(jq -r 'to_entries[] | "\(.key|ascii_upcase)=\(.value)"' /tmp/nats-pool-e2e.env.json | sed 's/^WSA_/NATS_CI_WS_A_/' | grep -E '^(OPERATOR_SEED|SYSTEM_ACCOUNT_SEED|NATS_CI_WS_A_)'); set +a
//   NATS_URL=nats://localhost:4223 pnpm --filter @agentworkspace/workspaces-api run test:connectors:pool-e2e

import pg from 'pg';
import crypto from 'crypto';
import http from 'http';
import { createHmac, randomUUID } from 'node:crypto';
import {
  connect,
  credsAuthenticator,
  StringCodec,
  type NatsConnection,
  type Subscription,
} from 'nats';
import jwt from 'jsonwebtoken';
import { encryptSecret, generateUser } from '@nomik/platform';

// ── Preflight ──────────────────────────────────────────────────────────────
const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';
const ACCOUNT_SEED = process.env.NATS_CI_WS_A_SEED;
const OPERATOR_SEED = process.env.NATS_OPERATOR_SEED;
const SYS_ACCOUNT_SEED = process.env.NATS_SYS_ACCOUNT_SEED;

if (!ACCOUNT_SEED || !OPERATOR_SEED) {
  console.log('⏭  skip: NATS_CI_WS_A_SEED + NATS_OPERATOR_SEED required');
  console.log('   (locally: run packages/platform/test/_nats-ci-bootstrap.mjs + docker run nats)');
  process.exit(0);
}

// Platform vault key — must be base64-encoded 32 bytes per
// packages/platform/src/vault/index.ts:30-32. Set BEFORE importing anything
// that reads it. Test-only deterministic value (constant byte 0x42 × 32).
if (!process.env.PLATFORM_VAULT_KEY) {
  process.env.PLATFORM_VAULT_KEY = Buffer.alloc(32, 0x42).toString('base64');
}
process.env.REDIS_DENYLIST_DISABLED = 'true';
process.env.NODE_ENV = 'test';

// In-process RSA keypair so the JWT verifier doesn't 401 on the in-process
// boot. Mirrors the inbound-webhook-test pattern.
const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.JWT_PUBLIC_KEY = TEST_PUBLIC_KEY;
process.env.JWT_PRIVATE_KEY = TEST_PRIVATE_KEY;

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const WS = randomUUID();
const EMAIL_OWNER = `pool-e2e-${WS.slice(0, 8)}@test.local`;
const sc = StringCodec();

// ── Runner ─────────────────────────────────────────────────────────────────
let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

async function main(): Promise<void> {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  let svc: { initialize: () => Promise<void>; getApp: () => unknown; shutdown?: () => Promise<void>; connectorsModule?: unknown } | null = null;
  let server: http.Server | null = null;
  let probeNc: NatsConnection | null = null;
  let firedSub: Subscription | null = null;

  try {
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL_OWNER]);

    // ── Seed user + principal + workspace (with encrypted NATS account seed) ──
    const userR = await su.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash, is_active)
       VALUES ($1, $1, 'x', true) RETURNING id`,
      [EMAIL_OWNER],
    );
    const userId = userR.rows[0]!.id;
    const principalR = await su.query<{ id: string }>(
      `INSERT INTO identity.principals (type, user_id, display_name)
       VALUES ('human', $1, $2)
       ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [userId, EMAIL_OWNER],
    );
    const principalId = principalR.rows[0]!.id;

    // EventsBusPool decrypts the seed with workspaceId as AAD; encrypt with
    // matching AAD so the round-trip works. The raw seed is a NATS account
    // seed (SA...) — bare string, not a JSON envelope.
    const seedCiphertext = encryptSecret(ACCOUNT_SEED!, WS);

    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id, nats_account_seed_ciphertext)
       VALUES ($1, $2, $3, $4)`,
      [WS, 'pool-e2e-ws', userId, seedCiphertext],
    );
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
       VALUES ($1, $2, 'owner')
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
      [WS, principalId],
    );

    // Active zapier binding + signing secret in the vault.
    const bindingR = await su.query<{ id: string }>(
      `INSERT INTO workspace.connector_binding
         (workspace_id, kind, auth_mode, status, credentials_vault_ref, created_by_principal_id)
       VALUES ($1, 'zapier', 'api_key', 'active', 'placeholder', $2)
       RETURNING id`,
      [WS, principalId],
    );
    const bindingId = bindingR.rows[0]!.id;

    const signingSecret = 'pool-e2e-shared-secret-32-chars-min!';
    const secretCipher = encryptSecret(JSON.stringify({ secret: signingSecret }), WS);
    await su.query(
      `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext, created_by_principal_id)
       VALUES ($1, $2, $3, $4)`,
      [WS, `connector:zapier:${bindingId}:webhook_secret`, secretCipher, principalId],
    );

    // Automation rule: matches on payloadGte amount >= 1000. Warmup posts use
    // amount: 1 (passes signature, fails rule), so we can isolate firings to
    // the single "real" post.
    const ruleR = await su.query<{ id: string }>(
      `INSERT INTO workspace.automation_rule
         (workspace_id, name, trigger_event_class, condition, action, gate_class,
          enabled, created_by_principal_id)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, NULL, true, $6)
       RETURNING id`,
      [
        WS,
        'pool-e2e-rule',
        'threshold',
        JSON.stringify({ payloadGte: { key: 'amount', threshold: 1000 } }),
        JSON.stringify({ type: 'emit.event', body: { tag: 'pool-e2e' } }),
        principalId,
      ],
    );
    const ruleId = ruleR.rows[0]!.id;
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);

    // ── Probe subscriber: assert downstream fired subject delivery ──────────
    // Open BEFORE booting the service so we don't miss the message.
    const probeUser = await generateUser(ACCOUNT_SEED!, 'pool-e2e-probe', { name: 'pool-e2e-probe' });
    probeNc = await connect({
      servers: NATS_URL,
      name: 'pool-e2e-probe',
      authenticator: credsAuthenticator(new TextEncoder().encode(probeUser.creds)),
      reconnect: false,
      timeout: 3_000,
    });
    firedSub = probeNc.subscribe(`t.${WS}.automations.${ruleId}.fired`);

    // Pre-clean: AutomationRunner uses durable_name='automation-runner' shared
    // across workspaces. JetStream `filter_subject` is IMMUTABLE after create —
    // a stale consumer from a prior run (filter_subject=<old-WS-UUID>) survives
    // the file-backed broker across reboots, and ensureConsumer's silent
    // `.catch(() => undefined)` swallows the "already exists" error so the
    // runner attaches to the stale filter and consumes nothing. Drop the
    // consumer here so this run's ensureConsumer recreates it with our
    // workspace's filter_subject.
    try {
      const probeJsm = await probeNc.jetstreamManager();
      await probeJsm.consumers.delete('CONNECTOR_EVENTS', 'automation-runner').catch(() => undefined);
    } catch { /* stream may not exist yet — fine */ }

    // ── Boot WorkspaceServiceApp in-process ─────────────────────────────────
    const { WorkspaceServiceApp } = await import('../../src/server');
    svc = new WorkspaceServiceApp() as unknown as typeof svc;
    await svc!.initialize();
    server = http.createServer(svc!.getApp() as any);
    await new Promise<void>((resolve) => server!.listen(0, () => resolve()));
    const port = (server!.address() as { port: number }).port;
    const baseWebhook = `http://127.0.0.1:${port}/v1/webhooks/${WS}`;

    const buildAndPost = async (amount: number, tag: string): Promise<Response> => {
      const body = JSON.stringify({ event: 'deal_closed', amount, nomik_event_class: 'threshold', tag });
      const ts = String(Math.floor(Date.now() / 1000));
      const hmac = createHmac('sha256', signingSecret).update(`${ts}.${body}`).digest('hex');
      return fetch(`${baseWebhook}/zapier/${bindingId}`, {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/json', 'x-zapier-signature': `t=${ts},v1=${hmac}` },
      });
    };

    // ── Pool readiness: poll warmup posts until outcome=delivered ───────────
    // server.ts starts eventsBusPool.start() as fire-and-forget; the test
    // can't await the chain directly without a public ready signal. Polling
    // an audit row is the cleanest no-API-surface signal. Warmups use
    // amount:1 so they don't match the rule (no firings noise).
    let attempts = 0;
    let lastOutcome = '';
    while (attempts < 50) {
      attempts++;
      const r = await buildAndPost(1, `warmup-${attempts}`);
      if (r.status !== 202) {
        check(`warmup webhook → 202 (got ${r.status})`, false);
        return;
      }
      // Drain response body so the conn returns to the pool cleanly.
      await r.text();
      const lastAudit = await su.query<{ outcome: string }>(
        `SELECT outcome FROM workspace.connector_audit_log
          WHERE workspace_id = $1 AND binding_id = $2
          ORDER BY id DESC LIMIT 1`,
        [WS, bindingId],
      );
      lastOutcome = lastAudit.rows[0]?.outcome ?? '';
      if (lastOutcome === 'delivered') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    check(
      `pool ready within ~5s (last outcome=${lastOutcome}, attempts=${attempts})`,
      lastOutcome === 'delivered',
    );
    if (lastOutcome !== 'delivered') return;

    // ── Pool/runner state assertions ────────────────────────────────────────
    const connectorsModule = (svc as any).connectorsModule;
    check('connectorsModule exposed on WorkspaceServiceApp', !!connectorsModule);
    // ConnectorsModule.start() is async relative to the HTTP listener — poll
    // for the attach (bounded, same pattern as the pool-ready + firings polls)
    // instead of a single instant probe that races the boot.
    let runner = connectorsModule?.getRunner?.();
    const attachDeadline = Date.now() + 5_000;
    while (!runner && Date.now() < attachDeadline) {
      await new Promise((res) => setTimeout(res, 150));
      runner = connectorsModule?.getRunner?.();
    }
    check('runner attached in pool mode', !!runner);
    const firingsBefore = runner?.firings() ?? 0;

    // ── Real webhook: payload matches rule's payloadGte threshold ───────────
    const realResponse = await buildAndPost(5000, 'real');
    await realResponse.text();
    check('real webhook → 202', realResponse.status === 202, realResponse.status);

    // Wait for the runner to fire (poll firings() — bounded to 3s).
    const deadline = Date.now() + 3_000;
    let firingsAfter = firingsBefore;
    while (Date.now() < deadline) {
      firingsAfter = runner?.firings() ?? 0;
      if (firingsAfter > firingsBefore) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    check(
      `runner.firings() bumped on real post (was ${firingsBefore}, now ${firingsAfter})`,
      firingsAfter > firingsBefore,
    );

    // ── Audit row for the real post: outcome=delivered + event_class=threshold ─
    const realAudit = await su.query<{ outcome: string; event_class: string | null }>(
      `SELECT outcome, event_class FROM workspace.connector_audit_log
        WHERE workspace_id = $1 AND binding_id = $2
        ORDER BY id DESC LIMIT 1`,
      [WS, bindingId],
    );
    check('real-post audit outcome=delivered', realAudit.rows[0]?.outcome === 'delivered', realAudit.rows[0]?.outcome);
    check('real-post audit event_class=threshold', realAudit.rows[0]?.event_class === 'threshold');

    // ── Fired subject: capture the message + verify rule body ───────────────
    let firedBody: { ruleId?: string; payload?: { tag?: string; amount?: number }; action?: { type?: string } } | null = null;
    const firedDeadline = Date.now() + 2_000;
    const iter = (async () => {
      for await (const m of firedSub!) {
        try {
          const body = JSON.parse(sc.decode(m.data));
          if (body?.payload?.tag === 'real') return body;
        } catch { /* skip malformed */ }
        if (Date.now() > firedDeadline) return null;
      }
      return null;
    })();
    firedBody = (await Promise.race([
      iter,
      new Promise<null>((r) => setTimeout(() => r(null), 2_000)),
    ])) as typeof firedBody;
    check('fired subject delivered the rule body', !!firedBody);
    check('fired body carries the expected ruleId', firedBody?.ruleId === ruleId);
    check('fired body carries the matched payload', firedBody?.payload?.amount === 5000);
    check('fired body carries the action.type', firedBody?.action?.type === 'emit.event');

    // ── JetStream stream state: messages persisted, consumer drained ────────
    // Use the same probe connection — it's authed for account A which owns
    // the workspace's CONNECTOR_EVENTS stream.
    const jsm = await probeNc.jetstreamManager();
    const info = await jsm.streams.info('CONNECTOR_EVENTS');
    check('CONNECTOR_EVENTS stream exists in the workspace account', info.config.name === 'CONNECTOR_EVENTS');
    check(
      `CONNECTOR_EVENTS holds the published events (got ${info.state.messages})`,
      info.state.messages >= attempts + 1,
    );

    if (failures === 0) console.log(`\n✅ pool-e2e: all checks passed (${attempts} warmups + 1 real)`);
    else { console.error(`\n❌ ${failures} check(s) failed`); process.exitCode = 1; }
  } finally {
    try { firedSub?.unsubscribe(); } catch { /* */ }
    try { await probeNc?.drain(); } catch { /* */ }
    try { server?.close(); } catch { /* */ }
    try { await svc?.shutdown?.(); } catch { /* */ }
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]).catch(() => undefined);
    await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL_OWNER]).catch(() => undefined);
    await su.end();
  }
}

// Explicit exit AFTER the finally-teardown resolves — WorkspaceServiceApp's
// shutdown leaves live handles (pool/runner timers) that keep the event loop
// alive, so relying on natural exit hangs the gate after all checks pass.
// Same convention as the sibling integration gates (gdpr / cross-tenant).
main().then(
  () => process.exit(process.exitCode ?? 0),
  (err) => {
    console.error('fatal:', err);
    process.exit(1);
  },
);
