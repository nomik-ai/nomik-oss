#!/usr/bin/env tsx
// D50 defense-in-depth — explicit workspace_id predicate regression gate.
//
// Several repository sites used to be `SELECT ... LIMIT 1` and relied
// entirely on FORCE RLS to scope the result. Under D50 the app role
// (`agentworkspace_app`) is NOSUPERUSER NOBYPASSRLS so RLS is hard-enforced;
// this gate exercises the post-fix SQL with a SUPERUSER connection (where
// RLS is implicitly bypassed) and proves the explicit `workspace_id` /
// `app.current_workspace` predicates still scope the result correctly.
//
// Sites covered (one assertion each — table-driven):
//   • workspace.oracle_quota       (PostgresOracleQuotaRepository.findCurrent)
//   • workspace.connector_binding  (WorkflowRunner.runConnectorAction)
//   • workspace.vault_secrets      (WorkspaceVaultReader — 3 sites, same SQL)
//   • workspace.knowledge_item     (PostgresKnowledgeRepository.findItem)
//   • workspace.knowledge_promotion (PostgresKnowledgeRepository.findPromotion)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'node:crypto';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const SUPER_USER = process.env.SUPERUSER_DB_USER || 'agentworkspace';
const SUPER_PASSWORD = process.env.SUPERUSER_DB_PASSWORD || process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${SUPER_USER}:${SUPER_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

function ws(label: string): string {
  const h = crypto.createHash('sha256').update(`wrr-${label}`).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const WS_A = ws('A');
const WS_B = ws('B');
const KEY_NAME = 'wrr-vault-key';
const ITEM_A = ws('item-A');
const ITEM_B = ws('item-B');
const PROMO_A = ws('promo-A');
const PROMO_B = ws('promo-B');
const OWNER_EMAIL = 'wrr-owner@test.local';

let client: pg.Client | null = null;
let infraOk = false;

before(async () => {
  client = new pg.Client({ connectionString: SUPER_URL });
  try {
    await client.connect();
    infraOk = true;
  } catch (err) {
    console.warn(`[skip] Postgres unreachable at ${HOST}:${PG_PORT} — ${(err as Error).message}`);
    client = null;
    return;
  }

  const { rows: [{ id: ownerId }] } = await client.query<{ id: string }>(
    `INSERT INTO auth.users (email, display_name, password_hash, is_active, is_email_verified)
     VALUES ($1, $1, 'x', true, true)
     ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
     RETURNING id`,
    [OWNER_EMAIL],
  );
  const { rows: [{ id: principalId }] } = await client.query<{ id: string }>(
    `INSERT INTO identity.principals (type, user_id, display_name)
     VALUES ('human', $1, 'wrr-owner')
     ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
     RETURNING id`,
    [ownerId],
  );

  for (const [w, itemId, promoId] of [[WS_A, ITEM_A, PROMO_A], [WS_B, ITEM_B, PROMO_B]] as const) {
    await client.query(`SELECT set_config('app.current_workspace', $1, false)`, [w]);
    await client.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
      [w, `wrr-${w.slice(0, 8)}`, ownerId],
    );
    await client.query(
      `INSERT INTO workspace.connector_binding (workspace_id, kind, status, credentials_vault_ref, created_by_principal_id, auth_mode)
       VALUES ($1, 'github', 'active', $2, $3, 'api_key') ON CONFLICT DO NOTHING`,
      [w, `binding-${w.slice(0, 8)}`, principalId],
    );
    await client.query(
      `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext)
       VALUES ($1, $2, $3) ON CONFLICT (workspace_id, key_name) DO NOTHING`,
      [w, KEY_NAME, `cipher-${w.slice(0, 8)}`],
    );
    await client.query(
      `INSERT INTO workspace.knowledge_item (id, workspace_id, type, scope, body, tags, status)
       VALUES ($1, $2, 'learning', 'workspace', 'body', '[]'::jsonb, 'active') ON CONFLICT (id) DO NOTHING`,
      [itemId, w],
    );
    await client.query(
      `INSERT INTO workspace.knowledge_promotion (id, workspace_id, learning_id, rationale, status)
       VALUES ($1, $2, $3, 'reason', 'pending') ON CONFLICT (id) DO NOTHING`,
      [promoId, w, itemId],
    );
  }
});

after(async () => {
  if (!client) return;
  await client.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
  await client.end();
});

// Each row exercises one repository site under the worst-case (SUPERUSER
// connection, GUC bound to B) and asserts the explicit workspace_id
// predicate still scopes the result to B's row only. Pre-fix code under
// the same conditions could return A's row.
interface Case {
  name: string;
  sql: string;
  params: unknown[];
  expectRows: number;
  expectWorkspace?: string;
}

const CASES: Case[] = [
  {
    name: 'oracle_quota.findCurrent → bound workspace only',
    sql: `SELECT workspace_id FROM workspace.oracle_quota
           WHERE workspace_id::text = current_setting('app.current_workspace', true) LIMIT 1`,
    params: [],
    expectRows: 1,
    expectWorkspace: WS_B,
  },
  {
    name: 'connector_binding (WorkflowRunner) → explicit workspace_id required',
    sql: `SELECT workspace_id FROM workspace.connector_binding
           WHERE kind = $1 AND status = 'active' AND workspace_id = $2
           ORDER BY created_at DESC LIMIT 1`,
    params: ['github', WS_B],
    expectRows: 1,
    expectWorkspace: WS_B,
  },
  {
    name: 'vault_secrets (WorkspaceVaultReader) → explicit workspace_id required',
    sql: `SELECT workspace_id FROM workspace.vault_secrets
           WHERE key_name = $1 AND workspace_id = $2 LIMIT 1`,
    params: [KEY_NAME, WS_B],
    expectRows: 1,
    expectWorkspace: WS_B,
  },
  {
    name: "knowledge_item.findItem with A's id but workspace=B → zero rows",
    sql: `SELECT workspace_id FROM workspace.knowledge_item
           WHERE id = $1 AND workspace_id = $2 LIMIT 1`,
    params: [ITEM_A, WS_B],
    expectRows: 0,
  },
  {
    name: "knowledge_promotion.findPromotion with A's id but workspace=B → zero rows",
    sql: `SELECT workspace_id FROM workspace.knowledge_promotion
           WHERE id = $1 AND workspace_id = $2 LIMIT 1`,
    params: [PROMO_A, WS_B],
    expectRows: 0,
  },
];

for (const c of CASES) {
  test(c.name, async () => {
    if (!infraOk || !client) return; // before() already warned
    await client.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_B]);
    const r = await client.query<{ workspace_id: string }>(c.sql, c.params);
    assert.equal(r.rowCount, c.expectRows);
    if (c.expectWorkspace) assert.equal(r.rows[0]?.workspace_id, c.expectWorkspace);
  });
}
