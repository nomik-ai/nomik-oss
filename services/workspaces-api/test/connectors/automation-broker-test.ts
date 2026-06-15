#!/usr/bin/env tsx
// Tier 1.1 — ConnectorActionBroker integration test.
//
// Tests the broker's `handleFiring` method directly (skipping the NATS
// pull-loop) so we can exhaustively cover the parse → dispatch → audit
// pipeline without booting JetStream. The pull-loop is exercised by a
// separate NATS-gated test once a broker available; this file is the
// always-on CI gate that protects the broker's logic.
//
// Setup: workspace + 2 active zapier bindings (different created_at so
// firstActive is deterministic) + 1 revoked zapier binding + a vault row
// per active binding (encryption AAD = workspaceId).
//
// Cases (12):
//   ✓ emit.event firing                 → outcome=success, binding_id NULL
//   ✓ connector.action + explicit binding (list_destinations) → success
//   ✓ explicit binding + bad action name → outcome=unknown-action
//   ✓ explicit binding + invalid input  → outcome=invalid-action-input
//   ✓ explicit binding + revoked binding→ outcome=connection-not-active
//   ✓ explicit binding from another ws  → outcome=binding-not-found (RLS)
//   ✓ no bindingId → first active picked→ success on binding1
//   ✓ no active binding of kind         → outcome=no-active-binding
//   ✓ malformed envelope (not JSON)     → no row written, no throw
//   ✓ envelope missing ruleId           → no row written
//   ✓ action.type unknown               → outcome=unsupported-action-type
//   ✓ broker.executions() counter advances correctly

import pg from 'pg';
import { Logger, createLogger, transports } from 'winston';
import { StringCodec } from 'nats';
import { Database, encryptSecret, silentLogger } from '@nomik/platform';
import type { EventsBusPool } from '../../src/modules/connectors/EventsBusPool';
import { ConnectorActionBroker } from '../../src/modules/connectors/ConnectorActionBroker';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const WS = '88888888-8888-4888-8888-888888888888';
const WS_OTHER = '99999999-9999-4999-9999-999999999999';
const EMAIL_OWNER = 'automation-broker-owner@test.local';

// PLATFORM_VAULT_KEY must be set for encryptSecret/decryptSecret. Test
// uses a deterministic 32-byte key, base64-encoded (vault expects base64).
if (!process.env.PLATFORM_VAULT_KEY) {
  process.env.PLATFORM_VAULT_KEY = Buffer.alloc(32, 0xab).toString('base64');
}

const sc = StringCodec();
let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

/** Minimal EventsBusPool stub — broker.handleFiring doesn't read from the
 *  pool (only start/stop do), so the cast is safe for this test. */
function poolStub(): EventsBusPool {
  return { entries: () => [] } as unknown as EventsBusPool;
}

interface BindingRow { id: string; }

async function seed(su: pg.Client): Promise<{
  bindingActive1: string;
  bindingRevoked: string;
  bindingInOtherWs: string;
  ruleId: string;
  ruleEmit: string;
}> {
  // Reset.
  await su.query(`DELETE FROM workspace.workspaces WHERE id IN ($1, $2)`, [WS, WS_OTHER]);
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL_OWNER]);

  // User + principal.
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

  // Workspaces — bind app.current_workspace before each insert so the
  // seed_oracle_quota trigger satisfies its RLS policy.
  for (const wsId of [WS, WS_OTHER]) {
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsId]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`,
      [wsId, `ab-${wsId.slice(0, 8)}`, userId],
    );
  }

  // Active bindings — two in WS (different created_at) + one revoked + one in WS_OTHER.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
       VALUES ($1, $2, 'owner') ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
    [WS, principalId],
  );
  const mkBinding = async (wsId: string, status: 'active' | 'revoked', vaultRef: string, createdAtBackdays = 0): Promise<string> => {
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsId]);
    const r = await su.query<BindingRow>(
      `INSERT INTO workspace.connector_binding
         (workspace_id, kind, auth_mode, status, credentials_vault_ref,
          created_by_principal_id, created_at)
       VALUES ($1, 'zapier', 'api_key', $2, $3, $4, now() - ($5 || ' days')::interval)
       RETURNING id`,
      [wsId, status, vaultRef, principalId, createdAtBackdays],
    );
    return r.rows[0]!.id;
  };
  // Only one active binding of kind=zapier per workspace allowed by
  // uniq_connector_binding_active (workspace_id, kind, auth_mode WHERE
  // status='active'). The "no active binding" test (case 8) revokes the one
  // active binding to create the empty-set case.
  const bindingActive1 = await mkBinding(WS, 'active', 'zap-vault-1', 2);
  const bindingRevoked = await mkBinding(WS, 'revoked', 'zap-vault-revoked', 3);
  // Cross-tenant binding to verify RLS rejection on lookup.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_OTHER]);
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
       VALUES ($1, $2, 'owner') ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
    [WS_OTHER, principalId],
  );
  const bindingInOtherWs = await mkBinding(WS_OTHER, 'active', 'zap-vault-other', 1);

  // Vault rows — zapier handler reads { destinations, signing_secret } JSON.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
  const vaultPayload = JSON.stringify({
    destinations: [
      { id: 'd1', label: 'Test dest', url: 'https://hooks.zapier.com/hooks/catch/test/abc123' },
    ],
    signing_secret: 'super-secret-32-chars-broker-test-only',
  });
  for (const [wsId, vaultRef] of [[WS, 'zap-vault-1'], [WS, 'zap-vault-revoked'], [WS_OTHER, 'zap-vault-other']] as const) {
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsId]);
    const ciphertext = encryptSecret(vaultPayload, wsId);
    await su.query(
      `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext)
         VALUES ($1, $2, $3)`,
      [wsId, vaultRef, ciphertext],
    );
  }

  // Automation rules — one for connector.action, one for emit.event.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
  const ruleR = await su.query<{ id: string }>(
    `INSERT INTO workspace.automation_rule
       (workspace_id, name, trigger_event_class, condition, action, gate_class,
        enabled, created_by_principal_id)
     VALUES ($1, 'test rule', 'threshold',
             '{}'::jsonb,
             $2::jsonb,
             NULL, true, $3)
     RETURNING id`,
    [WS, JSON.stringify({ type: 'connector.action', kind: 'zapier', actionName: 'list_destinations', input: {} }), principalId],
  );
  const ruleId = ruleR.rows[0]!.id;
  const ruleEmitR = await su.query<{ id: string }>(
    `INSERT INTO workspace.automation_rule
       (workspace_id, name, trigger_event_class, condition, action, gate_class,
        enabled, created_by_principal_id)
     VALUES ($1, 'emit rule', 'routine', '{}'::jsonb,
             $2::jsonb, NULL, true, $3)
     RETURNING id`,
    [WS, JSON.stringify({ type: 'emit.event', body: {} }), principalId],
  );
  const ruleEmit = ruleEmitR.rows[0]!.id;

  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
  return { bindingActive1, bindingRevoked, bindingInOtherWs, ruleId, ruleEmit };
}

function envelope(input: {
  ruleId?: unknown;
  action: unknown;
}): Uint8Array {
  return sc.encode(JSON.stringify({
    ruleId: input.ruleId,
    ruleName: 'unit-test',
    gateClass: null,
    trigger: { type: 'test', class: 'threshold', emittedAt: new Date().toISOString() },
    action: input.action,
    payload: {},
  }));
}

async function executionCount(su: pg.Client, ruleId: string): Promise<number> {
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
  const r = await su.query<{ c: string }>(
    `SELECT count(*)::text AS c FROM workspace.automation_execution WHERE workspace_id = $1 AND rule_id = $2`,
    [WS, ruleId],
  );
  return parseInt(r.rows[0]!.c, 10);
}

async function lastExecution(su: pg.Client, ruleId: string): Promise<{
  outcome: string;
  binding_id: string | null;
  kind: string | null;
  action_name: string;
  error_message: string | null;
} | null> {
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
  const r = await su.query<{ outcome: string; binding_id: string | null; kind: string | null; action_name: string; error_message: string | null }>(
    `SELECT outcome, binding_id, kind, action_name, error_message
       FROM workspace.automation_execution
      WHERE workspace_id = $1 AND rule_id = $2
      ORDER BY id DESC LIMIT 1`,
    [WS, ruleId],
  );
  return r.rows[0] ?? null;
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();
  let db: Database | null = null;
  try {
    const seeded = await seed(su);

    // Construct the broker against a real Database (app-role pool). We do
    // not call broker.start() — we invoke handleFiring directly per case.
    db = new Database({
      host: HOST,
      port: PG_PORT,
      database: DB,
      user: APP_USER,
      password: APP_PASSWORD,
      maxConnections: 4,
    }, silentLogger());
    const broker = new ConnectorActionBroker(db, poolStub(), silentLogger());

    // ── 1. emit.event firing → success row, no dispatch ─────────────────
    {
      const env = envelope({ ruleId: seeded.ruleEmit, action: { type: 'emit.event', body: { foo: 'bar' } } });
      await broker.handleFiring(`t.${WS}.automations.${seeded.ruleEmit}.fired`, env, WS);
      const last = await lastExecution(su, seeded.ruleEmit);
      check('emit.event → success', last?.outcome === 'success', last);
      check('emit.event → no binding_id', last?.binding_id === null, last);
      check('emit.event → action_name=emit.event', last?.action_name === 'emit.event', last);
    }

    // ── 2. connector.action + explicit binding (list_destinations) → success ─
    {
      const env = envelope({
        ruleId: seeded.ruleId,
        action: { type: 'connector.action', kind: 'zapier', bindingId: seeded.bindingActive1, actionName: 'list_destinations', input: {} },
      });
      await broker.handleFiring(`t.${WS}.automations.${seeded.ruleId}.fired`, env, WS);
      const last = await lastExecution(su, seeded.ruleId);
      check('explicit binding → success', last?.outcome === 'success', last);
      check('explicit binding → binding_id matches', last?.binding_id === seeded.bindingActive1, last);
      check('explicit binding → kind=zapier', last?.kind === 'zapier', last);
      check('explicit binding → action_name=list_destinations', last?.action_name === 'list_destinations', last);
    }

    // ── 3. explicit binding + bad action name → unknown-action ──────────
    {
      const env = envelope({
        ruleId: seeded.ruleId,
        action: { type: 'connector.action', kind: 'zapier', bindingId: seeded.bindingActive1, actionName: 'not_a_real_action', input: {} },
      });
      await broker.handleFiring(`t.${WS}.automations.${seeded.ruleId}.fired`, env, WS);
      const last = await lastExecution(su, seeded.ruleId);
      check('bad action → unknown-action', last?.outcome === 'unknown-action', last);
    }

    // ── 4. explicit binding + invalid input → invalid-action-input ──────
    // send_to_zap requires destination + payload; passing empty input fails zod.
    {
      const env = envelope({
        ruleId: seeded.ruleId,
        action: { type: 'connector.action', kind: 'zapier', bindingId: seeded.bindingActive1, actionName: 'send_to_zap', input: {} },
      });
      await broker.handleFiring(`t.${WS}.automations.${seeded.ruleId}.fired`, env, WS);
      const last = await lastExecution(su, seeded.ruleId);
      check('invalid input → invalid-action-input', last?.outcome === 'invalid-action-input', last);
    }

    // ── 5. explicit binding + revoked binding → connection-not-active ────
    {
      const env = envelope({
        ruleId: seeded.ruleId,
        action: { type: 'connector.action', kind: 'zapier', bindingId: seeded.bindingRevoked, actionName: 'list_destinations', input: {} },
      });
      await broker.handleFiring(`t.${WS}.automations.${seeded.ruleId}.fired`, env, WS);
      const last = await lastExecution(su, seeded.ruleId);
      check('revoked binding → connection-not-active', last?.outcome === 'connection-not-active', last);
    }

    // ── 6. explicit binding from ANOTHER workspace → binding-not-found ──
    // RLS scopes the lookup to WS; the cross-tenant binding is invisible.
    {
      const env = envelope({
        ruleId: seeded.ruleId,
        action: { type: 'connector.action', kind: 'zapier', bindingId: seeded.bindingInOtherWs, actionName: 'list_destinations', input: {} },
      });
      await broker.handleFiring(`t.${WS}.automations.${seeded.ruleId}.fired`, env, WS);
      const last = await lastExecution(su, seeded.ruleId);
      check('cross-tenant binding → binding-not-found (RLS)', last?.outcome === 'binding-not-found', last);
    }

    // ── 7. no bindingId → firstActive picks oldest (bindingActive1) → success ─
    {
      const env = envelope({
        ruleId: seeded.ruleId,
        action: { type: 'connector.action', kind: 'zapier', actionName: 'list_destinations', input: {} },
      });
      await broker.handleFiring(`t.${WS}.automations.${seeded.ruleId}.fired`, env, WS);
      const last = await lastExecution(su, seeded.ruleId);
      check('no bindingId → first active picked', last?.binding_id === seeded.bindingActive1, last);
      check('no bindingId → success', last?.outcome === 'success', last);
    }

    // ── 8. no active binding of kind → no-active-binding ────────────────
    // Revoke the one active zapier binding to create the empty-set case.
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(
      `UPDATE workspace.connector_binding SET status='revoked' WHERE id = $1`,
      [seeded.bindingActive1],
    );
    {
      const env = envelope({
        ruleId: seeded.ruleId,
        action: { type: 'connector.action', kind: 'zapier', actionName: 'list_destinations', input: {} },
      });
      await broker.handleFiring(`t.${WS}.automations.${seeded.ruleId}.fired`, env, WS);
      const last = await lastExecution(su, seeded.ruleId);
      check('no active binding → no-active-binding', last?.outcome === 'no-active-binding', last);
      check('no active binding → binding_id NULL', last?.binding_id === null, last);
    }

    // ── 9. malformed envelope → no row written, no throw ────────────────
    {
      const before = await executionCount(su, seeded.ruleId);
      await broker.handleFiring(`t.${WS}.automations.x.fired`, sc.encode('not json'), WS);
      const after = await executionCount(su, seeded.ruleId);
      check('malformed envelope → no row written', after === before, { before, after });
    }

    // ── 10. envelope missing ruleId → no row ────────────────────────────
    {
      const before = await executionCount(su, seeded.ruleId);
      const env = sc.encode(JSON.stringify({ action: { type: 'emit.event', body: {} } }));
      await broker.handleFiring(`t.${WS}.automations.x.fired`, env, WS);
      const after = await executionCount(su, seeded.ruleId);
      check('missing ruleId → no row written', after === before, { before, after });
    }

    // ── 11. action.type unknown → unsupported-action-type ───────────────
    {
      const env = envelope({
        ruleId: seeded.ruleId,
        action: { type: 'mention.agent', agentId: 'x' },
      });
      await broker.handleFiring(`t.${WS}.automations.${seeded.ruleId}.fired`, env, WS);
      const last = await lastExecution(su, seeded.ruleId);
      check('unknown action.type → unsupported-action-type', last?.outcome === 'unsupported-action-type', last);
    }

    // ── 12. executions() counter ────────────────────────────────────────
    // The counter only advances on connector.action dispatches (success or
    // refusal). Cases 2,3,4,5,6,7,8 = 7 connector.action dispatches.
    // Case 1 (emit.event) and 9-11 (malformed/unknown-type) do NOT advance.
    check('executions counter advanced', broker.executions() === 7, broker.executions());

    // ── Cleanup ─────────────────────────────────────────────────────────
    await su.query(`DELETE FROM workspace.workspaces WHERE id IN ($1, $2)`, [WS, WS_OTHER]);
    await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL_OWNER]);
  } finally {
    if (db) await db.close();
    await su.end();
  }
}

main()
  .then(() => {
    if (failures > 0) {
      console.error(`\n❌ ${failures} check(s) failed`);
      process.exit(1);
    }
    console.log('\n✅ automation-broker-test passed');
  })
  .catch((err) => {
    console.error('test crashed', err);
    process.exit(1);
  });
