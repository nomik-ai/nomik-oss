#!/usr/bin/env tsx
// Layer A — HookRegistry unit tests. Locks the per-event dispatch semantics: PreToolUse chains
// transformedInput + short-circuits on deny, PostToolUse chains transformedResult, UserPromptSubmit
// blocks + concatenates injectedContext, lifecycle events fire-all-and-ignore.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HookRegistry } from '../src/hooks/registry';
import type { HookCtx } from '../src/hooks/types';
import { textResult } from '../src/tools/types';

const CTX: HookCtx = {
  agentId: 'agent-test',
  threadId: 'thread-test',
  workspaceId: 'ws-test',
  sessionId: 'sess-test',
};

test('HookRegistry: empty registry returns {} for every event', async () => {
  const r = new HookRegistry();
  assert.equal(r.count(), 0);

  const pre = await r.fire('PreToolUse', { toolName: 'X', toolInput: {} }, CTX);
  assert.deepEqual(pre, {});

  const post = await r.fire('PostToolUse', { toolName: 'X', toolInput: {}, toolResult: textResult('x') }, CTX);
  assert.deepEqual(post, {});

  const submit = await r.fire('UserPromptSubmit', { userText: 'hi' }, CTX);
  assert.deepEqual(submit, {});

  const start = await r.fire('SessionStart', {}, CTX);
  assert.deepEqual(start, {});
});

test('HookRegistry: register + count + bulk', () => {
  const r = new HookRegistry();
  r.register('PreToolUse', { fn: () => ({}) });
  r.register('PreToolUse', { fn: () => ({}) });
  r.register('PostToolUse', { fn: () => ({}) });
  assert.equal(r.count('PreToolUse'), 2);
  assert.equal(r.count('PostToolUse'), 1);
  assert.equal(r.count(), 3);
});

test('PreToolUse: matcher string = exact name match', async () => {
  const r = new HookRegistry();
  let called = '';
  r.register('PreToolUse', {
    matcher: 'Bash',
    fn: ({ toolName }) => { called = toolName; return {}; },
  });
  await r.fire('PreToolUse', { toolName: 'Read', toolInput: {} }, CTX);
  assert.equal(called, '');
  await r.fire('PreToolUse', { toolName: 'Bash', toolInput: {} }, CTX);
  assert.equal(called, 'Bash');
});

test('PreToolUse: matcher regex tests against toolName', async () => {
  const r = new HookRegistry();
  const seen: string[] = [];
  r.register('PreToolUse', {
    matcher: /^(Write|Edit)$/,
    fn: ({ toolName }) => { seen.push(toolName); return {}; },
  });
  await r.fire('PreToolUse', { toolName: 'Read', toolInput: {} }, CTX);
  await r.fire('PreToolUse', { toolName: 'Write', toolInput: {} }, CTX);
  await r.fire('PreToolUse', { toolName: 'Edit', toolInput: {} }, CTX);
  await r.fire('PreToolUse', { toolName: 'Bash', toolInput: {} }, CTX);
  assert.deepEqual(seen, ['Write', 'Edit']);
});

test('PreToolUse: undefined matcher matches every tool', async () => {
  const r = new HookRegistry();
  let count = 0;
  r.register('PreToolUse', { fn: () => { count++; return {}; } });
  await r.fire('PreToolUse', { toolName: 'A', toolInput: {} }, CTX);
  await r.fire('PreToolUse', { toolName: 'B', toolInput: {} }, CTX);
  assert.equal(count, 2);
});

test('PreToolUse: deny short-circuits and returns the deny output', async () => {
  const r = new HookRegistry();
  let second = false;
  r.register('PreToolUse', {
    fn: () => ({ permissionDecision: 'deny', reason: 'nope' }),
  });
  r.register('PreToolUse', {
    fn: () => { second = true; return {}; },
  });
  const out = await r.fire('PreToolUse', { toolName: 'X', toolInput: {} }, CTX);
  assert.equal(out.permissionDecision, 'deny');
  assert.equal(out.reason, 'nope');
  assert.equal(second, false);
});

test('PreToolUse: transformedInput chains through subsequent hooks', async () => {
  const r = new HookRegistry();
  const seen: unknown[] = [];
  r.register('PreToolUse', {
    fn: ({ toolInput }) => {
      seen.push(toolInput);
      return { transformedInput: { value: 'transformed-once' } };
    },
  });
  r.register('PreToolUse', {
    fn: ({ toolInput }) => {
      seen.push(toolInput);
      return { transformedInput: { value: 'transformed-twice' } };
    },
  });
  const out = await r.fire('PreToolUse', { toolName: 'X', toolInput: { value: 'original' } }, CTX);
  assert.deepEqual(seen[0], { value: 'original' });
  assert.deepEqual(seen[1], { value: 'transformed-once' });
  assert.deepEqual(out.transformedInput, { value: 'transformed-twice' });
});

test('PreToolUse: no transformedInput from any hook returns {} (no chain artifact)', async () => {
  const r = new HookRegistry();
  r.register('PreToolUse', { fn: () => ({}) });
  const out = await r.fire('PreToolUse', { toolName: 'X', toolInput: { x: 1 } }, CTX);
  assert.deepEqual(out, {});
});

test('PostToolUse: transformedResult chains through subsequent hooks', async () => {
  const r = new HookRegistry();
  r.register('PostToolUse', {
    fn: ({ toolResult }) => ({
      transformedResult: { ...toolResult, content: [{ type: 'text', text: 'redacted' }] },
    }),
  });
  r.register('PostToolUse', {
    fn: ({ toolResult }) => {
      const text = (toolResult.content as { type: 'text'; text: string }[])[0].text;
      return { transformedResult: { ...toolResult, content: [{ type: 'text', text: `${text}-twice` }] } };
    },
  });
  const out = await r.fire(
    'PostToolUse',
    { toolName: 'X', toolInput: {}, toolResult: textResult('original') },
    CTX,
  );
  const text = (out.transformedResult!.content as { type: 'text'; text: string }[])[0].text;
  assert.equal(text, 'redacted-twice');
});

test('PostToolUse: matcher filters which tools see the hook', async () => {
  const r = new HookRegistry();
  let calls = 0;
  r.register('PostToolUse', {
    matcher: 'Write',
    fn: () => { calls++; return {}; },
  });
  await r.fire('PostToolUse', { toolName: 'Read', toolInput: {}, toolResult: textResult('x') }, CTX);
  await r.fire('PostToolUse', { toolName: 'Write', toolInput: {}, toolResult: textResult('x') }, CTX);
  assert.equal(calls, 1);
});

test('UserPromptSubmit: block:true short-circuits + returns reason', async () => {
  const r = new HookRegistry();
  r.register('UserPromptSubmit', { fn: () => ({ block: true, reason: 'content policy' }) });
  r.register('UserPromptSubmit', { fn: () => ({ injectedContext: 'never seen' }) });
  const out = await r.fire('UserPromptSubmit', { userText: 'hi' }, CTX);
  assert.equal(out.block, true);
  assert.equal(out.reason, 'content policy');
  assert.equal(out.injectedContext, undefined);
});

test('UserPromptSubmit: injectedContext concatenates across hooks with blank-line separators', async () => {
  const r = new HookRegistry();
  r.register('UserPromptSubmit', { fn: () => ({ injectedContext: 'first piece' }) });
  r.register('UserPromptSubmit', { fn: () => ({}) }); // no-op
  r.register('UserPromptSubmit', { fn: () => ({ injectedContext: 'second piece' }) });
  const out = await r.fire('UserPromptSubmit', { userText: 'hi' }, CTX);
  assert.equal(out.injectedContext, 'first piece\n\nsecond piece');
});

test('SessionStart/End/Stop: fire all, ignore outputs, side-effects run', async () => {
  const r = new HookRegistry();
  const seen: string[] = [];
  r.register('SessionStart', { fn: () => { seen.push('start1'); return {}; } });
  r.register('SessionStart', { fn: () => { seen.push('start2'); return {}; } });
  r.register('SessionEnd', { fn: () => { seen.push('end'); return {}; } });
  r.register('Stop', { fn: () => { seen.push('stop'); return {}; } });

  const startOut = await r.fire('SessionStart', {}, CTX);
  assert.deepEqual(startOut, {});
  await r.fire('SessionEnd', { finalCostUsd: 1.23 }, CTX);
  await r.fire('Stop', {}, CTX);
  assert.deepEqual(seen.sort(), ['end', 'start1', 'start2', 'stop']);
});

test('SubagentStart/Stop: same fire-all-and-ignore semantics', async () => {
  const r = new HookRegistry();
  let started = '';
  let stopped = '';
  r.register('SubagentStart', { fn: ({ parentToolUseId }) => { started = parentToolUseId; return {}; } });
  r.register('SubagentStop', { fn: ({ parentToolUseId, finalText }) => { stopped = `${parentToolUseId}:${finalText}`; return {}; } });

  await r.fire('SubagentStart', { parentToolUseId: 'tu_1' }, CTX);
  await r.fire('SubagentStop', { parentToolUseId: 'tu_1', finalText: 'done' }, CTX);

  assert.equal(started, 'tu_1');
  assert.equal(stopped, 'tu_1:done');
});

test('Side-effect events: a throwing hook does NOT break the rest', async () => {
  const r = new HookRegistry();
  let secondCalled = false;
  r.register('SessionStart', { fn: () => { throw new Error('logger died'); } });
  r.register('SessionStart', { fn: () => { secondCalled = true; return {}; } });
  // Must not throw — turn loop must survive a logger failure.
  await r.fire('SessionStart', {}, CTX);
  assert.equal(secondCalled, true);
});

test('Hooks can be async', async () => {
  const r = new HookRegistry();
  r.register('PreToolUse', {
    fn: async ({ toolInput }) => {
      await new Promise((res) => setTimeout(res, 5));
      return { transformedInput: { ...(toolInput as object), async: true } };
    },
  });
  const out = await r.fire('PreToolUse', { toolName: 'X', toolInput: { a: 1 } }, CTX);
  assert.deepEqual(out.transformedInput, { a: 1, async: true });
});
