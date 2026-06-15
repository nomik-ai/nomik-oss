#!/usr/bin/env tsx
// Layer A — tool-failure adaptation (D-HEAL-9). Pure tracker; no API calls. Verifies the grounded
// "try something else" nudge fires on repeated failure / looping and carries the real error + count.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolAdaptationTracker, appendNudge } from '../src/resilience/toolAdaptation';

test('3 consecutive identical failures → nudge carrying the error + count', () => {
  const t = new ToolAdaptationTracker();
  assert.equal(t.observe('Read', { path: '/x' }, true, 'ENOENT').nudge, null);
  assert.equal(t.observe('Read', { path: '/x' }, true, 'ENOENT').nudge, null);
  const third = t.observe('Read', { path: '/x' }, true, 'ENOENT no such file');
  assert.ok(third.nudge, 'nudge on 3rd failure');
  assert.match(third.nudge!, /failed 3 times/);
  assert.match(third.nudge!, /ENOENT no such file/); // carries the concrete external error
});

test('a success resets the consecutive-failure counter', () => {
  const t = new ToolAdaptationTracker();
  t.observe('Bash', { cmd: 'x' }, true, 'err');
  t.observe('Bash', { cmd: 'x' }, true, 'err');
  t.observe('Bash', { cmd: 'x' }, false, 'ok'); // reset
  assert.equal(t.observe('Bash', { cmd: 'x' }, true, 'err').nudge, null); // back to 1 fail
});

test('6 identical calls (even succeeding) → loop nudge', () => {
  const t = new ToolAdaptationTracker();
  let last;
  for (let i = 0; i < 6; i++) last = t.observe('Grep', { q: 'foo' }, false, 'ok');
  assert.ok(last!.nudge, 'loop nudge on 6th identical call');
  assert.equal(last!.loop, true);
  assert.match(last!.nudge!, /looping/);
});

test('key is stable across input key order (failures accumulate)', () => {
  const t = new ToolAdaptationTracker();
  t.observe('Edit', { a: 1, b: 2 }, true, 'e');
  t.observe('Edit', { b: 2, a: 1 }, true, 'e'); // same logical input, different key order
  const third = t.observe('Edit', { a: 1, b: 2 }, true, 'e');
  assert.ok(third.nudge, 'counted as the same call → nudge on 3rd');
});

test('appendNudge handles string and block-array content', () => {
  assert.equal(appendNudge('hello', ' NUDGE'), 'hello NUDGE');
  const arr = appendNudge([{ type: 'text', text: 'a' }], ' NUDGE') as Array<{ type: string; text: string }>;
  assert.equal(arr.length, 2);
  assert.equal(arr[1].text, ' NUDGE');
});
