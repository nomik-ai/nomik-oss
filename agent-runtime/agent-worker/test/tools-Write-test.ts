#!/usr/bin/env tsx
// Layer A — Write tool unit tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WriteTool } from '../src/tools/Write';
import type { ToolCtx } from '@nomik/agent-engine';

function ctxFor(cwd: string): ToolCtx {
  return {
    agentId: 'agent-test',
    threadId: 'thread-test',
    workspaceId: 'ws-test',
    toolUseId: 'tu_test',
    cwd,
    memDir: join(cwd, '.mem'),
  };
}

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'tools-write-test-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('Write: missing file_path returns isError', async () => {
  const r = await WriteTool.execute({ content: 'x' }, ctxFor('/tmp'));
  assert.equal(r.isError, true);
  assert.match(JSON.stringify(r.content), /file_path is required/);
});

test('Write: missing content returns isError', async () => {
  const r = await WriteTool.execute({ file_path: '/tmp/x' }, ctxFor('/tmp'));
  assert.equal(r.isError, true);
  assert.match(JSON.stringify(r.content), /content is required/);
});

test('Write: creates a new file with the given content', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'a.txt');
    const r = await WriteTool.execute({ file_path: path, content: 'hello\nworld\n' }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    assert.equal(await readFile(path, 'utf8'), 'hello\nworld\n');
  });
});

test('Write: overwrites an existing file', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'a.txt');
    await WriteTool.execute({ file_path: path, content: 'first' }, ctxFor(dir));
    await WriteTool.execute({ file_path: path, content: 'second' }, ctxFor(dir));
    assert.equal(await readFile(path, 'utf8'), 'second');
  });
});

test('Write: creates parent directories as needed', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'nested/deep/a.txt');
    const r = await WriteTool.execute({ file_path: path, content: 'x' }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    assert.equal(await readFile(path, 'utf8'), 'x');
  });
});

test('Write: relative path resolves against ctx.cwd', async () => {
  await withTempDir(async (dir) => {
    await WriteTool.execute({ file_path: 'rel.txt', content: 'r' }, ctxFor(dir));
    assert.equal(await readFile(join(dir, 'rel.txt'), 'utf8'), 'r');
  });
});

test('Write: empty content is allowed (zero-byte file)', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'empty.txt');
    const r = await WriteTool.execute({ file_path: path, content: '' }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    assert.equal(await readFile(path, 'utf8'), '');
  });
});

test('Write: tool name is "Write"', () => {
  assert.equal(WriteTool.name, 'Write');
});
