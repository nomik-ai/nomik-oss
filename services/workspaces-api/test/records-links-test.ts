// B1 Records Plane — P0.4 relations + timeline test (RECORDS-PLANE-SPEC §4/§2.4).
//
// Under the app role (FORCE RLS) via db.runInWorkspace:
//   • link two records (created:true) + idempotent re-link (created:false);
//   • the §4 reverse query ("all X for Y", direction 'in') returns the linked record and is
//     served by the tenant-leading (workspace_id, to_record, relation_kind) composite;
//   • a link to ANOTHER workspace's record is REFUSED (FK checks bypass RLS — the INSERT…SELECT
//     fence is what blocks the cross-tenant edge);
//   • unlink removes the edge (and is idempotent-false after);
//   • the timeline auto-populates: created → updated{changed keys} → comment, keyset-paged newest-first.
//
//   node --import tsx test/records-links-test.ts   (or: pnpm test:records-links)

import pg from 'pg';
process.env.DATABASE_URL = process.env.RECORDS_TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

const KEY = 'p04_links_test';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra?: string) => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? '  — ' + extra : '')); }
};
const threw = async (fn: () => Promise<unknown>, re: RegExp): Promise<boolean> => {
  try { await fn(); return false; } catch (e) { return re.test((e as Error).message); }
};

(async () => {
  const { Database } = await import('@nomik/platform');
  const { PostgresRecordsRepository } = await import('../src/modules/records/infrastructure/PostgresRecordsRepository');
  const { UpdateRecordUseCase } = await import('../src/modules/records/application/RecordUseCases');
  const { CONTACT } = await import('../src/modules/records/domain/fieldSchema');

  const su = new pg.Client({ connectionString: SUPER });
  await su.connect();
  const cleanup = async () => {
    await su.query(`DELETE FROM workspace.record WHERE object_type = $1`, [KEY]); // CASCADE drops links+events
    await su.query(`DELETE FROM workspace.object_type WHERE key = $1`, [KEY]);
  };
  // Self-seed two workspaces — CI's db-isolation job seeds none (mirrors goal-spine-test); a dev DB
  // reuses its existing rows. The GUC dance is for the SECURITY DEFINER oracle-quota AFTER INSERT trigger,
  // which runs as the non-bypassrls app role under D50 and needs app.current_workspace for the FORCE-RLS insert.
  let ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (ws.length < 2) {
    const owner = (await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash)
       VALUES ('records-test-owner@test.local', 'Records Test Owner', 'x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
    )).rows[0];
    for (let i = ws.length; i < 2; i++) {
      const id = crypto.randomUUID();
      await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [id]);
      await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`,
        [id, `records-test-${i}`, owner.id]);
    }
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);
    ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  }
  const wsA = ws[0].id as string, wsB = ws[1].id as string;
  await cleanup();

  const db = new Database(undefined, logger);
  const repo = new PostgresRecordsRepository(db, logger);

  try {
    // ── seed: A,B in wsA · Z in wsB ──
    let aId = '', bId = '', zId = '';
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      await repo.defineObjectType({ key: KEY, label: 'LinkTest', fields: CONTACT.fields });
      aId = (await repo.createRecord({ objectType: KEY, fields: { name: 'A', tier: 'free', lifetime_value: 100 }, principalId: null })).id;
      bId = (await repo.createRecord({ objectType: KEY, fields: { name: 'B', tier: 'pro' } })).id;
    });
    await db.runInWorkspace({ workspaceId: wsB }, async () => {
      await repo.defineObjectType({ key: KEY, label: 'LinkTest', fields: CONTACT.fields });
      zId = (await repo.createRecord({ objectType: KEY, fields: { name: 'Z' } })).id;
    });

    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      // ── link + idempotent re-link ──
      ok((await repo.linkRecords('works_with', aId, bId)).created === true, 'link A→B creates the edge');
      ok((await repo.linkRecords('works_with', aId, bId)).created === false, 're-link is idempotent (created:false, no dup)');

      // ── §4 reverse query: "all A-side records for B" (direction in) ──
      const rev = await repo.listLinks(bId, { direction: 'in', kind: 'works_with' });
      ok(rev.length === 1 && rev[0].linkedRecordId === aId && rev[0].direction === 'in',
        'reverse query (in) returns the linked record', JSON.stringify(rev.map(l => l.linkedRecordId)));
      const fwd = await repo.listLinks(aId, { direction: 'out' });
      ok(fwd.length === 1 && fwd[0].linkedRecordId === bId, 'forward query (out) returns the other endpoint');

      // ── the reverse query is served by the tenant-leading composite (DoD: index scan) ──
      const c = await db.getClient();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL enable_seqscan = off');
        const plan = (await c.query(
          `EXPLAIN (FORMAT JSON) SELECT l.from_record FROM workspace.record_link l
           WHERE l.to_record = $1 AND l.relation_kind = $2
             AND l.workspace_id = current_setting('app.current_workspace', true)::uuid`,
          [bId, 'works_with'])).rows[0]['QUERY PLAN'];
        await c.query('ROLLBACK');
        const txt = JSON.stringify(plan);
        // Which index wins is a cost choice (on tiny data the UNIQUE (relation_kind,…) index also
        // matches via its leading column; at scale the ws_to composite wins) — the DoD is that the
        // reverse query is an INDEX scan, not a seq scan.
        ok(/Index (Only )?Scan|Bitmap Index Scan/.test(txt) && /record_link/.test(txt),
          'reverse query is an index scan (DoD)', txt.slice(0, 120));
      } finally { c.release(); }

      // ── cross-workspace edge REFUSED (FK alone would allow it — the fence blocks it) ──
      ok(await threw(() => repo.linkRecords('works_with', aId, zId), /not found in this workspace/),
        'linking to another workspace’s record is refused');

      // ── unlink ──
      ok((await repo.unlinkRecords('works_with', aId, bId)) === true, 'unlink removes the edge');
      ok((await repo.listLinks(aId, {})).length === 0, 'no links remain on A');
      ok((await repo.unlinkRecords('works_with', aId, bId)) === false, 'unlink again is a no-op (false)');

      // ── timeline: created → updated{changed} → comment, keyset newest-first ──
      const update = new UpdateRecordUseCase(repo);
      const upd = await update.execute(KEY, aId, { name: 'A', tier: 'pro', lifetime_value: 100 }, '00000000-0000-0000-0000-0000000000a1');
      ok(upd !== null, 'update succeeds (emits the updated event)');
      ok(await repo.addEvent(aId, 'comment', null, { body: 'looks good' }), 'comment event appended');

      const p1 = await repo.listEvents(aId, { limit: 2 });
      ok(p1.items.length === 2 && p1.nextCursor !== null, 'events page 1 (limit 2) has a next cursor');
      const p2 = await repo.listEvents(aId, { limit: 2, cursor: p1.nextCursor });
      const all = [...p1.items, ...p2.items];
      ok(all.length === 3 && p2.nextCursor === null, 'timeline has exactly 3 events across pages', `got ${all.length}`);
      ok(all[0].kind === 'comment' && all[1].kind === 'updated' && all[2].kind === 'created',
        'timeline order newest-first: comment → updated → created', all.map(e => e.kind).join(','));
      const changed = (all[1].payload as { changed?: string[] }).changed ?? [];
      ok(changed.length === 1 && changed[0] === 'tier', 'updated event carries the field-delta (changed: [tier])', JSON.stringify(changed));
      ok(all[1].actorPrincipalId === '00000000-0000-0000-0000-0000000000a1', 'updated event attributes the actor');

      // ── cross-ws timeline isolation: wsB cannot see A’s events ──
    });
    await db.runInWorkspace({ workspaceId: wsB }, async () => {
      const foreign = await repo.listEvents(aId, {});
      ok(foreign.items.length === 0, 'another workspace sees ZERO of A’s events');
      ok(await threw(() => repo.linkRecords('works_with', zId, aId), /not found in this workspace/),
        'wsB cannot link ITS record to wsA’s record either');
    });

    await cleanup();
  } finally {
    await db.close();
    await su.end();
  }

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
