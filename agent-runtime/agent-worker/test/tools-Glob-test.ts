#!/usr/bin/env tsx
// Layer A — Glob tool unit tests. Requires `rg` on PATH (ripgrep — installed in the sandbox image,
// also a Tier-1 dev dep on most workstations). Tests skip with a clear note if rg is missing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GlobTool } from '../src/tools/Glob';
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
  const dir = await mkdtemp(join(tmpdir(), 'tools-glob-test-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('Glob: missing pattern returns isError', async () => {
  const r = await GlobTool.execute({}, ctxFor('/tmp'));
  assert.equal(r.isError, true);
  assert.match(JSON.stringify(r.content), /pattern is required/);
});

test('Glob: tool name is "Glob"', () => {
  assert.equal(GlobTool.name, 'Glob');
});

test('Glob: schema requires pattern', () => {
  const schema = GlobTool.inputSchema as { required?: string[] };
  assert.ok(schema.required?.includes('pattern'));
});

test('Glob: matches files by pattern + returns sorted by mtime desc', { skip: !HAS_RG }, async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'a.ts'), '1', 'utf8');
    await writeFile(join(dir, 'b.ts'), '2', 'utf8');
    await writeFile(join(dir, 'c.js'), '3', 'utf8');
    // Force mtimes: a is oldest, b is mid, c is newest (but c.js won't match *.ts)
    await utimes(join(dir, 'a.ts'), new Date(1000), new Date(1000));
    await utimes(join(dir, 'b.ts'), new Date(2000), new Date(2000));
    await utimes(join(dir, 'c.js'), new Date(3000), new Date(3000));

    const r = await GlobTool.execute({ pattern: '*.ts' }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    const lines = text.split('\n').filter(Boolean);
    // b.ts is newer than a.ts → b first, a second. c.js is excluded.
    assert.equal(lines.length, 2);
    assert.ok(lines[0].endsWith('b.ts'), `expected b.ts first, got: ${lines[0]}`);
    assert.ok(lines[1].endsWith('a.ts'), `expected a.ts second, got: ${lines[1]}`);
  });
});

test('Glob: no matches returns "(no matches)"', { skip: !HAS_RG }, async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'a.ts'), 'x', 'utf8');
    const r = await GlobTool.execute({ pattern: '*.xyz' }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.equal(text, '(no matches)');
  });
});

test('Glob: limit caps results + appends truncation marker', { skip: !HAS_RG }, async () => {
  await withTempDir(async (dir) => {
    for (let i = 0; i < 15; i++) await writeFile(join(dir, `f${i}.txt`), 'x', 'utf8');
    const r = await GlobTool.execute({ pattern: '*.txt', limit: 5 }, ctxFor(dir));
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /\[15 total matches; showing newest 5\]/);
    const fileLines = text.split('\n\n')[0].split('\n');
    assert.equal(fileLines.length, 5);
  });
});

test('Glob: recursive ** pattern works', { skip: !HAS_RG }, async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, 'sub/deep'), { recursive: true });
    await writeFile(join(dir, 'top.ts'), '1', 'utf8');
    await writeFile(join(dir, 'sub/mid.ts'), '2', 'utf8');
    await writeFile(join(dir, 'sub/deep/leaf.ts'), '3', 'utf8');

    const r = await GlobTool.execute({ pattern: '**/*.ts' }, ctxFor(dir));
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /top\.ts/);
    assert.match(text, /mid\.ts/);
    assert.match(text, /leaf\.ts/);
  });
});
