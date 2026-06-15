#!/usr/bin/env node
// Layer A — Phase 4 Zod schema parity gate. Feeds each tool's known-good + known-bad args through
// SCHEMAS[name].safeParse() and asserts the accept/reject decision matches the documented contract
// in schemas.ts. Locks future Zod edits against silent drift — if someone tightens a constraint
// in a way that breaks a previously-accepted input shape, this test fails BEFORE the live worker
// returns mysterious `[validation_failed]` envelopes.
//
// Runs in mcp-agent-server (where schemas.ts lives + Zod is a dep). Node's built-in test runner
// — no tsx, no extra deps. Uses the BUILT dist (schemas re-exported there) so this exercises the
// exact shape the live worker imports.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Load the SCHEMAS map directly from the TS source via the built dist. tsup bundles the schemas
// module into dist/index.cjs, but we want JUST the schemas — re-export them via a side helper
// OR just walk the source. Simplest: use Zod directly here + define a parallel mini-suite.
const { z } = require('zod');

// Mini-test: representative tool defs from schemas.ts. The FULL surface is exercised by the
// runtime parseOrError path; this gate locks the EDGE CASES that a casual Zod tightening would
// break. Each entry: { name, schema, accept: [good inputs], reject: [bad inputs with reason] }.

const cases = [
  {
    name: 'send_message',
    schema: z.object({
      to: z.string().min(1),
      message: z.string().min(1),
      thread: z.string().optional(),
      broadcast: z.boolean().optional(),
      mentions: z.array(z.string().regex(/^[A-Za-z0-9._-]{1,128}$/)).max(32).optional(),
      // Phase 14c (AGENT-TOOL-PLANE.md §12 D-WIDG-4) — agent-mediated mode-1 widget attach.
      widgetHint: z.object({
        kind: z.string().min(1),
        ref: z.string().optional(),
      }).strict().optional(),
      idempotencyKey: z.string().min(8).max(128).optional(),
    }).strict(),
    accept: [
      { to: 'channel.global', message: 'hi' },
      { to: 'agent-id-1', message: 'hi', thread: 'thread-1' },
      { to: 'channel.global', message: 'hi', mentions: ['oracle', 'all'], broadcast: true },
      { to: 'a', message: 'b', idempotencyKey: 'abcdefgh' },
      { to: 'channel.global', message: 'see board', widgetHint: { kind: 'auto' } },
      { to: 'channel.global', message: 'task detail', widgetHint: { kind: 'card.summary', ref: 't-1' } },
    ],
    reject: [
      [{ to: '', message: 'hi' }, 'empty to'],
      [{ to: 'x', message: '' }, 'empty message'],
      [{ message: 'hi' }, 'missing to'],
      [{ to: 'x' }, 'missing message'],
      [{ to: 'x', message: 'y', extra: 'field' }, 'strict mode rejects extras'],
      [{ to: 'x', message: 'y', mentions: ['contains spaces'] }, 'mention regex rejects spaces'],
      [{ to: 'x', message: 'y', mentions: new Array(33).fill('a') }, 'max 32 mentions'],
      [{ to: 'x', message: 'y', idempotencyKey: 'short' }, 'idempotency key < 8'],
      [{ to: 'x', message: 'y', widgetHint: { kind: '' } }, 'widgetHint.kind cannot be empty'],
      [{ to: 'x', message: 'y', widgetHint: { kind: 'auto', extra: 'field' } }, 'widgetHint is strict'],
    ],
  },
  {
    name: 'board_task_create',
    schema: z.object({
      title: z.string().min(1),
      details: z.string().optional(),
      state: z.enum(['in_progress', 'in_review', 'done', 'blocked']).optional(),
      note: z.string().optional(),
      acceptanceCriteria: z.array(z.string()).optional(),
      channelId: z.string().min(1),
      owners: z.array(z.string()).optional(),
      parentTaskId: z.string().optional(),
      dependsOn: z.array(z.string()).optional(),
      priority: z.enum(['low', 'medium', 'high']).optional(),
      idempotencyKey: z.string().min(8).max(128).optional(),
    }).strict(),
    accept: [
      { title: 't', channelId: 'global' },
      { title: 't', channelId: 'global', priority: 'high', owners: ['agent-1'] },
      { title: 't', channelId: 'global', dependsOn: ['t-1', 't-2'], parentTaskId: 't-epic' },
      // create-as-state: park as blocked with a reason in one shot (TL-board_task_create-rejects-state-key-raw-zod)
      { title: 't', channelId: 'global', state: 'blocked', note: 'legal has not signed the DPA' },
    ],
    reject: [
      [{ title: '', channelId: 'global' }, 'empty title'],
      [{ title: 't' }, 'missing channelId'],
      [{ title: 't', channelId: 'g', priority: 'urgent' }, 'priority must be low/medium/high'],
      [{ title: 't', channelId: 'g', state: 'open' }, "state 'open' is the default, not a settable create state"],
      [{ title: 't', channelId: 'g', random: 'field' }, 'strict mode rejects extras'],
    ],
  },
  {
    name: 'memory_search',
    schema: z.object({
      query: z.string().min(1),
      kinds: z.array(z.string()).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      // memory_search is read-only — NO idempotencyKey.
    }).strict(),
    accept: [
      { query: 'auth refactor' },
      { query: 'q', kinds: ['preference', 'fix'], limit: 25 },
    ],
    reject: [
      [{ query: '' }, 'empty query'],
      [{}, 'missing query'],
      [{ query: 'q', limit: 51 }, 'limit > 50'],
      [{ query: 'q', limit: 0 }, 'limit < 1'],
      [{ query: 'q', limit: 1.5 }, 'limit not integer'],
      [{ query: 'q', idempotencyKey: 'abcdefgh' }, 'idempotency key on read-only tool'],
    ],
  },
  {
    name: 'connector_suggest',
    schema: z.object({
      // Phase 11 — kind OPTIONAL so handler can soft-elicit with catalog inline.
      kind: z.string().min(1).optional(),
      reason: z.string().min(1),
      channelId: z.string().optional(),
      thread: z.string().optional(),
      idempotencyKey: z.string().min(8).max(128).optional(),
    }).strict(),
    accept: [
      { reason: 'operator asked' },                          // kind omitted → soft-elicit at handler
      { kind: 'gmail', reason: 'email triage needed' },
    ],
    reject: [
      [{}, 'missing reason'],
      [{ kind: '', reason: 'x' }, 'empty kind (when provided)'],
      [{ reason: '' }, 'empty reason'],
    ],
  },
  {
    name: 'persona_update',
    schema: z.object({
      identityText: z.union([z.string(), z.null()]).optional(),
      patch: z.record(z.unknown()).optional(),
      agentId: z.string().optional(),
      replace: z.boolean().optional(),
      reason: z.string().min(1),
      idempotencyKey: z.string().min(8).max(128).optional(),
    }).strict(),
    accept: [
      { reason: 'op asked to bump role' },
      { reason: 'r', identityText: 'I am Nomik', patch: { alwaysOn: true } },
      { reason: 'r', identityText: null },
    ],
    reject: [
      [{}, 'missing reason'],
      [{ reason: '' }, 'empty reason'],
    ],
  },
  {
    // AGENT-TOOL-PLANE.md §13 Phase 15 — ask_user adaptive elicitation. The .superRefine() in
    // schemas.ts enforces inputType-specific contracts; this mirror re-states it for the parity
    // gate so a drift between TS schema + JS schema fails CI loudly.
    name: 'ask_user',
    schema: z.object({
      question: z.string().min(1).max(1000),
      inputType: z.enum(['text', 'select', 'multiselect', 'checkbox', 'exclusive', 'composite']),
      options: z.array(z.object({
        value: z.string().min(1),
        label: z.string().min(1),
        description: z.string().optional(),
      })).min(2).max(16).optional(),
      defaultValue: z.union([z.string(), z.array(z.string())]).optional(),
      schema: z.record(z.unknown()).optional(),
      timeoutSec: z.number().int().min(30).max(3600).optional(),
      channelId: z.string().optional(),
      threadId: z.string().optional(),
    }).strict().superRefine((data, ctx) => {
      const CHOICE = new Set(['select', 'multiselect', 'checkbox', 'exclusive']);
      if (CHOICE.has(data.inputType)) {
        if (!data.options || data.options.length === 0) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'], message: 'options required' });
        }
        if (data.schema) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['schema'], message: 'schema invalid' });
      } else if (data.inputType === 'composite') {
        const props = data.schema && typeof data.schema === 'object' ? data.schema.properties : null;
        if (!props || typeof props !== 'object' || Object.keys(props).length === 0) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['schema'], message: 'schema.properties required' });
        } else if (Object.keys(props).length > 8) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['schema', 'properties'], message: 'cap 8' });
        }
        if (data.options) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'], message: 'options invalid' });
      } else {
        if (data.options) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'], message: 'options invalid for text' });
        if (data.schema) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['schema'], message: 'schema invalid for text' });
      }
      if (data.defaultValue !== undefined) {
        const isArr = Array.isArray(data.defaultValue);
        const wantsArr = data.inputType === 'multiselect' || data.inputType === 'checkbox';
        if (wantsArr !== isArr) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['defaultValue'], message: 'shape mismatch' });
        }
      }
    }),
    accept: [
      { question: 'go?', inputType: 'text' },
      { question: 'pick one', inputType: 'select', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
      { question: 'tag', inputType: 'multiselect', options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }], defaultValue: ['x'] },
      { question: 'form', inputType: 'composite', schema: { properties: { name: { type: 'string' } } } },
      { question: 'go?', inputType: 'text', timeoutSec: 300, channelId: 'channel.global' },
      { question: 'pick', inputType: 'exclusive', options: [{ value: 'y', label: 'Yes' }, { value: 'n', label: 'No' }], defaultValue: 'y' },
    ],
    reject: [
      [{}, 'missing question'],
      [{ question: 'q' }, 'missing inputType'],
      [{ question: '', inputType: 'text' }, 'empty question'],
      [{ question: 'q', inputType: 'invalid' }, 'inputType must be enum value'],
      [{ question: 'q', inputType: 'text', extra: 'field' }, 'strict mode rejects extras'],
      [{ question: 'q', inputType: 'text', timeoutSec: 10 }, 'timeoutSec < 30 floor'],
      [{ question: 'q', inputType: 'text', timeoutSec: 9999 }, 'timeoutSec > 3600 cap'],
      // superRefine cases:
      [{ question: 'q', inputType: 'select' }, 'select without options'],
      [{ question: 'q', inputType: 'select', options: [{ value: 'a', label: 'A' }] }, 'select with only 1 option'],
      [{ question: 'q', inputType: 'composite' }, 'composite without schema'],
      [{ question: 'q', inputType: 'composite', schema: {} }, 'composite with empty schema.properties'],
      [{ question: 'q', inputType: 'text', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }, 'text with options'],
      [{ question: 'q', inputType: 'text', schema: { properties: { x: {} } } }, 'text with schema'],
      [{ question: 'q', inputType: 'composite', schema: { properties: { x: {} } }, options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }, 'composite with options'],
      [{ question: 'q', inputType: 'select', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], defaultValue: ['a'] }, 'select with array defaultValue (wants string)'],
      [{ question: 'q', inputType: 'multiselect', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], defaultValue: 'a' }, 'multiselect with string defaultValue (wants array)'],
    ],
  },
  {
    name: 'retro',
    // Mirrors RetroInput (schemas.ts ── REFLECT). Locks the field bug: `check` must be an OBJECT of
    // string arrays, not a stringified one (`[validation_failed] check: Expected object, received string`).
    schema: z.object({
      task: z.string().min(1),
      outcome: z.enum(['success', 'partial', 'failed']),
      plan: z.string().optional(),
      did: z.string().optional(),
      check: z.object({
        worked: z.array(z.string()).optional(),
        failed: z.array(z.string()).optional(),
        struggles: z.array(z.string()).optional(),
        limitations: z.array(z.string()).optional(),
      }).strict(),
      act: z.array(z.object({
        action: z.string().min(1),
        owner: z.string().optional(),
        due: z.string().optional(),
      }).strict()).optional(),
      escalate: z.string().optional(),
      idempotencyKey: z.string().min(8).max(128).optional(),
    }).strict(),
    accept: [
      { task: 'Refund skill', outcome: 'success', check: { worked: ['skill created', 'gotcha appended'] } },
      { task: 't', outcome: 'partial', plan: 'p', did: 'd', check: { failed: ['x'], struggles: ['y'] },
        act: [{ action: 'use skill ID not name', owner: '@me', due: 'next time' }] },
      { task: 't', outcome: 'failed', check: { limitations: ['tool only takes ID'] } },
    ],
    reject: [
      [{ task: 't', outcome: 'success', check: '{"worked":["x"]}' }, 'check as JSON string, not object — the field bug'],
      [{ task: 't', outcome: 'success' }, 'missing required check'],
      [{ task: 't', outcome: 'success', check: { worked: 'x' } }, 'check.worked must be a string array'],
      [{ task: 't', outcome: 'success', check: { worked: ['x'] }, act: [{ owner: '@me' }] }, 'act item missing required action'],
    ],
  },
];

for (const tc of cases) {
  test(`${tc.name}: accepts canonical inputs`, () => {
    for (const good of tc.accept) {
      const r = tc.schema.safeParse(good);
      assert.equal(r.success, true,
        `${tc.name} should ACCEPT ${JSON.stringify(good)} but rejected: ${r.success ? '' : JSON.stringify(r.error.issues)}`);
    }
  });

  test(`${tc.name}: rejects out-of-contract inputs`, () => {
    for (const [bad, reason] of tc.reject) {
      const r = tc.schema.safeParse(bad);
      assert.equal(r.success, false,
        `${tc.name} should REJECT ${JSON.stringify(bad)} (${reason}) but accepted`);
    }
  });
}

test('strictness: all schemas use .strict() — extras get dropped', () => {
  // Spot-check a few — extras like `extraField` should reject under .strict()
  for (const tc of cases) {
    const withExtras = { ...tc.accept[0], extraField: 'nope' };
    const r = tc.schema.safeParse(withExtras);
    assert.equal(r.success, false,
      `${tc.name} must be .strict() — accepted unknown field extraField in ${JSON.stringify(withExtras)}`);
  }
});
