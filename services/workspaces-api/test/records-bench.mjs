#!/usr/bin/env node
// B1 Records Plane — P0.2 performance bench (RECORDS-PLANE-SPEC §12).
//
// Seeds ~1M records into one workspace and measures:
//   1. validation-trigger write overhead (insert N rows with vs without the trigger);
//   2. the well-indexed keyset first-page query (sort on a promoted column) vs the
//      <50ms p95 target, under the app role + RLS, via EXPLAIN (ANALYZE, BUFFERS);
//   3. keyset next-page (cursor) — O(page), independent of offset;
//   4. a cross-filter query (filter on one promoted col, sort on another) to show the
//      gap a single-field promotion leaves vs a §5.2 multi-column grid index.
//
//   ROWS=1000000 node test/records-bench.mjs     (run from services/workspaces-api)
// Seeds as superuser (RLS bypassed for the bulk load); queries SET ROLE agentworkspace_app.

import pg from 'pg';

const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';
const KEY = 'bench_contact';
const ROWS = Number(process.env.ROWS || 1_000_000);
const SCHEMA = {
  type: 'object', required: ['name'], additionalProperties: false,
  properties: {
    name: { type: 'string', maxLength: 200 },
    tier: { type: 'string', enum: ['free', 'pro', 'enterprise'] },
    lifetime_value: { type: 'integer' },
  },
};
const ms = (t0) => Number(process.hrtime.bigint() - t0) / 1e6;
const fmt = (n) => n.toLocaleString('en-US');

const c = new pg.Client({ connectionString: SUPER });
await c.connect();

const insertN = (n) => c.query(
  `INSERT INTO workspace.record (workspace_id, object_type, fields)
   SELECT $1, $2, jsonb_build_object(
     'name', 'n' || g,
     'tier', (ARRAY['free','pro','enterprise'])[1 + floor(random()*3)::int],
     'lifetime_value', floor(random()*1000000)::int)
   FROM generate_series(1, $3) g`, [ws, KEY, n]);

let ws;
try {
  ws = (await c.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 1`)).rows[0].id;
  const cleanup = async () => {
    process.stdout.write('cleanup… ');
    const t = process.hrtime.bigint();
    await c.query(`DELETE FROM workspace.record WHERE object_type = $1`, [KEY]);
    await c.query(`DELETE FROM workspace.object_type WHERE key = $1`, [KEY]);
    console.log(`done (${ms(t).toFixed(0)}ms)`);
  };
  await cleanup();
  await c.query(`INSERT INTO workspace.object_type (workspace_id, key, label, field_schema) VALUES ($1,$2,'Bench',$3)`,
    [ws, KEY, JSON.stringify(SCHEMA)]);

  // ── 1. validation overhead ──
  const N = 5000;
  let t = process.hrtime.bigint(); await insertN(N); const withTrig = ms(t);
  await c.query(`ALTER TABLE workspace.record DISABLE TRIGGER record_validate_trg`);
  t = process.hrtime.bigint(); await insertN(N); const noTrig = ms(t);
  const perRowOverhead = (withTrig - noTrig) / N;
  console.log(`\n[1] validation overhead (N=${fmt(N)}):`);
  console.log(`    with trigger    : ${withTrig.toFixed(0)}ms  (${(withTrig / N).toFixed(3)}ms/row)`);
  console.log(`    without trigger : ${noTrig.toFixed(0)}ms  (${(noTrig / N).toFixed(3)}ms/row)`);
  console.log(`    trigger cost    : ${perRowOverhead.toFixed(3)}ms/row  (+${((withTrig - noTrig) / noTrig * 100).toFixed(0)}%)`);

  // ── bulk seed the rest (trigger disabled for speed) ──
  let remaining = ROWS - 2 * N;
  const CHUNK = 100_000;
  process.stdout.write(`\n[seed] to ${fmt(ROWS)} rows… `);
  t = process.hrtime.bigint();
  while (remaining > 0) { const n = Math.min(CHUNK, remaining); await insertN(n); remaining -= n; process.stdout.write('.'); }
  await c.query(`ALTER TABLE workspace.record ENABLE TRIGGER record_validate_trg`);
  console.log(` ${(ms(t) / 1000).toFixed(1)}s`);
  process.stdout.write('[analyze]… ');
  t = process.hrtime.bigint(); await c.query(`ANALYZE workspace.record`); console.log(`${(ms(t) / 1000).toFixed(1)}s`);
  const total = (await c.query(`SELECT count(*)::int n FROM workspace.record WHERE object_type=$1`, [KEY])).rows[0].n;
  console.log(`    seeded ${fmt(total)} bench records`);

  // ── 2/3/4. query under the app role + RLS ──
  await c.query('BEGIN');
  await c.query('SET LOCAL ROLE agentworkspace_app');
  await c.query(`SELECT set_config('app.current_workspace', $1, true)`, [ws]);
  const timeit = async (sql, params, runs = 12) => {
    await c.query(sql, params); // warm
    const xs = [];
    for (let i = 0; i < runs; i++) { const s = process.hrtime.bigint(); await c.query(sql, params); xs.push(ms(s)); }
    xs.sort((a, b) => a - b);
    return { p50: xs[Math.floor(runs * 0.5)], p95: xs[Math.floor(runs * 0.95)], min: xs[0] };
  };
  const planNode = async (sql, params) =>
    (await c.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params)).rows[0]['QUERY PLAN'][0].Plan;

  const gridSql = `SELECT id, f_lifetime_value FROM workspace.record
    WHERE workspace_id = current_setting('app.current_workspace', true)::uuid AND object_type = $1
    ORDER BY f_lifetime_value ASC, id ASC LIMIT 50`;
  const g = await timeit(gridSql, [KEY]);
  const gPlan = await planNode(gridSql, [KEY]);
  console.log(`\n[2] keyset first-page, sort f_lifetime_value (well-indexed):`);
  console.log(`    p50 ${g.p50.toFixed(2)}ms · p95 ${g.p95.toFixed(2)}ms · min ${g.min.toFixed(2)}ms   (target <50ms p95)  ${g.p95 < 50 ? 'PASS ✅' : 'MISS ❌'}`);
  console.log(`    plan: ${gPlan['Node Type']} → ${JSON.stringify(gPlan.Plans?.[0]?.['Index Name'] || gPlan['Index Name'] || gPlan.Plans?.[0]?.['Node Type'] || '?')}`);

  // next page via keyset cursor — should match first-page cost, independent of offset
  const lastVal = (await c.query(gridSql, [KEY])).rows[49];
  const nextSql = `SELECT id, f_lifetime_value FROM workspace.record
    WHERE workspace_id = current_setting('app.current_workspace', true)::uuid AND object_type = $1
      AND (f_lifetime_value, id) > ($2, $3)
    ORDER BY f_lifetime_value ASC, id ASC LIMIT 50`;
  const nx = await timeit(nextSql, [KEY, lastVal.f_lifetime_value, lastVal.id]);
  console.log(`\n[3] keyset next-page (cursor): p50 ${nx.p50.toFixed(2)}ms · p95 ${nx.p95.toFixed(2)}ms   (O(page), offset-independent)  ${nx.p95 < 50 ? 'PASS ✅' : 'MISS ❌'}`);

  const crossSql = `SELECT id, f_lifetime_value FROM workspace.record
    WHERE workspace_id = current_setting('app.current_workspace', true)::uuid AND object_type = $1 AND f_tier = 'pro'
    ORDER BY f_lifetime_value ASC, id ASC LIMIT 50`;
  const x = await timeit(crossSql, [KEY]);
  console.log(`\n[4] cross-filter (filter f_tier + sort f_lifetime_value, single-field indexes only):`);
  console.log(`    p50 ${x.p50.toFixed(2)}ms · p95 ${x.p95.toFixed(2)}ms   ${x.p95 < 50 ? 'PASS ✅' : 'shows the §5.2 multi-column grid-index gap ⚠️'}`);
  await c.query('ROLLBACK');

  await cleanup();
} finally {
  await c.end();
}
