#!/usr/bin/env tsx
// Layer A — Read tool unit tests.
//
// Locks the byte-identical-to-CLI output shape: line-numbered text with `<5-space-padded
// line><tab><text>` format. This format is what models trained on the Claude CLI's transcripts
// expect to see — drift here means worse model performance on file-read turns.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReadTool } from '../src/tools/Read';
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
  const dir = await mkdtemp(join(tmpdir(), 'tools-read-test-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('Read: missing file_path returns isError', async () => {
  const result = await ReadTool.execute({}, ctxFor('/tmp'));
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /file_path is required/);
});

test('Read: nonexistent file (inside the jail) returns isError with the fs error', async () => {
  await withTempDir(async (dir) => {
    const result = await ReadTool.execute({ file_path: 'does-not-exist.txt' }, ctxFor(dir));
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /Read:.*ENOENT/);
  });
});

test('Read: small file returns line-numbered content in CLI format', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'hello.txt');
    await writeFile(path, 'first line\nsecond\nthird\n', 'utf8');

    const result = await ReadTool.execute({ file_path: path }, ctxFor(dir));
    assert.equal(result.isError, undefined);
    const text = (result.content as { type: 'text'; text: string }[])[0].text;

    // Each line: 5-space-padded number + tab + content. Last entry is the trailing newline = empty.
    assert.equal(text.split('\n')[0], '    1\tfirst line');
    assert.equal(text.split('\n')[1], '    2\tsecond');
    assert.equal(text.split('\n')[2], '    3\tthird');
    // No truncation marker on a short file.
    assert.equal(text.includes('[file has'), false);
  });
});

test('Read: offset starts at the requested line (1-indexed)', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'lines.txt');
    await writeFile(path, 'a\nb\nc\nd\ne\n', 'utf8');

    const result = await ReadTool.execute({ file_path: path, offset: 3 }, ctxFor(dir));
    const text = (result.content as { type: 'text'; text: string }[])[0].text;
    assert.equal(text.split('\n')[0], '    3\tc');
    assert.equal(text.split('\n')[1], '    4\td');
  });
});

test('Read: limit caps the number of lines + appends truncation marker', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'long.txt');
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
    await writeFile(path, lines, 'utf8');

    const result = await ReadTool.execute({ file_path: path, limit: 10 }, ctxFor(dir));
    const text = (result.content as { type: 'text'; text: string }[])[0].text;
    const out = text.split('\n');
    // 10 numbered lines + truncation marker (blank + bracketed line).
    assert.equal(out[0], '    1\tline 1');
    assert.equal(out[9], '   10\tline 10');
    assert.match(text, /\[file has 100 lines total; showing lines 1-10\]/);
  });
});

test('Read: relative path resolves against ctx.cwd', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'rel.txt');
    await writeFile(path, 'relative\n', 'utf8');

    const result = await ReadTool.execute({ file_path: 'rel.txt' }, ctxFor(dir));
    assert.equal(result.isError, undefined);
    const text = (result.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /^    1\trelative/);
  });
});

test('Read: huge file without explicit limit returns isError suggesting Bash+head', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'huge.txt');
    // Just over the 256 KB default — fill with a repeated character.
    await writeFile(path, 'x'.repeat(257 * 1024), 'utf8');

    const result = await ReadTool.execute({ file_path: path }, ctxFor(dir));
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /Re-call with an explicit limit/);
  });
});

test('Read: huge file WITH explicit limit succeeds (limit overrides the size guard)', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'huge.txt');
    const lines = Array.from({ length: 10000 }, (_, i) => `line ${i}`).join('\n');
    await writeFile(path, lines, 'utf8');

    const result = await ReadTool.execute({ file_path: path, limit: 5 }, ctxFor(dir));
    assert.equal(result.isError, undefined);
    const text = (result.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /\[file has 10000 lines total; showing lines 1-5\]/);
  });
});

test('Read: schema requires file_path', () => {
  const schema = ReadTool.inputSchema as { required?: string[] };
  assert.ok(schema.required?.includes('file_path'));
});

test('Read: tool name matches the CLI built-in (capital R, no prefix)', () => {
  assert.equal(ReadTool.name, 'Read');
});

// ── D-HEAL-17: documents read as text in one call ───────────────────────────────────────────────
test('Read: a .pdf routes to document extraction (actionable error, NOT a binary dump)', async () => {
  // No pymupdf / no such file in the test env → extraction fails with guidance, proving the routing:
  // .pdf goes through extractDocText (PyMuPDF), not the raw utf-8 byte read.
  const result = await ReadTool.execute({ file_path: '/tmp/nonexistent-deck.pdf' }, ctxFor('/tmp'));
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /extraction|PyMuPDF|pymupdf/i);
});

test('Read: description advertises automatic PDF/e-book extraction so the model reaches for Read', () => {
  assert.match(ReadTool.description, /\.pdf/);
  assert.match(ReadTool.description, /extract/i);
  assert.match(ReadTool.description, /do NOT write your own/i);
});
