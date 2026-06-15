#!/usr/bin/env tsx
// Regression — re-OAuth on an already-active binding ROTATES the credential
// (revokes the prior active row → activates the new pending row) instead of
// 23505-crashing on `uniq_connector_binding_active`.
//
// Covers the two pieces shipped together:
//   - PostgresConnectorRepository.revokePriorActive(kind, authMode) — the
//     new repo method (UPDATE status='revoked' on every active row in the
//     RLS-scoped workspace for the given kind+authMode).
//   - ConnectorsController.oauthCallback — calls revokePriorActive before
//     activate so the active-slot is freed before the UPDATE collides.
//
// Real Postgres. No HTTP boot — exercises the repo through `runInWorkspace`
// exactly the way the controller does, which is what produces the bug.
//
// Usage: pnpm --filter @agentworkspace/workspaces-api run test:reoauth-rotation
// Env:   SUPERUSER_DATABASE_URL (postgres superuser; bypasses RLS for seed)
//        PGHOST/PGPORT/CONSOLIDATED_DB (defaults: localhost:15432, …_auth)

import pg from 'pg';
import crypto from 'crypto';
import { createLogger, transports } from 'winston';
import { Database } from '@nomik/platform';
import { PostgresConnectorRepository } from '../../src/modules/connectors/PostgresConnectorRepository';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB_NAME = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB_NAME}`;

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

function uuid(): string {
  return crypto.randomUUID();
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  const WS_A = uuid();
  const WS_B = uuid();
  const EMAIL_A = `reoauth-rotation-a-${Date.now()}@test.local`;
  const EMAIL_B = `reoauth-rotation-b-${Date.now()}@test.local`;
  let userA: string, userB: string, princA: string, princB: string;

  try {
    // Seed: two users + two workspaces + membership rows (owner role).
    userA = (
      await su.query(
        `INSERT INTO auth.users (email, password_hash, display_name) VALUES ($1,'','User A') RETURNING id`,
        [EMAIL_A],
      )
    ).rows[0].id;
    userB = (
      await su.query(
        `INSERT INTO auth.users (email, password_hash, display_name) VALUES ($1,'','User B') RETURNING id`,
        [EMAIL_B],
      )
    ).rows[0].id;
    princA = (
      await su.query(`SELECT identity.ensure_human_principal($1) AS id`, [userA])
    ).rows[0].id;
    princB = (
      await su.query(`SELECT identity.ensure_human_principal($1) AS id`, [userB])
    ).rows[0].id;
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3), ($4, $5, $6)`,
      [WS_A, 'Reoauth WS A', userA, WS_B, 'Reoauth WS B', userB],
    );
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
       VALUES ($1, $2, 'owner'), ($3, $4, 'owner')`,
      [WS_A, princA, WS_B, princB],
    );

    const logger = createLogger({ silent: true, transports: [new transports.Console({ silent: true })] });
    const db = new Database(
      { host: HOST, port: PG_PORT, database: DB_NAME, user: APP_USER, username: APP_USER, password: APP_PASSWORD },
      logger,
    );
    await db.connect();
    const repo = new PostgresConnectorRepository(db);

    // Helper: insert a binding for a given workspace at superuser level so
    // the RLS-scoped repo call below is exercised against pre-seeded state.
    const seedBinding = async (
      ws: string,
      princ: string,
      kind: string,
      authMode: string,
      status: 'active' | 'pending' | 'revoked',
    ): Promise<string> => {
      const id = uuid();
      const vaultRef = status === 'active' ? `connector:${kind}:${id}` : null;
      const lastValidatedAt = status === 'active' ? 'now()' : 'NULL';
      await su.query(
        `INSERT INTO workspace.connector_binding
           (id, workspace_id, kind, auth_mode, status, credentials_vault_ref,
            created_by_principal_id, tier_detected, last_validated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, ${lastValidatedAt})`,
        [id, ws, kind, authMode, status, vaultRef, princ],
      );
      return id;
    };

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT1 — revokePriorActive returns 0 when no active row exists');
    let revoked = await db.runInWorkspace(
      { workspaceId: WS_A, principalId: princA },
      () => repo.revokePriorActive('hubspot', 'oauth'),
    );
    check('rowCount=0 on empty state', revoked === 0, revoked);

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT2 — revokePriorActive flips the matching active row');
    const wsAStripeActive = await seedBinding(WS_A, princA, 'stripe', 'oauth', 'active');
    revoked = await db.runInWorkspace(
      { workspaceId: WS_A, principalId: princA },
      () => repo.revokePriorActive('stripe', 'oauth'),
    );
    check('rowCount=1', revoked === 1, revoked);
    const wsAStripeRow = await su.query<{ status: string }>(
      `SELECT status FROM workspace.connector_binding WHERE id = $1`,
      [wsAStripeActive],
    );
    check('previously-active stripe row is now revoked', wsAStripeRow.rows[0]?.status === 'revoked');

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT3 — revokePriorActive ignores other kinds / other auth_modes');
    const wsAGhActive = await seedBinding(WS_A, princA, 'github', 'oauth', 'active');
    const wsAHubApi = await seedBinding(WS_A, princA, 'hubspot', 'api_key', 'active');
    revoked = await db.runInWorkspace(
      { workspaceId: WS_A, principalId: princA },
      () => repo.revokePriorActive('hubspot', 'oauth'),
    );
    check(
      'rowCount=0 — no active hubspot+oauth row',
      revoked === 0,
      revoked,
    );
    const ghRow = await su.query<{ status: string }>(
      `SELECT status FROM workspace.connector_binding WHERE id = $1`,
      [wsAGhActive],
    );
    check('github+oauth active row untouched', ghRow.rows[0]?.status === 'active');
    const hubApiRow = await su.query<{ status: string }>(
      `SELECT status FROM workspace.connector_binding WHERE id = $1`,
      [wsAHubApi],
    );
    check('hubspot+api_key active row untouched', hubApiRow.rows[0]?.status === 'active');

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT4 — revokePriorActive does NOT touch pending or revoked rows');
    const wsANotionPending = await seedBinding(WS_A, princA, 'notion', 'oauth', 'pending');
    const wsALinearRevoked = await seedBinding(WS_A, princA, 'linear', 'oauth', 'revoked');
    await db.runInWorkspace(
      { workspaceId: WS_A, principalId: princA },
      () => repo.revokePriorActive('notion', 'oauth'),
    );
    await db.runInWorkspace(
      { workspaceId: WS_A, principalId: princA },
      () => repo.revokePriorActive('linear', 'oauth'),
    );
    const notionRow = await su.query<{ status: string }>(
      `SELECT status FROM workspace.connector_binding WHERE id = $1`,
      [wsANotionPending],
    );
    check('pending row stays pending', notionRow.rows[0]?.status === 'pending');
    const linearRow = await su.query<{ status: string }>(
      `SELECT status FROM workspace.connector_binding WHERE id = $1`,
      [wsALinearRevoked],
    );
    check('already-revoked row stays revoked', linearRow.rows[0]?.status === 'revoked');

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT5 — cross-tenant: WS_B active rows are invisible from WS_A context');
    const wsBStripeActive = await seedBinding(WS_B, princB, 'stripe', 'oauth', 'active');
    revoked = await db.runInWorkspace(
      { workspaceId: WS_A, principalId: princA },
      () => repo.revokePriorActive('stripe', 'oauth'),
    );
    check('rowCount=0 — RLS scopes to WS_A; WS_B row untouched', revoked === 0, revoked);
    const wsBRow = await su.query<{ status: string }>(
      `SELECT status FROM workspace.connector_binding WHERE id = $1`,
      [wsBStripeActive],
    );
    check('WS_B stripe row still active', wsBRow.rows[0]?.status === 'active');

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT6 — full rotation: insert pending → revokePriorActive → activate succeeds');
    // Reset: WS_A has the github+oauth active row from T3.
    // Insert a fresh pending row for github+oauth via the SAME repo path the
    // controller uses (via runInWorkspace) to prove they coexist.
    const newPendingId = uuid();
    await db.runInWorkspace(
      { workspaceId: WS_A, principalId: princA },
      async () => {
        await db.query(
          `INSERT INTO workspace.connector_binding
             (id, workspace_id, kind, auth_mode, status, created_by_principal_id)
           VALUES ($1, $2, 'github', 'oauth', 'pending', $3)`,
          [newPendingId, WS_A, princA],
        );
        // Re-OAuth: revoke the prior active, then activate the new pending.
        await repo.revokePriorActive('github', 'oauth');
        await repo.activate(newPendingId, `connector:github:${newPendingId}`, {});
      },
    );
    const finalRows = await su.query<{ id: string; status: string }>(
      `SELECT id, status FROM workspace.connector_binding
        WHERE workspace_id = $1 AND kind = 'github' AND auth_mode = 'oauth'
        ORDER BY created_at`,
      [WS_A],
    );
    check('two github+oauth rows now exist (old + new)', finalRows.rowCount === 2);
    check(
      'old github row is revoked',
      finalRows.rows.find((r) => r.id === wsAGhActive)?.status === 'revoked',
    );
    check(
      'new github row is active',
      finalRows.rows.find((r) => r.id === newPendingId)?.status === 'active',
    );

    await db.close?.().catch(() => {});
  } finally {
    // Teardown.
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
    await su.query(
      `DELETE FROM identity.principals WHERE user_id = ANY($1)`,
      [[userA!, userB!]],
    );
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_A, EMAIL_B]]);
    await su.end().catch(() => {});
  }

  if (failures > 0) {
    console.error(`\n❌ ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✅ re-OAuth rotation test green');
}

main().catch((err) => {
  console.error('reoauth-rotation-test crashed:', err?.stack || err);
  process.exit(2);
});
