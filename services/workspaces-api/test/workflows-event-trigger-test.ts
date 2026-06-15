#!/usr/bin/env tsx
// WS-WORKFLOWS P0 — unit tests for the event→workflow ingress pure logic:
//   1. matchesWorkflowFilter — the declarative payload predicate the
//      WorkflowEventTrigger + public hook route use to narrow before firing.
//   2. sourceEvent enrichment — the raw provider event identity the classify
//      adapters now emit, which is what makes the shipped templates' webhook
//      `source` strings (e.g. 'stripe.invoice.payment_failed') actually match.
//
// Pure functions only — no NATS/PG. Run: pnpm exec tsx --test test/workflows-event-trigger-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { matchesWorkflowFilter } from '../src/modules/workflows/application/WorkflowEventTrigger';
import { pickResumeStepId, validateAgentReplySchema, buildAgentTaskMessage } from '../src/modules/workflows/infrastructure/WorkflowRunner';
import { classifyStripeEvent } from '../src/modules/connectors/adapters/stripe/webhook';
import { classifyGithubEvent } from '../src/modules/connectors/adapters/github/webhook';

// ── matchesWorkflowFilter ────────────────────────────────────────────────────

test('matchesWorkflowFilter: no filter → fires on the event class', () => {
  assert.equal(matchesWorkflowFilter(undefined, { anything: 1 }), true);
  assert.equal(matchesWorkflowFilter(null, { anything: 1 }), true);
  assert.equal(matchesWorkflowFilter({}, { anything: 1 }), true);
});

test('matchesWorkflowFilter: payloadGte narrows on a numeric threshold', () => {
  const filter = { payloadGte: { key: 'amount_cents', threshold: 10000 } };
  assert.equal(matchesWorkflowFilter(filter, { amount_cents: 25000 }), true);  // ≥ threshold
  assert.equal(matchesWorkflowFilter(filter, { amount_cents: 10000 }), true);  // == threshold
  assert.equal(matchesWorkflowFilter(filter, { amount_cents: 9999 }), false);  // < threshold
  assert.equal(matchesWorkflowFilter(filter, { amount_cents: 'big' }), false); // non-numeric
  assert.equal(matchesWorkflowFilter(filter, { other: 1 }), false);            // key missing
});

test('matchesWorkflowFilter: payloadEquals matches any of the listed values', () => {
  const filter = { payloadEquals: { key: 'currency', values: ['usd', 'eur'] } };
  assert.equal(matchesWorkflowFilter(filter, { currency: 'usd' }), true);
  assert.equal(matchesWorkflowFilter(filter, { currency: 'eur' }), true);
  assert.equal(matchesWorkflowFilter(filter, { currency: 'gbp' }), false);
  assert.equal(matchesWorkflowFilter(filter, { other: 'usd' }), false);        // key missing
});

test('matchesWorkflowFilter: a filter against a non-object payload never matches', () => {
  assert.equal(matchesWorkflowFilter({ payloadGte: { key: 'x', threshold: 1 } }, 'not-an-object'), false);
  assert.equal(matchesWorkflowFilter({ payloadGte: { key: 'x', threshold: 1 } }, null), false);
  assert.equal(matchesWorkflowFilter({ payloadGte: { key: 'x', threshold: 1 } }, [1, 2]), false);
});

// ── sourceEvent enrichment (the template-fires fix) ──────────────────────────

test('classifyStripeEvent: sourceEvent = the raw Stripe event (coarse type collapses, sourceEvent does not)', () => {
  const failed = classifyStripeEvent('invoice.payment_failed', {});
  assert.equal(failed.class, 'threshold');
  assert.equal(failed.reason, 'dunning_or_churn');           // coarse — collapses many events
  assert.equal(failed.sourceEvent, 'invoice.payment_failed'); // precise — survives the collapse

  const churn = classifyStripeEvent('customer.subscription.deleted', {});
  assert.equal(churn.reason, 'dunning_or_churn');            // SAME coarse type as payment_failed
  assert.equal(churn.sourceEvent, 'customer.subscription.deleted'); // but a DISTINCT sourceEvent

  // The dunning-recovery template declares source 'stripe.invoice.payment_failed';
  // the receiver prefixes kind → envelope.sourceEvent = `stripe.${sourceEvent}`.
  assert.equal(`stripe.${failed.sourceEvent}`, 'stripe.invoice.payment_failed');
});

test('classifyGithubEvent: sourceEvent = `<event>.<action>` (matches the pr-triage template)', () => {
  const opened = classifyGithubEvent('pull_request', { action: 'opened' });
  assert.equal(opened.class, 'mention');
  assert.equal(opened.sourceEvent, 'pull_request.opened');
  assert.equal(`github.${opened.sourceEvent}`, 'github.pull_request.opened');

  // An action-less event falls back to the bare event name.
  const push = classifyGithubEvent('push', { ref: 'refs/heads/main', repository: { default_branch: 'main' } });
  assert.equal(push.sourceEvent, 'push');
});

// ── pickResumeStepId — durable-wait / gate / crash resume correctness ────────
// The P1 the adversarial review caught: a branch-SKIPPED step that precedes the
// resume point in spec order must NOT be re-run when a workflow resumes.

test('pickResumeStepId: fresh run (no cursor) → first step', () => {
  assert.equal(pickResumeStepId(null, ['a', 'b', 'c'], new Set()), 'a');
});

test('pickResumeStepId: resumes at the persisted cursor even when an earlier step was branch-skipped', () => {
  // Flow: a(branch) → SKIP b → c(wait, parked). On resume, completed={a},
  // cursor='c'. The naive "first not-completed in order" would WRONGLY pick the
  // skipped 'b'; the persisted cursor wins.
  assert.equal(pickResumeStepId('c', ['a', 'b', 'c', 'd'], new Set(['a'])), 'c');
});

test('pickResumeStepId: stale cursor (points at a completed step) → first not-completed', () => {
  // Crash between a step completing and the next step's status write: cursor='a'
  // but 'a' already completed → resume at the next incomplete ('b').
  assert.equal(pickResumeStepId('a', ['a', 'b', 'c'], new Set(['a'])), 'b');
});

test('pickResumeStepId: unknown cursor → falls back to first not-completed', () => {
  assert.equal(pickResumeStepId('ghost', ['a', 'b'], new Set()), 'a');
});

test('pickResumeStepId: all steps completed → undefined (run is done)', () => {
  assert.equal(pickResumeStepId('c', ['a', 'b', 'c'], new Set(['a', 'b', 'c'])), undefined);
});

// ── validateAgentReplySchema (gap E) — full JSON-Schema validation of agent_task
//    replies (type-checks values, not just required-key presence). ──────────────
const REPLY_SCHEMA = {
  type: 'object',
  required: ['category', 'amount'],
  properties: { category: { type: 'string' }, amount: { type: 'number' } },
};

test('validateAgentReplySchema: a conforming reply passes (null)', () => {
  assert.equal(validateAgentReplySchema(REPLY_SCHEMA, { category: 'refund', amount: 42 }), null);
});

test('validateAgentReplySchema: missing a required key → error', () => {
  const err = validateAgentReplySchema(REPLY_SCHEMA, { category: 'refund' });
  assert.ok(err, 'should report an error');
  assert.match(err!, /amount|required/i);
});

test('validateAgentReplySchema: WRONG TYPE is caught (required-key-only check would have passed)', () => {
  // amount is present but a string — the old presence-only check missed this; ajv catches it.
  const err = validateAgentReplySchema(REPLY_SCHEMA, { category: 'refund', amount: 'a lot' });
  assert.ok(err, 'wrong-type value must be rejected');
  assert.match(err!, /amount|number|type/i);
});

test('validateAgentReplySchema: non-object reply → error', () => {
  assert.ok(validateAgentReplySchema(REPLY_SCHEMA, 'not-an-object'));
});

// ── buildAgentTaskMessage (S10 goal spine) — the GOAL-ATTRIBUTION bootstrap: a goal's workflow that
//    routes a step to an agent must carry the run's goal as the agent's turn currentGoalId, so the
//    routed agent's board tasks / approvals / memory all attribute to the goal (worker asTools stamp). ──
const BASE = { id: 'm1', from: 'workflow:r1:s1', to: 'agent-9', runId: 'r1', stepId: 's1', body: 'do the work', ts: '2026-06-11T00:00:00.000Z' };

test('buildAgentTaskMessage: a run WITH a goal carries it as currentGoalId (the agent turn is goal-attributed)', () => {
  const m = buildAgentTaskMessage({ ...BASE, goalId: 'goal-abc' });
  assert.equal(m.currentGoalId, 'goal-abc', 'the routed agent must receive the run goal as currentGoalId');
  assert.equal(m.threadId, 'workflow.r1.s1');
  assert.equal(m.content, 'do the work');
});

test('buildAgentTaskMessage: a run WITHOUT a goal omits currentGoalId entirely (turn unchanged)', () => {
  for (const goalId of [undefined, null, '']) {
    const m = buildAgentTaskMessage({ ...BASE, goalId });
    assert.ok(!('currentGoalId' in m), `no goal (${JSON.stringify(goalId)}) → no currentGoalId field`);
  }
});
