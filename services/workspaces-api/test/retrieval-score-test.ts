// Pure-function unit test for the retrieval-eval scorer — NO DB, NO embeddings, NO network.
// Mirrors knowledge-rrf-test.ts: hand-rolled check()/process.exit(1), runnable anywhere.
// This is the always-green CI gate that proves the eval's MATH can't drift (the scorer is the
// oracle every PG-backed run is judged by — D-MEM-15, spec §12.4).

import {
  recallAtK,
  ndcgAtK,
  mrr,
  contradictionCorrect,
  abstentionCorrect,
  applyScopeFilter,
  scoreQuery,
  aggregate,
  type RankedHit,
  type Scenario,
  type Query,
} from '../src/modules/knowledge/eval/score';

let failures = 0;
function check(name: string, cond: boolean, extra?: unknown) {
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}`, extra ?? '');
  }
}
const approx = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) < eps;

console.log('retrieval-score: T1 recall@k');
check('full recall when all expected in topK', recallAtK(['a', 'b', 'c'], ['a', 'c'], 10) === 1);
check('half recall', recallAtK(['a', 'x', 'y'], ['a', 'c'], 10) === 0.5);
check('zero recall when none present', recallAtK(['x', 'y'], ['a', 'c'], 10) === 0);
check('k truncates', recallAtK(['x', 'a'], ['a'], 1) === 0, recallAtK(['x', 'a'], ['a'], 1));
check('expected=[] is vacuous 1', recallAtK([], [], 10) === 1);

console.log('retrieval-score: T2 nDCG@k');
check('perfect order ⇒ 1', approx(ndcgAtK(['a', 'b'], ['a', 'b'], 10), 1));
check('reversed order < 1', ndcgAtK(['b', 'a'], ['a', 'b'], 10) < 1);
check('first-expected ranked first beats ranked-deep', ndcgAtK(['a', 'z'], ['a'], 10) > ndcgAtK(['z', 'a'], ['a'], 10));
check('nothing relevant ⇒ 0', ndcgAtK(['x', 'y'], ['a'], 10) === 0);

console.log('retrieval-score: T3 MRR');
check('first hit at rank 1 ⇒ 1', mrr(['a', 'b'], ['a']) === 1);
check('first hit at rank 3 ⇒ 1/3', approx(mrr(['x', 'y', 'a'], ['a']), 1 / 3));
check('no hit ⇒ 0', mrr(['x', 'y'], ['a']) === 0);

console.log('retrieval-score: T4 contradiction-correct (temporal)');
const tq: Query = { q: 'brand voice', search: 'private', expectedItemKeys: ['v2'], mustNotContainKeys: ['v1'], expectedTopKey: 'v2' };
check('current #1 and superseded absent ⇒ pass', contradictionCorrect(['v2', 'other'], tq, 10) === true);
check('superseded present in topK ⇒ fail', contradictionCorrect(['v2', 'v1'], tq, 10) === false);
check('current not #1 ⇒ fail', contradictionCorrect(['other', 'v2'], tq, 10) === false);

console.log('retrieval-score: T5 abstention (hard-abstain — empty post-scope-filter list)');
check('empty result ⇒ correct abstention', abstentionCorrect([]) === true);
check('any surviving hit ⇒ failed abstention', abstentionCorrect(['x']) === false);

console.log('retrieval-score: T6 scope post-filter (mirror of kbSearch index.ts:3482-3486)');
const hits: RankedHit[] = [
  { key: 'mine', scope: 'agent', agentId: 'SELF', score: 0.9 },
  { key: 'theirs', scope: 'agent', agentId: 'OTHER', score: 0.95 },
  { key: 'team', scope: 'workspace', agentId: null, score: 0.8 },
  { key: 'fleet', scope: 'fleet', agentId: null, score: 0.7 },
];
const priv = applyScopeFilter(hits, 'private', 'SELF').map((h) => h.key);
check("private ⇒ only self's agent-scope", priv.length === 1 && priv[0] === 'mine', priv);
check('private excludes another agent even if higher-ranked', !priv.includes('theirs'));
const shared = applyScopeFilter(hits, 'shared', 'SELF').map((h) => h.key);
check('shared ⇒ workspace+fleet, no agent-scope', shared.includes('team') && shared.includes('fleet') && !shared.includes('mine') && !shared.includes('theirs'), shared);

console.log('retrieval-score: T7 scoreQuery + aggregate end-to-end');
const scen: Scenario = { id: 's1', kind: 'recall', seedItems: [], queries: [] };
const recallHits: RankedHit[] = [{ key: 'a', scope: 'agent', agentId: 'SELF', score: 0.9 }];
const oc1 = scoreQuery(scen, { q: 'x', search: 'private', expectedItemKeys: ['a'] }, recallHits);
check('recall query found ⇒ pass', oc1.pass && oc1.recall === 1);
const absScen: Scenario = { id: 's2', kind: 'abstention', seedItems: [], queries: [] };
const oc2 = scoreQuery(absScen, { q: 'unknown', search: 'private', expectedItemKeys: [] }, []);
check('abstention with empty result ⇒ pass', oc2.pass && oc2.abstention === 1);
const agg = aggregate([oc1, oc2]);
check('aggregate counts kinds', agg.counts.recall === 1 && agg.counts.abstention === 1 && agg.counts.total === 2, agg.counts);
check('aggregate recall mean = 1', agg.metrics.recallAt10 === 1);
check('aggregate no floor breach on a perfect set', agg.failuresBelowFloor.length === 0, agg.failuresBelowFloor);

console.log('retrieval-score: T8 floor breach detection');
const bad = scoreQuery(scen, { q: 'x', search: 'private', expectedItemKeys: ['a', 'b'] }, []); // recall 0
const aggBad = aggregate([bad]);
check('zero-recall set breaches recall floor', aggBad.failuresBelowFloor.some((f) => f.startsWith('recall@10')), aggBad.failuresBelowFloor);

console.log('retrieval-score: T9 scope isolation enforced (must_not checked for scope, not just temporal)');
const scopeScen: Scenario = { id: 'sc', kind: 'scope', seedItems: [], queries: [] };
const scopeQ: Query = { q: 'op pref', search: 'private', expectedItemKeys: ['mine'], mustNotContainKeys: ['theirs'], expectedTopKey: 'mine' };
const cleanList: RankedHit[] = [{ key: 'mine', scope: 'agent', agentId: 'SELF', score: 0.9 }];
const ocClean = scoreQuery(scopeScen, scopeQ, cleanList);
check('scope: self-only filtered list ⇒ pass + contradiction=1', ocClean.pass && ocClean.contradiction === 1, ocClean);
const leakList: RankedHit[] = [
  { key: 'theirs', scope: 'agent', agentId: 'OTHER', score: 0.95 },
  { key: 'mine', scope: 'agent', agentId: 'SELF', score: 0.9 },
];
const ocLeak = scoreQuery(scopeScen, scopeQ, leakList);
check('scope: leaked other-agent must_not key ⇒ FAIL even though recall>0', ocLeak.pass === false && ocLeak.contradiction === 0, ocLeak);

if (failures > 0) {
  console.error(`\n❌ retrieval-score: ${failures} check(s) failed`);
  process.exit(1);
}
console.log('\n✅ retrieval-score: all checks passed');
