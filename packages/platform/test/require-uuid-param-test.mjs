#!/usr/bin/env node
// Locks the canonical UUID path-param guard (DEEP-AUDIT-2026-06-15 §re-verify P1-29). This replaces
// the `UUID_RE = /^[0-9a-f]{8}-…/i` literal that had been copy-pasted into a dozen controllers/routes.
// Pure logic against dist — no Postgres. Run: node test/require-uuid-param-test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isUuid, requireUuidParam } from '../dist/index.js';

test('isUuid accepts canonical UUIDs (case-insensitive), rejects junk', () => {
  assert.equal(isUuid('402635a0-0000-0000-0000-000000000001'), true);
  assert.equal(isUuid('ABCDEF01-2345-6789-ABCD-EF0123456789'), true);
  assert.equal(isUuid(''), false);
  assert.equal(isUuid('not-a-uuid'), false);
  assert.equal(isUuid('402635a0-0000-0000-0000-00000000000'), false); // one char short
  assert.equal(isUuid(42), false);
  assert.equal(isUuid(null), false);
});

test('requireUuidParam: calls next() on a valid UUID param', () => {
  let nexted = false;
  requireUuidParam('id')(
    { params: { id: '402635a0-0000-0000-0000-000000000001' }, path: '/x' },
    { status() { return this; }, json() { return this; } },
    () => { nexted = true; },
  );
  assert.equal(nexted, true);
});

test('requireUuidParam: 400 BAD_REQUEST (no next) on a non-UUID param — not a 22P02 crash-as-500', () => {
  let nexted = false;
  let status = 0;
  let body = null;
  requireUuidParam('id')(
    { params: { id: 'garbage' }, path: '/x' },
    { status(s) { status = s; return this; }, json(b) { body = b; return this; } },
    () => { nexted = true; },
  );
  assert.equal(nexted, false);
  assert.equal(status, 400);
  assert.equal(body.code, 'BAD_REQUEST');
});
