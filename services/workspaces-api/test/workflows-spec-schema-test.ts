#!/usr/bin/env tsx
// WS-WORKFLOWS Phase 0 — workflow spec schema CI gate.
//
// Pure unit-level: round-trips known specs through Zod + the structural linter.
// No DB, no NATS — proves the typed contracts catch the things they're supposed
// to catch, before any runtime touches them.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:workflow-spec-schema

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WorkflowSpecSchema,
  lintSpec,
  parseSpec,
  safeParseSpec,
  type WorkflowSpec,
} from '../src/modules/workflows/domain/types';

// ── Fixtures ────────────────────────────────────────────────────────────────

const featurePipeline: WorkflowSpec = {
  id: 'wf_feature_pipeline',
  name: 'Feature Pipeline',
  description: 'Staged feature delivery: spec → build → review.',
  durability: 'standard',
  visibility: 'private',
  trigger: { kind: 'manual' },
  inputs: { title: 'string', details: 'string', channel_id: 'string' },
  steps: [
    {
      id: 'spec_task',
      kind: 'board_task',
      title: '[spec] ${inputs.title}',
      details: '${inputs.details}\n\nDeliverable: spec doc + acceptance criteria.',
      channel_id: '${inputs.channel_id}',
      priority: 'medium',
      wait_for_done: true,
    },
    {
      id: 'build_task',
      kind: 'board_task',
      title: '[build] ${inputs.title}',
      channel_id: '${inputs.channel_id}',
      priority: 'medium',
      wait_for_done: true,
    },
    {
      id: 'review_task',
      kind: 'board_task',
      title: '[review] ${inputs.title}',
      channel_id: '${inputs.channel_id}',
      priority: 'medium',
      wait_for_done: true,
    },
  ],
};

const refundFlow: WorkflowSpec = {
  id: 'wf_refund_flow',
  name: 'Refund Flow',
  durability: 'standard',
  visibility: 'private',
  trigger: { kind: 'webhook', source: 'stripe.invoice.payment_failed' },
  inputs: {
    invoice_id: 'string',
    customer_email: 'string',
    amount_cents: 'int',
  },
  steps: [
    {
      id: 'wait_for_reply',
      kind: 'wait',
      until: { kind: 'event', subject: 't.${ws}.support.thread.replied' },
      timeout: '24h',
      on_timeout: 'continue',
    },
    {
      id: 'route',
      kind: 'branch',
      cases: [{ when: '${steps.wait_for_reply.outcome == "timeout"}', goto: 'escalate' }],
      default: { goto: 'execute_refund' },
    },
    {
      id: 'execute_refund',
      kind: 'connector_action',
      connector: 'stripe',
      action: 'refund_invoice',
      inputs: { invoice_id: '${inputs.invoice_id}', amount_cents: '${inputs.amount_cents}' },
      retry: { attempts: 3, backoff: 'exponential' },
    },
    {
      id: 'escalate',
      kind: 'connector_action',
      connector: 'slack',
      action: 'post_message',
      inputs: { channel: '#oncall-finance', text: 'Refund flow escalated' },
    },
  ],
};

// ── Happy path ──────────────────────────────────────────────────────────────

test('parseSpec: feature-pipeline round-trips', () => {
  const parsed = parseSpec(featurePipeline);
  assert.equal(parsed.id, 'wf_feature_pipeline');
  assert.equal(parsed.steps.length, 3);
  assert.equal(parsed.durability, 'standard');
});

test('parseSpec: refund-flow round-trips', () => {
  const parsed = parseSpec(refundFlow);
  assert.equal(parsed.steps.length, 4);
  // discriminated union narrows on `kind`
  const wait = parsed.steps[0] as { kind: 'wait'; until: { kind: string } };
  assert.equal(wait.kind, 'wait');
  assert.equal(wait.until.kind, 'event');
});

test('safeParseSpec returns ok=true with a valid spec', () => {
  const r = safeParseSpec(featurePipeline);
  assert.equal(r.ok, true);
});

// ── Schema rejections (Zod-level) ───────────────────────────────────────────

test('rejects spec with empty steps array', () => {
  const r = WorkflowSpecSchema.safeParse({ ...featurePipeline, steps: [] });
  assert.equal(r.success, false);
});

test('rejects spec with invalid trigger kind', () => {
  const r = WorkflowSpecSchema.safeParse({
    ...featurePipeline,
    trigger: { kind: 'nope' as never },
  });
  assert.equal(r.success, false);
});

test('rejects spec with unknown step kind', () => {
  const r = WorkflowSpecSchema.safeParse({
    ...featurePipeline,
    steps: [{ id: 's1', kind: 'mystery_kind' as never, title: 'x' }],
  });
  assert.equal(r.success, false);
});

test('rejects visibility other than "private" (D-WF-4 v1 lock)', () => {
  const r = WorkflowSpecSchema.safeParse({
    ...featurePipeline,
    visibility: 'template' as never,
  });
  assert.equal(r.success, false);
});

test('rejects durability other than standard|long_running (D-WF-2)', () => {
  const r = WorkflowSpecSchema.safeParse({
    ...featurePipeline,
    durability: 'temporal_native' as never,
  });
  assert.equal(r.success, false);
});

test('rejects connector_action with unknown connector kind', () => {
  const r = WorkflowSpecSchema.safeParse({
    ...featurePipeline,
    steps: [
      {
        id: 's1',
        kind: 'connector_action',
        connector: 'pigeonpost' as never,
        action: 'send',
      },
    ],
  });
  assert.equal(r.success, false);
});

test('rejects agent_task with empty agent selector', () => {
  const r = WorkflowSpecSchema.safeParse({
    ...featurePipeline,
    steps: [
      {
        id: 's1',
        kind: 'agent_task',
        agent: {},
        prompt: 'do a thing',
      },
    ],
  });
  assert.equal(r.success, false);
});

test('accepts agent_task with any:true selector (delegate to any available agent)', () => {
  const r = WorkflowSpecSchema.safeParse({
    ...featurePipeline,
    steps: [
      { id: 's1', kind: 'agent_task', agent: { any: true }, prompt: 'do a thing' },
    ],
  });
  assert.equal(r.success, true);
});

test('rejects agent_task with any:true combined with a narrower field (contradictory)', () => {
  const r = WorkflowSpecSchema.safeParse({
    ...featurePipeline,
    steps: [
      { id: 's1', kind: 'agent_task', agent: { any: true, role: 'lead' }, prompt: 'do a thing' },
    ],
  });
  assert.equal(r.success, false);
});

test('rejects duration outside the regex grammar', () => {
  const r = WorkflowSpecSchema.safeParse({
    ...featurePipeline,
    steps: [
      {
        id: 's1',
        kind: 'wait',
        until: { kind: 'duration', value: 'a-long-time' as never },
      },
    ],
  });
  assert.equal(r.success, false);
});

test('rejects identifier with leading digit', () => {
  const r = WorkflowSpecSchema.safeParse({
    ...featurePipeline,
    steps: [{ id: '1abc' as never, kind: 'transform', expression: '$' }],
  });
  assert.equal(r.success, false);
});

// ── Structural linter ───────────────────────────────────────────────────────

test('lintSpec: clean spec returns no errors', () => {
  const errs = lintSpec(featurePipeline);
  assert.deepEqual(errs, []);
});

test('lintSpec: duplicate step ids are caught', () => {
  const errs = lintSpec({
    ...featurePipeline,
    steps: [
      { id: 'a', kind: 'transform', expression: '$' },
      { id: 'a', kind: 'transform', expression: '$' },
    ],
  });
  assert.ok(errs.some((e) => e.includes('duplicate step id: a')), `got: ${errs.join('; ')}`);
});

test('lintSpec: branch goto to unknown step is caught', () => {
  const errs = lintSpec({
    ...featurePipeline,
    steps: [
      {
        id: 'route',
        kind: 'branch',
        cases: [{ when: 'true', goto: 'nowhere' }],
        default: { goto: 'also_nowhere' },
      },
    ],
  });
  assert.ok(errs.some((e) => e.includes('branch goto unknown') && e.includes('nowhere')));
  assert.ok(errs.some((e) => e.includes('branch default goto unknown') && e.includes('also_nowhere')));
});

test('lintSpec: a branch goto into a parallel child is rejected (not a valid top-level jump target)', () => {
  // The runner resolves goto against TOP-LEVEL steps only; a child-step id passes
  // duplicate-detection but would throw "unknown step id" at runtime. Reject it
  // at author time. `child_step` is a real id (so it is NOT an unknown-id error)
  // but it lives inside a parallel child → not a legal goto target.
  const errs = lintSpec({
    ...featurePipeline,
    steps: [
      {
        id: 'route',
        kind: 'branch',
        cases: [{ when: 'true', goto: 'child_step' }],
        default: { goto: 'fan' },
      },
      {
        id: 'fan',
        kind: 'parallel',
        strategy: 'all',
        children: [[{ id: 'child_step', kind: 'transform', expression: '$' }]],
      },
    ],
  } as never);
  assert.ok(
    errs.some((e) => e.includes('branch goto unknown') && e.includes('child_step')),
    `expected child_step to be rejected as a goto target, got: ${JSON.stringify(errs)}`,
  );
  // The default goto → a real top-level step ('fan') must NOT be flagged.
  assert.ok(!errs.some((e) => e.includes('fan')), `top-level goto 'fan' should be accepted, got: ${JSON.stringify(errs)}`);
});

test('lintSpec: parallel.any_n without n is caught', () => {
  const errs = lintSpec({
    ...featurePipeline,
    steps: [
      {
        id: 'fan',
        kind: 'parallel',
        strategy: 'any_n',
        children: [[{ id: 'c1', kind: 'transform', expression: '$' }]],
      } as never,
    ],
  });
  assert.ok(errs.some((e) => e.includes('parallel.any_n requires n >= 1')));
});

test('lintSpec: sub_workflow self-reference is caught', () => {
  const errs = lintSpec({
    ...featurePipeline,
    id: 'wf_self',
    steps: [
      { id: 's1', kind: 'sub_workflow', workflow_id: 'wf_self', version: 1, inputs: {} } as never,
    ],
  });
  assert.ok(errs.some((e) => e.includes('sub_workflow cannot reference its own workflow_id (wf_self)')));
});

// ── 10-kind coverage smoke ──────────────────────────────────────────────────

test('every step kind has a positive parse fixture', () => {
  const kinds = [
    'connector_action',
    'agent_task',
    'board_task',
    'approval',
    'wait',
    'branch',
    'parallel',
    'sub_workflow',
    'transform',
    'emit_event',
  ] as const;

  const oneOfEach: WorkflowSpec = {
    id: 'wf_kind_coverage',
    name: 'all 10 kinds',
    durability: 'standard',
    visibility: 'private',
    trigger: { kind: 'manual' },
    steps: [
      { id: 'k1', kind: 'connector_action', connector: 'stripe', action: 'noop', inputs: {} },
      { id: 'k2', kind: 'agent_task', agent: { skill: 'classification' }, prompt: 'go' },
      { id: 'k3', kind: 'board_task', title: 'do it', priority: 'low', wait_for_done: false },
      { id: 'k4', kind: 'approval', action: 'approve', approver: { role: 'lead' }, on_timeout: 'fail' },
      { id: 'k5', kind: 'wait', until: { kind: 'duration', value: '30s' }, on_timeout: 'continue' },
      {
        id: 'k6',
        kind: 'branch',
        cases: [{ when: 'true', goto: 'k7' }],
        default: { goto: 'k7' },
      },
      {
        id: 'k7',
        kind: 'parallel',
        strategy: 'all',
        children: [[{ id: 'p1', kind: 'transform', expression: '$' }]],
      } as never,
      { id: 'k8', kind: 'sub_workflow', workflow_id: 'wf_other', version: 1, inputs: {} } as never,
      { id: 'k9', kind: 'transform', expression: '$' },
      { id: 'ka', kind: 'emit_event', subject: 't.x.y.done', payload: {} },
    ],
  };
  const r = WorkflowSpecSchema.safeParse(oneOfEach);
  assert.equal(r.success, true, !r.success ? JSON.stringify(r.error.issues, null, 2) : '');
  assert.equal(kinds.length, oneOfEach.steps.length);
});
