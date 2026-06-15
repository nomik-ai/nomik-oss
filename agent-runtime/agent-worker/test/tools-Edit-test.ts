#!/usr/bin/env tsx
// Layer A — Edit tool unit tests. Locks the exact-match semantics + the 0/>1 match rejection.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EditTool } from '../src/tools/Edit';
import type { ToolCtx } from '@nomik/agent-engine';

function ctxFor(cwd: string): ToolCtx {
  return {
    agentId: 'agent-test', threadId: 'thread-test', workspaceId: 'ws-test',
    toolUseId: 'tu_test', cwd, memDir: join(cwd, '.mem'),
  };
}
async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'tools-edit-test-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('Edit: missing file_path / old_string / new_string return isError', async () => {
  const r1 = await EditTool.execute({ old_string: 'a', new_string: 'b' }, ctxFor('/tmp'));
  assert.equal(r1.isError, true);
  const r2 = await EditTool.execute({ file_path: '/x', new_string: 'b' }, ctxFor('/tmp'));
  assert.equal(r2.isError, true);
  const r3 = await EditTool.execute({ file_path: '/x', old_string: 'a' }, ctxFor('/tmp'));
  assert.equal(r3.isError, true);
});

test('Edit: old_string === new_string returns isError', async () => {
  const r = await EditTool.execute({ file_path: '/x', old_string: 'a', new_string: 'a' }, ctxFor('/tmp'));
  assert.equal(r.isError, true);
  assert.match(JSON.stringify(r.content), /must differ/);
});

test('Edit: nonexistent file (inside the jail) returns isError with fs error', async () => {
  await withTempDir(async (dir) => {
    const r = await EditTool.execute({ file_path: 'missing.txt', old_string: 'a', new_string: 'b' }, ctxFor(dir));
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /ENOENT/);
  });
});

test('Edit: 0 matches returns isError, file unchanged', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'a.txt');
    await writeFile(path, 'hello world\n', 'utf8');
    const r = await EditTool.execute({ file_path: path, old_string: 'nope', new_string: 'x' }, ctxFor(dir));
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /old_string not found/);
    assert.equal(await readFile(path, 'utf8'), 'hello world\n');
  });
});

test('Edit: >1 match without replace_all returns isError, file unchanged', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'a.txt');
    await writeFile(path, 'foo bar foo\n', 'utf8');
    const r = await EditTool.execute({ file_path: path, old_string: 'foo', new_string: 'X' }, ctxFor(dir));
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /appears 2 times/);
    assert.equal(await readFile(path, 'utf8'), 'foo bar foo\n');
  });
});

test('Edit: single match replaces and reports', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'a.txt');
    await writeFile(path, 'hello world\n', 'utf8');
    const r = await EditTool.execute({ file_path: path, old_string: 'world', new_string: 'planet' }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    assert.equal(await readFile(path, 'utf8'), 'hello planet\n');
    assert.match(JSON.stringify(r.content), /1 replacement/);
  });
});

test('Edit: replace_all=true with multiple matches replaces all', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'a.txt');
    await writeFile(path, 'foo bar foo baz foo\n', 'utf8');
    const r = await EditTool.execute({ file_path: path, old_string: 'foo', new_string: 'X', replace_all: true }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    assert.equal(await readFile(path, 'utf8'), 'X bar X baz X\n');
    assert.match(JSON.stringify(r.content), /3 replacements/);
  });
});

test('Edit: multiline old_string works', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'a.txt');
    await writeFile(path, 'line1\nline2\nline3\n', 'utf8');
    const r = await EditTool.execute({ file_path: path, old_string: 'line1\nline2', new_string: 'X' }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    assert.equal(await readFile(path, 'utf8'), 'X\nline3\n');
  });
});

test('Edit: tool name is "Edit"', () => {
  assert.equal(EditTool.name, 'Edit');
});
