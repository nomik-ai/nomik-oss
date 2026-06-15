// test:context-comprehend-mailbox — the shared comprehension orchestrator (P3) that BOTH the on-demand
// needs-you/live path and the first-run sweep run. Pure + hermetic (FakeComprehender + fake graph + fake
// resolver + a captured-body getBody). Proves: the distilled few are comprehended from the bodies provided,
// the FRESH facts are PROJECTED onto the counterpart entity (money/deadline/commitment/summary edges +
// named-entity `mentions`), an uncaptured body ('') is skipped, and an unresolved counterpart writes nothing.
//
//   tsx test/context-comprehend-mailbox-test.ts

import { comprehendMailbox, type EntityResolver, type GraphWriter } from '../src/modules/context/application/ComprehendMailbox';
import { FakeComprehender } from '../src/modules/context/application/Comprehender';
import type { ThreadComprehension } from '../src/modules/context/domain/comprehension';
import type { ThreadInput } from '../src/modules/context/application/ThreadIntent';
import type { ComprehensionEdge } from '../src/modules/context/application/ComprehendNeedsYou';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

const OWNER = 'me@mailbox.test';
const ACME = 'ar@acme.co';
const compr = (over: Partial<ThreadComprehension> = {}): ThreadComprehension => ({
  headline: 'Invoice 1042 overdue',
  matter: 'Invoice 1042', summary: 'Acme owes you €4,000, now overdue.',
  participants: [{ name: 'Acme', email: ACME, role: 'client', side: 'counterparty' }, { name: 'Globex', role: 'partner', side: 'third_party' }],
  counterpart: { name: 'Acme', role: 'client' },
  act: 'transaction', state: 'open', urgency: 'high', whoseMove: 'them',
  money: { amount: 4000, currency: 'EUR', direction: 'owed_to_you', what: 'invoice 1042' },
  deadlines: [{ date: '2026-05-01', what: 'payment due' }], commitments: [{ who: 'acme', what: 'pay on receipt' }],
  openQuestions: [], suggestedNextAction: { kind: 'reply' },
  language: 'en', sensitivity: 'financial', evidence: [{ fact: 'invoice overdue', fromMessage: 'Acme · Re: Invoice 1042' }],
  confidence: { overall: 0.85 }, ...over,
});

// One thread where the ball is on the owner (counterpart wrote last) → it is in the distilled set.
const threads: ThreadInput[] = [{
  threadId: 'T1',
  messages: [
    { fromEmail: OWNER, when: 1, subject: 'Invoice 1042' },
    { fromEmail: ACME, when: 2, subject: 'Re: Invoice 1042' }, // counterpart last → ballInCourt = you
  ],
}];
const idsByThread = new Map<string, string[]>([['T1', ['m1', 'm2']]]);

// fakes ───────────────────────────────────────────────────────────────────
const makeGraph = (): { graph: GraphWriter; edges: ComprehensionEdge[] } => {
  const edges: ComprehensionEdge[] = [];
  return { edges, graph: { addEdge: async (e) => { edges.push(e); return { id: 'e' }; } } };
};
const resolver = (emailHit: string | null, nameHit: string | null = null): EntityResolver => ({
  byEmail: async () => emailHit,
  byNameOrDomain: async () => nameHit,
});

(async () => {
  // 1 · the happy path — captured body → comprehended → projected onto the resolved counterpart entity.
  {
    const { graph, edges } = makeGraph();
    const out = await comprehendMailbox({
      threads, idsByThread, owner: OWNER, ownerPrincipalId: 'owner-1', now: 1000,
      getBody: async () => 'Please settle invoice 1042 — €4,000, due May 1.',
      comprehender: new FakeComprehender([compr()]),
      graph, resolver: resolver('rec-acme', 'rec-globex'), topN: 6,
    });
    ok(out.comprehended === 1 && out.fresh === 1, 'the distilled thread is comprehended once (fresh)', `comprehended=${out.comprehended} fresh=${out.fresh}`);
    const preds = edges.map((e) => e.predicate);
    ok(preds.includes('open_amount') && preds.includes('deadline') && preds.includes('commitment') && preds.includes('thread_summary'),
      'money/deadline/commitment/summary are projected as edges on the counterpart', preds.join(','));
    ok(edges.every((e) => e.subjectRecord === 'rec-acme' || e.objectRecord), 'attribute edges land on the resolved counterpart record');
    ok(edges.some((e) => e.predicate === 'mentions' && e.value === 'Globex (partner)' && !e.objectRecord),
      'a third party becomes a value `mentions` edge on the counterpart (name + role; projects into the dossier)');
    ok(edges.every((e) => e.status === 'proposed'), 'every projected fact is PROPOSED (RD2 — owner confirms)');
  }

  // 2 · an uncaptured body ('') → the thread is NOT comprehended (no body → skipped, no phantom facts).
  {
    const { graph, edges } = makeGraph();
    const out = await comprehendMailbox({
      threads, idsByThread, owner: OWNER, ownerPrincipalId: 'owner-1', now: 1000,
      getBody: async () => '', // the sweep's consent-held / uncaptured case
      comprehender: new FakeComprehender([compr()]),
      graph, resolver: resolver('rec-acme'), topN: 6,
    });
    ok(out.comprehended === 0 && out.fresh === 0 && edges.length === 0,
      'an empty body is never comprehended and projects nothing (consent-held stays dark)', `comprehended=${out.comprehended} edges=${edges.length}`);
  }

  // 3 · counterpart not yet an entity → comprehended, but nothing is written (facts wait in the sidecar).
  {
    const { graph, edges } = makeGraph();
    const out = await comprehendMailbox({
      threads, idsByThread, owner: OWNER, ownerPrincipalId: 'owner-1', now: 1000,
      getBody: async () => 'Please settle invoice 1042.',
      comprehender: new FakeComprehender([compr()]),
      graph, resolver: resolver(null), topN: 6,
    });
    ok(out.comprehended === 1 && edges.length === 0,
      'an unresolved counterpart projects nothing (no phantom record), comprehension still cached', `edges=${edges.length}`);
  }

  // 4 · no comprehender (no key) → graceful: structural only, zero reads, zero writes.
  {
    const { graph, edges } = makeGraph();
    const out = await comprehendMailbox({
      threads, idsByThread, owner: OWNER, ownerPrincipalId: 'owner-1', now: 1000,
      getBody: async () => 'should never be read', comprehender: null, graph, resolver: resolver('rec-acme'), topN: 6,
    });
    ok(out.comprehended === 0 && out.fresh === 0 && edges.length === 0, 'a null comprehender degrades to structural-only (honest emptiness)');
  }

  console.log(`\n# results: ${pass} pass, ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
})();
