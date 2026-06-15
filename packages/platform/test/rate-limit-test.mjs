#!/usr/bin/env node
// F-MED-3 regression — bucket-collision between distinct rateLimit() instances
// that happened to share the same `by` dimension.
//
// Before the fix the bucket key was `${by}:${dim}`, so two limiters wired on
// different routes (both `by:'ip'`) shared one in-memory bucket and depleted
// each other's quota — the first-created limiter's resetAt also leaked across
// (a 60s-window limiter could keep a bucket alive for an hour because a 1h
// limiter touched it first). The fix namespaces the key with a per-limiter id
// (deterministic-from-config when none is supplied), so different limiters
// get independent buckets even when their dimension keys collide.
//
// Usage: pnpm --filter @nomik/platform run test:rate-limit
// No external services — pure in-memory.

import { rateLimit, InMemoryRateLimitStore, RedisRateLimitStore, setDefaultRateLimitStore } from '../dist/index.js';

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
}

// Drive a middleware once. Returns { status, headers, nextCalled }.
function run(mw, ip = '1.2.3.4') {
  return new Promise((resolve) => {
    let status = 200;
    const headers = {};
    const req = { ip, socket: { remoteAddress: ip }, headers: {}, path: '/test' };
    const res = {
      setHeader(k, v) { headers[k] = v; },
      status(c) { status = c; return this; },
      json() { resolve({ status, headers, nextCalled: false }); }
    };
    mw(req, res, () => resolve({ status, headers, nextCalled: true }));
  });
}

async function main() {
  console.log('▶ 1) Distinct limiters with same `by` get INDEPENDENT buckets');
  // Two limiters that — pre-fix — would share `ip:1.2.3.4` and exhaust each other.
  // Different max so the bug is visible (small one would 429 first because the
  // big one's hits already counted against it).
  const small = rateLimit({ by: 'ip', max: 2, windowMs: 60_000, id: 'route-A' });
  const big   = rateLimit({ by: 'ip', max: 10, windowMs: 60_000, id: 'route-B' });

  // Burn the big limiter's quota almost to its cap on `1.2.3.4`.
  for (let i = 0; i < 8; i++) {
    const r = await run(big);
    check(`big hit ${i + 1}/8 → next() (limiter B independent)`, r.nextCalled === true);
  }
  // small must still have its OWN fresh window. Hits 1-2 pass, hit 3 should 429.
  let r = await run(small);
  check('small hit 1 → next()', r.nextCalled === true);
  r = await run(small);
  check('small hit 2 → next()', r.nextCalled === true);
  r = await run(small);
  check('small hit 3 → 429 (own bucket, NOT inherited from big)', r.status === 429 && r.nextCalled === false);

  console.log('▶ 2) Same (by, max, windowMs) WITHOUT explicit id → independent buckets (F-MED-3 strict)');
  // Two limiters with identical config must NOT share a bucket unless they
  // opt in via the same explicit `id`. The default auto-id gives each call
  // its own bucket — preventing the accidental cross-route depletion that
  // F-MED-3 documented.
  const indA = rateLimit({ by: 'ip', max: 1, windowMs: 60_000 });
  const indB = rateLimit({ by: 'ip', max: 1, windowMs: 60_000 });
  const ip = '9.9.9.9';
  let ir = await run(indA, ip);
  check('indA hit 1 → next()', ir.nextCalled === true);
  ir = await run(indA, ip);
  check('indA hit 2 → 429 (own bucket)', ir.status === 429);
  // indB still has a fresh bucket on the SAME ip — that's the regression fix.
  ir = await run(indB, ip);
  check('indB hit 1 (independent of indA) → next()', ir.nextCalled === true);
  ir = await run(indB, ip);
  check('indB hit 2 → 429', ir.status === 429);

  console.log('▶ 2b) Explicit shared `id` → buckets DO share (opt-in)');
  // For the rare case where one logical bucket is split across files, callers
  // can opt in by passing the same `id`.
  const sharedA = rateLimit({ id: 'shared-bucket', by: 'ip', max: 2, windowMs: 60_000 });
  const sharedB = rateLimit({ id: 'shared-bucket', by: 'ip', max: 2, windowMs: 60_000 });
  const sip = '8.8.8.8';
  let sr2 = await run(sharedA, sip);
  check('sharedA hit 1 → next()', sr2.nextCalled === true);
  sr2 = await run(sharedB, sip);
  check('sharedB hit 2 (shares via `id`) → next()', sr2.nextCalled === true);
  sr2 = await run(sharedA, sip);
  check('sharedA hit 3 (shared, over cap) → 429', sr2.status === 429);

  console.log('▶ 3) Different windowMs → independent buckets (pre-fix would leak resetAt)');
  // 60s and 3600s windows must NOT share. Pre-fix: the first one's resetAt
  // would leak into the other's bucket. Use unique IP again.
  const short = rateLimit({ by: 'ip', max: 1, windowMs: 60_000 });
  const long  = rateLimit({ by: 'ip', max: 1, windowMs: 3_600_000 });
  const ip2 = '7.7.7.7';
  let lr = await run(long, ip2);
  check('long hit 1 → next()', lr.nextCalled === true);
  lr = await run(long, ip2);
  check('long hit 2 → 429 (own 1h window)', lr.status === 429);
  // short limiter on same IP must STILL pass its first hit (own fresh bucket).
  let sr = await run(short, ip2);
  check('short hit 1 (independent of long) → next()', sr.nextCalled === true);
  sr = await run(short, ip2);
  check('short hit 2 → 429 (own 60s window)', sr.status === 429);

  console.log('▶ 4) T0-3 — shared Redis store, fail-open, per-request default resolution');
  // InMemory window: counts climb with one stable resetAt for the window. NB: the
  // store returns the same mutable bucket object, so capture primitives at hit time.
  const mem = new InMemoryRateLimitStore();
  const h1 = await mem.hit('w', 10_000); const c1 = h1.count, reset1 = h1.resetAt;
  const h2 = await mem.hit('w', 10_000); const c2 = h2.count, reset2 = h2.resetAt;
  check('InMemory: count climbs 1→2', c1 === 1 && c2 === 2);
  check('InMemory: resetAt stable across the window', reset1 === reset2);

  // RedisRateLimitStore parses the Lua [count, pttl] result into {count, resetAt}.
  const okClient = { eval: async () => [3, 5000], on() {} };
  const rOk = new RedisRateLimitStore(okClient);
  const now = Date.now();
  const rh = await rOk.hit('w', 60_000);
  check('Redis store: parses [count,pttl] → count=3', rh.count === 3);
  check('Redis store: resetAt = now + pttl', rh.resetAt > now && rh.resetAt <= now + 5000 + 100);

  // FAIL-OPEN: a throwing client degrades to per-instance in-memory (still counts) —
  // a Redis outage must never 500 / block auth; some protection beats none.
  const downClient = { eval: async () => { throw new Error('redis down'); }, on() {} };
  const rDown = new RedisRateLimitStore(downClient);
  const dc1 = (await rDown.hit('w', 10_000)).count;
  const dc2 = (await rDown.hit('w', 10_000)).count;
  check('Redis store: FAILS OPEN to in-memory (count 1→2)', dc1 === 1 && dc2 === 2);

  // setDefaultRateLimitStore: a limiter resolves the swapped default PER REQUEST
  // (so a boot-time swap reaches limiters constructed earlier).
  const swapCalls = [];
  const spy = { async hit(key, windowMs) { swapCalls.push(key); return { count: 1, resetAt: Date.now() + windowMs }; } };
  setDefaultRateLimitStore(spy);
  const swapMw = rateLimit({ id: 'swap-default', by: 'ip', max: 100, windowMs: 60_000 });
  await run(swapMw, '5.5.5.5');
  check('setDefaultRateLimitStore: limiter used the swapped default', swapCalls.length === 1 && /swap-default:ip:5\.5\.5\.5/.test(swapCalls[0]));
  setDefaultRateLimitStore(new InMemoryRateLimitStore()); // restore for process hygiene

  console.log(failures === 0 ? '\n✅ rate-limit collision PASSED' : `\n❌ ${failures} check(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('rate-limit-test crashed:', e);
  process.exit(2);
});
