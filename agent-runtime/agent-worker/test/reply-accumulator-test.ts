#!/usr/bin/env tsx
// Unit test for the reply-text accumulator (D-RFS-2 leak fix, 2026-06-14).
// INCIDENT (live trace ws c244c6f7 run b0f72fbb, deepseek-v4-flash): the durable channel reply
// accumulated EVERY assistant_text across the whole tool loop, so inter-iteration narration
// ("Let me orient." / "Now I see the full picture") leaked into the posted message ahead of the
// actual answer. CONTRACT: the durable reply is the text of the TERMINAL iteration only — the text
// after the LAST tool_use. This locks that contract so the leak can't silently come back.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendReplyText, reduceTurnReply } from '../src/replyAccumulator';

test('appendReplyText: joins consecutive blocks with a blank line; ignores empty/whitespace', () => {
  assert.equal(appendReplyText('', 'hello'), 'hello');
  assert.equal(appendReplyText('hello', 'world'), 'hello\n\nworld');
  assert.equal(appendReplyText('hello', ''), 'hello');      // empty is a no-op
  assert.equal(appendReplyText('hello', '   \n'), 'hello'); // whitespace is a no-op
  assert.equal(appendReplyText('', undefined), '');
  assert.equal(appendReplyText('', null), '');
});

test('reduceTurnReply: a single terminal text block is the reply (the persona-contract happy path)', () => {
  assert.equal(reduceTurnReply([{ kind: 'text', text: 'here is the answer' }]), 'here is the answer');
});

test('reduceTurnReply: REPRODUCES the live leak shape — only the post-last-tool text survives', () => {
  // The exact trajectory of run b0f72fbb: narration text, then a long read loop, then the plan.
  const events = [
    { kind: 'text', text: 'Let me orient.' },
    { kind: 'tool' },                                    // read_channel
    { kind: 'tool' },                                    // read_channel (again)
    { kind: 'text', text: 'Alright, got it. Operator wants action, not questions.' },
    { kind: 'tool' },                                    // connector_list
    { kind: 'tool' },                                    // agent_list
    { kind: 'tool' },                                    // channel_list
    { kind: 'text', text: 'Now I see the full picture.' },
    { kind: 'tool' },                                    // context_project
    { kind: 'tool' },                                    // skill_list / skill_load
    { kind: 'text', text: 'Here is the plan: open a goal, connect GitHub, hire 2 devs.' },
  ] as const;
  // Pre-fix this concatenated ALL four text blocks; the contract keeps only the terminal one.
  assert.equal(
    reduceTurnReply(events),
    'Here is the plan: open a goal, connect GitHub, hire 2 devs.',
  );
});

test('reduceTurnReply: terminal iteration with NO text → empty reply (isNoReply then suppresses the post)', () => {
  // answer-then-tool-then-silent-end: the model spoke, then acted, then ended without closing text.
  // The reply is empty — the tool WAS the action; isNoReply('') suppresses an empty channel message.
  assert.equal(reduceTurnReply([
    { kind: 'text', text: 'saving this for you' },
    { kind: 'tool' },
  ]), '');
});

test('reduceTurnReply: multiple terminal text blocks (no tool between) join as one reply', () => {
  assert.equal(reduceTurnReply([
    { kind: 'tool' },
    { kind: 'text', text: 'first part' },
    { kind: 'text', text: 'second part' },
  ]), 'first part\n\nsecond part');
});

test('reduceTurnReply: a pure-tool turn (no text at all) is empty', () => {
  assert.equal(reduceTurnReply([{ kind: 'tool' }, { kind: 'tool' }]), '');
});
