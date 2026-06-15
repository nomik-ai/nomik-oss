#!/usr/bin/env tsx
// TOOL-ECONOMICS Phase 3.5 — args-shape SHA test.
//
// Asserts the PII-safe args-shape SHA contract:
//   1. KEYS map deterministically (sort-stable) to the same SHA.
//   2. VALUES do not affect the SHA (the whole point).
//   3. Nested objects + arrays are captured structurally.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
type ArgsShape = typeof import('../src/observability/argsShape');
const { computeArgsShapeSha } = require('../src/observability/argsShape.ts') as ArgsShape;

test('same keys → same SHA regardless of value', () => {
  const a = computeArgsShapeSha({ path: '/etc/passwd', limit: 10 });
  const b = computeArgsShapeSha({ path: 'totally different', limit: 99999 });
  assert.equal(a, b, 'SHA must be value-independent');
});

test('different keys → different SHA', () => {
  const a = computeArgsShapeSha({ path: '/a' });
  const b = computeArgsShapeSha({ url: '/a' });
  assert.notEqual(a, b);
});

test('key ORDER does not affect SHA (sorted internally)', () => {
  const a = computeArgsShapeSha({ x: 1, y: 2, z: 3 });
  const b = computeArgsShapeSha({ z: 3, x: 1, y: 2 });
  assert.equal(a, b);
});

test('nested objects → distinct structural SHA', () => {
  const flat = computeArgsShapeSha({ a: 1, b: 2 });
  const nested = computeArgsShapeSha({ a: { b: 1 } });
  assert.notEqual(flat, nested);
});

test('arrays captured once as [] (not per-index)', () => {
  // The shape SHA is invariant to array LENGTH.
  const one = computeArgsShapeSha({ items: [{ a: 1 }] });
  const many = computeArgsShapeSha({ items: [{ a: 1 }, { a: 2 }, { a: 3 }] });
  assert.equal(one, many, 'array length must not change shape SHA');
});

test('empty object → fixed sentinel SHA', () => {
  assert.equal(computeArgsShapeSha({}), '0000000000000000');
});

test('SHA is exactly 16 hex chars', () => {
  const s = computeArgsShapeSha({ a: 1, b: 2, c: { d: 3 } });
  assert.equal(s.length, 16);
  assert.match(s, /^[0-9a-f]{16}$/);
});
