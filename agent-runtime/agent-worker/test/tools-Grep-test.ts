#!/usr/bin/env tsx
// Layer A — Grep tool unit tests. Requires `rg` on PATH.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GrepTool } from '../src/tools/Grep';
import type { ToolCtx } from '@nomik/agent-engine';

const HAS_RG = (() => {
  try { execSync('rg --version', { stdio: 'ignore' }); return true; } catch { return false; }
})();

function ctxFor(cwd: string): ToolCtx {
  return {
    agentId: 'agent-test', threadId: 'thread-test', workspaceId: 'ws-test',
    toolUseId: 'tu_test', cwd, memDir: join(cwd, '.mem'),
  };
}
async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'tools-grep-test-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('Grep: missing pattern returns isError', async () => {
  const r = await GrepTool.execute({}, ctxFor('/tmp'));
  assert.equal(r.isError, true);
});

test('Grep: tool name is "Grep"', () => {
  assert.equal(GrepTool.name, 'Grep');
});

test('Grep: content mode returns matching lines', { skip: !HAS_RG }, async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'a.txt'), 'apple\nbanana\ncherry\n', 'utf8');
    await writeFile(join(dir, 'b.txt'), 'banana split\nice cream\n', 'utf8');
    const r = await GrepTool.execute({ pattern: 'banana' }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /banana/);
  });
});

test('Grep: no matches returns "(no matches)"', { skip: !HAS_RG }, async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'a.txt'), 'apple\n', 'utf8');
    const r = await GrepTool.execute({ pattern: 'xyz' }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    assert.equal((r.content as { type: 'text'; text: string }[])[0].text, '(no matches)');
  });
});

test('Grep: files_with_matches mode returns paths only', { skip: !HAS_RG }, async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'a.txt'), 'apple\n', 'utf8');
    await writeFile(join(dir, 'b.txt'), 'banana apple\n', 'utf8');
    await writeFile(join(dir, 'c.txt'), 'cherry\n', 'utf8');
    const r = await GrepTool.execute({ pattern: 'apple', output_mode: 'files_with_matches' }, ctxFor(dir));
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /a\.txt/);
    assert.match(text, /b\.txt/);
    assert.equal(/c\.txt/.test(text), false);
  });
});

test('Grep: count mode returns count per file', { skip: !HAS_RG }, async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'a.txt'), 'apple\napple\napple\n', 'utf8');
    const r = await GrepTool.execute({ pattern: 'apple', output_mode: 'count' }, ctxFor(dir));
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /a\.txt:3/);
  });
});

test('Grep: glob filter narrows files', { skip: !HAS_RG }, async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'a.ts'), 'TODO foo\n', 'utf8');
    await writeFile(join(dir, 'a.md'), 'TODO bar\n', 'utf8');
    const r = await GrepTool.execute({ pattern: 'TODO', glob: '*.ts' }, ctxFor(dir));
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /a\.ts/);
    assert.equal(/a\.md/.test(text), false);
  });
});

test('Grep: case-insensitive -i', { skip: !HAS_RG }, async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'a.txt'), 'APPLE\n', 'utf8');
    const r = await GrepTool.execute({ pattern: 'apple', '-i': true }, ctxFor(dir));
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /APPLE/);
  });
});

test('Grep: head_limit caps lines + appends truncation marker', { skip: !HAS_RG }, async () => {
  await withTempDir(async (dir) => {
    const big = Array.from({ length: 30 }, (_, i) => `apple ${i}`).join('\n') + '\n';
    await writeFile(join(dir, 'a.txt'), big, 'utf8');
    const r = await GrepTool.execute({ pattern: 'apple', head_limit: 5 }, ctxFor(dir));
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /\[30 total lines; showing first 5\]/);
  });
});

test('Grep: multiline mode with multi-line regex', { skip: !HAS_RG }, async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'a.txt'), 'start\nmiddle\nend\n', 'utf8');
    const r = await GrepTool.execute({ pattern: 'start.*end', multiline: true }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    // Multiline matched the whole 3-line block; output includes all three lines.
    assert.match(text, /start/);
    assert.match(text, /end/);
  });
});
