// test:context-verify — P3/G adversarial verification. Hermetic (FakeVerifier + FakeComprehender + fake
// graph/resolver). Proves: claimsOf pulls money/deadline/commitment in a stable order; pruneUnsupported
// drops exactly the refuted claims; a partial/flaky verdict fails OPEN (never silently drops a real fact);
// and end-to-end through comprehendMailbox a REFUTED money claim never reaches the graph (no open_amount
// edge), while the supported deadline/commitment do.
//
//   tsx test/context-verify-test.ts

import { claimsOf, pruneUnsupported, supportedFlags, VerificationSchema } from '../src/modules/context/domain/verification';
import type { ThreadComprehension } from '../src/modules/context/domain/comprehension';
import { comprehendMailbox, type EntityResolver, type GraphWriter } from '../src/modules/context/application/ComprehendMailbox';
import { FakeComprehender } from '../src/modules/context/application/Comprehender';
import { FakeVerifier } from '../src/modules/context/application/Verifier';
import type { ThreadInput } from '../src/modules/context/application/ThreadIntent';
import type { ComprehensionEdge } from '../src/modules/context/application/ComprehendNeedsYou';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

const compr = (over: Partial<ThreadComprehension> = {}): ThreadComprehension => ({
  headline: 'h', matter: 'm', summary: 's', participants: [], counterpart: null,
  act: 'transaction', state: 'open', urgency: 'high', whoseMove: 'them',
  money: { amount: 4000, currency: 'EUR', direction: 'owed_to_you', what: 'invoice' },
  deadlines: [{ date: '2026-05-01', what: 'pay' }], commitments: [{ who: 'them', what: 'pay' }],
  openQuestions: [], suggestedNextAction: { kind: 'reply' }, language: 'en', sensitivity: 'financial',
  evidence: [], confidence: { overall: 0.8 }, ...over,
});

// ── unit: claimsOf / pruneUnsupported / supportedFlags ──────────────────────
console.log('\n# claim extraction + prune');
const claims = claimsOf(compr());
ok(claims.length === 3 && claims[0].kind === 'money' && claims[1].kind === 'deadline' && claims[2].kind === 'commitment',
  'claimsOf returns money · deadline · commitment in a stable order', claims.map((c) => c.kind).join(','));

const prunedMoney = pruneUnsupported(compr(), [false, true, true]);
ok(prunedMoney.money === null && prunedMoney.deadlines.length === 1 && prunedMoney.commitments.length === 1,
  'a refuted money claim is dropped; the supported deadline + commitment stay');

const prunedAll = pruneUnsupported(compr(), [true, false, false]);
ok(prunedAll.money !== null && prunedAll.deadlines.length === 0 && prunedAll.commitments.length === 0,
  'refuted deadline + commitment are dropped; the supported money stays');

ok(JSON.stringify(pruneUnsupported(compr(), []).money) === JSON.stringify(compr().money),
  'an EMPTY verdict list fails open — nothing is dropped (verifier flakiness never deletes real facts)');

const flags = supportedFlags(3, VerificationSchema.parse({ verdicts: [{ index: 2, supported: false }, { index: 0, supported: true }] }));
ok(flags.length === 3 && flags[0] === true && flags[1] === true && flags[2] === false,
  'supportedFlags folds out-of-order + partial verdicts (unjudged → fail-open true)', flags.join(','));

// ── integration: a refuted money claim never reaches the graph ──────────────
void (async () => {
console.log('\n# end-to-end — the refuted money is never projected');
const OWNER = 'me@x.test', CP = 'ar@acme.co';
const threads: ThreadInput[] = [{ threadId: 'T1', messages: [{ fromEmail: OWNER, when: 1 }, { fromEmail: CP, when: 2 }] }];
const idsByThread = new Map([['T1', ['m1', 'm2']]]);
const edges: ComprehensionEdge[] = [];
const graph: GraphWriter = { addEdge: async (e) => { edges.push(e); return { id: 'e' }; } };
const resolver: EntityResolver = { byEmail: async () => 'rec-cp', byNameOrDomain: async () => null };

const out = await comprehendMailbox({
  threads, idsByThread, owner: OWNER, ownerPrincipalId: 'o', now: 1000,
  getBody: async () => 'Please pay the invoice; the deposit is due May 1.',
  comprehender: new FakeComprehender([compr()]),
  verifier: new FakeVerifier([[false, true, true]]), // refute the MONEY, keep deadline + commitment
  graph, resolver, topN: 6,
});
const preds = edges.map((e) => e.predicate);
ok(out.comprehended === 1, 'the thread is comprehended');
ok(!preds.includes('open_amount'), 'the REFUTED money is never projected as an edge', preds.join(','));
ok(preds.includes('deadline') && preds.includes('commitment') && preds.includes('thread_summary'),
  'the supported deadline + commitment + the summary ARE projected', preds.join(','));

// no verifier → unverified facts still surface (back-compat / graceful)
const e2: ComprehensionEdge[] = [];
const out2 = await comprehendMailbox({
  threads, idsByThread, owner: OWNER, ownerPrincipalId: 'o', now: 1000,
  getBody: async () => 'Please pay.', comprehender: new FakeComprehender([compr()]),
  graph: { addEdge: async (e) => { e2.push(e); return { id: 'e' }; } }, resolver, topN: 6,
});
ok(out2.comprehended === 1 && e2.some((e) => e.predicate === 'open_amount'),
  'with NO verifier the money still surfaces (verification is opt-in, graceful)');

console.log(`\n# results: ${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
})();
