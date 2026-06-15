#!/usr/bin/env tsx
// ASK-STATEFUL (2026-06-14) — stateful CardElicitView / WizardElicitView contract test.
//
// The elicit card is a LIVING widget: on /asks/:id/answer the runtime writes a v2 AGENT_WIDGETS doc
// with the card.elicit block's `answered_status` + `answer_value` set, and the FE's
// useChannelWidgetLiveness hydrate/overlay restores it. So a REMOUNTED/RELOADED card must render its
// terminal (Answered / Skipped) state + the submitted answer FROM THE BLOCK — not re-prompt from
// local React state ("Awaiting your input"), which was the bug. This test renders the block with /
// without the answered marker and asserts the derived terminal phase.
//
// Run: pnpm --filter @nomik/widgets run test:elicit-stateful

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderToString } from 'react-dom/server';
import { createElement } from 'react';
import { BlockKitRenderer } from '../src/renderer';
import type { BlockKitDoc, CardElicitBlock } from '../src/types';

function elicitDoc(block: Partial<CardElicitBlock>): BlockKitDoc {
  const ask_id = block.ask_id ?? 'ask-1';
  return {
    schema: 'nomik.widget.v1',
    source: { app: 'ask_user', ref: ask_id },
    id: ask_id,
    live: true,
    blocks: [{
      type: 'card.elicit',
      ask_id,
      question: 'Which clients should we chase?',
      input_type: 'exclusive',
      options: [
        { value: 'all', label: 'All overdue clients' },
        { value: 'some', label: 'Only flagged accounts' },
      ],
      submit_action_id: `ask_submit.${ask_id}`,
      skip_action_id: `ask_skip.${ask_id}`,
      ...block,
    }],
    actions: {
      [`ask_submit.${ask_id}`]: { method: 'POST', path: `/api/sandbox/asks/${ask_id}/answer` },
      [`ask_skip.${ask_id}`]: { method: 'POST', path: `/api/sandbox/asks/${ask_id}/answer` },
    },
  };
}

function render(doc: BlockKitDoc): string {
  // Strip React SSR comment markers so assertions read like the visible UI text.
  return renderToString(createElement(BlockKitRenderer, { doc })).replace(/<!--[\s\S]*?-->/g, '');
}

// ── single-question: pending (no marker) is the legacy / not-yet-answered render ──

test('single: no answered_status → "Awaiting your input" + Submit button present', () => {
  const html = render(elicitDoc({}));
  assert.match(html, /Awaiting your input/);
  assert.match(html, />Submit</);
  assert.doesNotMatch(html, /✓ Submitted/);
});

// ── single-question: the durable answered marker locks the card to its terminal state ──

test('single: answered_status="answered" → "Answered" header + "✓ Submitted", NO Submit button', () => {
  const html = render(elicitDoc({ answered_status: 'answered', answer_value: 'all' }));
  assert.match(html, /Answered/);
  assert.match(html, /✓ Submitted/);
  // The CTA is released — a remounted answered card is no longer a clickable Submit.
  assert.doesNotMatch(html, />Submit</);
  assert.doesNotMatch(html, /Awaiting your input/);
});

test('single: answered_status="declined" → "Skipped" terminal state, NO Submit button', () => {
  const html = render(elicitDoc({ answered_status: 'declined', answer_value: null }));
  assert.match(html, /Skipped/);
  assert.match(html, /↷ Skipped/);
  assert.doesNotMatch(html, />Submit</);
});

test('single: answered card seeds the control from answer_value, not the default', () => {
  // exclusive options render as buttons; the answered value drives the selected styling. The chosen
  // option's label is present either way, so assert the terminal lock (the bug-relevant signal).
  const html = render(elicitDoc({ input_type: 'text', default_value: 'guess', answer_value: 'real-answer', answered_status: 'answered' }));
  assert.match(html, /real-answer/);     // the locked text input reflects the submitted value
  assert.doesNotMatch(html, /value="guess"/); // not the agent's default guess
});

// ── wizard: terminal summary renders the submitted per-step answers from the marker ──

function wizardDoc(extra: Partial<CardElicitBlock>): BlockKitDoc {
  return elicitDoc({
    input_type: 'wizard',
    steps: [
      { id: 'clients', title: 'Clients', input_type: 'exclusive', options: [{ value: 'all', label: 'All overdue' }] },
      { id: 'grace', title: 'Grace', input_type: 'text' },
    ],
    ...extra,
  });
}

test('wizard: no marker → "Awaiting your input" + Next button', () => {
  const html = render(wizardDoc({}));
  assert.match(html, /Awaiting your input/);
  assert.match(html, /Next/);
});

test('wizard: answered marker → "Answered" + per-step summary, NO Next/Submit', () => {
  const html = render(wizardDoc({
    answered_status: 'answered',
    answer_value: { clients: 'all', grace: '14 days' },
  }));
  assert.match(html, /Answered/);
  assert.match(html, /✓ Submitted/);
  // The submitted answers render in the summary (durable across remount).
  assert.match(html, /14 days/);
  assert.match(html, /all/);
  assert.doesNotMatch(html, />Next →</);
});

test('wizard: declined marker → "Skipped" terminal state, NO Next/Submit', () => {
  const html = render(wizardDoc({ answered_status: 'declined', answer_value: null }));
  assert.match(html, /Skipped/);
  assert.match(html, /↷ Skipped/);
  assert.doesNotMatch(html, />Next →</);
});

test('wizard: answered MULTISELECT step → summary joins the array answer (formatAnswer)', () => {
  // A multiselect step's answer is a string[]; the durable summary must join it, not show "[object]".
  const html = render(elicitDoc({
    input_type: 'wizard',
    steps: [
      { id: 'channels', title: 'Channels', input_type: 'multiselect', options: [
        { value: 'email', label: 'Email' }, { value: 'sms', label: 'SMS' }, { value: 'slack', label: 'Slack' },
      ] },
    ],
    answered_status: 'answered',
    answer_value: { channels: ['email', 'sms'] },
  }));
  assert.match(html, /Answered/);
  assert.match(html, /email, sms/);       // formatAnswer joins string[] with ", "
  assert.doesNotMatch(html, /\[object/);  // never the raw object/array toString
  assert.doesNotMatch(html, />Next →</);
});

// ── single COMPOSITE: the answered marker seeds each field from the submitted object ──

test('single composite: answered marker → "Answered" + fields seeded from answer_value, NO Submit', () => {
  const html = render(elicitDoc({
    input_type: 'composite',
    schema: { properties: { plan: { type: 'string', title: 'Plan' }, seats: { type: 'number', title: 'Seats' } } },
    answered_status: 'answered',
    answer_value: { plan: 'enterprise', seats: 25 },
  }));
  assert.match(html, /Answered/);
  assert.match(html, /✓ Submitted/);
  assert.doesNotMatch(html, />Submit</);
  // the locked composite controls reflect the submitted values, not empty defaults
  assert.match(html, /enterprise/);
  assert.match(html, /25/);
});
