// F3/F4 Context Model — gate test:context-projection (CONTEXT-GENESIS-BUILD-DISPATCH §3 · F3/F4).
//
// Proves project(graph, scope) is the single, fail-closed, walk-clamped read path (DC8 / §10.1):
//   1. FAIL-CLOSED — no contexts in scope → nothing; a topic outside the visible contexts → nothing.
//   2. BREADTH — the SAME principal gets DIFFERENT awareness across contexts (and across workspaces).
//   3. WALK-CLAMPED — a topic traversal re-checks membership EVERY hop; an edge to an ungranted
//      neighbour is dropped (never traversed, never surfaced — no metadata side-channel).
//   4. DEPTH dial — coarse (counts) → entities → items (edges) → facts (edge value + provenance).
//   5. SENSITIVITY / §10.4-a — a personal/sensitive context is owner-only: an AGENT never sees it
//      even when granted; the human OWNER does.
//   6. F4 — Knowledge recall comes THROUGH the projection, clamped to visible contexts (no laundering).
//
//   node --import tsx test/context-projection-test.ts   (or: pnpm test:context-projection)

import pg from 'pg';
process.env.DATABASE_URL = process.env.RECORDS_TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;
let pass = 0, fail = 0;
const ok = (cond: boolean, msg: string, extra?: string) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra ? '  — ' + extra : '')); }
};

(async () => {
  const { Database } = await import('@nomik/platform');
  const { ProjectContext } = await import('../src/modules/context/application/ProjectContext');
  const { PostgresProjectionReader } = await import('../src/modules/context/infrastructure/PostgresProjectionReader');
  const { PostgresContextRepository } = await import('../src/modules/context/infrastructure/PostgresContextRepository');
  const { PostgresGraphStore } = await import('../src/modules/context/infrastructure/PostgresGraphStore');
  const { PostgresRecordsRepository } = await import('../src/modules/records/infrastructure/PostgresRecordsRepository');
  const { SeedContextObjectTypes } = await import('../src/modules/context/application/SeedContextObjectTypes');

  const su = new pg.Client({ connectionString: SUPER });
  await su.connect();
  const createdCtx: string[] = []; const createdRec: string[] = []; const createdKn: string[] = [];
  const cleanup = async () => {
    if (createdKn.length) await su.query(`DELETE FROM workspace.knowledge_item WHERE id = ANY($1::uuid[])`, [createdKn]);
    if (createdCtx.length) await su.query(`DELETE FROM workspace.context WHERE id = ANY($1::uuid[])`, [createdCtx]);
    if (createdRec.length) await su.query(`DELETE FROM workspace.record WHERE id = ANY($1::uuid[])`, [createdRec]);
  };
  let wsRows = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (wsRows.length < 2) {
    const owner = (await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash)
       VALUES ('f3-projection-owner@test.local', 'F3 Owner', 'x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`)).rows[0];
    for (let i = wsRows.length; i < 2; i++) {
      const id = crypto.randomUUID();
      await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [id]);
      await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`, [id, `f3-proj-${i}`, owner.id]);
    }
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);
    wsRows = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  }
  const wsA = wsRows[0].id as string, wsB = wsRows[1].id as string;

  const db = new Database(undefined, logger);
  const ctxRepo = new PostgresContextRepository(db, logger);
  const records = new PostgresRecordsRepository(db, logger);
  const store = new PostgresGraphStore(db, logger);
  const project = new ProjectContext(new PostgresProjectionReader(db, logger), logger);
  const OWNER = crypto.randomUUID();   // the human who owns the graph
  const AGENT = crypto.randomUUID();   // an agent principal
  const prov = { sphere: 'owner' as const, trust: 'verified-sender' as const };

  let ctxA = '', ctxB = '', ctxPersonal = '', rT = '', rU = '', rV = '', rP = '', knA = '', knB = '', knAll = '';

  try {
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      await new SeedContextObjectTypes(records, logger).seed();
      // contexts — A & B are normal; Personal is owner-only sensitivity.
      ctxA = (await ctxRepo.createContext({ kind: 'venture', label: 'Ctx A', status: 'active', ownerPrincipalId: OWNER })).id;
      ctxB = (await ctxRepo.createContext({ kind: 'engagement', label: 'Ctx B', status: 'active', ownerPrincipalId: OWNER })).id;
      ctxPersonal = (await ctxRepo.createContext({ kind: 'personal', label: 'Ctx Personal', status: 'active', sensitivityDefault: 'personal', ownerPrincipalId: OWNER })).id;
      createdCtx.push(ctxA, ctxB, ctxPersonal);
      // records + memberships
      const mk = async (name: string, ctx: string) => {
        const id = (await records.createRecord({ objectType: 'person', fields: { name } })).id;
        createdRec.push(id); await ctxRepo.addMembership(id, ctx); return id;
      };
      rT = await mk('Topic', ctxA); rU = await mk('U-inA', ctxA); rV = await mk('V-inB', ctxB); rP = await mk('P-personal', ctxPersonal);
      // edges: T→U (both in A), T→V (V in B, the clamp boundary)
      await store.addEdge({ subjectRecord: rT, predicate: 'knows', objectRecord: rU, observedAt: 1000, provenance: prov, status: 'confirmed', confidence: 0.9 });
      await store.addEdge({ subjectRecord: rT, predicate: 'knows', objectRecord: rV, observedAt: 1000, provenance: prov, status: 'confirmed', confidence: 0.9 });
      // knowledge — kA tagged {A}, kB tagged {B}, kAll untagged (workspace-wide)
      const mkKn = async (body: string, ctxIds: string[]) => {
        const r = await db.query<{ id: string }>(
          `INSERT INTO workspace.knowledge_item (workspace_id, type, body, title, context_ids, status)
           VALUES (current_setting('app.current_workspace', true)::uuid, 'learning', $1, $1, $2::jsonb, 'active') RETURNING id`,
          [body, JSON.stringify(ctxIds)]);
        createdKn.push(r.rows[0].id); return r.rows[0].id;
      };
      knA = await mkKn('knowledge-A', [ctxA]); knB = await mkKn('knowledge-B', [ctxB]); knAll = await mkKn('knowledge-all', []);
    });

    const grant = (contexts: string[], extra: any = {}) => ({ contexts, ownerPrincipalId: OWNER, depthCeiling: 'items', ...extra });
    const asAgent = (contexts: string[], extra: any = {}) => ({ principal: { id: AGENT, type: 'agent' as const }, mandate: grant(contexts, extra) });

    // ════ 1. FAIL-CLOSED ════
    console.log('\n# fail-closed (no scope → nothing)');
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const empty = await project.project(asAgent([]));
      ok(empty.contexts.length === 0 && empty.counts.entities === 0 && empty.counts.edges === 0 && empty.counts.knowledge === 0,
        'no granted contexts → the empty view (entities, edges, knowledge all 0)');
      const bogus = await project.project(asAgent([crypto.randomUUID()]));
      ok(bogus.contexts.length === 0, 'a granted context that does not exist projects NOTHING (fail-closed)');
    });

    // ════ 2. BREADTH — same agent, different awareness ════
    console.log('\n# breadth — same agent, different contexts → different awareness');
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const vA = await project.project(asAgent([ctxA]));
      const vB = await project.project(asAgent([ctxB]));
      const eIds = (v: any) => v.entities.map((e: any) => e.recordId);
      ok(eIds(vA).includes(rT) && eIds(vA).includes(rU) && !eIds(vA).includes(rV), 'scope {A}: sees A\'s records (T,U), NOT B\'s (V)', eIds(vA).join(','));
      ok(eIds(vB).includes(rV) && !eIds(vB).includes(rT) && !eIds(vB).includes(rU), 'scope {B}: sees B\'s record (V), NOT A\'s (T,U)');
      ok(JSON.stringify(eIds(vA)) !== JSON.stringify(eIds(vB)), 'the SAME agent gets DIFFERENT awareness from a different grant (awareness = f(scope))');
      // breadth edge clamp — T→V (V out of {A}) is NOT in the {A} breadth read (metadata side-channel closed)
      ok(vA.edges.some((e: any) => e.object === rU) && !vA.edges.some((e: any) => e.object === rV), 'breadth read clamps the edge to an out-of-context object (no metadata leak)');
    });

    // ════ 3. WALK-CLAMPED (topic) ════
    console.log('\n# walk-clamped — every hop re-checks membership');
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const v = await project.project({ principal: { id: AGENT, type: 'agent' }, topic: { recordId: rT }, mandate: grant([ctxA]) });
      ok(v.edges.some((e: any) => e.object === rU), 'the walk includes the in-context neighbour (T→U)');
      ok(!v.edges.some((e: any) => e.object === rV), 'the walk DROPS the edge to the ungranted neighbour (T→V clamped)');
      ok(!v.entities.some((e: any) => e.recordId === rV), 'the ungranted neighbour V never appears (not traversed, not surfaced)');
      ok(v.clamp.hopsClamped >= 1, 'the clamp is recorded (hopsClamped ≥ 1) for legibility', `hops=${v.clamp.hopsClamped}`);
      // a topic OUTSIDE the grant → fail-closed
      const off = await project.project({ principal: { id: AGENT, type: 'agent' }, topic: { recordId: rV }, mandate: grant([ctxA]) });
      ok(off.counts.entities === 0 && off.counts.edges === 0, 'a topic outside the visible contexts → the empty view (fail-closed)');
    });

    // ════ 4. DEPTH dial ════
    console.log('\n# depth dial (coarse → entities → items → facts)');
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const coarse = await project.project(asAgent([ctxA], { depthCeiling: 'coarse' }));
      ok(coarse.entities.length === 0 && coarse.edges.length === 0 && coarse.contexts.length === 1, 'coarse → no entities/edges, just the context breadth');
      const ent = await project.project(asAgent([ctxA], { depthCeiling: 'entities' }));
      ok(ent.entities.length > 0 && ent.edges.length === 0, 'entities → entity nodes, NO edges');
      const items = await project.project(asAgent([ctxA], { depthCeiling: 'items' }));
      ok(items.edges.length > 0 && items.edges.every((e: any) => e.value === undefined), 'items → edges WITHOUT the raw fact value/provenance');
      const facts = await project.project(asAgent([ctxA], { depthCeiling: 'facts' }));
      ok(facts.edges.length > 0 && facts.edges.some((e: any) => e.confidence != null && e.trust), 'facts → edges WITH the raw value + provenance (trust/confidence)');
    });

    // ════ 5. SENSITIVITY / §10.4-a owner-only ════
    console.log('\n# sensitivity ceiling + §10.4-a (personal = owner-only)');
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      // an AGENT granted {Personal} → it is dropped (owner-only), even though granted
      const agentView = await project.project(asAgent([ctxPersonal], { sensitivityCeiling: 'sensitive' }));
      ok(agentView.contexts.length === 0 && agentView.clamp.contextsDropped.includes(ctxPersonal), 'an AGENT never sees a personal context, even when granted + ceiling=sensitive (§10.4-a)');
      // the human OWNER granted {Personal} with a high-enough ceiling → sees it
      const ownerView = await project.project({ principal: { id: OWNER, type: 'human' }, mandate: grant([ctxPersonal], { sensitivityCeiling: 'sensitive' }) });
      ok(ownerView.contexts.includes(ctxPersonal) && ownerView.entities.some((e: any) => e.recordId === rP), 'the human OWNER sees their own personal context');
      // sensitivity ceiling — owner with ceiling=normal does NOT see the personal context
      const lowCeil = await project.project({ principal: { id: OWNER, type: 'human' }, mandate: grant([ctxPersonal], { sensitivityCeiling: 'normal' }) });
      ok(lowCeil.contexts.length === 0, 'a normal ceiling clamps a personal context out (the sensitivity dial)');
    });

    // ════ 6. F4 — knowledge recalled THROUGH project(), no laundering ════
    console.log('\n# F4 — knowledge clamped to visible contexts (no laundering)');
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const vA = await project.project(asAgent([ctxA]));
      const vB = await project.project(asAgent([ctxB]));
      const kIds = (v: any) => v.knowledge.map((k: any) => k.id);
      ok(kIds(vA).includes(knA) && kIds(vA).includes(knAll) && !kIds(vA).includes(knB), 'scope {A}: recalls knowledge tagged {A} + untagged, NEVER the {B}-tagged item (no laundering)');
      ok(kIds(vB).includes(knB) && kIds(vB).includes(knAll) && !kIds(vB).includes(knA), 'scope {B}: recalls {B} + untagged, NEVER the {A}-tagged item');
    });

    // ════ 7. RLS — same agent, different workspace → different (empty) awareness ════
    console.log('\n# cross-workspace — wsA contexts project nothing in wsB (RLS)');
    await db.runInWorkspace({ workspaceId: wsB }, async () => {
      const v = await project.project(asAgent([ctxA, ctxB]));
      ok(v.contexts.length === 0 && v.counts.entities === 0, 'in wsB, wsA\'s granted contexts resolve to NOTHING (the tenant wall holds)');
    });

    await cleanup();
  } finally {
    await db.close();
    await su.end();
  }

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
