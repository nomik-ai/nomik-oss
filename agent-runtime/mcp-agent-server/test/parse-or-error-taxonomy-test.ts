// parseOrError taxonomy lock — CR-tool-error-taxonomy / TL-board_task_create-rejects-state-key-raw-zod.
//
// The dispatcher boundary (callTool → parseOrError) turns a Zod failure into the agent-facing
// `[validation_failed] <tool>: <issues>` envelope. Two agent-hostility regressions are locked here:
//
//   1. An empty issue path (a strict-object "unrecognized key" error carries path []) MUST NOT
//      render the leading ": " that produced the double colon "board_task_create: : Unrecognized…".
//   2. The raw Zod "Unrecognized key(s) in object: 'x'" string is opaque; the envelope must instead
//      name the rejected field(s) and the tool ("unexpected key(s) 'x' — not accepted by <tool>").
//
// Plus the create-as-state affordance: board_task_create now accepts an optional `state`/`note`
// (park-as-blocked-from-the-start), so the natural one-shot create no longer eats a Zod dump.
//
// Run: tsx --test test/parse-or-error-taxonomy-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseOrError } from '../src/schemas';

function errText(r: ReturnType<typeof parseOrError>): string {
  assert.equal(r.ok, false, 'expected a validation failure');
  return (r as { ok: false; envelope: { content: Array<{ text: string }> } }).envelope.content[0].text;
}

test('unrecognized key → clean named hint, never a raw Zod dump', () => {
  const t = errText(parseOrError('board_task_create', { title: 't', channelId: 'g', frobnicate: 1 }));
  assert.match(t, /^\[validation_failed\] board_task_create: /);
  assert.match(t, /unexpected key\(s\) 'frobnicate' — not accepted by board_task_create/);
  assert.doesNotMatch(t, /Unrecognized key/, 'raw Zod string must be translated away');
});

test('no double-colon artifact from an empty-path (strict-object) issue', () => {
  const t = errText(parseOrError('board_task_create', { title: 't', channelId: 'g', frobnicate: 1 }));
  assert.doesNotMatch(t, /:\s*:/, 'the "<tool>: : <msg>" double colon must be gone');
});

test('field-scoped errors still carry the field path', () => {
  const t = errText(parseOrError('board_task_create', { title: '', channelId: 'g' }));
  assert.match(t, /title: /, 'a real field error must still name its path');
});

test('board_task_create accepts create-as-blocked with a reason note (one shot)', () => {
  const r = parseOrError('board_task_create', {
    title: 'Integrate Stripe into checkout', channelId: 'global',
    state: 'blocked', note: 'legal has not signed the data-processing agreement',
  });
  assert.equal(r.ok, true, 'state:blocked + note must be accepted on create');
});

test("create rejects the non-settable default state 'open' with a clean enum hint", () => {
  const t = errText(parseOrError('board_task_create', { title: 't', channelId: 'g', state: 'open' }));
  assert.match(t, /state: /, "enum error must name the 'state' field");
  assert.doesNotMatch(t, /:\s*:/);
});
