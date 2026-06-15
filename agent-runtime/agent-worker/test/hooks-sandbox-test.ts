#!/usr/bin/env tsx
// Layer A — hook sandbox (D-HEAL-10). A thrown DECISION hook (Pre/PostToolUse, UserPromptSubmit)
// must degrade to a safe no-op (allow / no transform / no block), never crash the turn.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HookRegistry } from '@nomik/agent-engine';

const ctx = { agentId: 'a', threadId: 't', workspaceId: 'w', engine: 'claude' } as const;
const boom = async () => { throw new Error('hook boom'); };

test('throwing PreToolUse hook degrades to allow (no deny, no transform)', async () => {
  const r = new HookRegistry();
  r.register('PreToolUse', { fn: boom as never });
  const out = await r.fire('PreToolUse', { toolName: 'Read', toolInput: { x: 1 } }, ctx);
  assert.deepEqual(out, {}); // no deny → tool runs
});

test('a throwing PreToolUse hook does not stop a later hook from denying', async () => {
  const r = new HookRegistry();
  r.register('PreToolUse', { fn: boom as never });
  r.register('PreToolUse', { fn: (async () => ({ permissionDecision: 'deny', reason: 'nope' })) as never });
  const out = await r.fire('PreToolUse', { toolName: 'Bash', toolInput: {} }, ctx) as { permissionDecision?: string };
  assert.equal(out.permissionDecision, 'deny');
});

test('throwing UserPromptSubmit hook does not block the prompt', async () => {
  const r = new HookRegistry();
  r.register('UserPromptSubmit', { fn: boom as never });
  const out = await r.fire('UserPromptSubmit', { userText: 'hi' }, ctx);
  assert.deepEqual(out, {}); // not blocked
});

test('throwing PostToolUse hook degrades to no transform', async () => {
  const r = new HookRegistry();
  r.register('PostToolUse', { fn: boom as never });
  const out = await r.fire('PostToolUse', { toolName: 'Read', toolInput: {}, toolResult: { content: 'x' } } as never, ctx);
  assert.deepEqual(out, {});
});

test('a transforming PreToolUse hook still works alongside a thrower', async () => {
  const r = new HookRegistry();
  r.register('PreToolUse', { fn: boom as never });
  r.register('PreToolUse', { fn: (async () => ({ transformedInput: { y: 2 } })) as never });
  const out = await r.fire('PreToolUse', { toolName: 'Read', toolInput: { y: 1 } }, ctx) as { transformedInput?: unknown };
  assert.deepEqual(out.transformedInput, { y: 2 });
});
