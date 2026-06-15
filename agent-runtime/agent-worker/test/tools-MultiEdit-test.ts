#!/usr/bin/env tsx
// Layer A — MultiEdit tool unit tests. Locks atomicity: any failure leaves the file untouched.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MultiEditTool } from '../src/tools/MultiEdit';
import type { ToolCtx } from '@nomik/agent-engine';

function ctxFor(cwd: string): ToolCtx {
  return {
    agentId: 'agent-test', threadId: 'thread-test', workspaceId: 'ws-test',
    toolUseId: 'tu_test', cwd, memDir: join(cwd, '.mem'),
  };
}
async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'tools-multiedit-test-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('MultiEdit: missing file_path / empty edits returns isError', async () => {
  const r1 = await MultiEditTool.execute({ edits: [{ old_string: 'a', new_string: 'b' }] }, ctxFor('/tmp'));
  assert.equal(r1.isError, true);
  const r2 = await MultiEditTool.execute({ file_path: '/x', edits: [] }, ctxFor('/tmp'));
  assert.equal(r2.isError, true);
});

test('MultiEdit: nonexistent file (inside the jail) returns isError', async () => {
  await withTempDir(async (dir) => {
    const r = await MultiEditTool.execute(
      { file_path: 'missing.txt', edits: [{ old_string: 'a', new_string: 'b' }] },
      ctxFor(dir),
    );
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /ENOENT/);
  });
});

test('MultiEdit: sequential edits apply left-to-right (later sees previous result)', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'a.txt');
    await writeFile(path, 'apple\n', 'utf8');
    const r = await MultiEditTool.execute({
      file_path: path,
      edits: [
        { old_string: 'apple', new_string: 'banana' },
        { old_string: 'banana', new_string: 'cherry' },
      ],
    }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    assert.equal(await readFile(path, 'utf8'), 'cherry\n');
    assert.match(JSON.stringify(r.content), /Applied 2 edits/);
  });
});

test('MultiEdit: ATOMIC — if any edit fails, file unchanged', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'a.txt');
    await writeFile(path, 'hello world\n', 'utf8');
    const r = await MultiEditTool.execute({
      file_path: path,
      edits: [
        { old_string: 'hello', new_string: 'hi' },           // would succeed
        { old_string: 'NEVER_MATCH', new_string: 'X' },      // fails → abort
      ],
    }, ctxFor(dir));
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /edits\[1\] old_string not found/);
    assert.equal(await readFile(path, 'utf8'), 'hello world\n'); // unchanged
  });
});

test('MultiEdit: ambiguous match without replace_all aborts the sequence', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'a.txt');
    await writeFile(path, 'foo foo foo\n', 'utf8');
    const r = await MultiEditTool.execute({
      file_path: path,
      edits: [{ old_string: 'foo', new_string: 'X' }],
    }, ctxFor(dir));
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /appears 3 times/);
    assert.equal(await readFile(path, 'utf8'), 'foo foo foo\n');
  });
});

test('MultiEdit: replace_all per-op works', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'a.txt');
    await writeFile(path, 'foo foo\nbar\n', 'utf8');
    const r = await MultiEditTool.execute({
      file_path: path,
      edits: [
        { old_string: 'foo', new_string: 'X', replace_all: true },
        { old_string: 'bar', new_string: 'Y' },
      ],
    }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    assert.equal(await readFile(path, 'utf8'), 'X X\nY\n');
  });
});

test('MultiEdit: edits[i] with old_string === new_string is rejected', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'a.txt');
    await writeFile(path, 'x\n', 'utf8');
    const r = await MultiEditTool.execute({
      file_path: path,
      edits: [{ old_string: 'x', new_string: 'x' }],
    }, ctxFor(dir));
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /edits\[0\].*must differ/);
  });
});

test('MultiEdit: tool name is "MultiEdit"', () => {
  assert.equal(MultiEditTool.name, 'MultiEdit');
});
