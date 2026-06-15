// test:context-accumulate — P3/H cross-thread accumulation. Pure, hermetic. Proves the per-counterpart
// fold: threads sharing a counterpart assemble into ONE picture; the SAME debt across threads is deduped
// to one (a working life is a web, not a pile); deadlines + commitments merge; the freshest thread's
// summary leads; a single-thread counterpart is NOT yet a "relationship"; and the data-derived line reads
// from facts, never a template.
//
//   tsx test/context-accumulate-test.ts

import { accumulateRelationships, relationshipLine } from '../src/modules/context/application/RelationshipAccumulation';
import type { LiveNeedsYouItem } from '../src/modules/context/application/ComprehendNeedsYou';
import type { ThreadComprehension } from '../src/modules/context/domain/comprehension';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

const comp = (over: Partial<ThreadComprehension>): ThreadComprehension => ({
  headline: 'h', matter: 'm', summary: 's', participants: [], counterpart: { name: 'Acme', role: 'client' },
  act: 'transaction', state: 'open', urgency: 'high', whoseMove: 'them', money: null,
  deadlines: [], commitments: [], openQuestions: [], suggestedNextAction: { kind: 'none' },
  language: 'en', sensitivity: 'normal', evidence: [], confidence: { overall: 0.8 }, ...over,
});
const item = (threadId: string, cpEmail: string, cpName: string, idleDays: number, c?: ThreadComprehension): LiveNeedsYouItem => ({
  threadId, subject: threadId, counterpartEmail: cpEmail, counterpartName: cpName, direction: 'reach-in',
  ballInCourt: 'you', idleDays, messageCount: 2, fromHuman: true, priority: 1, comprehension: c,
});

// Two threads with ACME: the SAME €4000 debt in both (dedup → one), different deadlines, a commitment.
// One thread with GLOBEX (single → not a relationship). One ACME thread with no comprehension (ignored).
const items: LiveNeedsYouItem[] = [
  item('a1', 'ar@acme.co', 'Acme', 10, comp({ summary: 'older Acme note', money: { amount: 4000, currency: 'EUR', direction: 'owed_to_you', what: 'inv-1' }, deadlines: [{ date: '2026-05-01', what: 'pay' }] })),
  item('a2', 'ar@acme.co', 'Acme', 2, comp({ summary: 'latest Acme note', money: { amount: 4000, currency: 'EUR', direction: 'owed_to_you', what: 'inv-1' }, deadlines: [{ date: '2026-06-01', what: 'review' }], commitments: [{ who: 'them', what: 'send PO' }] })),
  item('g1', 'g@globex.io', 'Globex', 5, comp({ summary: 'one-off' })),
  item('a3', 'ar@acme.co', 'Acme', 1), // no comprehension → ignored
];

const pics = accumulateRelationships(items);
const acme = pics.find((p) => p.counterpartEmail === 'ar@acme.co');

ok(pics.length === 1 && !!acme, 'only the multi-thread counterpart yields a relationship picture (Globex single → none)', `pics=${pics.length}`);
ok(acme!.threadCount === 2, 'threadCount counts the comprehended threads (the uncomprehended one is ignored)', `n=${acme?.threadCount}`);
ok(acme!.openMoney.length === 1 && acme!.openMoney[0].amount === 4000, 'the SAME debt across two threads is deduped to ONE', `money=${JSON.stringify(acme?.openMoney)}`);
ok(acme!.deadlines.length === 2, 'distinct deadlines across threads are merged');
ok(acme!.commitments.length === 1, 'commitments union across threads');
ok(acme!.latestSummary === 'latest Acme note', 'the freshest (lowest idle) thread leads the summary', acme?.latestSummary);
ok(acme!.role === 'client', 'the counterpart role carries through');

// distinct amounts → kept separate
const distinct = accumulateRelationships([
  item('b1', 'x@y.co', 'Y', 3, comp({ money: { amount: 100, currency: 'EUR', direction: 'owed_to_you', what: 'a' } })),
  item('b2', 'x@y.co', 'Y', 1, comp({ money: { amount: 250, currency: 'EUR', direction: 'owed_to_you', what: 'b' } })),
]);
ok(distinct[0].openMoney.length === 2, 'two DIFFERENT amounts stay distinct (not collapsed)');

ok(/2 threads/.test(relationshipLine(acme!)) && /EUR 4,000 owed to you/.test(relationshipLine(acme!)),
  'relationshipLine is data-derived (counts + amounts), not a template', relationshipLine(acme!));

// ── SOTA-2 — the model synthesis attaches via comprehendMailbox (the moat narrative) ──
void (async () => {
  const { comprehendMailbox } = await import('../src/modules/context/application/ComprehendMailbox');
  const { FakeComprehender } = await import('../src/modules/context/application/Comprehender');
  const { FakeRelationshipSynthesizer } = await import('../src/modules/context/application/RelationshipSynthesizer');
  const OWNER = 'me@x.test', CP = 'ar@acme.co';
  // two ball-on-you threads with the SAME counterpart → one relationship → synthesized.
  const threads = [
    { threadId: 'r1', messages: [{ fromEmail: OWNER, when: 1 }, { fromEmail: CP, when: 2 }] },
    { threadId: 'r2', messages: [{ fromEmail: OWNER, when: 3 }, { fromEmail: CP, when: 4 }] },
  ];
  const projected: Array<{ predicate: string; value?: string; single?: boolean; status: string; subjectRecord: string }> = [];
  const out = await comprehendMailbox({
    threads, idsByThread: new Map([['r1', ['a']], ['r2', ['b']]]), owner: OWNER, ownerPrincipalId: 'o', now: 1000,
    getBody: async () => 'Acme update.', comprehender: new FakeComprehender([comp({ summary: 's1' }), comp({ summary: 's2' })]),
    relationshipSynthesizer: new FakeRelationshipSynthesizer((i) => `Across ${i.summaries.length} threads with ${i.counterpartName}: ongoing.`),
    graph: { addEdge: async (e) => { projected.push(e); return { id: 'e' }; } },
    resolver: { byEmail: async () => 'rec-acme', byNameOrDomain: async () => null },
    topN: 6,
  });
  ok(out.relationships.length === 1 && /Across 2 threads/.test(out.relationships[0].synthesis ?? ''),
    'comprehendMailbox attaches the model relationship synthesis to the multi-thread counterpart', out.relationships[0]?.synthesis);
  const relEdge = projected.find((e) => e.predicate === 'relationship_summary');
  ok(!!relEdge && relEdge.single === true && relEdge.status === 'proposed' && relEdge.subjectRecord === 'rec-acme',
    'the relationship is projected as a PROPOSED, single-valued, confirmable graph fact on the counterpart', JSON.stringify(relEdge));
  ok(/Across 2 threads/.test(relEdge?.value ?? ''), 'the projected fact carries the synthesis narrative');

  console.log(`\n# results: ${pass} pass, ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
})();
