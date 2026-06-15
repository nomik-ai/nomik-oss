#!/usr/bin/env node
// INVOICING ENGINE — P0 numbering Definition-of-Done test (INVOICING-ENGINE-SPEC §3).
//
// Proves the gapless per-workspace numbering primitive (workspace.next_number), UNDER THE APP ROLE
// (agentworkspace_app) with the workspace GUC bound:
//   (a) sequential calls return a gapless 1,2,3,… series per (workspace, scope);
//   (b) a number consumed in a ROLLED-BACK transaction is RETURNED (no gap) — the legal-numbering invariant;
//   (c) concurrent callers serialize to DISTINCT increasing values (the row lock);
//   (d) the gapless uniqueness fences + the function exist (structural);
//   (e) next_number without a workspace context is refused.
//
//   SUPERUSER_DATABASE_URL=postgres://... node test/invoicing-numbering-test.mjs
// Exit 0 = DoD met.

import pg from 'pg';

const URL = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

const c = new pg.Client({ connectionString: URL });
const c2 = new pg.Client({ connectionString: URL });
let pass = 0, fail = 0;
const ok = (cond, msg, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra ? '  — ' + extra : '')); }
};

// A unique, regex-valid (^[a-z][a-z0-9_]{0,40}$) throwaway scope per run so the series starts clean.
const rnd = () => 't' + Math.random().toString(36).replace(/[^a-z0-9]/g, '').slice(0, 12);
const scopes = [];
const newScope = () => { const s = rnd(); scopes.push(s); return s; };

async function nextN(client, wsId, scope) {
  const r = await client.query(`SELECT workspace.next_number($1) AS seq`, [scope]);
  return Number(r.rows[0].seq);
}
// app role + workspace GUC, one transaction; commits unless fn throws.
async function asApp(client, wsId, fn) {
  await client.query('BEGIN');
  await client.query('SET LOCAL ROLE agentworkspace_app');
  await client.query(`SELECT set_config('app.current_workspace', $1, true)`, [wsId]);
  try { const r = await fn(); await client.query('COMMIT'); return r; }
  catch (e) { try { await client.query('ROLLBACK'); } catch {} throw e; }
}

await c.connect();
await c2.connect();
try {
  // A workspace to scope by (reuse one; self-seed if the DB is empty).
  let ws = (await c.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 1`)).rows[0];
  if (!ws) {
    const owner = (await c.query(
      `INSERT INTO auth.users (email, display_name, password_hash)
       VALUES ('invoicing-test-owner@test.local', 'Invoicing Test', 'x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`)).rows[0];
    const id = crypto.randomUUID();
    await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [id]);
    await c.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'invoicing-num-test', $2)`, [id, owner.id]);
    await c.query(`SELECT set_config('app.current_workspace', '', false)`);
    ws = { id };
  }
  const wsId = ws.id;

  // (a) gapless sequential series
  const scopeA = newScope();
  const seq = await asApp(c, wsId, async () => {
    const out = [];
    for (let i = 0; i < 5; i++) out.push(await nextN(c, wsId, scopeA));
    return out;
  });
  ok(JSON.stringify(seq) === JSON.stringify([1, 2, 3, 4, 5]), 'sequential calls are gapless 1..5', JSON.stringify(seq));

  // (b) a rolled-back consumption returns the number (no gap)
  const scopeB = newScope();
  await c.query('BEGIN');
  await c.query('SET LOCAL ROLE agentworkspace_app');
  await c.query(`SELECT set_config('app.current_workspace', $1, true)`, [wsId]);
  const rolledBack = await nextN(c, wsId, scopeB);
  await c.query('ROLLBACK');
  const afterRollback = await asApp(c, wsId, () => nextN(c, wsId, scopeB));
  ok(rolledBack === 1 && afterRollback === 1, 'a rolled-back number is returned — no gap', `rolledBack=${rolledBack} afterRollback=${afterRollback}`);

  // (c) concurrency: two callers serialize to distinct increasing values via the row lock
  const scopeC = newScope();
  await c.query('BEGIN');
  await c.query('SET LOCAL ROLE agentworkspace_app');
  await c.query(`SELECT set_config('app.current_workspace', $1, true)`, [wsId]);
  const r1 = await nextN(c, wsId, scopeC); // takes the row lock, uncommitted
  // c2 calls the same scope — blocks on the lock until c1 commits. Do NOT await yet.
  await c2.query('BEGIN');
  await c2.query('SET LOCAL ROLE agentworkspace_app');
  await c2.query(`SELECT set_config('app.current_workspace', $1, true)`, [wsId]);
  const p2 = nextN(c2, wsId, scopeC);
  await new Promise((res) => setTimeout(res, 100)); // give c2 a beat to block
  await c.query('COMMIT'); // releases the lock → c2 proceeds
  const r2 = await p2;
  await c2.query('COMMIT');
  ok(r1 === 1 && r2 === 2, 'concurrent callers get distinct increasing numbers', `r1=${r1} r2=${r2}`);

  // (d) structural: the function + both gapless uniqueness fences exist
  const fn = await c.query(`SELECT 1 FROM pg_proc WHERE proname = 'next_number'`);
  ok((fn.rowCount ?? 0) > 0, 'workspace.next_number(text) exists');
  const idx = await c.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'workspace' AND indexname = ANY($1)`,
    [['ridx_invoice_number', 'ridx_credit_note_number']]);
  ok((idx.rowCount ?? 0) === 2, 'invoice + credit_note number unique fences exist', `${idx.rowCount}/2`);

  // (e) no workspace context is refused
  let refused = false;
  await c.query('BEGIN');
  await c.query('SET LOCAL ROLE agentworkspace_app');
  await c.query(`SELECT set_config('app.current_workspace', '', true)`);
  try { await nextN(c, '', newScope()); } catch { refused = true; }
  await c.query('ROLLBACK');
  ok(refused, 'next_number without a workspace context is refused');
} finally {
  // cleanup the throwaway series rows (superuser)
  try { await c.query(`DELETE FROM workspace.number_sequence WHERE scope = ANY($1)`, [scopes]); } catch {}
  await c.end(); await c2.end();
}

console.log(`\n${fail === 0 ? '✅' : '❌'} invoicing numbering DoD — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
