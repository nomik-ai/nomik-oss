#!/usr/bin/env tsx
// Unit test for the reply-post gate's no-reply predicate.
// INCIDENT-2026-06-01-silence-decision-leaks-as-posted-message: a "stay silent" decision leaked
// as a posted channel message because the gate only checked replyText.trim() non-empty — a
// `*(silence…)*` aside passes that. isNoReply must catch every documented leak shape (so the gate
// suppresses the post) WITHOUT swallowing a legitimate message that merely opens with "silence".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isNoReply } from '../src/replyGate';

test('isNoReply: suppresses empty / whitespace turns', () => {
  for (const t of ['', '   ', '\n', '\t  \n']) {
    assert.equal(isNoReply(t), true, `should suppress ${JSON.stringify(t)}`);
  }
});

test('isNoReply: suppresses the silence asides actually observed in the leak', () => {
  const leaks = [
    '*(silence — this is a greeting with no work content)*',     // harness run 1
    '*(silence — social greeting, no work content)*',            // harness run 3
    'Silence — "hello" is a social greeting with no work content.', // operator capture #1
    'Silence — greeting directed at someone else, not me, no work content.', // operator capture #2
    '(silence)',
    'silence',
    'Silence: not for me',
    '_(silence — nope)_',
  ];
  for (const t of leaks) assert.equal(isNoReply(t), true, `should suppress ${JSON.stringify(t)}`);
});

test('isNoReply: suppresses bare-ellipsis / near-empty placeholders', () => {
  for (const t of ['...', '…', '   ...  ', '*...*', '....', '!', '.']) {
    assert.equal(isNoReply(t), true, `should suppress ${JSON.stringify(t)}`);
  }
});

test('isNoReply: suppresses the SHORTER forms found in the 2026-06-01 QA re-K-sample', () => {
  const leaks = [
    'Silence.',          // trailing period slipped the original gate
    '*Silence.*',        // emphasis + period
    'Silence!',          // trailing bang
    '*stays silent*',    // synonym, no "silence" prefix
    'stays silent',
    'stay silent',
    'staying silent',
    '*(stays silent)*',
    'No reply needed.',
    'No reply',
    'Nothing to add.',
    'Nothing for me.',
    'N/A',
    'n/a',
  ];
  for (const t of leaks) assert.equal(isNoReply(t), true, `should suppress ${JSON.stringify(t)}`);
});

test('isNoReply: suppresses the sentence-subject + bracket-wrapped forms (2026-06-01 reopened sweep)', () => {
  const leaks = [
    'Silence is the correct answer here.',   // sentence-subject verdict — slipped the whole-string gate
    'Silence is the right move.',
    'Silence is the right answer',
    'Staying quiet here.',
    "I'll stay silent.",
    'No reply needed here.',
    '*[silence — social/chatter message, no work content]*', // square-bracket wrapper — `[` defeated the strip
    '[silence]',
  ];
  for (const t of leaks) assert.equal(isNoReply(t), true, `should suppress ${JSON.stringify(t)}`);
});

test('isNoReply: suppresses the trailing parenthetical silence-decision leak (S09 multi-agent pile-on)', () => {
  const leaks = [
    // Nomik's exact form from the T-fleet-pile-on-prevented live probe (S09): a peer-directed-mention
    // courtesy redirect TAGGED with the agent's own "(Staying silent.)" intent note.
    'Not for me — this is a frontend concern. @frontend-eng should be able to take a look. (Staying silent.)',
    '@frontend-eng should pick this up. (staying silent)',
    "That's the Frontend Eng's lane — they should handle it. (silent)",
    'Routing to the owner. (I\'ll stay quiet)',
    'Deferring to the addressed agent. (no reply needed)',
    'This belongs to the backend lead. (no response)',
    'Leaving this to whoever owns it. (silence)',
  ];
  for (const t of leaks) assert.equal(isNoReply(t), true, `should suppress ${JSON.stringify(t)}`);
});

test('isNoReply: does NOT suppress a real message — including one that opens with "silence"', () => {
  const real = [
    'On it — routing this to #billing.',
    'Silence on #metrics is worrying — let me check the consumer.', // "silence" + space + word, not an aside
    'Silence on #metrics is worrying — can someone confirm the pipeline is alive?', // hand-off carve-out
    'Silence is golden, but the Q3 numbers need a decision today.', // verdict-shaped but real content
    'The silencer needs replacing.',
    'Done. [not_found] No task t-123.',
    '…and that completes the migration.',                          // leading ellipsis but real content follows
    'No reply from the vendor yet — escalating to the AE.',        // opens "No reply" but real content follows
    'No response from the vendor yet on the contract.',            // hand-off carve-out (unanchored rule would eat this)
    'Nothing to add to the deck would be a mistake — here is why.', // opens "Nothing to add" but continues
    'Stays silent until the audit clears, per policy.',            // opens "Stays silent" but real instruction follows
    'N/A for the EU region; APAC is 4.2%.',                        // "N/A" + real content
    'On it — routing this to #billing (see the thread).',          // trailing paren, NO silence decision
    "Approved — let's ship. (keep it quiet for now)",              // paren has "quiet" but no stay/silent-decision adjacency
    'The (mostly silent) partner signed off on the deal.',         // silence word in a MID-sentence paren, not end-anchored
    'Shipping the rollout (staying on schedule).',                 // trailing paren, "staying" but not a silence decision
  ];
  for (const t of real) assert.equal(isNoReply(t), false, `should POST ${JSON.stringify(t)}`);
});
