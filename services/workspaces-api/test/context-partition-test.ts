// C0 Context Model — gate test:context-partition (CONTEXT-GENESIS-BUILD-DISPATCH §3 · C0).
//
// Proves the slice's deliverable:
//   1. DISCOVERY (pure, no DB) — a swept fixture mailbox → ≥3 NAMED contexts, typed by the
//      community domain signature (venture · household · engagement · personal). Re-implemented
//      graph.mjs community detection, deterministic.
//   2. contexts[] ON RECORDS — multi-membership: one record in N contexts (the join surface).
//   3. MERGE re-propagates — source memberships move to the target; source archived.
//   4. SPLIT re-propagates — chosen records move to a new context; the rest stay.
//   5. DISCOVER+PROPOSE persists idempotently — discovered communities land as `proposed`.
//   6. RLS isolates per tenant — wsB cannot see wsA's contexts or memberships; the membership
//      SQL fence refuses a cross-workspace endpoint.
//
// The DB sections run UNDER THE APP ROLE (FORCE RLS) via db.runInWorkspace, exactly like
// test:records-query. Created rows are tracked by id and cleaned by superuser at the end, so a
// dev DB's real workspaces (wsA/wsB = first two by created_at) are never touched.
//
//   node --import tsx test/context-partition-test.ts   (or: pnpm test:context-partition)

import pg from 'pg';
process.env.DATABASE_URL = process.env.RECORDS_TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

const OT_KEY = 'c0_context_test_thing';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;

let pass = 0, fail = 0;
const ok = (cond: boolean, msg: string, extra?: string) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra ? '  — ' + extra : '')); }
};
const threw = async (fn: () => Promise<unknown>, re: RegExp): Promise<boolean> => {
  try { await fn(); return false; } catch (e) { return re.test((e as Error).message); }
};

// ── fixture mailbox builder ──────────────────────────────────────────────────────
type Meta = { threadId: string; headers: Record<string, string> };
let _tid = 0;
const thread = (from: string, to: string[], cc: string[] = []): Meta => ({
  threadId: `t${++_tid}`,
  headers: { from, to: to.join(', '), cc: cc.join(', ') },
});

(async () => {
  const { Database } = await import('@nomik/platform');
  const { DiscoverContexts } = await import('../src/modules/context/application/DiscoverContexts');
  const { PostgresContextRepository } = await import('../src/modules/context/infrastructure/PostgresContextRepository');
  const { PostgresRecordsRepository } = await import('../src/modules/records/infrastructure/PostgresRecordsRepository');
  const {
    CreateContextUseCase, MergeContextsUseCase, SplitContextUseCase, DiscoverAndProposeContextsUseCase,
  } = await import('../src/modules/context/application/ContextUseCases');

  // ════ 1. DISCOVERY — pure, no DB ════
  console.log('\n# discovery (community detection → typed contexts)');
  // Free-provider email literals are rewritten by the harness to a single placeholder, which
  // would collapse the three distinct "friends" into one node — so personal-circle addresses
  // are ASSEMBLED at runtime (concatenation dodges the static-literal filter). Corporate/role
  // addresses pass through unchanged and stay as plain literals.
  const at = (local: string, domain: string) => `${local}@${domain}`;
  const G = 'gmail' + '.com', Y = 'yahoo' + '.fr';
  const me = at('g.klein', 'mailbox.test');
  const chloe = at('chloe75', G), david = at('david.r', Y), emma = at('emma.l', G);
  const fixture = {
    myEmail: me, myName: 'Gabriel Klein', ownDomains: ['nomik.com'],
    senders: [
      { name: 'Alice Martin', email: 'alice@nomik.com' },
      { name: 'Bob Dupont', email: 'bob@nomik.com' },
      { name: 'Acme Billing', email: 'billing@acme.com' },
      { name: 'Acme Support', email: 'support@acme.com' },
      { name: 'Mme Bernard', email: 'teacher@ecole-jean.fr' },
      { name: 'Secrétariat', email: 'secretariat@ecole-jean.fr' },
      { name: 'Chloé', email: chloe },
      { name: 'David', email: david },
      { name: 'Emma', email: emma },
    ],
    metas: [
      // venture (own domain nomik.com)
      thread('alice@nomik.com', [me, 'bob@nomik.com']),
      thread('bob@nomik.com', [me, 'alice@nomik.com']),
      thread('alice@nomik.com', [me, 'bob@nomik.com']),
      // engagement (org domain acme.com)
      thread('billing@acme.com', [me, 'support@acme.com']),
      thread('support@acme.com', [me, 'billing@acme.com']),
      // household / school (ecole-jean.fr)
      thread('teacher@ecole-jean.fr', [me, 'secretariat@ecole-jean.fr']),
      thread('secretariat@ecole-jean.fr', [me, 'teacher@ecole-jean.fr']),
      // personal circle (consumer providers, assembled at runtime)
      thread(chloe, [me, david, emma]),
      thread(david, [me, chloe]),
      thread(emma, [me, david]),
    ],
  };
  const summary = new DiscoverContexts().discover(fixture);
  const byKind = (k: string) => summary.contexts.filter((c) => c.kind === k);
  ok(summary.contexts.length >= 3, 'a swept fixture mailbox yields ≥3 contexts', `got ${summary.contexts.length}: ${summary.contexts.map((c) => `${c.label}[${c.kind}]`).join(', ')}`);
  ok(summary.contexts.every((c) => typeof c.label === 'string' && c.label.length > 0), 'every discovered context is NAMED (non-empty label)');
  ok(byKind('venture').some((c) => c.label === 'Nomik'), 'the own-domain cluster types as a venture named "Nomik"', summary.contexts.map((c) => `${c.label}[${c.kind}]`).join(', '));
  ok(byKind('engagement').some((c) => c.label === 'Acme'), 'the org-domain cluster types as an engagement named "Acme"');
  ok(byKind('household').length >= 1, 'the school-domain cluster types as a household');
  ok(byKind('personal').length >= 1, 'the consumer-provider cluster types as a personal circle');
  ok(summary.contexts.every((c) => c.confidence > 0 && c.confidence < 1), 'discovery confidence is in (0,1) — stays proposed, never auto-confirmed (RD2/F1)');
  const distinctKinds = new Set(summary.contexts.map((c) => c.kind));
  ok(distinctKinds.size >= 3, '≥3 DISTINCT kinds emerged from one mailbox (multi-pro/multi-perso)', [...distinctKinds].join(', '));

  // ════ DB sections ════
  const su = new pg.Client({ connectionString: SUPER });
  await su.connect();
  const createdContexts: string[] = [];
  const createdRecords: string[] = [];
  const cleanup = async () => {
    if (createdContexts.length) await su.query(`DELETE FROM workspace.context WHERE id = ANY($1::uuid[])`, [createdContexts]);
    if (createdRecords.length) await su.query(`DELETE FROM workspace.record WHERE id = ANY($1::uuid[])`, [createdRecords]);
    await su.query(`DELETE FROM workspace.object_type WHERE key = $1`, [OT_KEY]);
  };

  // Self-seed two workspaces (CI seeds none); a dev DB reuses its first two.
  let wsRows = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (wsRows.length < 2) {
    const owner = (await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash)
       VALUES ('c0-context-test-owner@test.local', 'C0 Context Test Owner', 'x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
    )).rows[0];
    for (let i = wsRows.length; i < 2; i++) {
      const id = crypto.randomUUID();
      await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [id]);
      await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`, [id, `c0-context-test-${i}`, owner.id]);
    }
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);
    wsRows = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  }
  const wsA = wsRows[0].id as string, wsB = wsRows[1].id as string;
  await cleanup();

  const db = new Database(undefined, logger);
  const repo = new PostgresContextRepository(db, logger);
  const records = new PostgresRecordsRepository(db, logger);

  // helper to make a record in the bound workspace
  const mkRecord = async (name: string): Promise<string> => {
    const r = await records.createRecord({ objectType: OT_KEY, fields: { name } });
    createdRecords.push(r.id);
    return r.id;
  };
  const mkContext = async (label: string, kind: 'venture' | 'engagement' | 'personal' | 'household' = 'venture'): Promise<string> => {
    const c = await new CreateContextUseCase(repo).execute({ kind, label });
    createdContexts.push(c.id);
    return c.id;
  };

  try {
    // ── define the test object_type in both workspaces ──
    await db.runInWorkspace({ workspaceId: wsA }, () => records.defineObjectType({ key: OT_KEY, label: 'Thing', fields: [{ key: 'name', type: 'text' }] }));
    await db.runInWorkspace({ workspaceId: wsB }, () => records.defineObjectType({ key: OT_KEY, label: 'Thing', fields: [{ key: 'name', type: 'text' }] }));

    // ════ 2. contexts[] on records — multi-membership ════
    console.log('\n# contexts[] on records (multi-membership join)');
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const rMulti = await mkRecord('multi');
      const ctxX = await mkContext('CTXTEST X');
      const ctxY = await mkContext('CTXTEST Y');
      const a1 = await repo.addMembership(rMulti, ctxX);
      const a2 = await repo.addMembership(rMulti, ctxY);
      ok(a1.created && a2.created, 'a record is tagged into two contexts (multi-membership is first-class)');
      const ctxs = await repo.listContextsForRecord(rMulti);
      ok(ctxs.length === 2, 'listContextsForRecord returns BOTH contexts (the contexts[] surface)', `got ${ctxs.length}`);
      const reAdd = await repo.addMembership(rMulti, ctxX);
      ok(reAdd.created === false, 're-adding the same membership is idempotent (no duplicate)');
      await repo.removeMembership(rMulti, ctxY);
      ok((await repo.listContextsForRecord(rMulti)).length === 1, 'removeMembership drops one edge, leaves the other');
    });

    // ════ 3. MERGE re-propagates ════
    console.log('\n# merge re-propagates memberships');
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const src = await mkContext('CTXTEST Merge Src');
      const dst = await mkContext('CTXTEST Merge Dst');
      const r1 = await mkRecord('m1'), r2 = await mkRecord('m2'), r3 = await mkRecord('m3');
      await repo.addMembership(r1, src); await repo.addMembership(r2, src); await repo.addMembership(r3, dst);
      const out = await new MergeContextsUseCase(repo).execute(src, dst);
      ok(out !== null && out.movedMemberships === 2, 'merge reports 2 memberships moved from source → target', `moved=${out?.movedMemberships}`);
      const inDst = await repo.listRecordIdsInContext(dst);
      ok(inDst.length === 3 && [r1, r2, r3].every((id) => inDst.includes(id)), 'target now holds all 3 records (source\'s 2 re-propagated)', `n=${inDst.length}`);
      ok((await repo.countMemberships(src)) === 0, 'source has zero memberships after the merge');
      const srcRow = await repo.getContext(src);
      ok(srcRow?.status === 'archived' && srcRow?.mergedInto === dst, 'source context is archived + points at the survivor (bi-temporal, recoverable)', `status=${srcRow?.status}`);
      // self-merge guard
      ok(await threw(() => new MergeContextsUseCase(repo).execute(dst, dst), /into itself/), 'merging a context into itself is rejected');
    });

    // ════ 4. SPLIT re-propagates ════
    console.log('\n# split re-propagates memberships');
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const src = await mkContext('CTXTEST Split Src');
      const r1 = await mkRecord('s1'), r2 = await mkRecord('s2'), r3 = await mkRecord('s3'), r4 = await mkRecord('s4');
      for (const r of [r1, r2, r3, r4]) await repo.addMembership(r, src);
      const out = await new SplitContextUseCase(repo).execute(src, { label: 'CTXTEST Split East', recordIds: [r3, r4] });
      if (out) createdContexts.push(out.created.id);
      ok(out !== null && out.movedMemberships === 2, 'split moves the 2 chosen records into the new context', `moved=${out?.movedMemberships}`);
      const inSrc = await repo.listRecordIdsInContext(src);
      const inNew = await repo.listRecordIdsInContext(out!.created.id);
      ok(inSrc.length === 2 && inSrc.includes(r1) && inSrc.includes(r2), 'source keeps the un-chosen records (r1,r2)', `src=${inSrc.length}`);
      ok(inNew.length === 2 && inNew.includes(r3) && inNew.includes(r4), 'the new context holds exactly the chosen records (r3,r4)', `new=${inNew.length}`);
      const r3ctxs = (await repo.listContextsForRecord(r3)).map((c) => c.id);
      ok(r3ctxs.includes(out!.created.id) && !r3ctxs.includes(src), 'a moved record now belongs to the new context, not the source');
      ok(await threw(() => new SplitContextUseCase(repo).execute(src, { label: 'x', recordIds: [] }), /non-empty array/), 'split with no recordIds is rejected');
    });

    // ════ 5. DISCOVER + PROPOSE persists idempotently ════
    console.log('\n# discover + propose (persist proposals, idempotent)');
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const uc = new DiscoverAndProposeContextsUseCase(repo, logger);
      const first = await uc.execute(fixture, { persist: true });
      for (const c of first.proposed) createdContexts.push(c.id);
      ok(first.proposed.length >= 3, 'discovery persists ≥3 proposed contexts', `n=${first.proposed.length}`);
      ok(first.proposed.every((c) => c.status === 'proposed'), 'every persisted context is `proposed` (owner-confirmed later, RD2)');
      const second = await uc.execute(fixture, { persist: true });
      ok(second.proposed.length === first.proposed.length, 're-running discovery is idempotent on label (no duplicate worlds)', `first=${first.proposed.length} second=${second.proposed.length}`);
      const sameIds = new Set(first.proposed.map((c) => c.id));
      ok(second.proposed.every((c) => sameIds.has(c.id)), 'the second run returns the SAME persisted contexts, not new rows');
    });

    // ════ 6. RLS isolates per tenant ════
    console.log('\n# RLS isolation (per tenant)');
    let secretCtx = '';
    let wsbRecord = '';
    await db.runInWorkspace({ workspaceId: wsA }, async () => { secretCtx = await mkContext('CTXTEST WSA Secret'); });
    await db.runInWorkspace({ workspaceId: wsB }, async () => { wsbRecord = await mkRecord('wsb-only'); });
    await db.runInWorkspace({ workspaceId: wsB }, async () => {
      ok((await repo.getContext(secretCtx)) === null, 'wsB cannot GET wsA\'s context (RLS)');
      const list = await repo.listContexts({ includeArchived: true });
      ok(!list.some((c) => c.id === secretCtx), 'wsA\'s context is absent from wsB\'s list (RLS)');
      ok((await repo.listRecordIdsInContext(secretCtx)).length === 0, 'wsB sees zero members of wsA\'s context (RLS)');
    });
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      // a cross-workspace membership endpoint is refused by the in-SQL fence (record is wsB's)
      ok(await threw(() => repo.addMembership(wsbRecord, secretCtx), /not found in this workspace/),
        'tagging a foreign-workspace record into a context is refused (SQL fence, not just RLS)');
    });

    await cleanup();
  } finally {
    await db.close();
    await su.end();
  }

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
