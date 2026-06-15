// B1 Records Plane — P0.2 query/view test (RECORDS-PLANE-SPEC §5).
//
// Exercises PostgresRecordsRepository UNDER THE APP ROLE (FORCE RLS) via db.runInWorkspace:
//   • define an object_type + create records;
//   • keyset pagination over a promoted generated column (no dup/drop across pages);
//   • equality filter on a promoted column; §4 operators (neq/gt/gte/lte/contains/notempty),
//     match=all|any (AND/OR), and free-text search across field VALUES (incl. unpromoted, wildcard-safe);
//   • the R4 workspace-wide activity feed — newest-first, keyset-paginated, object_type carried, agent lens;
//   • F4 governance integrity — a reviewed write's audit row commits INSIDE the write txn (atomic);
//   • §7.2 allowlist — filter/sort on an unregistered or un-promoted field is rejected;
//   • cross-workspace isolation;
//   • the promoted composite index is usable for the keyset query (enable_seqscan=off plan).
//
//   node --import tsx test/records-query-test.ts   (or: pnpm test:records-query)

import pg from 'pg';
process.env.DATABASE_URL = process.env.RECORDS_TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

const KEY = 'p02_records_test';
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
  const { CONTACT } = await import('../src/modules/records/domain/fieldSchema');

  const su = new pg.Client({ connectionString: SUPER });
  await su.connect();
  const cleanup = async () => {
    await su.query(`DELETE FROM workspace.record WHERE object_type = $1`, [KEY]);
    await su.query(`DELETE FROM workspace.object_type WHERE key = $1`, [KEY]);
    await su.query(`DELETE FROM workspace.workspace_audit_log WHERE ctx->>'objectType' = $1`, [KEY]);
    // Drop this type's per-type expression indexes (no global f_* columns any more, §2).
    for (const f of ['name', 'email', 'tier', 'lifetime_value']) {
      await su.query(`SELECT workspace.unpromote_record_field($1, $2)`, [KEY, f]);
    }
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
  const { DefineObjectTypeUseCase } = await import('../src/modules/records/application/RecordUseCases');
  const defineType = new DefineObjectTypeUseCase(repo, logger); // auto-promotes sortable/filterable fields PER-TYPE

  try {
    // ── wsA: define + seed 5 records ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      await defineType.execute({ key: KEY, label: 'Contact', fields: CONTACT.fields });
      const seed = [
        { name: 'A', tier: 'pro', lifetime_value: 100 },
        { name: 'B', tier: 'free', lifetime_value: 50 },
        { name: 'C', tier: 'pro', lifetime_value: 300 },
        { name: 'D', tier: 'enterprise', lifetime_value: 200 },
        { name: 'E', tier: 'pro', lifetime_value: 150 },
      ];
      for (const f of seed) await repo.createRecord({ objectType: KEY, fields: f });
    });

    // ── mig 225: getObjectType returns the SEMANTIC fields, not just the derived JSON Schema ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const ot = await repo.getObjectType(KEY);
      ok(ot !== null && Array.isArray(ot.fields) && ot.fields.length === CONTACT.fields.length,
        'getObjectType returns the persisted semantic fields (mig 225)', `len=${ot?.fields?.length}`);
      const lv = ot?.fields.find((f) => f.key === 'lifetime_value');
      ok(lv?.type === 'currency' && lv?.sortable === true,
        'a semantic subtype + promoted flag survives the round-trip (currency + sortable) — the JSON Schema alone loses both');
    });

    // ── listObjectTypes: the type-picker source — each registered type + its record count ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const t = (await repo.listObjectTypes()).find((x) => x.key === KEY);
      ok(!!t && t.label === 'Contact' && t.count === 5,
        'listObjectTypes returns the type with its record count', `t=${JSON.stringify(t)}`);
    });

    // ── the list projects ALL promoted columns, not just the sort key (multi-column table fix) ──
    // Sort by lifetime_value (a promoted, sortable field) and assert the OTHER promoted column (tier,
    // filterable-only) is also carried — the bug projected only the sort key, blanking every other column.
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const page = await repo.listRecords({ objectType: KEY, sort: { field: 'lifetime_value', dir: 'asc' }, limit: 5 });
      const v0 = page.items[0]?.values ?? {};
      ok('tier' in v0 && 'lifetime_value' in v0,
        'list values carry EVERY promoted column, not just the sort key', `keys=${Object.keys(v0).join(',')}`);
      ok(page.items.some((it) => it.values.tier === 'pro'),
        'a NON-sort promoted column (tier) carries its real value in the list projection — not blank');
      // name is the contact's PROMOTED identity field (sortable) → it rides the list projection.
      ok('name' in v0, 'the promoted identity field (name) rides the list projection');
      // Systemic identity: EVERY row carries `title` = its identity field (the contact name), even when
      // sorted by another column — so the table/board/gallery always show what a row IS (the Gmail-import fix).
      ok(page.items.every((it) => typeof it.title === 'string' && (it.title?.length ?? 0) === 1),
        'every list row carries its title (the contact name)', `titles=${page.items.map((i) => i.title).join(',')}`);
    });

    // ── systemic identity: an UN-promoted title field is still carried (the truly generic case) ──
    // A type that promotes NONE of its fields would otherwise list as blank rows; the title projection
    // reads its identity from the jsonb (one bound-param key, TOAST-safe) so every type shows what it is.
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const TKEY = 'p02_title_test';
      await repo.defineObjectType({ key: TKEY, label: 'Titled', fields: [{ key: 'headline', type: 'text', required: true, maxLength: 200 }] });
      await repo.createRecord({ objectType: TKEY, fields: { headline: 'Hello World' } });
      const page = await repo.listRecords({ objectType: TKEY, limit: 5 });
      ok(page.items[0]?.title === 'Hello World',
        'an UN-promoted identity field is still carried as `title` (jsonb projection)', `title=${page.items[0]?.title}`);
      ok(!('headline' in (page.items[0]?.values ?? {})),
        'the un-promoted title rides `title` alone — NOT in `values` (only promoted columns project there)');
      await su.query(`DELETE FROM workspace.record WHERE object_type = $1`, [TKEY]);
      await su.query(`DELETE FROM workspace.object_type WHERE key = $1`, [TKEY]);
    });

    // ── filter on a promoted column ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const page = await repo.listRecords({ objectType: KEY, filters: [{ field: 'tier', value: 'pro' }] });
      ok(page.items.length === 3, 'filter f_tier=pro returns the 3 pro records', `got ${page.items.length}`);
      // NUMERIC column filter with a string value (as it arrives from a query param) — works only
      // because the value is cast to the column type in SQL (was broken pre-fix: text vs numeric).
      const numPage = await repo.listRecords({ objectType: KEY, filters: [{ field: 'lifetime_value', value: '100' }] });
      ok(numPage.items.length === 1, 'filter on a NUMERIC promoted column (lifetime_value=100) works — value cast to column type', `got ${numPage.items.length}`);
    });

    // ── §4 operators, match (AND/OR) & free-text search (seed: A=pro/100 B=free/50 C=pro/300 D=enterprise/200 E=pro/150) ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const n = async (filters: any[], extra: Record<string, unknown> = {}) =>
        (await repo.listRecords({ objectType: KEY, limit: 100, ...extra, filters })).items.length;
      // comparison operators on promoted columns
      ok(await n([{ field: 'tier', op: 'neq', value: 'pro' }]) === 2, 'op neq: tier ≠ pro → B,D (2)');
      ok(await n([{ field: 'lifetime_value', op: 'gt', value: '150' }]) === 2, 'op gt: value > 150 → C,D (2)');
      ok(await n([{ field: 'lifetime_value', op: 'gte', value: '150' }]) === 3, 'op gte: value ≥ 150 → C,D,E (3)');
      ok(await n([{ field: 'lifetime_value', op: 'lte', value: '100' }]) === 2, 'op lte: value ≤ 100 → A,B (2)');
      ok(await n([{ field: 'tier', op: 'contains', value: 'nterpris' }]) === 1, 'op contains: tier ⊃ "nterpris" → D (1) — true substring, not a prefix');
      ok(await n([{ field: 'lifetime_value', op: 'notempty' }]) === 5, 'op notempty: all 5 have a lifetime_value');
      // contains is text-only — on a numeric promoted column it is a clean validation error (→ 422 at the controller)
      ok(await threw(() => repo.listRecords({ objectType: KEY, filters: [{ field: 'lifetime_value', op: 'contains', value: '1' }] }), /not supported on the/),
        'op contains on a numeric column is rejected');
      // match: AND (default) vs OR
      ok(await n([{ field: 'tier', op: 'eq', value: 'pro' }, { field: 'lifetime_value', op: 'gt', value: '150' }]) === 1,
        'match all (AND): pro AND value>150 → C (1)');
      ok(await n([{ field: 'tier', op: 'eq', value: 'free' }, { field: 'lifetime_value', op: 'gt', value: '250' }], { match: 'any' }) === 2,
        'match any (OR): free OR value>250 → B,C (2)');
      // free-text search across field VALUES — incl. UNPROMOTED fields (name), case-insensitive, wildcard-safe
      ok((await repo.listRecords({ objectType: KEY, search: 'enterprise', limit: 100 })).items.length === 1,
        'search "enterprise" matches the tier value → D (1)');
      ok((await repo.listRecords({ objectType: KEY, search: 'C', limit: 100 })).items.length === 1,
        'search finds an UNPROMOTED field (name "C") — jsonb_each_text spans the whole doc');
      ok((await repo.listRecords({ objectType: KEY, search: '%', limit: 100 })).items.length === 0,
        'search wildcards are escaped — literal "%" matches nothing');
      ok((await repo.listRecords({ objectType: KEY, filters: [{ field: 'tier', op: 'eq', value: 'pro' }], search: '300', limit: 100 })).items.length === 1,
        'search AND filter combine → a pro record containing "300" → C (1)');
    });

    // ── keyset pagination over f_lifetime_value (asc), 2/page — no dup/drop ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const seen: number[] = [];
      const ids = new Set<string>();
      let cursor: string | null = null, pages = 0;
      do {
        const page: { items: { id: string; values: Record<string, unknown> }[]; nextCursor: string | null } =
          await repo.listRecords({ objectType: KEY, sort: { field: 'lifetime_value', dir: 'asc' }, limit: 2, cursor });
        for (const it of page.items) { seen.push(Number(it.values.lifetime_value)); ids.add(it.id); }
        cursor = page.nextCursor;
        if (++pages > 10) break;
      } while (cursor);
      const sorted = [...seen].sort((a, b) => a - b);
      ok(seen.length === 5 && ids.size === 5, 'keyset paged all 5 records, no dup/drop', `n=${seen.length} unique=${ids.size}`);
      ok(JSON.stringify(seen) === JSON.stringify(sorted), 'keyset order is ascending across pages', JSON.stringify(seen));
    });

    // ── §7.2 allowlist ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      // `phone` is registered on CONTACT but un-promoted (name/email/tier/lifetime_value are the promoted
      // ones) — filtering on it is rejected. (name USED to be the example here; it's now a promoted column.)
      ok(await threw(() => repo.listRecords({ objectType: KEY, filters: [{ field: 'phone', value: 'x' }] }), /not sortable\/filterable/),
        'filter on a registered-but-unpromoted field (phone) is rejected');
      ok(await threw(() => repo.listRecords({ objectType: KEY, filters: [{ field: 'bogus', value: 'x' }] }), /not registered/),
        'filter on an unregistered field (bogus) is rejected');
      ok(await threw(() => repo.listRecords({ objectType: '__does_not_exist' }), /unknown object_type/),
        'list on an unregistered object_type is rejected');
      // A non-numeric value for a numeric promoted column fails the in-SQL cast (PG 22P02) — the
      // controller maps this to a clean 422 instead of a 500.
      ok(await threw(() => repo.listRecords({ objectType: KEY, filters: [{ field: 'lifetime_value', value: 'notanumber' }] }), /invalid input syntax|numeric/i),
        'a bad value for a numeric column fails the type cast (→ 422 at the controller)');
    });

    // ── cross-workspace isolation ──
    await db.runInWorkspace({ workspaceId: wsB }, async () => {
      await defineType.execute({ key: KEY, label: 'Contact', fields: CONTACT.fields });
      await repo.createRecord({ objectType: KEY, fields: { name: 'Z', tier: 'pro', lifetime_value: 999 } });
    });
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const all = await repo.listRecords({ objectType: KEY, limit: 100 });
      ok(all.items.length === 5, 'wsA sees only its own 5 records (wsB record invisible)', `got ${all.items.length}`);
    });
    // listObjectTypes is workspace-scoped too — wsB sees its own count (1), not wsA's 5.
    await db.runInWorkspace({ workspaceId: wsB }, async () => {
      const t = (await repo.listObjectTypes()).find((x) => x.key === KEY);
      ok(!!t && t.count === 1, 'listObjectTypes is workspace-scoped (wsB sees its own 1 record)', `t=${JSON.stringify(t)}`);
    });

    // ── the promoted composite index is usable for the keyset query ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const c = await db.getClient();
      try {
        // seqscan + sort off → the ONLY way to return rows in lifetime_value order is the per-type
        // composite expression index (workspace_id, (fields->>'lifetime_value')::numeric, id) that
        // provides it (deterministic on any table size, unlike a plan-cost check on tiny data). SET
        // LOCAL needs a txn to take effect. The real p95-at-1M proof is the separate bench.
        await c.query('BEGIN');
        await c.query('SET LOCAL enable_seqscan = off');
        await c.query('SET LOCAL enable_sort = off');
        const plan = (await c.query(
          `EXPLAIN (FORMAT JSON) SELECT id, (fields->>'lifetime_value')::numeric FROM workspace.record
           WHERE workspace_id = current_setting('app.current_workspace', true)::uuid AND object_type = '${KEY}'
           ORDER BY (fields->>'lifetime_value')::numeric ASC, id ASC LIMIT 3`)).rows[0]['QUERY PLAN'];
        await c.query('ROLLBACK');
        const txt = JSON.stringify(plan);
        ok(/ridx_/.test(txt), 'keyset query uses the per-type expression index (seqscan+sort off)', txt.slice(0, 160));
      } finally { c.release(); }
    });

    // ── app-layer ajv validation (rich errors, before the DB trigger) ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const { CreateRecordUseCase } = await import('../src/modules/records/application/RecordUseCases');
      const create = new CreateRecordUseCase(repo);
      const bad = await threw(() => create.execute({ objectType: KEY, fields: { tier: 'platinum' } }), /field validation failed/i);
      ok(bad, 'app-layer ajv rejects bad fields with field detail (before the DB)');
    });

    // ── per-type promotion: the SAME field name may carry a DIFFERENT type on another object_type ──
    // The old global-column conflict is GONE — that's the §2 flexibility win (per-type expression indexes).
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      let allowed = true;
      try { await defineType.execute({ key: 'p02_pertype', label: 'X', fields: [{ key: 'lifetime_value', type: 'text', filterable: true }] }); }
      catch { allowed = false; }
      ok(allowed, 'a different object_type may promote lifetime_value as TEXT — per-type indexes, no global conflict');
      await su.query(`SELECT workspace.unpromote_record_field('p02_pertype', 'lifetime_value')`);
      await su.query(`DELETE FROM workspace.object_type WHERE key = 'p02_pertype'`);
    });

    // ── NULL sort values page correctly (optional field has no value → f_col IS NULL) ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      await repo.createRecord({ objectType: KEY, fields: { name: 'NoVal', tier: 'free' } }); // no lifetime_value
      const ids = new Set<string>();
      let cursor: string | null = null, pages = 0;
      do {
        const page: { items: { id: string }[]; nextCursor: string | null } =
          await repo.listRecords({ objectType: KEY, sort: { field: 'lifetime_value', dir: 'asc' }, limit: 2, cursor });
        for (const it of page.items) ids.add(it.id);
        cursor = page.nextCursor;
        if (++pages > 12) break;
      } while (cursor);
      ok(ids.size === 6, 'keyset pages a record whose sort field is NULL (no dup/drop)', `unique=${ids.size}`);
    });

    // ── M1: update with a WRONG url object_type is rejected (so gate+audit run on the real type) ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const { UpdateRecordUseCase } = await import('../src/modules/records/application/RecordUseCases');
      const update = new UpdateRecordUseCase(repo);
      const created = await repo.createRecord({ objectType: KEY, fields: { name: 'M1', tier: 'free' } });
      const wrong = await update.execute('a_different_type', created.id, { name: 'M1b' });
      ok(wrong === null, 'update with a mismatched url object_type is rejected (404), not silently applied');
      const right = await update.execute(KEY, created.id, { name: 'M1b' });
      ok(right !== null && (right.fields as { name?: string }).name === 'M1b', 'update with the correct object_type succeeds');
    });

    // ── §7.3 optimistic concurrency: a STALE expectedUpdatedAt is a conflict (409), not a silent clobber ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const { UpdateRecordUseCase } = await import('../src/modules/records/application/RecordUseCases');
      const update = new UpdateRecordUseCase(repo);
      const rec = await repo.createRecord({ objectType: KEY, fields: { name: 'CAS', tier: 'free' } });
      const stale = rec.updatedAt;
      const v1 = await update.execute(KEY, rec.id, { name: 'CAS2', tier: 'free' }, null, undefined, stale);
      ok(v1 !== null && v1.updatedAt !== stale, 'update with the matching version succeeds + bumps updated_at');
      const conflicted = await threw(
        () => update.execute(KEY, rec.id, { name: 'CAS3', tier: 'free' }, null, undefined, stale), /modified since/);
      ok(conflicted, 're-using the STALE version is a conflict (RecordVersionConflictError → 409), not a clobber');
      const cur = await repo.getRecord(rec.id);
      ok((cur?.fields as { name?: string })?.name === 'CAS2', 'the conflicting write did NOT apply (CAS2 stands, CAS3 rejected)');
      const force = await update.execute(KEY, rec.id, { name: 'CAS4', tier: 'free' });
      ok(force !== null && (force.fields as { name?: string }).name === 'CAS4', 'no version pin → last-write-wins (back-compat)');
    });

    // ── provenance: lastWriters returns the LATEST event's actor per record (§7.4) ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const actorCreate = crypto.randomUUID(), actorUpdate = crypto.randomUUID();
      const rec = await repo.createRecord({ objectType: KEY, fields: { name: 'Prov', tier: 'free' }, principalId: actorCreate });
      await repo.updateRecord(rec.id, { name: 'Prov2', tier: 'free' }, { actor: actorUpdate, changed: ['name'] });
      const w = (await repo.lastWriters([rec.id]))[0];
      ok(w !== undefined && w.recordId === rec.id && w.actorPrincipalId === actorUpdate,
        'lastWriters returns the LATEST event actor per record (update over create)', `w=${JSON.stringify(w)}`);
      ok((await repo.resolveActors([])).size === 0, 'resolveActors([]) returns an empty map');
    });

    // ── F4 governance integrity: a reviewed agent write commits its audit row INSIDE the write txn ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const agent = crypto.randomUUID();
      const auditedFor = async (recordId: string, primitive: string): Promise<number> =>
        Number((await db.query<{ n: string }>(
          `SELECT count(*) AS n FROM workspace.workspace_audit_log
           WHERE workspace_id = current_setting('app.current_workspace', true)::uuid
             AND primitive = $1 AND ctx->>'recordId' = $2`, [primitive, recordId])).rows[0].n);

      const audited = await repo.createRecord({
        objectType: KEY, fields: { name: 'Audited', tier: 'pro' }, principalId: agent,
        audit: { primitive: 'record.create', principalId: agent, ctx: { objectType: KEY, summary: 'create contact' } },
      });
      ok(await auditedFor(audited.id, 'record.create') === 1, 'a reviewed create commits exactly one audit row in the write txn (F4)');

      const free = await repo.createRecord({ objectType: KEY, fields: { name: 'Free', tier: 'free' }, principalId: agent });
      ok(await auditedFor(free.id, 'record.create') === 0, 'an unaudited create (human / auto level) writes no audit row');

      await repo.updateRecord(audited.id, { name: 'Audited2', tier: 'pro' }, { actor: agent, changed: ['name'] },
        { primitive: 'record.update', principalId: agent, ctx: { objectType: KEY, recordId: audited.id, summary: 'update contact' } });
      ok(await auditedFor(audited.id, 'record.update') === 1, 'a reviewed update commits exactly one audit row in the write txn (F4)');
    });

    // ── R4 workspace-wide activity feed (review): newest-first, keyset, object_type carried ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const all = await repo.listActivity({ agentOnly: false, limit: 200 });
      ok(all.items.length >= 5, 'activity feed returns the workspace-wide events', `n=${all.items.length}`);
      ok(all.items.some((it) => it.objectType === KEY && !!it.recordId), 'each activity row carries its record + object_type');
      const ids = all.items.map((it) => Number(it.id));
      ok(ids.every((v, i) => i === 0 || ids[i - 1] > v), 'activity is newest-first (event id strictly descending)');
      // keyset paginate 3/page over the same feed — no dup, stays strictly descending across pages
      const seen: number[] = []; let cursor: string | null = null, pages = 0;
      do {
        const page: { items: { id: string }[]; nextCursor: string | null } = await repo.listActivity({ agentOnly: false, limit: 3, cursor });
        for (const it of page.items) seen.push(Number(it.id));
        cursor = page.nextCursor;
        if (++pages > 80) break;
      } while (cursor);
      ok(new Set(seen).size === seen.length, 'keyset activity pages have no duplicates', `n=${seen.length}`);
      ok(seen.every((v, i) => i === 0 || seen[i - 1] > v), 'keyset activity order is strictly descending across pages');
      // The agent lens is a subset; this fresh test type has no agent-authored events (actors are null /
      // non-principal), so it's empty here — the positive path is a real agent write under an agent principal.
      const agentOnly = await repo.listActivity({ agentOnly: true, limit: 200 });
      ok(agentOnly.items.length <= all.items.length, 'agent-only activity is a subset of all activity', `agent=${agentOnly.items.length} all=${all.items.length}`);
    });

    // ── §3.2-3.3 relation + rollup compute-on-read: a company resolves its linked employees + aggregates ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const COMPANY = 'p02_company';
      await defineType.execute({ key: COMPANY, label: 'Company', fields: [
        { key: 'name', type: 'text', required: true },
        { key: 'employees', type: 'relation', relation: { kind: 'works_at', targetType: KEY, direction: 'in' } },
        { key: 'headcount', type: 'rollup', rollup: { via: 'employees', field: 'name', fn: 'count' } },
        { key: 'total_ltv', type: 'rollup', rollup: { via: 'employees', field: 'lifetime_value', fn: 'sum' } },
        // §3.3-filter — FILTERED rollups: aggregate only the linked records matching a predicate.
        { key: 'pro_ltv', type: 'rollup', rollup: { via: 'employees', field: 'lifetime_value', fn: 'sum', where: { field: 'tier', op: 'eq', value: 'pro' } } },
        { key: 'non_free', type: 'rollup', rollup: { via: 'employees', field: 'name', fn: 'count', where: { field: 'tier', op: 'not_in', value: ['free'] } } },
        { key: 'big_ltv', type: 'rollup', rollup: { via: 'employees', field: 'lifetime_value', fn: 'count', where: { field: 'lifetime_value', op: 'gte', value: 200 } } },
        { key: 'big_account', type: 'formula', formula: { expr: 'total_ltv > 200' } }, // §3.4 formula over a rollup
        { key: 'score', type: 'number', sortable: true }, // promoted → projected as a STRING in the list
        { key: 'double_score', type: 'formula', formula: { expr: 'score * 2' } }, // arithmetic over a promoted field
      ] });
      const co = await repo.createRecord({ objectType: COMPANY, fields: { name: 'Acme', score: 21 } });
      const e1 = await repo.createRecord({ objectType: KEY, fields: { name: 'Emp1', tier: 'pro', lifetime_value: 100 } });
      const e2 = await repo.createRecord({ objectType: KEY, fields: { name: 'Emp2', tier: 'free', lifetime_value: 250 } });
      await repo.linkRecords('works_at', e1.id, co.id); // contact → company (so from the company it's direction 'in')
      await repo.linkRecords('works_at', e2.id, co.id);
      const detail = await repo.getRecord(co.id, { withComputed: true });
      const employees = (detail?.computed?.employees ?? []) as { id: string; title: string | null }[];
      ok(employees.length === 2 && employees.every((x) => !!x.id), 'relation field resolves the 2 linked employees', `n=${employees.length}`);
      ok(employees.some((x) => x.title === 'Emp1'), 'a linked record carries its best-effort title (name)');
      ok(Number(detail?.computed?.headcount) === 2, 'rollup count = 2', `hc=${detail?.computed?.headcount}`);
      ok(Number(detail?.computed?.total_ltv) === 350, 'rollup sum(lifetime_value) = 100+250 = 350', `sum=${detail?.computed?.total_ltv}`)
      // §3.3-filter: Emp1=pro/ltv100, Emp2=free/ltv250.
      ok(Number(detail?.computed?.pro_ltv) === 100, 'filtered rollup sum WHERE tier=pro = 100 (Emp1 only)', `pro_ltv=${detail?.computed?.pro_ltv}`);
      ok(Number(detail?.computed?.non_free) === 1, 'filtered rollup count WHERE tier not_in [free] = 1 (Emp1)', `non_free=${detail?.computed?.non_free}`);
      ok(Number(detail?.computed?.big_ltv) === 1, 'filtered rollup count WHERE lifetime_value >= 200 = 1 (Emp2, numeric cast)', `big_ltv=${detail?.computed?.big_ltv}`);
      ok(detail?.computed?.big_account === true, '§3.4 formula evaluates over a computed rollup (total_ltv > 200 → true)', `big=${detail?.computed?.big_account}`);
      // a plain getRecord (no withComputed) carries NO computed block — compute is detail-only
      const plain = await repo.getRecord(co.id);
      ok(plain !== null && plain.computed === undefined, 'getRecord without withComputed skips the compute (cheap path)');
      // §3.2-3.4 — the LIST path now carries computed fields too (BATCHED per page), so a table can show
      // relation/rollup/formula columns. The company row in the list has the same computed values.
      const listed = (await repo.listRecords({ objectType: COMPANY })).items.find((it) => it.id === co.id);
      ok(Array.isArray(listed?.computed?.employees) && (listed!.computed!.employees as unknown[]).length === 2, 'LIST carries the relation (2 employees)', `n=${(listed?.computed?.employees as unknown[])?.length}`);
      ok(Number(listed?.computed?.headcount) === 2 && Number(listed?.computed?.total_ltv) === 350, 'LIST carries rollups (headcount=2, total_ltv=350)', `hc=${listed?.computed?.headcount} ltv=${listed?.computed?.total_ltv}`);
      ok(Number(listed?.computed?.pro_ltv) === 100, 'LIST carries the FILTERED rollup (pro_ltv=100)', `pro=${listed?.computed?.pro_ltv}`);
      ok(listed?.computed?.big_account === true, 'LIST carries the formula (over its computed rollup)', `big=${listed?.computed?.big_account}`);
      ok(Number(listed?.computed?.double_score) === 42, 'LIST formula arithmetic over a PROMOTED numeric works (score 21 projected as "21" → coerced → 42)', `ds=${listed?.computed?.double_score}`);
      // A company with NO employees: count rollup → 0 (matches detail's count(*) over 0 rows), sum → null.
      const co2 = await repo.createRecord({ objectType: COMPANY, fields: { name: 'Empty Co', score: 5 } });
      const empty = (await repo.listRecords({ objectType: COMPANY })).items.find((it) => it.id === co2.id);
      ok(empty?.computed?.headcount === 0, 'LIST count rollup over 0 links = 0 (not null) — consistent with detail', `hc=${empty?.computed?.headcount}`);
      ok(empty?.computed?.total_ltv === null, 'LIST sum rollup over 0 links = null (empty sum)', `ltv=${empty?.computed?.total_ltv}`);
      const co2Detail = await repo.getRecord(co2.id, { withComputed: true });
      ok(co2Detail?.computed?.headcount === 0, 'DETAIL count over 0 links = 0 (the value the LIST now matches)', `hc=${co2Detail?.computed?.headcount}`);
      await su.query(`DELETE FROM workspace.record WHERE object_type = $1`, [COMPANY]);
      await su.query(`DELETE FROM workspace.object_type WHERE key = $1`, [COMPANY]);
    });

    // ── §3.7 field evolution: deleting a field purges its data + drops its per-type index ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const EV = 'p4_evolve';
      await defineType.execute({ key: EV, label: 'Evolve', fields: [
        { key: 'name', type: 'text', required: true },
        { key: 'score', type: 'number', sortable: true }, // promoted → has a per-type index + catalog row
      ] });
      const r = await repo.createRecord({ objectType: EV, fields: { name: 'X', score: 42 } });
      const before = (await su.query(`SELECT 1 FROM workspace.promoted_field WHERE object_type=$1 AND field='score'`, [EV])).rowCount;
      // redefine WITHOUT `score` → delete it
      await defineType.execute({ key: EV, label: 'Evolve', fields: [{ key: 'name', type: 'text', required: true }] });
      const after = await repo.getRecord(r.id);
      ok(before === 1, 'a sortable field is promoted before the delete');
      ok(after !== null && !('score' in (after.fields ?? {})), 'a deleted field is PURGED from existing records', `keys=${Object.keys(after?.fields ?? {}).join(',')}`);
      ok((after?.fields as { name?: string })?.name === 'X', 'sibling fields survive the delete');
      ok((await su.query(`SELECT 1 FROM workspace.promoted_field WHERE object_type=$1 AND field='score'`, [EV])).rowCount === 0, 'the deleted field’s per-type index is dropped');
      await su.query(`DELETE FROM workspace.record WHERE object_type=$1`, [EV]);
      await su.query(`DELETE FROM workspace.object_type WHERE key=$1`, [EV]);
    });

    await cleanup();
  } finally {
    await db.close();
    await su.end();
  }

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
