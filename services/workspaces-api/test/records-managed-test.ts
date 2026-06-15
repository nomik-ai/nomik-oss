#!/usr/bin/env tsx
// Records Plane — MANAGED object_types gate (RECORDS-NOTION-GRADE-SPEC §7.1), on real PG.
//
// A managed type is owned by a platform module (goals) whose domain service is the only writer.
// Proves, at the use-case layer (the single chokepoint under HTTP create/PATCH/bulk/revoke):
//   • generic create / update on a managed type → ManagedObjectTypeError (controller maps → 403);
//   • a generic redefine (no managed flag) of a managed type → ManagedObjectTypeError
//     (field evolution could otherwise PURGE the module's data);
//   • the OWNING module's redefine (managed:true) still works, and the latch stays on;
//   • the owning module's writer (PostgresGoalRepository — its own SQL) is unaffected;
//   • reads expose the flag (getObjectType/listObjectTypes carry managed) so the FE renders read-only;
//   • an unmanaged type's generic create keeps working (no regression).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:records-managed

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import pg from 'pg';
import { insertGoalRecord } from './helpers/goal-records';
import { GOAL_FIELD_DEFS, GOAL_OBJECT_TYPE_KEY, GOAL_OBJECT_TYPE_LABEL } from '../src/modules/goals/domain/goalRecordType';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
let pass = 0, fail = 0;
const ok = (c: boolean, m: string) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };
const rejectsManaged = async (p: Promise<unknown>, m: string) => {
  try { await p; ok(false, m + ' (did not throw)'); }
  catch (e) { ok((e as Error).name === 'ManagedObjectTypeError', `${m} (got ${(e as Error).name})`); }
};

(async () => {
  const su = new pg.Client({ connectionString: SUPER });
  await su.connect();
  const { Database } = await import('@nomik/platform');
  const { PostgresRecordsRepository } = await import('../src/modules/records/infrastructure/PostgresRecordsRepository');
  const { CreateRecordUseCase, UpdateRecordUseCase, DefineObjectTypeUseCase } = await import('../src/modules/records/application/RecordUseCases');
  const { PostgresGoalRepository } = await import('../src/modules/goals/infrastructure/PostgresGoalRepository');

  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 1`)).rows[0]?.id;
  if (!ws) throw new Error('records-managed test needs a seeded workspace');

  const db = new Database(undefined, logger);
  const repo = new PostgresRecordsRepository(db, logger);
  const create = new CreateRecordUseCase(repo);
  const update = new UpdateRecordUseCase(repo);
  const define = new DefineObjectTypeUseCase(repo, logger);
  const goals = new PostgresGoalRepository(db, logger);

  const cleanupIds: string[] = [];
  const SCRATCH = 'managed_scratch_t';

  try {
    await db.runInWorkspace({ workspaceId: ws }, async () => {
      // Seed the managed goal type + one goal record (helper seeds managed=true like the module does).
      const goalRecId = await insertGoalRecord(su, { workspaceId: ws, title: 'managed gate fixture' });
      cleanupIds.push(goalRecId);

      const ot = await repo.getObjectType(GOAL_OBJECT_TYPE_KEY);
      ok(ot?.managed === true, 'getObjectType exposes managed=true on the goal type (the FE read-only signal)');
      const summaries = await repo.listObjectTypes();
      ok(summaries.find((t) => t.key === GOAL_OBJECT_TYPE_KEY)?.managed === true, 'listObjectTypes carries managed (pickers/builders)');

      await rejectsManaged(
        create.execute({ objectType: GOAL_OBJECT_TYPE_KEY, fields: { title: 'backdoor', kind: 'goal', charter: {} } }),
        'generic CREATE on a managed type throws ManagedObjectTypeError',
      );
      await rejectsManaged(
        update.execute(GOAL_OBJECT_TYPE_KEY, goalRecId, { title: 'backdoor', kind: 'goal', charter: {}, verdict: { completion: 'success' } }),
        'generic UPDATE (incl. a verdict write) throws — close() stays the only verdict writer',
      );
      await rejectsManaged(
        define.execute({ key: GOAL_OBJECT_TYPE_KEY, label: 'Goal', fields: [{ key: 'title', type: 'text', required: true }] }),
        'generic REDEFINE of a managed type throws (field evolution would purge module data)',
      );

      // The owning module's paths still work.
      const redefined = await define.execute({ key: GOAL_OBJECT_TYPE_KEY, label: GOAL_OBJECT_TYPE_LABEL, fields: [...GOAL_FIELD_DEFS], system: true, managed: true });
      ok(redefined.managed === true, 'the owning module (managed:true) can still redefine; the latch stays on');
      const g = await goals.create({ title: 'module write ok', createdByPrincipalId: null });
      cleanupIds.push(g.id);
      ok(g.title === 'module write ok', 'the goals module writer (own SQL) is unaffected by the guard');

      // No regression for unmanaged types.
      await define.execute({ key: SCRATCH, label: 'Scratch', fields: [{ key: 'name', type: 'text', required: true }] });
      const rec = await create.execute({ objectType: SCRATCH, fields: { name: 'still writable' } });
      cleanupIds.push(rec.id);
      const patched = await update.execute(SCRATCH, rec.id, { name: 'patched' });
      ok(patched?.fields.name === 'patched', 'an unmanaged type creates + updates generically (no regression)');
    });
  } finally {
    if (cleanupIds.length) await su.query(`DELETE FROM workspace.record WHERE id = ANY($1)`, [cleanupIds]);
    await su.query(`DELETE FROM workspace.object_type WHERE key = $1 AND workspace_id = $2`, [SCRATCH, ws]);
    await db.close();
    await su.end();
  }

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
