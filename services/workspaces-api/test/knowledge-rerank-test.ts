#!/usr/bin/env tsx
// S1 — cross-encoder reranker contract test (COGNITIVE-PRIMITIVES-AUDIT §4.3 S1).
//
// The reranker is the precision stage above RRF fusion. It is ON by default (the LOCAL
// in-process cross-encoder) and MUST be fail-open: any failure returns the RRF order's
// top-k unchanged — a retrieval is never thrown or lost because the reranker is
// unavailable. This gate locks every clause of that contract:
//
//   - IdentityReranker is the exact passthrough (RRF order, top-k clip)
//   - fuse() returns the full fused list; fuseRrf === fuse().slice(0,k) (split kept green)
//   - makeReranker defaults to the LOCAL in-process cross-encoder; off → Identity; voyage/cohere → hosted
//   - LocalCrossEncoder sorts by the scorer's relevance, clips to k, and FAILS OPEN on
//     scorer error/deadline (model-load failure latches off → RRF order thereafter)
//   - HostedCrossEncoder HONORS the provider's reranked order (distractor flips up)
//   - HostedCrossEncoder FAILS OPEN on: no key, non-2xx, thrown fetch, malformed body
//   - the deadline budget is honored (a hung provider aborts → RRF order, fast)
//   - SearchKnowledgeUseCase threads fuse → slice(CANDIDATE_K) → rerank → k, and the
//     IdentityReranker default reproduces the prior fuseRrf(...) output exactly
//
// Pure-function unit test — no DB, no network (fetch is stubbed), no live API.
// Usage: tsx --test test/knowledge-rerank-test.ts   (or: tsx test/knowledge-rerank-test.ts)

import { fuse, fuseRrf, SearchKnowledgeUseCase } from '../src/modules/knowledge/application/SearchKnowledgeUseCase';
import {
  IdentityReranker,
  HostedCrossEncoderReranker,
  LocalCrossEncoderReranker,
  makeReranker,
  type Reranker,
  type RerankVaultReader,
  type RerankLogger
} from '../src/modules/knowledge/domain/Reranker';
import type { KnowledgeHit, KnowledgeItem } from '../src/modules/knowledge/domain/types';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

const item = (id: string, title = id, body = id): KnowledgeItem => ({
  id,
  workspaceId: 'ws-test',
  type: 'memory',
  scope: 'workspace',
  agentId: null,
  title,
  body,
  tags: [],
  status: 'active',
  createdByPrincipalId: null,
  createdAt: new Date(0),
  retiredAt: null
});
const hit = (id: string, score = 0, title?: string, body?: string): KnowledgeHit => ({ item: item(id, title, body), score });
const ids = (hits: KnowledgeHit[]) => hits.map((h) => h.item.id).join(',');

const noopLogger: RerankLogger = { warn() {} };
const keyVault: RerankVaultReader = { async getSecret() { return 'voyage-test-key'; } };
const noKeyVault: RerankVaultReader = { async getSecret() { return null; } };

// Build a stub `globalThis.fetch`. Returns whatever the factory yields; restores on dispose.
function withFetch(impl: (url: string, init: any) => Promise<any>): () => void {
  const orig = globalThis.fetch;
  (globalThis as any).fetch = impl;
  return () => { (globalThis as any).fetch = orig; };
}
const voyageResponse = (ranked: Array<{ index: number; relevance_score: number }>) => ({
  ok: true,
  status: 200,
  async json() { return { data: ranked }; }
});

async function main() {
  // ── T1 — IdentityReranker is the exact passthrough ───────────────────────────
  console.log('\nT1 — IdentityReranker passthrough + top-k clip');
  const idr = new IdentityReranker();
  const three = [hit('a'), hit('b'), hit('c')];
  check('name = identity', idr.name === 'identity');
  check('returns input order', ids(await idr.rerank('ws', 'q', three, 10)) === 'a,b,c');
  check('clips to k', ids(await idr.rerank('ws', 'q', three, 2)) === 'a,b');

  // ── T2 — fuse()/fuseRrf split stays green ────────────────────────────────────
  console.log('\nT2 — fuse() returns full list; fuseRrf === fuse().slice(0,k)');
  const lists = [
    [hit('shared'), hit('only-a')],
    [hit('shared'), hit('only-b')]
  ];
  const full = fuse(lists);
  check('fuse returns ALL unique rows (no clip)', full.length === 3, full.length);
  check('fuse sorts shared first (both-list boost)', full[0].item.id === 'shared');
  check('fuseRrf(k=2) === fuse().slice(0,2)', ids(fuseRrf(lists, 2)) === ids(full.slice(0, 2)));
  check('empty → empty', fuse([]).length === 0 && fuseRrf([[], []], 5).length === 0);

  // ── T3 — makeReranker backend selection (pure; env→config moved to W8) ──────
  // The factory takes a RerankerSelection — env parsing lives in
  // infrastructure/config/environment.ts (appEnv.knowledge.rerank), whose
  // default mode is 'local', so unset-env ≡ sel({mode:'local'}).
  console.log('\nT3 — makeReranker selects by mode; off → Identity; default local');
  const sel = (mode: string) => ({ mode, breakerThreshold: 3, breakerCooldownMs: 30_000 });
  check('local (the config default) → LocalCrossEncoderReranker', makeReranker(keyVault, noopLogger, sel('local')) instanceof LocalCrossEncoderReranker);
  check('local → name xenc:local', makeReranker(keyVault, noopLogger, sel('local')).name === 'xenc:local');
  check('off → IdentityReranker', makeReranker(keyVault, noopLogger, sel('off')) instanceof IdentityReranker);
  check('voyage → HostedCrossEncoderReranker', makeReranker(keyVault, noopLogger, sel('voyage')) instanceof HostedCrossEncoderReranker);
  check('voyage reranker name', makeReranker(keyVault, noopLogger, sel('voyage')).name === 'xenc:voyage');
  check('cohere → name xenc:cohere', makeReranker(keyVault, noopLogger, sel('cohere')).name === 'xenc:cohere');

  // ── T4 — Hosted reranker HONORS provider order (the distractor flips up) ──────
  console.log('\nT4 — hosted reranker flips distractor above relevant per provider score');
  // RRF order = [relevant, distractor]; provider says distractor (idx 1) wins.
  const rrfOrder = [hit('relevant', 0.03), hit('distractor', 0.02)];
  {
    let sawDocs = false;
    const restore = withFetch(async (_url, init) => {
      const sent = JSON.parse(init.body);
      sawDocs = Array.isArray(sent.documents) && sent.documents.length === 2;
      return voyageResponse([{ index: 1, relevance_score: 0.91 }, { index: 0, relevance_score: 0.10 }]);
    });
    const r = new HostedCrossEncoderReranker(keyVault, noopLogger, { provider: 'voyage', deadlineMs: 700 });
    const out = await r.rerank('ws', 'password reset', rrfOrder, 10);
    restore();
    check('documents sent to provider', sawDocs);
    check('output follows provider order (distractor first)', ids(out) === 'distractor,relevant', ids(out));
    check('score carries provider relevance_score', out[0].score === 0.91, out[0].score);
  }

  // ── T5 — Fail-open: every failure mode returns the RRF order, never throws ────
  console.log('\nT5 — fail-open contract');
  const r = new HostedCrossEncoderReranker(keyVault, noopLogger, { provider: 'voyage', deadlineMs: 700 });

  {
    // (a) no vault key → never calls fetch, returns RRF order
    let called = false;
    const restore = withFetch(async () => { called = true; return voyageResponse([]); });
    const rNoKey = new HostedCrossEncoderReranker(noKeyVault, noopLogger, { provider: 'voyage', deadlineMs: 700 });
    const out = await rNoKey.rerank('ws', 'q', rrfOrder, 10);
    restore();
    check('no key → fetch NOT called', called === false);
    check('no key → RRF order', ids(out) === 'relevant,distractor');
  }
  {
    // (b) non-2xx → RRF order
    const restore = withFetch(async () => ({ ok: false, status: 429, async json() { return {}; } }));
    const out = await r.rerank('ws', 'q', rrfOrder, 10);
    restore();
    check('non-2xx → RRF order', ids(out) === 'relevant,distractor');
  }
  {
    // (c) fetch throws → RRF order (no exception escapes)
    const restore = withFetch(async () => { throw new Error('ECONNREFUSED'); });
    const out = await r.rerank('ws', 'q', rrfOrder, 10);
    restore();
    check('thrown fetch → RRF order (caught)', ids(out) === 'relevant,distractor');
  }
  {
    // (d) malformed body (no .data array) → RRF order
    const restore = withFetch(async () => ({ ok: true, status: 200, async json() { return { nope: true }; } }));
    const out = await r.rerank('ws', 'q', rrfOrder, 10);
    restore();
    check('malformed provider body → RRF order', ids(out) === 'relevant,distractor');
  }
  {
    // (e) out-of-range indices are skipped, fall back to RRF order if none valid
    const restore = withFetch(async () => voyageResponse([{ index: 99, relevance_score: 0.9 }]));
    const out = await r.rerank('ws', 'q', rrfOrder, 10);
    restore();
    check('all-invalid indices → RRF order', ids(out) === 'relevant,distractor');
  }

  // ── T6 — Deadline budget honored (hung provider aborts fast → RRF order) ──────
  console.log('\nT6 — deadline budget honored');
  {
    const restore = withFetch((_url, init) => new Promise((_resolve, reject) => {
      const sig: AbortSignal = init.signal;
      if (sig.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      sig.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      // never resolves otherwise — simulates a hung provider
    }));
    const t0 = Date.now();
    const out = await r.rerank('ws', 'q', rrfOrder, 10, { deadlineMs: 60 });
    const elapsed = Date.now() - t0;
    restore();
    check('hung provider → RRF order', ids(out) === 'relevant,distractor');
    check('aborted within budget (<600ms for a 60ms deadline)', elapsed < 600, `${elapsed}ms`);
  }

  // ── T7 — SearchKnowledgeUseCase pipeline threads through the reranker ─────────
  console.log('\nT7 — SearchKnowledgeUseCase: fuse → slice(CANDIDATE_K) → rerank → k');
  {
    const vec = [hit('v1'), hit('v2')];
    const kw = [hit('v1'), hit('k1')]; // v1 in both → top after fusion
    const fakeStore = {
      async upsertEmbedding() {},
      async vectorSearch() { return vec; },
      async keywordSearch() { return kw; }
    };
    const fakeEmbeddings = { async embedQuery() { return null as number[] | null; }, isMultilingual() { return false; } } as any;

    // 7a — Identity default reproduces fuseRrf exactly
    const ucIdentity = new SearchKnowledgeUseCase(fakeStore as any, fakeEmbeddings, noKeyVault as any);
    const got = await ucIdentity.execute('ws', { query: 'hello world', k: 3 });
    const expected = fuseRrf([[], kw], 3); // embedding null → vector leg empty in execute
    check('identity use-case === fuseRrf(keyword-only, k)', ids(got) === ids(expected), { got: ids(got), expected: ids(expected) });

    // 7b — a reversing reranker is actually applied, and receives the fused candidates.
    // fuse([[], kw]) = [v1, k1] (2 unique rows); CANDIDATE_K(30) ≥ k(2) ⇒ both fed in.
    const fusedKw = fuse([[], kw]); // [v1, k1]
    let seenQuery = '';
    let seenCount = -1;
    const reversing: Reranker = {
      name: 'reverse',
      async rerank(_ws, q, hits, k) { seenQuery = q; seenCount = hits.length; return hits.slice().reverse().slice(0, k); }
    };
    const ucRev = new SearchKnowledgeUseCase(fakeStore as any, fakeEmbeddings, noKeyVault as any, reversing);
    const rev = await ucRev.execute('ws', { query: 'hello world', k: 2 });
    check('reranker received the query', seenQuery === 'hello world');
    check('reranker fed all fused candidates', seenCount === fusedKw.length, { seenCount, expected: fusedKw.length });
    check('use-case output = reranker output (reversed, k=2)', ids(rev) === ids(fusedKw.slice().reverse().slice(0, 2)), ids(rev));
  }

  // ── T8 — Circuit breaker: sustained failures open it (instant fallback), then re-probe ──
  console.log('\nT8 — circuit breaker: open after N, half-open recovery');
  {
    let clock = 1_000_000;
    let providerMode: 'fail' | 'ok' = 'fail';
    let fetchCalls = 0;
    const restore = withFetch(async () => {
      fetchCalls++;
      return providerMode === 'fail'
        ? { ok: false, status: 429, async json() { return {}; } }
        : voyageResponse([{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }]);
    });
    const br = new HostedCrossEncoderReranker(keyVault, noopLogger, {
      provider: 'voyage', deadlineMs: 700, breakerThreshold: 3, breakerCooldownMs: 1000, now: () => clock
    });
    const two = [hit('x', 0.03), hit('y', 0.02)];
    for (let i = 0; i < 3; i++) check(`fail ${i + 1} → RRF order`, ids(await br.rerank('ws', 'q', two, 2)) === 'x,y');
    check('3 failures = 3 network calls (circuit still trying)', fetchCalls === 3, fetchCalls);
    await br.rerank('ws', 'q', two, 2);
    await br.rerank('ws', 'q', two, 2);
    check('circuit OPEN → next calls skip the network (instant fallback)', fetchCalls === 3, fetchCalls);
    clock += 1001; providerMode = 'ok';
    const recovered = await br.rerank('ws', 'q', two, 2);
    check('half-open probe makes exactly 1 network call', fetchCalls === 4, fetchCalls);
    check('provider recovered → reranked (y over x)', ids(recovered) === 'y,x', ids(recovered));
    await br.rerank('ws', 'q', two, 2);
    check('circuit closed after recovery → calls flow again', fetchCalls === 5, fetchCalls);
    restore();
  }

  // ── T8b — half-open probe failure re-opens immediately (no need to re-hit threshold) ──
  {
    let clock = 5_000_000;
    let fetchCalls = 0;
    const restore = withFetch(async () => { fetchCalls++; return { ok: false, status: 503, async json() { return {}; } }; });
    const br = new HostedCrossEncoderReranker(keyVault, noopLogger, {
      provider: 'voyage', deadlineMs: 700, breakerThreshold: 2, breakerCooldownMs: 500, now: () => clock
    });
    const two = [hit('x'), hit('y')];
    await br.rerank('ws', 'q', two, 2); await br.rerank('ws', 'q', two, 2);
    check('opens at threshold=2', fetchCalls === 2, fetchCalls);
    clock += 501;
    await br.rerank('ws', 'q', two, 2); // half-open probe → fails → re-open
    check('half-open probe ran', fetchCalls === 3, fetchCalls);
    await br.rerank('ws', 'q', two, 2);
    check('re-opened immediately after half-open failure (skips)', fetchCalls === 3, fetchCalls);
    restore();
  }

  // ── T8c — breakerThreshold=0 disables the breaker (always calls) ──
  {
    let fetchCalls = 0;
    const restore = withFetch(async () => { fetchCalls++; return { ok: false, status: 429, async json() { return {}; } }; });
    const br = new HostedCrossEncoderReranker(keyVault, noopLogger, { provider: 'voyage', deadlineMs: 700, breakerThreshold: 0 });
    const two = [hit('x'), hit('y')];
    for (let i = 0; i < 5; i++) await br.rerank('ws', 'q', two, 2);
    check('threshold=0 → breaker disabled, all 5 calls hit network', fetchCalls === 5, fetchCalls);
    restore();
  }

  // ── T9 — LOCAL in-process cross-encoder (injected scorer; no real ONNX load) ──
  console.log('\nT9 — local cross-encoder: order, top-k clip, fail-open, deadline, load-latch');
  {
    // Injected scorer stands in for the real Transformers.js model, so the contract is
    // tested without loading ONNX. Higher score = more relevant.
    const scoreByDoc = (_q: string, docs: string[]): Promise<number[]> =>
      Promise.resolve(docs.map((d) => (d.toLowerCase().includes('password') ? 0.9 : 0.1)));
    const local = new LocalCrossEncoderReranker(noopLogger, { score: scoreByDoc, deadlineMs: 1000 });
    // RRF/input order = [distractor, relevant]; the scorer should flip the relevant one up.
    const pair = [
      hit('distractor', 0.03, 'Office hours', 'We are closed on public holidays'),
      hit('relevant', 0.02, 'Reset password', 'Click Forgot Password to reset')
    ];
    const out = await local.rerank('ws', 'how do I reset my password', pair, 10);
    check('local → sorts by scorer relevance (relevant up over RRF order)', ids(out) === 'relevant,distractor', ids(out));
    check('local → score carries the scorer value', out[0].score === 0.9, out[0].score);
    check('local → clips to k', ids(await local.rerank('ws', 'q', pair, 1)) === 'relevant');

    // fail-open: a scorer that throws → RRF (input) order, never throws.
    const boom = new LocalCrossEncoderReranker(noopLogger, { score: async () => { throw new Error('inference boom'); }, deadlineMs: 1000 });
    check('local → scorer throws → RRF order (fail-open)', ids(await boom.rerank('ws', 'q', pair, 10)) === 'distractor,relevant');

    // deadline: a scorer that never resolves → RRF order within budget.
    const t0 = Date.now();
    const hang = new LocalCrossEncoderReranker(noopLogger, { score: () => new Promise<number[]>(() => {}), deadlineMs: 50 });
    check('local → hung scorer → RRF order', ids(await hang.rerank('ws', 'q', pair, 10)) === 'distractor,relevant');
    check('local → deadline respected (<400ms for 50ms budget)', Date.now() - t0 < 400, `${Date.now() - t0}ms`);

    // model-LOAD failure latches off (subsequent calls skip without retrying the scorer).
    let scorerCalls = 0;
    const loadFail = new LocalCrossEncoderReranker(noopLogger, {
      score: async () => { scorerCalls++; throw new Error('Cannot find module onnxruntime-node'); }, deadlineMs: 1000
    });
    await loadFail.rerank('ws', 'q', pair, 10);
    await loadFail.rerank('ws', 'q', pair, 10);
    check('local → load failure latches off (scorer not retried)', scorerCalls === 1, scorerCalls);
  }

  if (failures > 0) {
    console.error(`\n❌ rerank contract gate FAILED: ${failures} assertion(s)`);
    process.exit(1);
  }
  console.log('\n✅ rerank contract holds: identity passthrough, fuse split, hosted fail-open (all modes), deadline, pipeline, circuit-breaker, local in-process (order/clip/fail-open/deadline/load-latch)');
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
