#!/usr/bin/env tsx
// Tier 4 — connector_audit_log retention worker.
//
// Seeds 50 audit rows across two age cohorts:
//   - 25 rows aged 100 days (older than the 30-day retention threshold)
//   - 25 rows aged 5 days (fresh)
// Then calls pruneOldAuditRows(db, 30) and asserts:
//   ✓ all 25 old rows deleted
//   ✓ all 25 fresh rows preserved
//   ✓ batch count = 1 (under the 10k BATCH_SIZE)
//   ✓ returned deleted count matches actual row diff

import pg from 'pg';
import { Logger, createLogger, transports } from 'winston';
import { Database, silentLogger } from '@nomik/platform';
import { pruneOldAuditRows } from '../../src/modules/connectors/webhooks/auditRetention';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const WS = '77770000-7777-4777-8777-aaaaaaaaaaaa';
const EMAIL_OWNER = 'audit-retention-owner@test.local';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();
  let db: Database | null = null;
  try {
    // Reset.
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL_OWNER]);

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

    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'audit-retention-ws', $2)`,
      [WS, userId],
    );
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
         VALUES ($1, $2, 'owner') ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
      [WS, principalId],
    );
    const bindingR = await su.query<{ id: string }>(
      `INSERT INTO workspace.connector_binding
         (workspace_id, kind, auth_mode, status, credentials_vault_ref, created_by_principal_id)
       VALUES ($1, 'zapier', 'api_key', 'active', 'placeholder-retention', $2)
       RETURNING id`,
      [WS, principalId],
    );
    const bindingId = bindingR.rows[0]!.id;

    // Seed: 25 old rows (100 days ago) + 25 fresh rows (5 days ago).
    const old: string[] = []; const fresh: string[] = [];
    for (let i = 0; i < 25; i++) {
      const ar = await su.query<{ id: string }>(
        `INSERT INTO workspace.connector_audit_log
           (workspace_id, binding_id, kind, source, outcome, event_class, provider_event_id, delivered_at)
         VALUES ($1, $2, 'zapier', 'webhook', 'delivered', 'routine', $3, now() - interval '100 days')
         RETURNING id::text`,
        [WS, bindingId, `old-${i}`],
      );
      old.push(ar.rows[0]!.id);
    }
    for (let i = 0; i < 25; i++) {
      const ar = await su.query<{ id: string }>(
        `INSERT INTO workspace.connector_audit_log
           (workspace_id, binding_id, kind, source, outcome, event_class, provider_event_id, delivered_at)
         VALUES ($1, $2, 'zapier', 'webhook', 'delivered', 'routine', $3, now() - interval '5 days')
         RETURNING id::text`,
        [WS, bindingId, `fresh-${i}`],
      );
      fresh.push(ar.rows[0]!.id);
    }

    await su.query(`SELECT set_config('app.current_workspace', '', false)`);
    db = new Database({
      host: HOST,
      port: PG_PORT,
      database: DB,
      user: APP_USER,
      password: APP_PASSWORD,
      maxConnections: 4,
    }, silentLogger());

    // Prune with 30-day retention. Should delete the 25 old rows.
    const result = await pruneOldAuditRows(db, 30, silentLogger());
    check('prune deleted 25 old rows', result.deleted === 25, result);
    check('single batch (under BATCH_SIZE)', result.batches === 1, result);

    // Verify in PG: old rows gone, fresh rows preserved.
    const remainR = await su.query<{ id: string; provider_event_id: string }>(
      `SELECT id::text, provider_event_id FROM workspace.connector_audit_log WHERE binding_id = $1 ORDER BY id`,
      [bindingId],
    );
    const remaining = remainR.rows;
    check('25 rows remaining after prune', remaining.length === 25, remaining.length);
    const remainingIds = new Set(remaining.map((r) => r.id));
    const allFreshPresent = fresh.every((id) => remainingIds.has(id));
    const noOldPresent = old.every((id) => !remainingIds.has(id));
    check('all fresh rows preserved', allFreshPresent, fresh.filter((id) => !remainingIds.has(id)));
    check('all old rows pruned', noOldPresent, old.filter((id) => remainingIds.has(id)));

    // Re-running prune is idempotent — deletes 0 more.
    const second = await pruneOldAuditRows(db, 30, silentLogger());
    check('second prune is no-op (0 deleted)', second.deleted === 0, second);

    // Cleanup.
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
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
    console.log('\n✅ audit-retention-test passed');
  })
  .catch((err) => {
    console.error('test crashed', err);
    process.exit(1);
  });
