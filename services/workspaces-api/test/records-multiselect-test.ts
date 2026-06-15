#!/usr/bin/env tsx
// Records Plane — §3.8 multi-select filterability gate, on real PG.
//
// multi_select promotes to a per-type partial GIN index ('jsonb' in the promoted_field catalog,
// mig 257) and speaks the three membership operators. Proves:
//   • D7 auto-promote: a filterable multi_select lands a GIN index + a pg_type='jsonb' catalog row;
//   • has (@>) / has_any (?|) / has_all (?&) filter correctly; empty/notempty work;
//   • the value is PROJECTED on the list path (the table can render tags);
//   • a jsonb field is rejected as a SORT key, and eq/contains on it are rejected (filter-only);
//   • has/has_any/has_all on a SCALAR field are rejected (membership ops are multi_select-only).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:records-multiselect

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import pg from 'pg';
import type { FieldDef } from '../src/modules/records/domain/fieldSchema';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
let pass = 0, fail = 0;
const ok = (c: boolean, m: string) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };
const rejects = async (p: Promise<unknown>, re: RegExp, m: string) => {
  try { await p; ok(false, m + ' (did not throw)'); }
  catch (e) { ok(re.test((e as Error).message), `${m} (${(e as Error).message.slice(0, 70)})`); }
};

const T = 'mselect_gate_t';
const OPTS = ['red', 'green', 'blue', 'gold'];

(async () => {
  const su = new pg.Client({ connectionString: SUPER });
  await su.connect();
  const { Database } = await import('@nomik/platform');
  const { PostgresRecordsRepository } = await import('../src/modules/records/infrastructure/PostgresRecordsRepository');
  const { DefineObjectTypeUseCase, CreateRecordUseCase, QueryRecordsUseCase } = await import('../src/modules/records/application/RecordUseCases');

  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 1`)).rows[0]?.id;
  if (!ws) throw new Error('records-multiselect test needs a seeded workspace');

  const db = new Database(undefined, logger);
  const repo = new PostgresRecordsRepository(db, logger);
  const define = new DefineObjectTypeUseCase(repo, logger);
  const create = new CreateRecordUseCase(repo);
  const query = new QueryRecordsUseCase(repo);
  const recIds: string[] = [];

  try {
    await db.runInWorkspace({ workspaceId: ws }, async () => {
      const fields: FieldDef[] = [
        { key: 'name', type: 'text', required: true, sortable: true },
        { key: 'tags', type: 'multi_select', options: OPTS, filterable: true },
      ];
      await define.execute({ key: T, label: 'MSelect Gate', fields });

      // D7 auto-promote → GIN + catalog row
      const cat = (await su.query(`SELECT pg_type, index_name FROM workspace.promoted_field WHERE object_type = $1 AND field = 'tags'`, [T])).rows[0];
      ok(cat?.pg_type === 'jsonb', `catalog row pg_type='jsonb' (got ${cat?.pg_type})`);
      const idx = (await su.query(`SELECT indexdef FROM pg_indexes WHERE indexname = $1`, [cat?.index_name ?? ''])).rows[0];
      ok(/USING gin/.test(idx?.indexdef ?? '') && new RegExp(`object_type = '${T}'`).test(idx?.indexdef ?? ''),
        `per-type partial GIN index exists (${(idx?.indexdef ?? 'MISSING').slice(0, 80)}…)`);

      const mk = async (name: string, tags?: string[]) => {
        const r = await create.execute({ objectType: T, fields: tags ? { name, tags } : { name } });
        recIds.push(r.id);
        return r.id;
      };
      const a = await mk('a', ['red', 'green']);
      const b = await mk('b', ['blue']);
      const c = await mk('c', ['green', 'blue', 'gold']);
      const d = await mk('d'); // no tags

      const ids = async (filters: { field: string; op?: never | string; value?: string }[]) =>
        (await query.execute({ objectType: T, filters: filters as never, limit: 50 })).items.map((i) => i.id).sort();
      const expect = (got: string[], want: string[], m: string) => ok(JSON.stringify(got) === JSON.stringify([...want].sort()), m);

      expect(await ids([{ field: 'tags', op: 'has', value: 'green' }]), [a, c], 'has green → a,c');
      expect(await ids([{ field: 'tags', op: 'has_any', value: 'red, gold' }]), [a, c], 'has_any red,gold → a,c');
      expect(await ids([{ field: 'tags', op: 'has_all', value: 'green,blue' }]), [c], 'has_all green,blue → c');
      expect(await ids([{ field: 'tags', op: 'empty' }]), [d], 'empty → the untagged row');
      expect(await ids([{ field: 'tags', op: 'notempty' }]), [a, b, c], 'notempty → every tagged row');

      // list projection carries the array (the table renders tags)
      const page = await query.execute({ objectType: T, filters: [{ field: 'tags', op: 'has' as never, value: 'gold' }], limit: 10 });
      ok(Array.isArray(page.items[0]?.values.tags) && (page.items[0]?.values.tags as string[]).includes('gold'),
        'list path projects the tag array');

      // filter-only contract
      await rejects(query.execute({ objectType: T, sort: { field: 'tags', dir: 'asc' } }), /not sortable|filter-only/, 'sort on tags rejected');
      await rejects(query.execute({ objectType: T, filters: [{ field: 'tags', op: 'eq' as never, value: 'red' }] }), /not supported on the multi_select/, 'eq on tags rejected');
      await rejects(query.execute({ objectType: T, filters: [{ field: 'tags', op: 'contains' as never, value: 'red' }] }), /not supported on the multi_select/, 'contains on tags rejected');
      await rejects(query.execute({ objectType: T, filters: [{ field: 'name', op: 'has' as never, value: 'x' }] }), /is for multi_select/, 'has on a scalar field rejected');
      await rejects(query.execute({ objectType: T, filters: [{ field: 'tags', op: 'has_any' as never, value: ' , ' }] }), /needs at least one value/, 'has_any with no values rejected');
    });
  } finally {
    if (recIds.length) await su.query(`DELETE FROM workspace.record WHERE id = ANY($1)`, [recIds]);
    await su.query(`SELECT workspace.unpromote_record_field($1, 'tags'); SELECT workspace.unpromote_record_field($1, 'name')`, [T]).catch(() => undefined);
    await su.query(`DELETE FROM workspace.promoted_field WHERE object_type = $1`, [T]).catch(() => undefined);
    await su.query(`DELETE FROM workspace.object_type WHERE key = $1 AND workspace_id = $2`, [T, ws]);
    await db.close();
    await su.end();
  }

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
