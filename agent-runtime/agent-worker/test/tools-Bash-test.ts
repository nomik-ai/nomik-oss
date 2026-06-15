#!/usr/bin/env tsx
// Layer A — Bash tool unit tests. Covers foreground happy path, exit-code surfacing as isError,
// timeout, AbortSignal, output truncation, and background-mode handoff to the bashJobs registry.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BashTool } from '../src/tools/Bash';
import { _resetForTests, getJob, listJobs } from '../src/tools/bashJobs';
import type { ToolCtx } from '@nomik/agent-engine';

function ctxFor(cwd: string, signal?: AbortSignal): ToolCtx {
  return {
    agentId: 'agent-test', threadId: 'thread-test', workspaceId: 'ws-test',
    toolUseId: 'tu_test', cwd, memDir: join(cwd, '.mem'), signal,
  };
}
async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'tools-bash-test-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); _resetForTests(); }
}

test('Bash: missing command returns isError', async () => {
  const r = await BashTool.execute({}, ctxFor('/tmp'));
  assert.equal(r.isError, true);
  assert.match(JSON.stringify(r.content), /command is required/);
});

test('Bash: tool name is "Bash"', () => {
  assert.equal(BashTool.name, 'Bash');
});

test('Bash: foreground happy path captures stdout', async () => {
  await withTempDir(async (dir) => {
    const r = await BashTool.execute({ command: 'echo hello' }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /^hello/);
  });
});

test('Bash: foreground stderr is captured too', async () => {
  await withTempDir(async (dir) => {
    const r = await BashTool.execute({ command: 'echo err 1>&2' }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /err/);
  });
});

test('Bash: non-zero exit surfaces as isError + [exit code N]', async () => {
  await withTempDir(async (dir) => {
    const r = await BashTool.execute({ command: 'exit 3' }, ctxFor(dir));
    assert.equal(r.isError, true);
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /\[exit code 3\]/);
  });
});

test('Bash: empty stdout on success returns "(no output)"', async () => {
  await withTempDir(async (dir) => {
    const r = await BashTool.execute({ command: 'true' }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /\(no output\)/);
  });
});

test('Bash: timeout kills the process + tags it in output', async () => {
  await withTempDir(async (dir) => {
    const r = await BashTool.execute({ command: 'sleep 5', timeout: 200 }, ctxFor(dir));
    assert.equal(r.isError, true);
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /killed after \d+ms timeout/);
  });
});

test('Bash: foreground command that backgrounds a long-lived child resolves promptly (no deadlock)', async () => {
  await withTempDir(async (dir) => {
    // Regression lock for the http.server-hang incident: `python3 -m http.server & curl …` left the
    // backgrounded child holding the inherited stdout/stderr pipe open, so resolving on 'close'
    // (waits for pipe EOF) deadlocked the tool — and the whole agent turn — forever. The fix
    // resolves on 'exit' (the command itself finished). Here the backgrounded `sleep 10` outlives
    // the foreground `echo`: OLD code would block ~10s (pipe held until sleep exits); the fix
    // returns in milliseconds. Assert it does NOT wait on the backgrounded child.
    const t0 = Date.now();
    const r = await BashTool.execute({ command: 'sleep 10 & echo READY' }, ctxFor(dir));
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 5_000, `Bash hung on a backgrounded child: took ${elapsed}ms (must resolve on exit, not pipe-close)`);
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /READY/);
    assert.equal(r.isError, undefined);
  });
});

test('Bash: AbortSignal cancels mid-flight', async () => {
  await withTempDir(async (dir) => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const r = await BashTool.execute({ command: 'sleep 5' }, ctxFor(dir, ac.signal));
    // node:child_process emits the AbortError as a spawn 'error' event → we surface as Bash: spawn failed
    // OR as a signal exit, depending on timing. Both are isError. The key is we DON'T hang.
    assert.equal(r.isError, true);
  });
});

test('Bash: cwd is honored', async () => {
  await withTempDir(async (dir) => {
    const r = await BashTool.execute({ command: 'pwd' }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    // macOS: /var/folders is a symlink to /private/var/folders; bash `pwd` resolves it.
    // Compare basenames — that's the tail the OS doesn't rewrite.
    const dirBase = dir.split('/').pop()!;
    assert.ok(text.includes(dirBase), `expected pwd to contain ${dirBase}, got: ${text}`);
  });
});

test('Bash: large output is truncated with a clear marker', async () => {
  await withTempDir(async (dir) => {
    // Generate ~64 KB; the inline cap is 32 KB.
    const r = await BashTool.execute({ command: 'head -c 65536 /dev/urandom | base64' }, ctxFor(dir));
    assert.equal(r.isError, undefined);
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    assert.match(text, /\[output truncated at 32768 bytes/);
  });
});

test('Bash: SECURITY-SWEEP — secrets are stripped from the spawned shell env', async () => {
  await withTempDir(async (dir) => {
    // The agent's shell must NOT see the worker's long-lived secrets (it would `env` them out and
    // forge NATS messages / call provider APIs). Set them on the worker process, then prove the
    // child shell can't read them — while a non-secret var still passes through.
    const prior = {
      NATS_CREDS: process.env.NATS_CREDS,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      AGENT_API_TOKEN: process.env.AGENT_API_TOKEN,
      AGENT_MODEL: process.env.AGENT_MODEL,
    };
    process.env.NATS_CREDS = 'SECRET-NATS-CREDS-FORGE-ME';
    process.env.ANTHROPIC_API_KEY = 'sk-ant-SECRET';
    process.env.AGENT_API_TOKEN = 'AGENT-SERVICE-TOKEN-SECRET';
    process.env.AGENT_MODEL = 'claude-test-model';
    try {
      const r = await BashTool.execute(
        { command: 'echo "creds=[${NATS_CREDS}] key=[${ANTHROPIC_API_KEY}] tok=[${AGENT_API_TOKEN}] model=[${AGENT_MODEL}]"' },
        ctxFor(dir),
      );
      assert.equal(r.isError, undefined);
      const text = (r.content as { type: 'text'; text: string }[])[0].text;
      // Secrets stripped → expand to empty; the literal secret value must NOT appear anywhere.
      assert.doesNotMatch(text, /SECRET-NATS-CREDS-FORGE-ME/, 'NATS_CREDS leaked to the shell');
      assert.doesNotMatch(text, /sk-ant-SECRET/, 'ANTHROPIC_API_KEY leaked to the shell');
      assert.doesNotMatch(text, /AGENT-SERVICE-TOKEN-SECRET/, 'AGENT_API_TOKEN leaked to the shell');
      assert.match(text, /creds=\[\] key=\[\] tok=\[\]/, 'expected secret vars to be empty in the child');
      // Non-secret env still reaches the shell (don't break legit commands).
      assert.match(text, /model=\[claude-test-model\]/, 'non-secret AGENT_MODEL must still pass through');
    } finally {
      for (const [k, v] of Object.entries(prior)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });
});

test('Bash: run_in_background returns immediately with a run_id + creates a job', async () => {
  await withTempDir(async (dir) => {
    const r = await BashTool.execute(
      { command: 'sleep 0.5 && echo done', run_in_background: true },
      ctxFor(dir),
    );
    assert.equal(r.isError, undefined);
    const text = (r.content as { type: 'text'; text: string }[])[0].text;
    const match = text.match(/run_id=([0-9a-f-]+)/);
    assert.ok(match, `expected run_id in output, got: ${text}`);
    const job = getJob(match![1]);
    assert.ok(job, 'expected a job to be registered');
    assert.equal(job!.command, 'sleep 0.5 && echo done');
    // Wait for the job to finish so the registry doesn't have a live process at test exit.
    await new Promise((res) => setTimeout(res, 700));
    assert.equal(listJobs()[0].exitCode, 0);
  });
});
