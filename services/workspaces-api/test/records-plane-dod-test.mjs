#!/usr/bin/env node
// B1 Records Plane — P0.1 Definition-of-Done test (RECORDS-PLANE-SPEC §14).
//
// Proves, UNDER THE LEAST-PRIVILEGE APP ROLE (agentworkspace_app, FORCE RLS active):
//   (a) register an object_type, then create / query / update a valid record;
//   (b) an unregistered object_type is rejected by the validation trigger;
//   (c) bad fields (missing required · wrong type · bad enum) are rejected by the trigger;
//   (d) cross-workspace read returns zero — wsA never sees wsB's records.
//
// Uses two existing workspaces and a throwaway object_type key, cleaned up at the end
// (superuser bypasses RLS for teardown). Writes nothing permanent.
//
//   SUPERUSER_DATABASE_URL=postgres://... node test/records-plane-dod-test.mjs
// Exit 0 = DoD met.

import pg from 'pg';

const URL = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';
const KEY = '__p01_records_dod';
const SCHEMA = {
  type: 'object',
  required: ['name'],
  properties: {
    name: { type: 'string', maxLength: 200 },
    age: { type: 'integer', minimum: 0 },
    tier: { type: 'string', enum: ['free', 'pro', 'enterprise'] },
  },
};

const c = new pg.Client({ connectionString: URL });
let pass = 0, fail = 0;
const ok = (cond, msg, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra ? '  — ' + extra : '')); }
};

// Run fn as the app role under a workspace GUC, in one transaction.
async function asApp(wsId, fn) {
  await c.query('BEGIN');
  await c.query('SET LOCAL ROLE agentworkspace_app');
  await c.query(`SELECT set_config('app.current_workspace', $1, true)`, [wsId]);
  try { const r = await fn(); await c.query('COMMIT'); return { ok: true, r }; }
  catch (e) { try { await c.query('ROLLBACK'); } catch {} return { ok: false, err: e }; }
}

async function cleanup() {
  await c.query(`DELETE FROM workspace.record WHERE object_type = $1`, [KEY]);
  await c.query(`DELETE FROM workspace.object_type WHERE key = $1`, [KEY]);
}

await c.connect();
try {
  // Self-seed two workspaces — CI's db-isolation job seeds none (mirrors goal-spine-test); a dev DB
  // reuses its existing rows. The GUC dance is for the SECURITY DEFINER oracle-quota AFTER INSERT trigger,
  // which runs as the non-bypassrls app role under D50 and needs app.current_workspace for the FORCE-RLS insert.
  let ws = (await c.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (ws.length < 2) {
    const owner = (await c.query(
      `INSERT INTO auth.users (email, display_name, password_hash)
       VALUES ('records-test-owner@test.local', 'Records Test Owner', 'x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`)).rows[0];
    for (let i = ws.length; i < 2; i++) {
      const id = crypto.randomUUID();
      await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [id]);
      await c.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`,
        [id, `records-dod-${i}`, owner.id]);
    }
    await c.query(`SELECT set_config('app.current_workspace', '', false)`);
    ws = (await c.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  }
  if (ws.length < 2) { console.error('need >=2 workspaces to test cross-tenant isolation'); process.exit(2); }
  const wsA = ws[0].id, wsB = ws[1].id;
  await cleanup();

  // (a) register type + create/query/update a valid record
  const a = await asApp(wsA, async () => {
    await c.query(
      `INSERT INTO workspace.object_type (workspace_id, key, label, field_schema) VALUES ($1,$2,'Contact',$3)`,
      [wsA, KEY, JSON.stringify(SCHEMA)]);
    const ins = await c.query(
      `INSERT INTO workspace.record (workspace_id, object_type, fields) VALUES ($1,$2,$3) RETURNING id`,
      [wsA, KEY, JSON.stringify({ name: 'Ann', age: 30, tier: 'pro' })]);
    const id = ins.rows[0].id;
    const n = (await c.query(`SELECT count(*)::int n FROM workspace.record WHERE object_type=$1`, [KEY])).rows[0].n;
    await c.query(`UPDATE workspace.record SET fields = fields || '{"age":31}'::jsonb WHERE id=$1`, [id]);
    return n;
  });
  ok(a.ok && a.r === 1, '(a) register type + create + query(=1) + update a valid record', a.err?.message);

  // (b) unregistered object_type rejected
  const b = await asApp(wsA, () => c.query(
    `INSERT INTO workspace.record (workspace_id, object_type, fields) VALUES ($1,'__nonexistent',$2)`,
    [wsA, JSON.stringify({ x: 1 })]));
  ok(!b.ok && /unknown object_type/.test(b.err?.message || ''), '(b) unregistered object_type rejected', b.ok ? 'insert SUCCEEDED' : b.err?.message);

  // (c) bad fields rejected by the trigger
  const bad = async (fields, label) => {
    const r = await asApp(wsA, () => c.query(
      `INSERT INTO workspace.record (workspace_id, object_type, fields) VALUES ($1,$2,$3)`,
      [wsA, KEY, JSON.stringify(fields)]));
    ok(!r.ok && /fail schema/.test(r.err?.message || ''), '(c) ' + label + ' rejected', r.ok ? 'insert SUCCEEDED' : r.err?.message);
  };
  await bad({ age: 30 }, 'missing required name');
  await bad({ name: 'Bob', age: 'thirty' }, 'wrong type (age=string)');
  await bad({ name: 'Bob', tier: 'platinum' }, 'bad enum (tier)');

  // (d) cross-workspace isolation — register same type + a record in wsB, confirm wsA can't see it
  await asApp(wsB, async () => {
    await c.query(`INSERT INTO workspace.object_type (workspace_id, key, label, field_schema) VALUES ($1,$2,'Contact',$3)`,
      [wsB, KEY, JSON.stringify(SCHEMA)]);
    await c.query(`INSERT INTO workspace.record (workspace_id, object_type, fields) VALUES ($1,$2,$3)`,
      [wsB, KEY, JSON.stringify({ name: 'Zoe' })]);
  });
  const d = await asApp(wsA, async () => {
    const total = (await c.query(`SELECT count(*)::int n FROM workspace.record WHERE object_type=$1`, [KEY])).rows[0].n;
    const foreign = (await c.query(`SELECT count(*)::int n FROM workspace.record WHERE object_type=$1 AND workspace_id<>$2`, [KEY, wsA])).rows[0].n;
    return { total, foreign };
  });
  ok(d.ok && d.r.total === 1 && d.r.foreign === 0, '(d) wsA sees only its own record (total=1, foreign=0)',
    d.ok ? `total=${d.r.total} foreign=${d.r.foreign}` : d.err?.message);

  await cleanup();
} finally {
  await c.end();
}

console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
