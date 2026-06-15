#!/usr/bin/env node
// kb_add_gotcha merge contract (F12-write-hygiene §b) — robustness + idempotency.
//
// Pins the pure `mergeGotcha`/`gotchaKey` helpers that replace the old inline
// `/## Gotchas/.test(body) ? body.replace('## Gotchas\n', …)`. The old logic
// SILENTLY DROPPED the gotcha whenever the heading wasn't followed by exactly
// `\n` (EOF heading, trailing space, CRLF, different #-level) and duplicated on
// retry. These tests assert the new helper never drops and is idempotent.
//
// Run: node --import=tsx --test test-gotcha-merge.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeGotcha, gotchaKey } from './src/gotcha-merge.ts';

const D = '2026-06-05';

// ── the data-loss cases the OLD logic silently dropped ────────────────────────

test('heading at EOF with NO trailing newline → gotcha is appended (old: dropped)', () => {
  const body = 'Skill body.\n\n## Gotchas'; // no '\n' after the heading
  const { body: out, changed } = mergeGotcha(body, 'watch the rate limit', D);
  assert.equal(changed, true);
  assert.match(out, /## Gotchas/);
  assert.match(out, /- 2026-06-05: watch the rate limit/);
});

test('heading with a trailing space → gotcha is appended (old: replace no-op → dropped)', () => {
  const body = 'Skill body.\n\n## Gotchas \n- 2026-01-01: older note\n';
  const { body: out, changed } = mergeGotcha(body, 'new note', D);
  assert.equal(changed, true);
  assert.match(out, /- 2026-06-05: new note/);
  // existing bullet preserved
  assert.match(out, /- 2026-01-01: older note/);
});

test('CRLF line endings → gotcha is appended (old: replace no-op → dropped)', () => {
  const body = 'Skill body.\r\n\r\n## Gotchas\r\n- 2026-01-01: older\r\n';
  const { body: out, changed } = mergeGotcha(body, 'crlf note', D);
  assert.equal(changed, true);
  assert.match(out, /- 2026-06-05: crlf note/);
  assert.match(out, /- 2026-01-01: older/);
});

// ── happy path: standard well-formed section ──────────────────────────────────

test('well-formed section → new bullet appended at the END of the section', () => {
  const body = 'Body.\n\n## Gotchas\n- 2026-01-01: first\n- 2026-02-02: second\n';
  const { body: out, changed } = mergeGotcha(body, 'third', D);
  assert.equal(changed, true);
  const idxSecond = out.indexOf('second');
  const idxThird = out.indexOf('2026-06-05: third');
  assert.ok(idxThird > idxSecond, 'new bullet must come after the existing ones');
});

test('no section present → a Gotchas section is created', () => {
  const body = 'Just a body, no section.';
  const { body: out, changed } = mergeGotcha(body, 'first ever', D);
  assert.equal(changed, true);
  assert.match(out, /\n## Gotchas\n- 2026-06-05: first ever\n$/);
});

test('content AFTER the Gotchas section is preserved (insert before next heading)', () => {
  const body = '## Gotchas\n- 2026-01-01: a\n\n## References\n- see docs\n';
  const { body: out, changed } = mergeGotcha(body, 'b', D);
  assert.equal(changed, true);
  // new bullet lands inside Gotchas, References untouched and still after it
  assert.ok(out.indexOf('2026-06-05: b') < out.indexOf('## References'));
  assert.match(out, /## References\n- see docs/);
});

// ── idempotency: a retry / duplicate add must NOT pile up ──────────────────────

test('identical gotcha text → idempotent no-op (changed=false, body unchanged)', () => {
  const body = 'Body.\n\n## Gotchas\n- 2026-01-01: do not double-bill\n';
  const { body: out, changed } = mergeGotcha(body, 'do not double-bill', D);
  assert.equal(changed, false);
  assert.equal(out, body);
});

test('same gotcha differing only by date → still recognized as duplicate', () => {
  const body = 'Body.\n\n## Gotchas\n- 2026-01-01: token expires hourly\n';
  const { changed } = mergeGotcha(body, 'token expires hourly', '2026-12-31');
  assert.equal(changed, false);
});

test('empty gotcha → no-op', () => {
  const body = 'Body.\n\n## Gotchas\n- x\n';
  const { body: out, changed } = mergeGotcha(body, '   ', D);
  assert.equal(changed, false);
  assert.equal(out, body);
});

// ── gotchaKey normalization ──────────────────────────────────────────────────

test('gotchaKey strips bullet + ISO date prefix and lowercases', () => {
  assert.equal(gotchaKey('- 2026-06-05: Do The Thing'), 'do the thing');
  assert.equal(gotchaKey('Do The Thing'), 'do the thing');
  assert.equal(gotchaKey('* 2026-06-05:   spaced   '), 'spaced');
});
