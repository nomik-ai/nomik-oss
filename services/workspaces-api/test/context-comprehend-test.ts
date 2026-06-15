// test:context-comprehend — P3 thread comprehension (frontier seam). Hermetic: the structured-output
// schema, the axes mapper, the concurrency-capped graceful fan-out, and the proof that comprehension
// SHARPENS the real needs-you ranker — all with a FAKE comprehender, zero network, zero model cost.
//
//   tsx test/context-comprehend-test.ts

import { ThreadComprehensionSchema, type ThreadComprehension } from '../src/modules/context/domain/comprehension';
import { FakeComprehender, toSemanticAxes, type Comprehender } from '../src/modules/context/application/Comprehender';
import { comprehendThreads } from '../src/modules/context/application/ComprehendThreads';
import { comprehendNeedsYou, comprehensionEdges, mentionEdges } from '../src/modules/context/application/ComprehendNeedsYou';
import { classifyThreadIntents, rankNeedsYou, type ThreadInput } from '../src/modules/context/application/ThreadIntent';
import { DeepSeekComprehender } from '../src/modules/context/infrastructure/DeepSeekComprehender';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string): void => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

const comp = (over: Partial<ThreadComprehension> = {}): ThreadComprehension => ({
  headline: 'March retainer invoice',
  matter: 'the March retainer invoice', summary: 'They have not paid invoice #1042; the ball is on you to chase.',
  participants: [], counterpart: null,
  act: 'request', state: 'open', urgency: 'low', whoseMove: 'you', money: null,
  deadlines: [], commitments: [], openQuestions: [], suggestedNextAction: { kind: 'none' },
  language: 'en', sensitivity: 'normal', evidence: [], confidence: { overall: 0.8 }, ...over,
});

const OWNER = 'me@x.example';
const DAY = 86_400_000, NOW = 1_750_000_000_000;
const thread = (id: string, cp: string): ThreadInput => ({
  threadId: id,
  messages: [{ fromEmail: cp, fromName: `C-${id}`, when: NOW - DAY, subject: `S ${id}`, bulk: false }],
});

(async () => {
  // ── 1 · the structured-output contract ─────────────────────────────────────
  console.log('\n# the structured-output schema (constrained generation)');
  ok(ThreadComprehensionSchema.safeParse(comp()).success, 'a well-formed comprehension validates');
  ok(!ThreadComprehensionSchema.safeParse({ ...comp(), act: 'rambling' }).success, 'an out-of-enum act is rejected (the model can only emit the schema)');
  ok(!ThreadComprehensionSchema.safeParse({ ...comp(), matter: '' }).success, 'an empty matter is rejected');

  // ── 2 · the axes mapper (comprehension → the ranker's seam) ─────────────────
  console.log('\n# the mapper onto the needs-you ranker');
  const ax = toSemanticAxes(comp({ act: 'issue', state: 'blocked', urgency: 'high' }));
  ok(ax.act === 'issue' && ax.state === 'blocked' && ax.urgency === 'high', 'act/state/urgency pass through');
  ok(ax.valence === 'tense', 'a blocked thread reads tense (a small derived bump)');

  // ── 3 · the distilled-set fan-out (the hinge) ───────────────────────────────
  console.log('\n# comprehendThreads — concurrency-capped, graceful');
  const fake = new FakeComprehender([comp()]);
  const threads = [thread('t1', 'a@x.example'), thread('t2', 'b@x.example'), thread('t3', 'c@x.example')];
  const got = await comprehendThreads(fake, threads.map((t) => ({ threadId: t.threadId, subject: 'S', messages: [{ from: 'a', text: 'hi' }] })), { concurrency: 2 });
  ok(got.length === 3 && got.every((g) => g.axes.act === 'request'), 'every distilled thread comes back comprehended, with axes');
  const failing: Comprehender = { comprehend: async () => { throw new Error('model down'); } };
  const none = await comprehendThreads(failing, [{ threadId: 't1', subject: 'S', messages: [{ from: 'a', text: 'x' }] }]);
  ok(none.length === 0, 'a thread that fails to comprehend is dropped (structural-only), never throws');

  // ── 4 · comprehension SHARPENS the real ranker ──────────────────────────────
  console.log('\n# comprehension changes the needs-you ranking');
  const ts = [thread('t-issue', 'x@x.example'), thread('t-chat', 'y@x.example')];
  const structural = classifyThreadIntents(ts, OWNER, NOW); // no semantics
  ok(Math.abs(structural[0].priority - structural[1].priority) < 0.01, 'structural-only: the two threads rank ~equal (recency alone)');
  const semantics = {
    't-issue': toSemanticAxes(comp({ act: 'issue', state: 'blocked', urgency: 'high' })),
    't-chat': toSemanticAxes(comp({ act: 'social', state: 'open', urgency: 'low' })),
  };
  const ranked = classifyThreadIntents(ts, OWNER, NOW, { semantics });
  ok(ranked[0].threadId === 't-issue', 'with comprehension: the blocked issue outranks the social chat');
  ok(ranked.find((r) => r.threadId === 't-issue')!.priority > ranked.find((r) => r.threadId === 't-chat')!.priority + 3, 'and by a real margin (act+state+urgency)');

  const resolved = classifyThreadIntents([thread('t-done', 'z@x.example')], OWNER, NOW, { semantics: { 't-done': toSemanticAxes(comp({ state: 'resolved' })) } });
  ok(rankNeedsYou(resolved).needsYou.length === 0, 'a comprehended-resolved thread drops out of needs-you');

  // ── 5 · the LIVE pass — distilled → comprehend → re-rank → fresh summary ────
  console.log('\n# comprehendNeedsYou — the live frontier pass (port-injected)');
  const live = [thread('t-a', 'a@x.example'), thread('t-b', 'b@x.example')];
  const fetchText = async (id: string) => ({ subject: `S ${id}`, messages: [{ from: 'a', text: `body of ${id}` }] });
  const scripted = new FakeComprehender([comp({ act: 'issue', state: 'blocked', urgency: 'high' }), comp({ act: 'social', state: 'open', urgency: 'low' })]);
  const r = await comprehendNeedsYou({ threads: live, owner: OWNER, now: NOW, fetchText, comprehender: scripted, topN: 8 });
  ok(r.comprehended === 2, 'both distilled ball-on-you threads got a frontier read');
  ok(r.needsYou.length === 2 && r.needsYou.every((i) => !!i.comprehension), 'every needs-you item carries its fresh comprehension');
  ok(r.needsYou[0].comprehension!.act === 'issue', 're-ranked by what it is ABOUT — the issue tops the list, not recency');

  const structuralOnly = await comprehendNeedsYou({ threads: live, owner: OWNER, now: NOW, fetchText, comprehender: null });
  ok(structuralOnly.comprehended === 0 && structuralOnly.needsYou.length === 2, 'no key → structural-only, list still returned (graceful)');

  // ── the persistent CACHE — never read a thread twice (the cost hinge) ───────
  const store = new (class { data = new Map<string, { comprehension: ThreadComprehension; status: 'proposed' | 'confirmed' | 'dismissed' }>();
    async getMany(ids: string[]) { const m = new Map<string, { comprehension: ThreadComprehension; status: 'proposed' | 'confirmed' | 'dismissed' }>(); for (const id of ids) { const v = this.data.get(id); if (v) m.set(id, v); } return m; }
    async upsert(i: { threadId: string; comprehension: ThreadComprehension }) { this.data.set(i.threadId, { comprehension: i.comprehension, status: 'proposed' }); } })();
  let calls = 0, projected = 0;
  const counting: Comprehender = { comprehend: async () => { calls += 1; return comp({ act: 'issue', state: 'open', urgency: 'high' }); } };
  const onComprehended = async (): Promise<void> => { projected += 1; };
  const first = await comprehendNeedsYou({ threads: live, owner: OWNER, now: NOW, fetchText, comprehender: counting, store, onComprehended, topN: 8 });
  ok(first.fresh === 2 && calls === 2 && projected === 2, 'first call: frontier-reads the misses, persists, and projects each into the web');
  const second = await comprehendNeedsYou({ threads: live, owner: OWNER, now: NOW, fetchText, comprehender: counting, store, onComprehended, topN: 8 });
  ok(second.fresh === 0 && calls === 2 && projected === 2, 'second call: cache hit — zero new model calls AND zero re-projection');

  // ── projecting into the web — the facts become graph edges ──────────────────
  console.log('\n# comprehensionEdges — facts onto the counterpart entity (the web)');
  const edges = comprehensionEdges(comp({ money: { amount: 4200, currency: 'EUR', direction: 'owed_to_you', what: 'invoice #1042' }, deadlines: [{ date: '2026-03-05', what: 'payment due' }], commitments: [{ who: 'them', what: 'pay invoice' }, { who: 'you', what: 'send SOW' }] }), 'rec-1', 'owner-1', 'thr-9');
  ok(edges.length === 5, 'summary + money + deadline + 2 commitments → 5 edges');
  ok(edges.every((e) => e.status === 'proposed' && e.provenance.messageId === 'thr-9' && e.subjectRecord === 'rec-1'), 'all proposed, provenanced with the source thread, on the counterpart entity');
  ok(edges.some((e) => e.predicate === 'open_amount' && e.value!.includes('EUR 4200') && e.value!.includes('owed to you')), 'money → an open_amount edge (the DIRECTIONAL money, now IN the web)');
  const ment = mentionEdges('rec-cp', [{ name: 'Ravi', role: 'plumber' }, { name: 'Syndic des Cocotiers' }, { name: 'Ravi', role: 'plumber' }, { name: '' }], 'owner-1', 'thr-9');
  ok(ment.length === 2 && ment.every((e) => e.predicate === 'mentions' && e.subjectRecord === 'rec-cp' && !e.objectRecord && !!e.value), 'third parties → value mentions edges on the counterpart (deduped, empties dropped, projects into the dossier)', ment.map((e) => e.value).join(' | '));
  ok(ment.some((e) => e.value === 'Ravi (plumber)') && ment.some((e) => e.value === 'Syndic des Cocotiers'), 'each mention carries name (+ role) — even un-resolved parties', ment.map((e) => e.value).join(' | '));

  // ── 6 · keyless safety (honest emptiness, never a faked comprehension) ──────
  console.log('\n# keyless fallback');
  const saved = process.env.NOMIK_ORACLE_DEEPSEEK_KEY;
  delete process.env.NOMIK_ORACLE_DEEPSEEK_KEY;
  ok(DeepSeekComprehender.fromEnv() === null, 'no key → no comprehender (caller stays structural-only)');
  if (saved !== undefined) process.env.NOMIK_ORACLE_DEEPSEEK_KEY = saved;

  console.log(`\n# results: ${pass} pass, ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
})();
