#!/usr/bin/env node
// WS-ISO production hardening — per-tier NATS account JWT limits.
//
// Before this commit, every workspace's account JWT was minted with
// `-1` (unlimited) across conn/subs/payload. A noisy Free workspace
// could open thousands of connections and DoS the broker for every
// other tenant. Now per-plan ceilings (Free/Pro/Enterprise) are baked
// into the signed account claim — the broker rejects past-cap at the
// wire layer, not just the API gate.
//
// This test asserts the contract WITHOUT a real broker:
//
//   1. getTierLimits resolves the three known plans to the right
//      numbers (Free 100/500/1MB · Pro 100/1000/4MB · Enterprise
//      1000/10000/16MB). The Free conn cap was raised 10→30→100 to
//      treat NATS like a database connection pool — the earlier
//      10-conn ceiling × 3 conns/agent = 3 agents was the root cause
//      of the "Transport unavailable; retry shortly." Nomik incident.
//      Free now matches Pro's conn cap; differentiation lives in
//      subs/payload/leaf.
//   2. Unknown / null plan falls back to Free (defense-in-depth: a
//      future tier id shouldn't accidentally grant unlimited).
//   3. generateAccount({ limits }) actually carries those numbers
//      into the signed account JWT — decoded payload's
//      `nats.limits.{conn,subs,payload}` equals the input.
//   4. Without `opts.limits`, generateAccount stays unlimited (-1
//      everywhere) — the historical default, preserved for tests
//      and CI fixtures that don't care about tier caps.
//   5. The Free-tier ceilings are sane bounds (conn=100 lets a single
//      operator run ~30 agents at the current 3-conn arch with room
//      for browser tabs + runtime-api pool; subs=500 admits the
//      typical agent's KV watchers; payload=1MB rejects accidental
//      giant blobs).
//
// Usage: pnpm --filter @nomik/platform run test:nats-tier-limits

import { generateOperator, generateAccount, getTierLimits } from '../dist/index.js';

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

function decodeJwtPayload(jwt) {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new Error(`malformed JWT (parts=${parts.length})`);
  // base64url → base64 → utf8 → JSON
  const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  return JSON.parse(Buffer.from(pad, 'base64').toString('utf8'));
}

// ── 1) getTierLimits resolves the three known plans ─────────────────────
console.log('── getTierLimits resolution ─────────────────────────────────────');
const free = getTierLimits('free');
check('Free.conn = 100', free.conn === 100);
check('Free.subs = 500', free.subs === 500);
check('Free.payload = 1MB', free.payload === 1 * 1024 * 1024);
check('Free.leaf = 0 (closed surface)', free.leaf === 0);

const pro = getTierLimits('pro');
check('Pro.conn = 100', pro.conn === 100);
check('Pro.subs = 1000', pro.subs === 1000);
check('Pro.payload = 4MB', pro.payload === 4 * 1024 * 1024);
check('Pro.leaf = -1 (unlimited)', pro.leaf === -1);

const business = getTierLimits('business');
check('Business.conn = 200', business.conn === 200);
check('Business.subs = 5000', business.subs === 5000);
check('Business.payload = 8MB', business.payload === 8 * 1024 * 1024);
check('Business.leaf = -1 (unlimited)', business.leaf === -1);
// The regression this guards: 'business' used to be unlisted → fell back to FREE (below Pro). A paying
// business workspace must sit strictly above Pro on every wire budget.
check('Business.conn ≥ Pro.conn', business.conn >= pro.conn);
check('Business.subs > Pro.subs', business.subs > pro.subs);
check('Business.payload > Pro.payload', business.payload > pro.payload);

const ent = getTierLimits('enterprise');
check('Enterprise.conn = 1000', ent.conn === 1000);
check('Enterprise.subs = 10000', ent.subs === 10_000);
check('Enterprise.payload = 16MB', ent.payload === 16 * 1024 * 1024);
// …and Business stays at or below Enterprise (ordered tier ladder).
check('Business.subs ≤ Enterprise.subs', business.subs <= ent.subs);
check('Business.payload ≤ Enterprise.payload', business.payload <= ent.payload);
check('Business.conn ≤ Enterprise.conn', business.conn <= ent.conn);

// ── 2) Unknown / null falls back to Free ────────────────────────────────
console.log('\n── Unknown plan falls back to Free ──────────────────────────────');
check('null → Free.conn',  getTierLimits(null).conn === 100);
check('undefined → Free.conn', getTierLimits(undefined).conn === 100);
check("'team' (future tier) → Free.conn", getTierLimits('team').conn === 100);
check("'FREE' (case-insensitive) → Free.conn", getTierLimits('FREE').conn === 100);

// ── 3) generateAccount carries the limits into the JWT ──────────────────
console.log('\n── generateAccount carries limits into the JWT ──────────────────');
const op = await generateOperator('test-op');

const freeAcct = await generateAccount(op.seed, 'ws-free', { limits: getTierLimits('free') });
const freePayload = decodeJwtPayload(freeAcct.jwt);
// The nats-io/jwt encoder nests claims under `nats.limits`. Probe for it.
const freeLimits = freePayload?.nats?.limits ?? freePayload?.limits ?? freePayload;
check('Free JWT.nats.limits.conn = 100', freeLimits.conn === 100,
  `payload=${JSON.stringify(freeLimits).slice(0, 200)}`);
check('Free JWT.nats.limits.subs = 500', freeLimits.subs === 500);
check('Free JWT.nats.limits.payload = 1MB', freeLimits.payload === 1 * 1024 * 1024);

const proAcct = await generateAccount(op.seed, 'ws-pro', { limits: getTierLimits('pro') });
const proLimits = decodeJwtPayload(proAcct.jwt)?.nats?.limits ?? {};
check('Pro JWT.nats.limits.conn = 100', proLimits.conn === 100);
check('Pro JWT.nats.limits.subs = 1000', proLimits.subs === 1000);

const entAcct = await generateAccount(op.seed, 'ws-enterprise', { limits: getTierLimits('enterprise') });
const entLimits = decodeJwtPayload(entAcct.jwt)?.nats?.limits ?? {};
check('Enterprise JWT.nats.limits.conn = 1000', entLimits.conn === 1000);
check('Enterprise JWT.nats.limits.subs = 10000', entLimits.subs === 10_000);

// ── 4) Without opts.limits, generateAccount stays unlimited ─────────────
console.log('\n── Default (no opts.limits) stays unlimited ─────────────────────');
const defaultAcct = await generateAccount(op.seed, 'ws-default');
const defaultLimits = decodeJwtPayload(defaultAcct.jwt)?.nats?.limits ?? {};
check('default conn = -1 (unlimited)', defaultLimits.conn === -1,
  JSON.stringify(defaultLimits).slice(0, 200));
check('default subs = -1', defaultLimits.subs === -1);
check('default payload = -1', defaultLimits.payload === -1);

// ── 5) Free tier ceilings are sane production bounds ────────────────────
console.log('\n── Free-tier ceilings are sane production bounds ────────────────');
check('Free.conn ≥ 5 (single operator can try the product)', free.conn >= 5);
check('Free.conn ≤ 200 (real ceiling — not a fake limit)', free.conn <= 200);
check('Free.subs ≥ 50 (room for KV watchers + channel subs)', free.subs >= 50);
check('Free.payload ≥ 256KB (room for normal agent messages)',
  free.payload >= 256 * 1024);

// ── 6) The (cap+1)th connection — simulated cap-comparison ─────────────
// We don't boot NATS here, but we DO assert the contract a broker reading
// the JWT would enforce: each tier's conn cap is finite and bounded.
console.log('\n── Free workspace cannot open more than `free.conn` connections ─');
check('Free.conn = 100 (the 101st would be REJECTED by the broker)',
  free.conn === 100);
check('Pro.conn ≥ Free.conn (Pro admits at least as much as Free)', pro.conn >= free.conn);
check('Enterprise.conn > Pro.conn (Enterprise admits more than Pro)', ent.conn > pro.conn);

if (failures > 0) {
  console.error(`\n❌ nats-tier-limits FAILED: ${failures} assertion(s) did not hold`);
  process.exit(1);
}
console.log('\n✅ nats-tier-limits holds: per-tier ceilings flow into the JWT, Free=100/500/1MB ceiling enforceable by the broker');
