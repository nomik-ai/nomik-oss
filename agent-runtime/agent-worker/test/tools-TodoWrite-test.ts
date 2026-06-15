#!/usr/bin/env tsx
// Layer A — TodoWrite tool unit tests. Locks the FULL-list-replace semantics, the per-thread
// persistence path, and the schema-validation rejections.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TodoWriteTool, readTodos } from '../src/tools/TodoWrite';
import type { ToolCtx } from '@nomik/agent-engine';

function ctxFor(memDir: string, threadId = 'thread-A'): ToolCtx {
  return {
    agentId: 'agent-test', threadId, workspaceId: 'ws-test',
    toolUseId: 'tu_test', cwd: '/tmp', memDir,
  };
}
async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'tools-todo-test-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('TodoWrite: tool name is "TodoWrite"', () => {
  assert.equal(TodoWriteTool.name, 'TodoWrite');
});

test('TodoWrite: schema requires todos array', () => {
  const schema = TodoWriteTool.inputSchema as { required?: string[] };
  assert.ok(schema.required?.includes('todos'));
});

test('TodoWrite: non-array todos returns isError', async () => {
  const r = await TodoWriteTool.execute({ todos: 'oops' }, ctxFor('/tmp'));
  assert.equal(r.isError, true);
  assert.match(JSON.stringify(r.content), /todos must be an array/);
});

test('TodoWrite: empty content rejected', async () => {
  await withTempDir(async (dir) => {
    const r = await TodoWriteTool.execute(
      { todos: [{ content: '', status: 'pending' }] },
      ctxFor(dir),
    );
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /content must be a non-empty string/);
  });
});

test('TodoWrite: invalid status rejected', async () => {
  await withTempDir(async (dir) => {
    const r = await TodoWriteTool.execute(
      { todos: [{ content: 'do x', status: 'unknown' }] },
      ctxFor(dir),
    );
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /status must be one of/);
  });
});

test('TodoWrite: writes the list and returns a count summary', async () => {
  await withTempDir(async (dir) => {
    const r = await TodoWriteTool.execute({
      todos: [
        { content: 'a', status: 'completed' },
        { content: 'b', status: 'in_progress', activeForm: 'Doing b' },
        { content: 'c', status: 'pending' },
        { content: 'd', status: 'pending' },
      ],
    }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /4 total: 2 pending, 1 in progress, 1 completed/);
  });
});

test('TodoWrite: persists to memDir/sessions/<threadId>.todos.json + readTodos round-trips', async () => {
  await withTempDir(async (dir) => {
    const todos = [{ content: 'persist me', status: 'in_progress' as const, activeForm: 'Persisting' }];
    await TodoWriteTool.execute({ todos }, ctxFor(dir, 'mythread'));

    // Verify file location on disk.
    const path = join(dir, 'sessions', 'mythread.todos.json');
    const raw = await readFile(path, 'utf8');
    assert.deepEqual(JSON.parse(raw), todos);

    // Verify readTodos helper round-trips.
    const loaded = await readTodos(ctxFor(dir, 'mythread'));
    assert.deepEqual(loaded, todos);
  });
});

test('TodoWrite: REPLACES the prior list (not append)', async () => {
  await withTempDir(async (dir) => {
    await TodoWriteTool.execute({
      todos: [{ content: 'first', status: 'pending' }, { content: 'second', status: 'pending' }],
    }, ctxFor(dir));

    await TodoWriteTool.execute({
      todos: [{ content: 'only', status: 'pending' }],
    }, ctxFor(dir));

    const loaded = await readTodos(ctxFor(dir));
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].content, 'only');
  });
});

test('TodoWrite: per-thread isolation — thread A list doesn\'t leak into thread B', async () => {
  await withTempDir(async (dir) => {
    await TodoWriteTool.execute(
      { todos: [{ content: 'A-only', status: 'pending' }] },
      ctxFor(dir, 'A'),
    );
    await TodoWriteTool.execute(
      { todos: [{ content: 'B-only', status: 'pending' }] },
      ctxFor(dir, 'B'),
    );

    const a = await readTodos(ctxFor(dir, 'A'));
    const b = await readTodos(ctxFor(dir, 'B'));
    assert.equal(a[0].content, 'A-only');
    assert.equal(b[0].content, 'B-only');
  });
});

test('TodoWrite: threadId with unsafe chars is sanitized in the filename', async () => {
  await withTempDir(async (dir) => {
    await TodoWriteTool.execute(
      { todos: [{ content: 'x', status: 'pending' }] },
      ctxFor(dir, 'channel.global/with:slashes'),
    );
    // The sanitized name replaces non-[A-Za-z0-9_.-] with _.
    const path = join(dir, 'sessions', 'channel.global_with_slashes.todos.json');
    const raw = await readFile(path, 'utf8');
    assert.match(raw, /"x"/);
  });
});

test('readTodos: returns [] when no list exists yet', async () => {
  await withTempDir(async (dir) => {
    const loaded = await readTodos(ctxFor(dir, 'never-written'));
    assert.deepEqual(loaded, []);
  });
});

test('TodoWrite: empty list is valid (clear all todos)', async () => {
  await withTempDir(async (dir) => {
    await TodoWriteTool.execute({ todos: [{ content: 'x', status: 'pending' }] }, ctxFor(dir));
    const r = await TodoWriteTool.execute({ todos: [] }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    const loaded = await readTodos(ctxFor(dir));
    assert.deepEqual(loaded, []);
  });
});
