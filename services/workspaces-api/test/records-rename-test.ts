#!/usr/bin/env tsx
// Records Plane — §3.7 field RENAME gate, on real PG.
//
// The explicit old→new key op (def + this workspace's row data + the per-type index move together —
// a plain redefine would read a changed key as remove+add and PURGE the data). Proves:
//   • data migrates (old key gone, new key carries the value) and SURVIVES (the §3.7 contrast);
//   • the def carries the new key; field_schema validates writes under the new key;
//   • the per-type promoted index moves (old catalog row gone, new one present, sort still works);
//   • a rollup whose `via` names the renamed relation follows it; formula references surface a warning;
//   • collision/missing-field/bad-key/managed-type renames are rejected.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:records-rename

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import pg from 'pg';
import { ensureGoalObjectType } from './helpers/goal-records';
import type { FieldDef } from '../src/modules/records/domain/fieldSchema';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
let pass = 0, fail = 0;
const ok = (c: boolean, m: string) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };
const rejects = async (p: Promise<unknown>, re: RegExp, m: string) => {
  try { await p; ok(false, m + ' (did not throw)'); }
  catch (e) { ok(re.test((e as Error).message) || re.test((e as Error).name), `${m} (${(e as Error).name}: ${(e as Error).message.slice(0, 60)})`); }
};

const T = 'rename_gate_t';

(async () => {
  const su = new pg.Client({ connectionString: SUPER });
  await su.connect();
  const { Database } = await import('@nomik/platform');
  const { PostgresRecordsRepository } = await import('../src/modules/records/infrastructure/PostgresRecordsRepository');
  const { DefineObjectTypeUseCase, CreateRecordUseCase, RenameFieldUseCase, QueryRecordsUseCase } = await import('../src/modules/records/application/RecordUseCases');

  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 1`)).rows[0]?.id;
  if (!ws) throw new Error('records-rename test needs a seeded workspace');

  const db = new Database(undefined, logger);
  const repo = new PostgresRecordsRepository(db, logger);
  const define = new DefineObjectTypeUseCase(repo, logger);
  const create = new CreateRecordUseCase(repo);
  const rename = new RenameFieldUseCase(repo, logger);
  const query = new QueryRecordsUseCase(repo);

  const recIds: string[] = [];

  try {
    await db.runInWorkspace({ workspaceId: ws }, async () => {
      const fields: FieldDef[] = [
        { key: 'name', type: 'text', required: true, sortable: true },
        { key: 'amount', type: 'currency', sortable: true },
        { key: 'note', type: 'long_text' },
        { key: 'parent', type: 'relation', relation: { kind: 'rename_gate_rel', targetType: T } },
        { key: 'kid_total', type: 'rollup', rollup: { via: 'parent', field: 'amount', fn: 'sum' } },
        { key: 'doubled', type: 'formula', formula: { expr: 'amount * 2' } },
      ];
      await define.execute({ key: T, label: 'Rename Gate', fields });
      const a = await create.execute({ objectType: T, fields: { name: 'a', amount: 100, note: 'keep me' } });
      const b = await create.execute({ objectType: T, fields: { name: 'b', amount: 250 } });
      recIds.push(a.id, b.id);

      // ── the rename: amount → value ──
      const result = await rename.execute(T, 'amount', 'value');
      ok(result.migratedRows === 2, `2 rows migrated (got ${result.migratedRows})`);
      ok(result.type.fields.some((f) => f.key === 'value') && !result.type.fields.some((f) => f.key === 'amount'),
        'the def carries the new key, old key gone');
      ok(result.warnings.length === 1 && /formula "doubled"/.test(result.warnings[0]),
        `formula reference surfaced as a warning (got ${JSON.stringify(result.warnings)})`);
      ok(result.type.fields.find((f) => f.key === 'kid_total')?.rollup?.field === 'amount',
        'rollup TARGET field (other-end key) untouched');

      const reread = await repo.getRecord(a.id);
      ok(reread?.fields.value === 100 && !('amount' in (reread?.fields ?? {})) && reread?.fields.note === 'keep me',
        'row data migrated and SURVIVED (value=100, amount gone, note intact)');

      // the promoted per-type index moved with the key
      const cat = await su.query(`SELECT field FROM workspace.promoted_field WHERE object_type = $1 ORDER BY field`, [T]);
      const promoted = cat.rows.map((r) => r.field);
      ok(promoted.includes('value') && !promoted.includes('amount'), `promoted catalog moved (${promoted.join(',')})`);
      const page = await query.execute({ objectType: T, sort: { field: 'value', dir: 'desc' }, limit: 10 });
      ok(page.items[0]?.values.value === '250' || page.items[0]?.values.value === 250,
        'sort on the NEW key works (engine accepts it as promoted)');

      // writes under the new schema
      const c = await create.execute({ objectType: T, fields: { name: 'c', value: 7 } });
      recIds.push(c.id);
      ok(true, 'create under the renamed schema validates');

      // a rollup `via` follows a renamed relation
      const afterVia = await rename.execute(T, 'parent', 'parent_link');
      ok(afterVia.type.fields.find((f) => f.key === 'kid_total')?.rollup?.via === 'parent_link',
        'rollup via follows the renamed relation field');

      // ── rejections ──
      await rejects(rename.execute(T, 'value', 'name'), /already has that key/, 'collision rejected');
      await rejects(rename.execute(T, 'ghost', 'spirit'), /not a field of/, 'missing field rejected');
      await rejects(rename.execute(T, 'value', 'Bad-Key'), /invalid field key/, 'non-snake_case target rejected');
      await ensureGoalObjectType(su, ws);
      await rejects(rename.execute('goal', 'title', 'headline'), /ManagedObjectTypeError/, 'managed type rename rejected');
    });
  } finally {
    if (recIds.length) await su.query(`DELETE FROM workspace.record WHERE id = ANY($1)`, [recIds]);
    await su.query(`DELETE FROM workspace.object_type WHERE key = $1 AND workspace_id = $2`, [T, ws]);
    await su.query(`SELECT workspace.unpromote_record_field($1, f) FROM (SELECT field AS f FROM workspace.promoted_field WHERE object_type = $1) x`, [T]).catch(() => undefined);
    await db.close();
    await su.end();
  }

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
