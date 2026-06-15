#!/usr/bin/env tsx
// Layer A — KillShell tool unit tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BashTool } from '../src/tools/Bash';
import { BashOutputTool } from '../src/tools/BashOutput';
import { KillShellTool } from '../src/tools/KillShell';
import { _resetForTests, getJob } from '../src/tools/bashJobs';
import type { ToolCtx } from '@nomik/agent-engine';

function ctxFor(cwd: string): ToolCtx {
  return {
    agentId: 'agent-test', threadId: 'thread-test', workspaceId: 'ws-test',
    toolUseId: 'tu_test', cwd, memDir: join(cwd, '.mem'),
  };
}
async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'tools-kill-test-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); _resetForTests(); }
}
function runIdFrom(r: { content: unknown }): string {
  const text = (r.content as { type: 'text'; text: string }[])[0].text;
  return text.match(/run_id=([0-9a-f-]+)/)![1];
}

test('KillShell: missing run_id returns isError', async () => {
  const r = await KillShellTool.execute({}, ctxFor('/tmp'));
  assert.equal(r.isError, true);
});

test('KillShell: unknown run_id returns isError', async () => {
  const r = await KillShellTool.execute({ run_id: 'does-not-exist' }, ctxFor('/tmp'));
  assert.equal(r.isError, true);
  assert.match(JSON.stringify(r.content), /no job with run_id/);
});

test('KillShell: tool name is "KillShell"', () => {
  assert.equal(KillShellTool.name, 'KillShell');
});

test('KillShell: SIGTERMs a running job + leaves the record so BashOutput can read final state', async () => {
  await withTempDir(async (dir) => {
    const spawn = await BashTool.execute(
      { command: 'sleep 10', run_in_background: true },
      ctxFor(dir),
    );
    const id = runIdFrom(spawn);
    assert.equal(getJob(id)!.exitCode, null);

    const kill = await KillShellTool.execute({ run_id: id }, ctxFor(dir));
    assert.equal(kill.isError, undefined);
    assert.match(JSON.stringify(kill.content), /Sent SIGTERM/);

    // Give the kernel a beat to deliver the signal + the process to exit.
    await new Promise((r) => setTimeout(r, 200));
    const job = getJob(id)!;
    assert.ok(job.signal === 'SIGTERM' || job.exitCode !== null, `expected job to be terminated, got signal=${job.signal} exitCode=${job.exitCode}`);

    // BashOutput still works after kill.
    const tail = await BashOutputTool.execute({ run_id: id }, ctxFor(dir));
    assert.equal(tail.isError, undefined);
  });
});

test('KillShell: re-killing an already-exited job returns isError', async () => {
  await withTempDir(async (dir) => {
    const spawn = await BashTool.execute(
      { command: 'true', run_in_background: true },
      ctxFor(dir),
    );
    const id = runIdFrom(spawn);
    await new Promise((r) => setTimeout(r, 200));
    const r = await KillShellTool.execute({ run_id: id }, ctxFor(dir));
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /already exited/);
  });
});
