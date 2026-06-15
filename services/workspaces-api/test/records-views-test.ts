// B1 Records Plane — saved-views CRUD test (RECORDS-PLANE-SPEC §2.5).
//
// Exercises PostgresRecordsRepository.{listViews,createView,updateView,deleteView} UNDER THE APP
// ROLE (FORCE RLS) via db.runInWorkspace:
//   • create returns the stored row (id, kind, opaque config, created_by);
//   • list is newest-first and workspace-scoped;
//   • partial update (kind only / config only / both) — COALESCE leaves omitted keys untouched;
//   • delete is idempotent-safe (second delete → false); update/delete of a missing id → null/false;
//   • cross-workspace isolation — wsA can neither see, update, nor delete wsB's view;
//   • a bad `kind` is rejected before SQL; `config` is an opaque JSONB document that round-trips.
//
//   node --import tsx test/records-views-test.ts   (or: pnpm test:records-views)

import pg from 'pg';
process.env.DATABASE_URL = process.env.RECORDS_TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

const KEY = 'rview_test';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;

let pass = 0, fail = 0;
const ok = (cond: boolean, msg: string, extra?: string) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra ? '  — ' + extra : '')); }
};
const threw = async (fn: () => Promise<unknown>, re: RegExp): Promise<boolean> => {
  try { await fn(); return false; } catch (e) { return re.test((e as Error).message); }
};

(async () => {
  const { Database } = await import('@nomik/platform');
  const { PostgresRecordsRepository } = await import('../src/modules/records/infrastructure/PostgresRecordsRepository');

  const su = new pg.Client({ connectionString: SUPER });
  await su.connect();
  const cleanup = async () => { await su.query(`DELETE FROM workspace.record_view WHERE object_type = $1`, [KEY]); };

  // Self-seed two workspaces (mirrors records-query-test) — CI's db-isolation job seeds none.
  let ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (ws.length < 2) {
    const owner = (await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash)
       VALUES ('rview-test-owner@test.local', 'RView Test Owner', 'x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
    )).rows[0];
    for (let i = ws.length; i < 2; i++) {
      const id = crypto.randomUUID();
      await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [id]);
      await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`,
        [id, `rview-test-${i}`, owner.id]);
    }
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);
    ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  }
  const wsA = ws[0].id as string, wsB = ws[1].id as string;
  await cleanup();

  const db = new Database(undefined, logger);
  const repo = new PostgresRecordsRepository(db, logger);
  const PRINCIPAL = crypto.randomUUID();

  try {
    // ── create + list (newest-first, scoped) ──
    let tableId = '', kanbanId = '';
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const table = await repo.createView({ objectType: KEY, kind: 'table', config: { name: 'All', columns: ['name', 'tier'] }, principalId: PRINCIPAL });
      ok(!!table.id && table.kind === 'table', 'createView returns the stored row (id + kind)');
      ok(table.createdByPrincipalId === PRINCIPAL, 'createView records created_by_principal_id');
      ok(JSON.stringify(table.config) === JSON.stringify({ name: 'All', columns: ['name', 'tier'] }), 'config round-trips verbatim (opaque JSONB)');
      tableId = table.id;
      const kanban = await repo.createView({ objectType: KEY, kind: 'kanban', config: { groupBy: 'tier' }, principalId: PRINCIPAL });
      kanbanId = kanban.id;
      const views = await repo.listViews(KEY);
      ok(views.length === 2, 'listViews returns both views', `got ${views.length}`);
      ok(views[0].id === kanbanId, 'listViews is newest-first (kanban created last → first)');
    });

    // ── partial update — COALESCE leaves omitted keys ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const onlyConfig = await repo.updateView(tableId, { config: { name: 'Renamed' } });
      ok(onlyConfig !== null && onlyConfig.kind === 'table' && (onlyConfig.config as { name?: string }).name === 'Renamed',
        'updateView(config only) changes config, leaves kind untouched');
      const onlyKind = await repo.updateView(tableId, { kind: 'gallery' });
      ok(onlyKind !== null && onlyKind.kind === 'gallery' && (onlyKind.config as { name?: string }).name === 'Renamed',
        'updateView(kind only) changes kind, leaves config untouched (COALESCE)');
      const both = await repo.updateView(tableId, { kind: 'calendar', config: { name: 'Cal', dateField: 'due' } });
      ok(both !== null && both.kind === 'calendar' && (both.config as { dateField?: string }).dateField === 'due', 'updateView(both) applies both');
    });

    // ── missing-id update/delete ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      ok((await repo.updateView(crypto.randomUUID(), { kind: 'table' })) === null, 'updateView of a missing id → null');
      ok((await repo.deleteView(crypto.randomUUID())) === false, 'deleteView of a missing id → false');
    });

    // ── invalid kind rejected before SQL ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      ok(await threw(() => repo.createView({ objectType: KEY, kind: 'spreadsheet' as never, config: {} }), /invalid view kind/),
        'createView with an unknown kind is rejected');
      ok(await threw(() => repo.updateView(tableId, { kind: 'spreadsheet' as never }), /invalid view kind/),
        'updateView with an unknown kind is rejected');
    });

    // ── cross-workspace isolation ──
    let wsBViewId = '';
    await db.runInWorkspace({ workspaceId: wsB }, async () => {
      const v = await repo.createView({ objectType: KEY, kind: 'table', config: { secret: true }, principalId: PRINCIPAL });
      wsBViewId = v.id;
    });
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const views = await repo.listViews(KEY);
      ok(!views.some((v) => v.id === wsBViewId), "wsA cannot see wsB's view (RLS isolation)");
      ok((await repo.updateView(wsBViewId, { kind: 'kanban' })) === null, "wsA cannot update wsB's view (→ null)");
      ok((await repo.deleteView(wsBViewId)) === false, "wsA cannot delete wsB's view (→ false)");
    });
    await db.runInWorkspace({ workspaceId: wsB }, async () => {
      ok((await repo.listViews(KEY)).some((v) => v.id === wsBViewId), "wsB's view survived wsA's cross-tenant attempts");
    });

    // ── delete (idempotent-safe) ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      ok((await repo.deleteView(tableId)) === true, 'deleteView removes the view');
      ok((await repo.deleteView(tableId)) === false, 'second deleteView of the same id → false');
      const remaining = await repo.listViews(KEY);
      ok(remaining.length === 1 && remaining[0].id === kanbanId, 'only the un-deleted view remains', `got ${remaining.length}`);
    });

    await cleanup();
  } finally {
    await db.close();
    await su.end();
  }

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
