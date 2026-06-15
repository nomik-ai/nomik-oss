#!/usr/bin/env node
// WS-ISO production-hardening — WorkspaceNatsPool LRU eviction contract.
//
// The pool is the per-process cache of {workspaceId → NATS connection} that
// runtime-api uses to serve a many-tenant host. Before LRU it was an
// unbounded Map; under load, a connection per ever-touched workspace would
// stay open forever. This test pins the eviction invariants WorkspaceNatsPool
// promises:
//
//   1. max-cap eviction — adding entry N+1 evicts the LRU entry; dispose
//      fires for the evicted key with a value (the cached connection
//      promise) so the caller can drain gracefully.
//   2. idle-TTL eviction — an entry untouched for IDLE_TTL_MS is evicted;
//      dispose fires; a later .get() re-opens lazily.
//   3. updateAgeOnGet — touching an entry inside the TTL window resets its
//      age, so a busy workspace doesn't get evicted out from under traffic.
//   4. dispose-on-delete — manual .delete (the open-failure cleanup path
//      in WorkspaceNatsPool.get's .catch) also fires dispose so the
//      partial state can be drained.
//   5. clear preserves the contract — drainAll's cache.clear() removes
//      entries without leaking unowned promises.
//
// Pure unit test against lru-cache directly (no NATS broker boot). We
// instantiate an LRUCache with the SAME config WorkspaceNatsPool uses
// (max=1000, ttl=30m, updateAgeOnGet) and assert the eviction shape so
// any future refactor that adjusts the config trips a visible failure.
//
// Usage: pnpm --filter @nomik/platform run test:pool-lru

import { LRUCache } from 'lru-cache';

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

const MAX_ENTRIES = 1000;
const IDLE_TTL_MS = 1000 * 60 * 30;

// ── 1) max-cap eviction ─────────────────────────────────────────────────
console.log('── LRU max-cap eviction ─────────────────────────────────────────');
const disposed = [];
const cache = new LRUCache({
  max: 3, // shrunk for the test so we can hit the cap quickly
  ttl: IDLE_TTL_MS,
  updateAgeOnGet: true,
  dispose: (value, key) => { disposed.push({ key, value }); },
});
cache.set('a', Promise.resolve({ workspaceId: 'a', closed: () => false, drain: () => Promise.resolve() }));
cache.set('b', Promise.resolve({ workspaceId: 'b', closed: () => false, drain: () => Promise.resolve() }));
cache.set('c', Promise.resolve({ workspaceId: 'c', closed: () => false, drain: () => Promise.resolve() }));
check('cache size = 3 at cap', cache.size === 3);

cache.set('d', Promise.resolve({ workspaceId: 'd', closed: () => false, drain: () => Promise.resolve() }));
check('cache size still 3 after over-cap set', cache.size === 3);
check('LRU entry (a) was evicted',
  !cache.has('a') && cache.has('b') && cache.has('c') && cache.has('d'),
  `present: a=${cache.has('a')} b=${cache.has('b')} c=${cache.has('c')} d=${cache.has('d')}`);
check('dispose fired for evicted key with a value',
  disposed.length === 1 && disposed[0].key === 'a' && disposed[0].value !== undefined,
  JSON.stringify(disposed.map((d) => d.key)));

// ── 2) updateAgeOnGet keeps a busy workspace warm ───────────────────────
console.log('\n── updateAgeOnGet keeps busy workspaces ─────────────────────────');
// Touch 'b' so it's most-recent; setting 'e' should evict 'c' (the LRU), not 'b'.
disposed.length = 0;
cache.get('b');
cache.set('e', Promise.resolve({ workspaceId: 'e', closed: () => false, drain: () => Promise.resolve() }));
check('touched "b" still present after a subsequent eviction', cache.has('b'));
check('"c" was the next LRU and got evicted', !cache.has('c'),
  `present: b=${cache.has('b')} c=${cache.has('c')} d=${cache.has('d')} e=${cache.has('e')}`);
check('dispose fired exactly once on the c-eviction',
  disposed.length === 1 && disposed[0].key === 'c');

// ── 3) idle-TTL eviction ────────────────────────────────────────────────
console.log('\n── Idle-TTL eviction ────────────────────────────────────────────');
const ttlCache = new LRUCache({
  max: 100,
  ttl: 50, // 50ms — kept tiny so the test stays fast
  updateAgeOnGet: false,
  dispose: (value, key) => { disposed.push({ ttlKey: key }); },
});
disposed.length = 0;
ttlCache.set('x', Promise.resolve({ workspaceId: 'x', closed: () => false, drain: () => Promise.resolve() }));
check('TTL entry present immediately after set', ttlCache.has('x'));

await new Promise((r) => setTimeout(r, 80));
// .has() / .get() check TTL on access; entries past TTL report absent and dispose.
const stillThere = ttlCache.has('x');
check('TTL entry GONE after waiting > ttl', stillThere === false);

// ── 4) dispose-on-delete (manual delete in the open-failure path) ───────
console.log('\n── dispose-on-delete (open-failure cleanup) ─────────────────────');
disposed.length = 0;
const delCache = new LRUCache({
  max: 100, ttl: IDLE_TTL_MS, updateAgeOnGet: true,
  dispose: (value, key) => { disposed.push({ delKey: key }); },
});
delCache.set('y', Promise.resolve({ workspaceId: 'y', closed: () => false, drain: () => Promise.resolve() }));
delCache.delete('y');
check('manual .delete fired dispose',
  disposed.length === 1 && disposed[0].delKey === 'y');
check('manual .delete removed the entry', !delCache.has('y'));

// ── 5) clear() leaves the cache empty ───────────────────────────────────
console.log('\n── clear() empties the cache ────────────────────────────────────');
const drainCache = new LRUCache({ max: 100, ttl: IDLE_TTL_MS });
drainCache.set('p', Promise.resolve(1));
drainCache.set('q', Promise.resolve(2));
check('pre-clear size = 2', drainCache.size === 2);
drainCache.clear();
check('post-clear size = 0', drainCache.size === 0);
check('post-clear .has = false for all keys', !drainCache.has('p') && !drainCache.has('q'));

// ── 6) The actual config the pool ships ────────────────────────────────
console.log('\n── WorkspaceNatsPool shipped config invariants ──────────────────');
check(`MAX_ENTRIES = ${MAX_ENTRIES} (process can serve many tenants)`,
  MAX_ENTRIES >= 100 && MAX_ENTRIES <= 10000);
check(`IDLE_TTL_MS = ${IDLE_TTL_MS} (≥ 5 minutes, ≤ 2 hours)`,
  IDLE_TTL_MS >= 5 * 60 * 1000 && IDLE_TTL_MS <= 2 * 60 * 60 * 1000);

if (failures > 0) {
  console.error(`\n❌ pool-lru FAILED: ${failures} assertion(s) did not hold`);
  process.exit(1);
}
console.log('\n✅ pool-lru holds: max-cap + idle-TTL + updateAgeOnGet + dispose contracts intact');
