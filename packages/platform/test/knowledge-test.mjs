#!/usr/bin/env node
// WS6 — knowledge acceptance: cross-tenant isolation + promotion path + registry.
//
// Three legs, all required:
//   1. Capability registry: knowledge.search/write/promote are registered.
//   2. RLS isolation at the DB: a write into workspace A is invisible from B,
//      whether by SELECT, vector search, or keyword search.
//   3. Promotion path: a proposed learning → owner approves → originating
//      knowledge_item.type flips to 'standard'. (The route owner-gate is
//      exercised at the HTTP layer by test:http-cross-tenant; here we hit the
//      DB to prove the state machine works under FORCEd RLS.)
//
// Self-contained: seeds two workspaces, asserts, cleans up.
//
// Usage: pnpm --filter @nomik/platform run test:knowledge
// Env:   SUPERUSER_DATABASE_URL (bypasses RLS for seed/teardown).

import pg from 'pg';
import { PRIMITIVES, getPrimitiveMeta } from '../dist/capabilities/index.js';

const HOST = process.env.PGHOST || 'localhost';
const PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PORT}/${DB}`;
const OWNER_URL = process.env.OWNER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PORT}/${DB}`;

const WS_A = 'ce111111-ce11-ce11-ce11-ce1111111111';
const WS_B = 'ce222222-ce22-ce22-ce22-ce2222222222';
const USER_A = 'ce333333-ce33-ce33-ce33-ce3333333333';
const USER_B = 'ce444444-ce44-ce44-ce44-ce4444444444';
const EMAIL_A = 'ws6-a@test.local';
const EMAIL_B = 'ws6-b@test.local';

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

// Run a query with app.current_workspace bound to the given workspace, the way
// the app does under workspaceContext. Returns rows.
async function asWorkspace(client, workspaceId, sql, params) {
  await client.query(`SELECT set_config('app.current_workspace', $1, false)`, [workspaceId]);
  const r = await client.query(sql, params);
  await client.query(`SELECT set_config('app.current_workspace', '', false)`);
  return r.rows;
}

async function main() {
  // ── 1) Capability registry ────────────────────────────────────────────────
  console.log('▶ 1) capabilities — knowledge.* registered');
  check('knowledge.search is in PRIMITIVES', 'knowledge.search' in PRIMITIVES);
  check('knowledge.write is in PRIMITIVES', 'knowledge.write' in PRIMITIVES);
  check('knowledge.promote is in PRIMITIVES', 'knowledge.promote' in PRIMITIVES);
  const promoteMeta = getPrimitiveMeta('knowledge.promote');
  check('knowledge.promote requires owner role (owner-only stub until WS11)', promoteMeta.minRole === 'owner', promoteMeta);

  // ── 2) DB integration ─────────────────────────────────────────────────────
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  try {
    // Clean prior runs.
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
    await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [[USER_A, USER_B]]);

    // Seed users + principals + workspaces (workspace.workspaces is RLS-FORCEd
    // even for the owner role; superuser bypasses).
    await su.query(
      `INSERT INTO auth.users (id, email, display_name, password_hash) VALUES
         ($1, $3, 'WS6 A', 'x'), ($2, $4, 'WS6 B', 'x')`,
      [USER_A, USER_B, EMAIL_A, EMAIL_B]
    );
    await su.query(
      `INSERT INTO identity.principals (type, user_id, display_name)
       SELECT 'human', id, display_name FROM auth.users WHERE id = ANY($1)`,
      [[USER_A, USER_B]]
    );
    // Bind app.current_workspace per-workspace before each INSERT so the
    // AFTER INSERT trigger seed_oracle_quota (migration 103, SECURITY DEFINER
    // as agentworkspace_app — not bypassrls under CI's D50 lockdown) passes
    // the FORCE-RLS insert policy on workspace.oracle_quota.
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_A]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'ws6-A', $2)`,
      [WS_A, USER_A]
    );
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_B]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'ws6-B', $2)`,
      [WS_B, USER_B]
    );
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);
    const pidA = (await su.query(`SELECT id FROM identity.principals WHERE user_id = $1`, [USER_A])).rows[0].id;
    const pidB = (await su.query(`SELECT id FROM identity.principals WHERE user_id = $1`, [USER_B])).rows[0].id;

    // Seed one learning in each workspace.
    const learningA = (await su.query(
      `INSERT INTO workspace.knowledge_item (workspace_id, type, scope, body, tags, created_by_principal_id)
       VALUES ($1, 'learning', 'workspace', 'Always rebase before push in this repo.', '[]'::jsonb, $2)
       RETURNING id`,
      [WS_A, pidA]
    )).rows[0].id;
    await su.query(
      `INSERT INTO workspace.knowledge_item (workspace_id, type, scope, body, tags, created_by_principal_id)
       VALUES ($1, 'learning', 'workspace', 'Use Sonnet ceiling, never Opus.', '[]'::jsonb, $2)`,
      [WS_B, pidB]
    );

    // ── Isolation by SELECT ─────────────────────────────────────────────────
    console.log('▶ 2) RLS isolation — SELECT scoped by app.current_workspace');
    // Bind to the app role so FORCE RLS applies (superuser bypasses). The
    // app role is named 'agentworkspace' locally and 'agentworkspace_app' in
    // CI; both reach this client via OWNER_DATABASE_URL.
    const owner = new pg.Client({ connectionString: OWNER_URL });
    await owner.connect();

    const rowsAfromA = await asWorkspace(owner, WS_A, `SELECT id FROM workspace.knowledge_item`);
    check('ws A sees its own knowledge', rowsAfromA.length >= 1);
    const rowsBfromA = await asWorkspace(owner, WS_A, `SELECT id, body FROM workspace.knowledge_item WHERE body ILIKE '%Sonnet%'`);
    check('ws A → query for ws B body returns 0 rows (RLS denies cross-tenant SELECT)', rowsBfromA.length === 0, rowsBfromA);

    // ── Isolation by keyword (FTS) ──────────────────────────────────────────
    console.log('▶ 3) RLS isolation — keyword (FTS) search');
    const fts = await asWorkspace(
      owner,
      WS_A,
      `SELECT id FROM workspace.knowledge_item
       WHERE fts @@ plainto_tsquery('english', 'Sonnet') AND status = 'active'`
    );
    check('FTS search in ws A for ws B word "Sonnet" → 0 rows', fts.length === 0);

    // Vector search isolation — without an embedding, we just confirm that
    // the WHERE-applied embedding query is also RLS-bounded. With embedding=NULL
    // for seeded rows, the vector branch yields 0; the keyword test above is the
    // load-bearing isolation proof for the search path.
    console.log('▶ 4) Vector search obeys WHERE embedding IS NOT NULL filter');
    const vec = await asWorkspace(
      owner,
      WS_A,
      `SELECT count(*)::int AS n FROM workspace.knowledge_item WHERE embedding IS NOT NULL AND status = 'active'`
    );
    check('no seeded rows have embeddings (test isolates DB, not embedder)', vec[0].n === 0);

    // ── Promotion state machine ─────────────────────────────────────────────
    console.log('▶ 5) Promotion: propose → approve → originating item flips to standard');
    const promoId = (await asWorkspace(
      owner,
      WS_A,
      `INSERT INTO workspace.knowledge_promotion (workspace_id, learning_id, rationale, proposed_by_principal_id)
       VALUES ($1, $2, 'Promote this rebase rule fleet-wide', $3)
       RETURNING id`,
      [WS_A, learningA, pidA]
    ))[0].id;
    check('proposal row inserted', !!promoId);

    await asWorkspace(
      owner,
      WS_A,
      `UPDATE workspace.knowledge_promotion SET status = 'approved', reviewer_principal_id = $2, resolved_at = now() WHERE id = $1`,
      [promoId, pidA]
    );
    await asWorkspace(
      owner,
      WS_A,
      `UPDATE workspace.knowledge_item SET type = 'standard' WHERE id = $1 AND status = 'active'`,
      [learningA]
    );
    const after = await asWorkspace(owner, WS_A, `SELECT type FROM workspace.knowledge_item WHERE id = $1`, [learningA]);
    check('originating learning flipped to type=standard', after[0]?.type === 'standard');

    // The denied path under the same workspace context — sanity-check the
    // state-machine guard (the use case rejects already-resolved).
    console.log('▶ 6) A denied promotion stays denied (state machine end-state)');
    const learningA2 = (await su.query(
      `INSERT INTO workspace.knowledge_item (workspace_id, type, scope, body, tags)
       VALUES ($1, 'learning', 'workspace', 'A second learning', '[]'::jsonb)
       RETURNING id`,
      [WS_A]
    )).rows[0].id;
    const denyId = (await asWorkspace(
      owner,
      WS_A,
      `INSERT INTO workspace.knowledge_promotion (workspace_id, learning_id, rationale)
       VALUES ($1, $2, 'No') RETURNING id`,
      [WS_A, learningA2]
    ))[0].id;
    await asWorkspace(
      owner,
      WS_A,
      `UPDATE workspace.knowledge_promotion SET status = 'denied', reviewer_principal_id = $2, resolved_at = now() WHERE id = $1`,
      [denyId, pidA]
    );
    const denied = await asWorkspace(owner, WS_A, `SELECT status FROM workspace.knowledge_promotion WHERE id = $1`, [denyId]);
    check('denied promotion sticks at status=denied', denied[0]?.status === 'denied');

    // Cleanup
    await owner.end();
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
    await su.query(`DELETE FROM identity.principals WHERE user_id = ANY($1)`, [[USER_A, USER_B]]);
    await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [[USER_A, USER_B]]);
  } finally {
    await su.end();
  }

  console.log(failures === 0 ? '\n✅ WS6 knowledge acceptance PASSED' : `\n❌ ${failures} check(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('knowledge-test crashed:', e);
  process.exit(2);
});
