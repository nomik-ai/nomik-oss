// F2 Context Model — gate test:context-er (CONTEXT-GENESIS-BUILD-DISPATCH §3 · F2).
//
// Proves the slice's deliverables (CONTEXT-MODEL §10 F1/F2):
//   1. TRUST from DKIM/SPF/DMARC, NOT the From header — a spoofed From can't claim an identity.
//   2. CONSERVATIVE entity resolution — email overlap is decisive; a name merges only with a
//      corroborating verified domain; namesakes are HELD as two nodes. False-merge rate < 10%.
//   3. F1 provenance + status — an inbound CLAIM is `proposed`; an untrusted/spoofed sender's fact
//      stays `proposed` even when the caller asks to auto-confirm; only the owner / a verified
//      sender (opt-in) is `confirmed`.
//   4. BI-TEMPORAL supersession — a new single-valued fact closes the prior edge (history kept).
//   5. PERSISTENCE — system ObjectTypes seed; bi-temporal edges persist + supersede under FORCE-RLS;
//      cross-tenant isolation holds.
//
//   node --import tsx test/context-er-test.ts   (or: pnpm test:context-er)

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
  const G = await import('../src/modules/context/domain/Graph');
  const { PostgresGraphStore } = await import('../src/modules/context/infrastructure/PostgresGraphStore');
  const { PostgresRecordsRepository } = await import('../src/modules/records/infrastructure/PostgresRecordsRepository');
  const { SeedContextObjectTypes } = await import('../src/modules/context/application/SeedContextObjectTypes');

  // ════ 1. TRUST from DKIM/SPF/DMARC (not From) ════
  console.log('\n# trust: DKIM/SPF/DMARC, not the From header');
  {
    const verified = G.assessTrust({
      from: 'Bank <billing@bank.com>',
      'authentication-results': 'mx.google.com; dkim=pass header.d=bank.com header.s=s1; spf=pass smtp.mailfrom=bank.com; dmarc=pass header.from=bank.com',
    });
    ok(verified.trust === 'verified-sender' && verified.identityDomain === 'bank.com' && verified.aligned, 'DKIM+SPF+DMARC pass aligned → verified-sender (identity = bank.com)', `${verified.trust}/${verified.identityDomain}`);

    // spoof: From CLAIMS bank.com but the DKIM-signed domain is attacker.com + DMARC fail.
    const spoof = G.assessTrust({
      from: 'Your Bank <security@bank.com>',
      'authentication-results': 'mx.google.com; dkim=pass header.d=attacker.com; spf=softfail; dmarc=fail header.from=bank.com',
    });
    ok(spoof.trust === 'suspected-spoof', 'a spoofed From (DKIM d=attacker.com, DMARC fail) → suspected-spoof', spoof.trust);
    ok(spoof.identityDomain === 'attacker.com', 'identity = the DKIM-VERIFIED domain (attacker.com), NEVER the claimed From (bank.com)', spoof.identityDomain);

    const none = G.assessTrust({ from: 'x@y.com' });
    ok(none.trust === 'unverified' && none.identityDomain === '', 'no Authentication-Results → unverified, no claimed identity');

    const known = G.assessTrust({ from: 'news@brand.com', 'authentication-results': 'mx; dkim=pass header.d=mailchimp.com; spf=pass smtp.mailfrom=mailchimp.com' });
    ok(known.trust === 'known' && !known.aligned, 'DKIM pass but From-unaligned (ESP) → known, not verified-sender', known.trust);

    // DKIM+SPF pass + even From-ALIGNED, but NO DMARC → `known`, NOT verified-sender. DMARC is the
    // alignment authority (provider computes it against the real Public Suffix List) — we never grant
    // verified-sender on a last-2-labels heuristic that would falsely align ccTLD 2LDs (bank.co.uk).
    const dkimNoDmarc = G.assessTrust({ from: 'a@bank.com', 'authentication-results': 'mx; dkim=pass header.d=bank.com; spf=pass smtp.mailfrom=bank.com' });
    ok(dkimNoDmarc.trust === 'known', 'DKIM+SPF pass but no DMARC → known, never verified-sender (no heuristic alignment, ccTLD-safe)', dkimNoDmarc.trust);

    const fail = G.assessTrust({ from: 'x@y.com', 'authentication-results': 'mx; dkim=fail; spf=fail; dmarc=fail' });
    ok(fail.trust === 'suspected-spoof', 'DKIM/SPF/DMARC fail → suspected-spoof');
  }

  // ════ 2. CONSERVATIVE entity resolution — false-merge < 10% ════
  console.log('\n# conservative entity resolution (false-merge < 10%)');
  {
    const g = G.createGraph();
    // truthId = the real person; domains = the DKIM-VERIFIED domain (F2), not the From.
    const cands: Array<{ truth: string; emails: string[]; names: string[]; domains: string[]; role?: boolean }> = [
      { truth: 'P1', emails: ['m1@lab.fr'], names: ['Marie Curie'], domains: ['lab.fr'] },
      { truth: 'P1', emails: ['m2@lab.fr'], names: ['Marie Curie'], domains: ['lab.fr'] },   // alias — shared verified domain → MERGE
      { truth: 'P2', emails: ['j@acme.com'], names: ['John Smith'], domains: ['acme.com'] },
      { truth: 'P3', emails: ['j@globex.com'], names: ['John Smith'], domains: ['globex.com'] }, // NAMESAKE — diff domain → HOLD
      { truth: 'P4', emails: ['a@nomik.com'], names: ['Alex Roy'], domains: ['nomik.com'] },
      { truth: 'P4', emails: ['a2@nomik.com'], names: ['Alex Roy'], domains: ['nomik.com'] },  // alias → MERGE
      { truth: 'P5', emails: ['alex.roy@other.io'], names: ['Alex Roy'], domains: ['other.io'] }, // NAMESAKE of P4 → HOLD
      { truth: 'R1', emails: ['billing@acme.com'], names: ['Acme Billing'], domains: ['acme.com'], role: true }, // role acct
      { truth: 'P2', emails: ['j@acme.com'], names: ['J. Smith'], domains: ['acme.com'] },      // email overlap → MERGE
    ];
    const ofEntity = new Map<string, Set<string>>();
    let merges = 0;
    for (const c of cands) {
      const r = G.resolveEntity(g, { emails: c.emails, names: c.names, domains: c.domains, roleAddress: c.role, type: 'person' });
      if (r.decision === 'matched-email' || r.decision === 'matched-name-corroborated') merges++;
      const s = ofEntity.get(r.entity.id) ?? new Set<string>();
      s.add(c.truth);
      ofEntity.set(r.entity.id, s);
    }
    // a false merge = one entity that absorbed candidates from ≥2 DIFFERENT real people.
    const falseMerges = [...ofEntity.values()].filter((s) => s.size > 1).length;
    const rate = merges > 0 ? falseMerges / merges : 0;
    ok(rate < 0.10, `false-merge rate < 10% (${falseMerges} false / ${merges} merges = ${(rate * 100).toFixed(0)}%)`);
    ok(falseMerges === 0, 'ZERO false merges — no two distinct people collapsed into one node');
    // aliases at a shared verified domain DID merge
    const p1 = g.byEmail.get('m1@lab.fr');
    ok(p1 === g.byEmail.get('m2@lab.fr'), 'two addresses of one person at a shared verified domain MERGE (m1+m2 = one entity)');
    // namesakes at different domains did NOT merge
    ok(g.byEmail.get('j@acme.com') !== g.byEmail.get('j@globex.com'), 'two "John Smith"s at different domains stay TWO nodes (namesake held)');
    ok(g.byEmail.get('a@nomik.com') !== g.byEmail.get('alex.roy@other.io'), 'a namesake on a different domain is held, not merged');
    ok(g.heldAliases.length >= 2, 'held namesakes are recorded for a future probabilistic splitter (reversible/auditable)', `held=${g.heldAliases.length}`);
  }

  // ════ 3. F1 provenance + status (untrusted stays proposed) ════
  console.log('\n# F1: inbound claim → proposed; untrusted stays proposed');
  {
    const g = G.createGraph();
    const a = G.resolveEntity(g, { emails: ['a@x.com'], names: ['A'], type: 'person' }).entity;
    const b = G.resolveEntity(g, { emails: ['b@y.com'], names: ['B'], type: 'organization' }).entity;
    const prov = (sphere: any, trust: any) => ({ sphere, trust, messageId: 'm1', snippet: 'hi' });

    const owner = G.addFact(g, { subject: a.id, predicate: 'note', object: b.id, provenance: prov('owner', 'verified-sender'), autoConfirm: true })!;
    ok(owner.status === 'confirmed', 'an OWNER-stated fact is confirmed');
    const verified = G.addFact(g, { subject: a.id, predicate: 'client-of', object: b.id, provenance: prov('inbound', 'verified-sender'), autoConfirm: true })!;
    ok(verified.status === 'confirmed', 'a verified-sender inbound fact may auto-confirm when the caller opts in');
    const untrusted = G.addFact(g, { subject: a.id, predicate: 'owes', object: b.id, provenance: prov('inbound', 'unverified'), autoConfirm: true })!;
    ok(untrusted.status === 'proposed', 'an UNVERIFIED inbound fact STAYS proposed even with autoConfirm=true (F1)');
    const spoof = G.addFact(g, { subject: a.id, predicate: 'pay-to', value: 'IBAN…', provenance: prov('inbound', 'suspected-spoof'), autoConfirm: true })!;
    ok(spoof.status === 'proposed', 'a SUSPECTED-SPOOF fact stays proposed (never auto-acted — graph-poisoning guard)');
    ok(!!owner.provenance && owner.provenance.messageId === 'm1', 'every fact carries the provenance envelope (sphere·trust·messageId)');
  }

  // ════ 4. BI-TEMPORAL supersession ════
  console.log('\n# bi-temporal supersession (single-valued)');
  {
    const g = G.createGraph();
    const me = G.resolveEntity(g, { emails: ['me@x.com'], names: ['Me'], type: 'owner' }).entity;
    const o1 = G.resolveEntity(g, { names: ['Datlas'], domains: ['datlas.com'], type: 'organization' }).entity;
    const o2 = G.resolveEntity(g, { names: ['Nomik'], domains: ['nomik.com'], type: 'organization' }).entity;
    const prov = { sphere: 'owner' as const, trust: 'verified-sender' as const };
    G.addFact(g, { subject: me.id, predicate: 'current-employer', object: o1.id, observedAt: 1000, provenance: prov });
    G.addFact(g, { subject: me.id, predicate: 'current-employer', object: o2.id, observedAt: 2000, provenance: prov }); // supersedes
    const cur = G.currentEdges(g, 'current-employer');
    ok(cur.length === 1 && cur[0].object === o2.id, 'a newer single-valued fact SUPERSEDES the prior (one current employer = Nomik)', `cur=${cur.length}`);
    ok(g.edges.filter((e) => e.predicate === 'current-employer').length === 2, 'the old edge is CLOSED, not deleted (history kept — both windows exist)');
    // multi-valued: re-observed → freshened, not duplicated
    G.addFact(g, { subject: me.id, predicate: 'knows', object: o1.id, observedAt: 1000, provenance: prov });
    G.addFact(g, { subject: me.id, predicate: 'knows', object: o1.id, observedAt: 3000, provenance: prov });
    ok(g.edges.filter((e) => e.predicate === 'knows').length === 1, 'a re-observed multi-valued fact is freshened, not duplicated');
    // re-observing the SAME current single-valued object → freshened, no churn / second edge
    const empBefore = g.edges.filter((e) => e.predicate === 'current-employer').length;
    G.addFact(g, { subject: me.id, predicate: 'current-employer', object: o2.id, observedAt: 4000, provenance: prov });
    ok(g.edges.filter((e) => e.predicate === 'current-employer').length === empBefore, 're-observing the SAME current employer freshens — no churn, no duplicate edge');
    ok(G.currentEdges(g, 'current-employer').length === 1, 'still exactly ONE current employer (single-valued invariant holds)');
    // out-of-order: an OLDER observation is inserted ALREADY-CLOSED — never a second current edge
    G.addFact(g, { subject: me.id, predicate: 'current-employer', object: o1.id, observedAt: 500, provenance: prov });
    const after = G.currentEdges(g, 'current-employer');
    ok(after.length === 1 && after[0].object === o2.id, 'an out-of-order OLDER single-valued fact stays closed — one current edge (Nomik)', `cur=${after.length}`);
  }

  // ════ 5. PERSISTENCE — seed + bi-temporal edges + RLS ════
  console.log('\n# persistence: seed object types + bi-temporal edges + RLS');
  const su = new pg.Client({ connectionString: SUPER });
  await su.connect();
  const createdRecords: string[] = [];
  const cleanup = async () => {
    if (createdRecords.length) await su.query(`DELETE FROM workspace.record WHERE id = ANY($1::uuid[])`, [createdRecords]);
  };
  let wsRows = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (wsRows.length < 2) {
    const owner = (await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash)
       VALUES ('f2-context-er-owner@test.local', 'F2 ER Owner', 'x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`)).rows[0];
    for (let i = wsRows.length; i < 2; i++) {
      const id = crypto.randomUUID();
      await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [id]);
      await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`, [id, `f2-er-${i}`, owner.id]);
    }
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);
    wsRows = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  }
  const wsA = wsRows[0].id as string, wsB = wsRows[1].id as string;

  const db = new Database(undefined, logger);
  const records = new PostgresRecordsRepository(db, logger);
  const store = new PostgresGraphStore(db, logger);
  const seeder = new SeedContextObjectTypes(records, logger);

  try {
    // seed the 5 system object types in wsA
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const { seeded } = await seeder.seed();
      // The context `invoice` ObjectType was RETIRED (INVOICING-ENGINE-SPEC §15.1) — the native
      // invoicing engine owns `invoice` as a MANAGED type, so the context seed must NOT register an
      // unmanaged one (see CONTEXT_SYSTEM_OBJECT_TYPES in records/domain/fieldSchema.ts). Contract = 5.
      ok(seeded.length === 5 && seeded.includes('person') && seeded.includes('commitment') && seeded.includes('document'), 'seeds the 5 system ObjectTypes (person·organization·saas_tool·commitment·document)', seeded.join(','));
      for (const k of ['person', 'organization', 'saas_tool', 'commitment', 'document']) {
        const ot = await records.getObjectType(k);
        if (!ot) { ok(false, `object_type ${k} registered`); }
      }
      ok((await records.getObjectType('person'))?.system === true, 'system ObjectTypes are flagged system:true');
    });

    let me = '', org1 = '', org2 = '';
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      me = (await records.createRecord({ objectType: 'person', fields: { name: 'Owner' } })).id;
      org1 = (await records.createRecord({ objectType: 'organization', fields: { name: 'Datlas', domain: 'datlas.com' } })).id;
      org2 = (await records.createRecord({ objectType: 'organization', fields: { name: 'Nomik', domain: 'nomik.com' } })).id;
      createdRecords.push(me, org1, org2);
    });

    let rlsProbeId = ''; // a proposed wsA fact id, carried out to the wsB RLS check
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      // an inbound, unverified fact persists as proposed
      const e1 = await store.addEdge({ subjectRecord: me, predicate: 'client-of', objectRecord: org1, provenance: { sphere: 'inbound', trust: 'unverified', messageId: 'mm1', snippet: 's' }, status: 'proposed', confidence: 0.6 });
      ok(e1.created, 'an edge persists between two workspace records');
      const cur1 = await store.currentEdges(me, 'client-of');
      ok(cur1.length === 1 && cur1[0].status === 'proposed' && cur1[0].trust === 'unverified', 'the persisted edge keeps its provenance + proposed status', `n=${cur1.length}`);

      // single-valued supersession in SQL
      await store.addEdge({ subjectRecord: me, predicate: 'current-employer', objectRecord: org1, observedAt: 1000, provenance: { sphere: 'owner', trust: 'verified-sender' }, status: 'confirmed', single: true });
      const sup = await store.addEdge({ subjectRecord: me, predicate: 'current-employer', objectRecord: org2, observedAt: 2000, provenance: { sphere: 'owner', trust: 'verified-sender' }, status: 'confirmed', single: true });
      ok(sup.superseded === 1, 'a new single-valued edge SUPERSEDES the prior in SQL (valid_to set)');
      const emp = await store.currentEdges(me, 'current-employer');
      ok(emp.length === 1 && emp[0].objectRecord === org2, 'only the latest single-valued edge is current (Nomik)', `cur=${emp.length}`);

      // re-observing the SAME current single-valued object → freshen (no duplicate, single invariant)
      const reAdd = await store.addEdge({ subjectRecord: me, predicate: 'current-employer', objectRecord: org2, observedAt: 3000, provenance: { sphere: 'owner', trust: 'verified-sender' }, status: 'confirmed', single: true });
      ok(reAdd.created === false, 're-observing the same current employer in SQL freshens (created=false), no duplicate edge');
      ok((await store.currentEdges(me, 'current-employer')).length === 1, 'still exactly ONE current employer edge persisted');
      // out-of-order older edge → inserted already-closed; the current is unchanged
      await store.addEdge({ subjectRecord: me, predicate: 'current-employer', objectRecord: org1, observedAt: 500, provenance: { sphere: 'owner', trust: 'verified-sender' }, status: 'confirmed', single: true });
      const empOoo = await store.currentEdges(me, 'current-employer');
      ok(empOoo.length === 1 && empOoo[0].objectRecord === org2, 'an out-of-order older single-valued edge is closed on insert — one current employer (Nomik)', `cur=${empOoo.length}`);

      const counts = await store.countByStatus();
      ok(counts.proposed >= 1 && counts.confirmed >= 1, 'countByStatus reflects proposed + confirmed edges', JSON.stringify(counts));

      // ── value-aware accumulation — a MULTI-valued attribute (thread_summary) accumulates DISTINCT values
      //    across threads (the web doesn't freeze on the first); an identical re-observation freshens. ──
      await store.addEdge({ subjectRecord: me, predicate: 'thread_summary', value: 'thread A summary', provenance: { sphere: 'inbound', trust: 'known', messageId: 'tA' }, status: 'proposed', confidence: 0.6 });
      await store.addEdge({ subjectRecord: me, predicate: 'thread_summary', value: 'thread B summary', provenance: { sphere: 'inbound', trust: 'known', messageId: 'tB' }, status: 'proposed', confidence: 0.6 });
      ok((await store.currentEdges(me, 'thread_summary')).length === 2, 'two DISTINCT attribute values accumulate (the web no longer freezes on the first)');
      const reObs = await store.addEdge({ subjectRecord: me, predicate: 'thread_summary', value: 'thread A summary', provenance: { sphere: 'inbound', trust: 'known', messageId: 'tA' }, status: 'proposed', confidence: 0.9 });
      ok(reObs.created === false && (await store.currentEdges(me, 'thread_summary')).length === 2, 'an identical attribute re-observation freshens — no duplicate');

      // ── single-valued ATTRIBUTE (relationship_summary) supersedes on a CHANGED value (the durable
      //    per-person narrative sharpens each sweep — one current, latest). ──
      await store.addEdge({ subjectRecord: me, predicate: 'relationship_summary', value: 'older relationship view', observedAt: 1000, provenance: { sphere: 'inbound', trust: 'known' }, status: 'proposed', single: true });
      const relSup = await store.addEdge({ subjectRecord: me, predicate: 'relationship_summary', value: 'sharper relationship view', observedAt: 2000, provenance: { sphere: 'inbound', trust: 'known' }, status: 'proposed', single: true });
      ok(relSup.superseded === 1, 'a changed single-valued ATTRIBUTE supersedes the prior (not frozen, not duplicated)');
      const relCur = await store.currentEdges(me, 'relationship_summary');
      ok(relCur.length === 1 && relCur[0].value === 'sharper relationship view', 'one current relationship_summary — the latest narrative', `cur=${relCur.length}`);

      // ── Step 9 confirm-flow — the owner blesses/rejects a PROPOSED fact ──
      const proposedBefore = await store.listByStatus('proposed');
      ok(proposedBefore.some((f) => f.id === e1.id), 'listByStatus(proposed) surfaces the proposed fact for review');
      const conf = await store.setEdgeStatus(e1.id, 'confirmed');
      ok(conf.updated, 'confirming a proposed fact transitions it (proposed → confirmed)');
      ok((await store.listByStatus('proposed')).every((f) => f.id !== e1.id), 'a confirmed fact leaves the proposed review list');
      const reConf = await store.setEdgeStatus(e1.id, 'confirmed');
      ok(!reConf.updated, 'a confirmed fact is IMMUTABLE here — re-confirm is a no-op (only proposed transitions)');

      const d1 = await store.addEdge({ subjectRecord: me, predicate: 'mentions', objectRecord: org2, provenance: { sphere: 'inbound', trust: 'unverified', messageId: 'mm2', snippet: 's' }, status: 'proposed', confidence: 0.5 });
      ok((await store.setEdgeStatus(d1.id, 'dismissed')).updated, 'dismissing a proposed fact transitions it (→ dismissed)');
      ok((await store.listByStatus('proposed')).every((f) => f.id !== d1.id), 'a dismissed fact leaves the proposed list (never resurfaced)');
      ok(!(await store.setEdgeStatus('00000000-0000-0000-0000-000000000000', 'confirmed')).updated, 'confirming a non-existent fact is a no-op (404 upstream)');
      const probe = await store.addEdge({ subjectRecord: me, predicate: 'mentions', objectRecord: org1, provenance: { sphere: 'inbound', trust: 'unverified', messageId: 'mm3', snippet: 's' }, status: 'proposed', confidence: 0.5 });
      rlsProbeId = probe.id; // still PROPOSED — so a wsB failure to transition it is purely the RLS fence
    });

    // RLS isolation — wsB sees none of wsA's edges, and cannot transition them
    await db.runInWorkspace({ workspaceId: wsB }, async () => {
      ok((await store.currentEdges(me)).length === 0, 'wsB sees ZERO of wsA\'s edges (FORCE-RLS)');
      const counts = await store.countByStatus();
      ok(counts.proposed === 0 && counts.confirmed === 0, 'wsB\'s edge counts exclude wsA entirely');
      ok(!(await store.setEdgeStatus(rlsProbeId, 'dismissed')).updated, 'wsB CANNOT transition wsA\'s proposed fact (RLS fences the write)');
    });

    await cleanup();
  } finally {
    await db.close();
    await su.end();
  }

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
