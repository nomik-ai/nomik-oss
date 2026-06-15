// B1 Records Plane — pure field-delta for the 'updated' timeline event (RECORDS-PLANE-SPEC §2.4;
// RECORDS-GOVERNANCE-SPEC.md §2.1 prior-value capture). Pure, no DB.
//   node --import tsx test/records-field-delta-test.ts   (or: pnpm test:records-delta)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fieldDelta, computeRevert } from '../src/modules/records/domain/fieldDelta';

test('fieldDelta: an edited key carries before→after; unchanged keys are ignored', () => {
  const d = fieldDelta({ name: 'Acme', amount: 980 }, { name: 'Acme', amount: 1020 });
  assert.deepEqual(d.changed, ['amount']);
  assert.deepEqual(d.delta, { amount: { from: 980, to: 1020 } });
});

test('fieldDelta: added and cleared keys both appear with the right from/to', () => {
  const d = fieldDelta({ a: 1 }, { b: 2 });
  assert.deepEqual(new Set(d.changed), new Set(['a', 'b']));
  assert.deepEqual(d.delta.a, { from: 1, to: undefined }); // cleared
  assert.deepEqual(d.delta.b, { from: undefined, to: 2 }); // added
});

test('fieldDelta: JSON-equal values are not a change (no false positive on re-serialized arrays)', () => {
  const d = fieldDelta({ tags: ['x', 'y'] }, { tags: ['x', 'y'] });
  assert.deepEqual(d.changed, []);
  assert.deepEqual(d.delta, {});
});

test('fieldDelta: false / 0 / "" are real values, not "empty"', () => {
  const d = fieldDelta({ paid: true, n: 5, note: 'hi' }, { paid: false, n: 0, note: '' });
  assert.deepEqual(new Set(d.changed), new Set(['paid', 'n', 'note']));
  assert.deepEqual(d.delta.paid, { from: true, to: false });
  assert.deepEqual(d.delta.n, { from: 5, to: 0 });
  assert.deepEqual(d.delta.note, { from: 'hi', to: '' });
});

test('computeRevert: restores `from` for keys still at `to`; preserves other current fields', () => {
  const r = computeRevert({ amount: 1020, status: 'sent' }, { amount: { from: 980, to: 1020 } });
  assert.deepEqual(r.next, { amount: 980, status: 'sent' });
  assert.deepEqual(r.reverted, ['amount']);
  assert.deepEqual(r.skipped, []);
});

test('computeRevert: SKIPS a key edited again since the event (never clobbers a newer value)', () => {
  // event changed amount 980→1020, but it's now 1500 (edited again) → leave it, report skipped.
  const r = computeRevert({ amount: 1500 }, { amount: { from: 980, to: 1020 } });
  assert.deepEqual(r.next, { amount: 1500 });
  assert.deepEqual(r.reverted, []);
  assert.deepEqual(r.skipped, ['amount']);
});

test('computeRevert: reverting an ADDED key (from undefined) deletes it', () => {
  const r = computeRevert({ tier: 'pro', extra: 'x' }, { extra: { from: undefined, to: 'x' } });
  assert.deepEqual(r.next, { tier: 'pro' });
  assert.deepEqual(r.reverted, ['extra']);
});
