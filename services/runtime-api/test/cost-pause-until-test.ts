#!/usr/bin/env tsx
// WS3 cost-cap pause window math — costPauseUntilMs computes the epoch-ms until which a
// cost-cap-hard pause holds (the NEXT UTC window boundary), so the worker self-resumes when
// the cap window rolls. Pure + deterministic via the injected `now`. Run: tsx --test this file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { costPauseUntilMs } from '../src/infrastructure/messaging/CostCapHardSubscriber';

test('day → next UTC midnight', () => {
  const now = Date.UTC(2026, 5, 9, 14, 30, 0); // 2026-06-09 14:30 UTC
  assert.equal(costPauseUntilMs('day', now), Date.UTC(2026, 5, 10)); // 2026-06-10 00:00 UTC
});

test('day rolls month + year boundaries', () => {
  assert.equal(costPauseUntilMs('day', Date.UTC(2026, 5, 30, 23, 59)), Date.UTC(2026, 6, 1)); // Jun 30 → Jul 1
  assert.equal(costPauseUntilMs('day', Date.UTC(2026, 11, 31, 12)), Date.UTC(2027, 0, 1));     // Dec 31 → Jan 1
});

test('month → first of next month UTC', () => {
  assert.equal(costPauseUntilMs('month', Date.UTC(2026, 5, 9, 14, 30)), Date.UTC(2026, 6, 1));
});

test('month rolls the year in December', () => {
  assert.equal(costPauseUntilMs('month', Date.UTC(2026, 11, 15)), Date.UTC(2027, 0, 1));
});

test('lifetime / unknown → far future (paused until the operator clears it)', () => {
  const now = Date.UTC(2026, 5, 9);
  const fiftyYears = 50 * 365 * 24 * 3600 * 1000;
  assert.ok(costPauseUntilMs('lifetime', now) > now + fiftyYears);
  assert.ok(costPauseUntilMs(undefined, now) > now + fiftyYears);
});

test('the until-stamp is always in the future (a paused worker stays paused now)', () => {
  for (const w of ['day', 'month', 'lifetime', undefined] as const) {
    const now = Date.UTC(2026, 5, 9, 23, 59, 59);
    assert.ok(costPauseUntilMs(w, now) > now, `${w} must produce a future stamp`);
  }
});
