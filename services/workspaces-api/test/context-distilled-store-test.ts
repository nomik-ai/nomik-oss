// test:context-distilled-store — P3/H read-once, reuse-everywhere. Hermetic (in-memory store + a counting
// getBody + FakeComprehender; no DB). Proves: the first read fetches raw + distills + caches; a SECOND read
// is served from the cache (NO Gmail fetch); and an empty body is never cached (so it re-fetches, never
// poisons the cache with nothing).
//
//   tsx test/context-distilled-store-test.ts

import { comprehendMailbox, type DistilledBodyStore, type GraphWriter, type EntityResolver } from '../src/modules/context/application/ComprehendMailbox';
import { FakeComprehender } from '../src/modules/context/application/Comprehender';
import type { ThreadComprehension } from '../src/modules/context/domain/comprehension';
import type { ThreadInput } from '../src/modules/context/application/ThreadIntent';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

const comp = (): ThreadComprehension => ({
  headline: 'h', matter: 'm', summary: 's', participants: [], counterpart: null,
  act: 'request', state: 'open', urgency: 'low', whoseMove: 'you', money: null,
  deadlines: [], commitments: [], openQuestions: [], suggestedNextAction: { kind: 'none' },
  language: 'en', sensitivity: 'normal', evidence: [], confidence: { overall: 0.8 },
});

const OWNER = 'me@x.test', CP = 'cp@x.co';
const graph: GraphWriter = { addEdge: async () => ({ id: 'e' }) };
const resolver: EntityResolver = { byEmail: async () => null, byNameOrDomain: async () => null };
const LONG = 'Hello — could you please review the attached and confirm by Friday? Thanks a lot for your time.\nLe 1 mai, X a écrit:\n> earlier';

// an in-memory distilled store that mimics the real one (empty text is never cached)
const makeStore = (): { store: DistilledBodyStore; map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, store: { get: async (id) => map.get(id) ?? null, put: async (id, t) => { if (t) map.set(id, t); } } };
};

(async () => {
  // T1: counterpart wrote last (ball on you → distilled). Newest = m2.
  const threads: ThreadInput[] = [{ threadId: 'T1', messages: [{ fromEmail: OWNER, when: 1 }, { fromEmail: CP, when: 2 }] }];
  const idsByThread = new Map([['T1', ['m1', 'm2']]]);

  // ── 1 · miss → fetch + cache; hit → NO fetch ──
  {
    const calls = new Map<string, number>();
    const getBody = async (id: string): Promise<string> => { calls.set(id, (calls.get(id) ?? 0) + 1); return id === 'm2' ? LONG : ''; };
    const { store, map } = makeStore();
    // NO ComprehensionStore → every call re-comprehends → fetchText runs each time (so the distilled cache is what's under test).
    const run = () => comprehendMailbox({ threads, idsByThread, owner: OWNER, ownerPrincipalId: 'o', now: 1000, getBody, comprehender: new FakeComprehender([comp()]), distilledStore: store, graph, resolver, topN: 6 });
    await run();
    ok((calls.get('m2') ?? 0) === 1 && map.has('m2'), 'first read: fetched the newest body once + cached its distilled text', `m2 fetches=${calls.get('m2')}`);
    await run();
    ok((calls.get('m2') ?? 0) === 1, 'second read: served from the cache — the body was NOT re-fetched', `m2 fetches=${calls.get('m2')}`);
  }

  // ── 2 · an empty body is never cached (re-fetches, no poison) ──
  {
    const calls = new Map<string, number>();
    const getBody = async (id: string): Promise<string> => { calls.set(id, (calls.get(id) ?? 0) + 1); return ''; }; // always empty
    const { store, map } = makeStore();
    const run = () => comprehendMailbox({ threads, idsByThread, owner: OWNER, ownerPrincipalId: 'o', now: 1000, getBody, comprehender: new FakeComprehender([comp()]), distilledStore: store, graph, resolver, topN: 6 });
    await run();
    const afterFirst = calls.get('m2') ?? 0;
    await run();
    ok(map.size === 0, 'an empty body is never cached (no poisoned cache)', `cached keys=${map.size}`);
    ok((calls.get('m2') ?? 0) > afterFirst, 'the second read re-fetches (the cache never served a stale empty)', `m2 fetches=${calls.get('m2')}`);
  }

  console.log(`\n# results: ${pass} pass, ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
})();
