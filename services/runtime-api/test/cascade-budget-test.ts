#!/usr/bin/env tsx
// test:cascade-budget (MESSAGING-DELIVERY-AUDIT §F2) — per-workspace agent→agent fan-out budget.
// Pins the behaviours the fix exists for: cross-tenant ISOLATION (the bug), partial grant + a
// non-negative clamp, lazy window refill, and a live max() re-read on refill. Clock is injected so
// the window test is deterministic (no real timers).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CascadeBudget } from '../src/infrastructure/messaging/CascadeBudget';

test('per-workspace isolation: exhausting ws-A does not reduce ws-B (the cross-tenant starvation bug)', () => {
  const b = new CascadeBudget(() => 40, 60_000, () => 1_000);
  assert.equal(b.spend('ws-A', 40), 40); // A drains its whole window
  assert.equal(b.spend('ws-A', 5), 0);   // A exhausted
  assert.equal(b.spend('ws-B', 25), 25); // B untouched — pre-fix this would have been starved
});

test('partial grant + non-negative clamp: an over-ask grants only what remains, never goes negative', () => {
  const b = new CascadeBudget(() => 10, 60_000, () => 1_000);
  assert.equal(b.spend('ws', 7), 7);
  assert.equal(b.spend('ws', 9), 3);   // only 3 left → grant 3, not 9
  assert.equal(b.spend('ws', 1), 0);   // exhausted
  assert.equal(b.spend('ws', 100), 0); // no negative underflow (the old `budget -= n` went negative)
});

test('lazy window refill: budget resets to max once the window elapses', () => {
  let now = 1_000;
  const b = new CascadeBudget(() => 40, 60_000, () => now);
  assert.equal(b.spend('ws', 40), 40);
  assert.equal(b.spend('ws', 1), 0); // exhausted within the window
  now += 59_999;                      // still inside the window
  assert.equal(b.spend('ws', 1), 0);
  now += 1;                           // window elapsed (t >= resetAt)
  assert.equal(b.spend('ws', 40), 40); // refilled
});

test('live retune: max() is re-read on refill (an env bump applies next window, not mid-window)', () => {
  let now = 1_000;
  let cap = 10;
  const b = new CascadeBudget(() => cap, 60_000, () => now);
  assert.equal(b.spend('ws', 10), 10);
  cap = 50;                            // operator bumps AGENT_CASCADE_BUDGET mid-window
  assert.equal(b.spend('ws', 5), 0);   // current window still has 0 remaining
  now += 60_000;                       // next window
  assert.equal(b.spend('ws', 50), 50); // re-read → new cap
});

test('zero / negative ask is a no-op and does not consume budget', () => {
  const b = new CascadeBudget(() => 40, 60_000, () => 1_000);
  assert.equal(b.spend('ws', 0), 0);
  assert.equal(b.spend('ws', -5), 0);
  assert.equal(b.spend('ws', 40), 40); // budget untouched by the no-ops above
});
