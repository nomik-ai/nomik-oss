#!/usr/bin/env tsx
// Layer A — BashOutput tool unit tests. Locks the delta-since-last-read semantics + filter regex
// + status line + ring-buffer overflow signaling.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BashTool } from '../src/tools/Bash';
import { BashOutputTool } from '../src/tools/BashOutput';
import { _resetForTests } from '../src/tools/bashJobs';
import type { ToolCtx } from '@nomik/agent-engine';

function ctxFor(cwd: string): ToolCtx {
  return {
    agentId: 'agent-test', threadId: 'thread-test', workspaceId: 'ws-test',
    toolUseId: 'tu_test', cwd, memDir: join(cwd, '.mem'),
  };
}
async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'tools-bashoutput-test-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); _resetForTests(); }
}
function runIdFrom(r: { content: unknown }): string {
  const text = (r.content as { type: 'text'; text: string }[])[0].text;
  return text.match(/run_id=([0-9a-f-]+)/)![1];
}

test('BashOutput: missing run_id returns isError', async () => {
  const r = await BashOutputTool.execute({}, ctxFor('/tmp'));
  assert.equal(r.isError, true);
});

test('BashOutput: unknown run_id returns isError', async () => {
  const r = await BashOutputTool.execute({ run_id: 'does-not-exist' }, ctxFor('/tmp'));
  assert.equal(r.isError, true);
  assert.match(JSON.stringify(r.content), /no job with run_id/);
});

test('BashOutput: tool name is "BashOutput"', () => {
  assert.equal(BashOutputTool.name, 'BashOutput');
});

test('BashOutput: first read returns all buffered + status running, second returns no new', async () => {
  await withTempDir(async (dir) => {
    const spawn = await BashTool.execute(
      { command: 'echo first && sleep 1 && echo second', run_in_background: true },
      ctxFor(dir),
    );
    const id = runIdFrom(spawn);

    // Poll for the first echo to land (more robust than a fixed sleep under test concurrency).
    let firstText = '';
    for (let i = 0; i < 30; i++) {
      const r = await BashOutputTool.execute({ run_id: id }, ctxFor(dir));
      firstText = (r.content as { type: 'text'; text: string }[])[0].text;
      if (/first/.test(firstText)) break;
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.match(firstText, /first/);
    assert.match(firstText, /\[running\]/);

    // Immediately read again: nothing new.
    const second = await BashOutputTool.execute({ run_id: id }, ctxFor(dir));
    const secondText = (second.content as { type: 'text'; text: string }[])[0].text;
    assert.match(secondText, /\(no new output\)/);

    // Poll for the second echo + exit.
    let thirdText = '';
    for (let i = 0; i < 40; i++) {
      const r = await BashOutputTool.execute({ run_id: id }, ctxFor(dir));
      thirdText = (r.content as { type: 'text'; text: string }[])[0].text;
      if (/second/.test(thirdText) && /\[exit code 0\]/.test(thirdText)) break;
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.match(thirdText, /second/);
    assert.match(thirdText, /\[exit code 0\]/);
  });
});

test('BashOutput: filter regex narrows lines', async () => {
  await withTempDir(async (dir) => {
    const spawn = await BashTool.execute(
      { command: 'printf "info: a\\nerror: b\\ninfo: c\\nerror: d\\n"', run_in_background: true },
      ctxFor(dir),
    );
    const id = runIdFrom(spawn);
    await new Promise((r) => setTimeout(r, 200));
    const r = await BashOutputTool.execute({ run_id: id, filter: '^error:' }, ctxFor(dir));
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /error: b/);
    assert.match(text, /error: d/);
    assert.equal(/info:/.test(text), false);
  });
});

test('BashOutput: invalid filter regex returns isError', async () => {
  await withTempDir(async (dir) => {
    const spawn = await BashTool.execute({ command: 'echo x', run_in_background: true }, ctxFor(dir));
    const id = runIdFrom(spawn);
    await new Promise((r) => setTimeout(r, 100));
    const r = await BashOutputTool.execute({ run_id: id, filter: '(' }, ctxFor(dir));
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /invalid filter regex/);
  });
});

test('BashOutput: exit code surfaces in status after process completes', async () => {
  await withTempDir(async (dir) => {
    const spawn = await BashTool.execute(
      { command: 'echo x && exit 7', run_in_background: true },
      ctxFor(dir),
    );
    const id = runIdFrom(spawn);
    await new Promise((r) => setTimeout(r, 200));
    const r = await BashOutputTool.execute({ run_id: id }, ctxFor(dir));
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /\[exit code 7\]/);
  });
});
