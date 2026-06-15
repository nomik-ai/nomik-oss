#!/usr/bin/env tsx
// Layer C — agent-worker integration test.
//
// Two scenarios:
//   1. NEGATIVE: spawning the worker with required envs missing exits non-zero
//      with a clear error message (boot-time env validation works).
//   2. POSITIVE: spawning the worker with full env + a reachable NATS gets to
//      the `worker_start` log line within 10s.
//
// REQUIRES (for the positive case):
//   • TEST_NATS_URL  — defaults to nats://localhost:4222 (assumes docker-compose up nats)
//   • TEST_NATS_CREDS — a valid NATS user creds file body (newlines AS \n)
//   • TEST_ANTHROPIC_API_KEY — needed because the worker statically imports the
//     Claude SDK; missing key crashes the engine import path even if the worker
//     never tries to use it.
//
// The negative case runs unconditionally — it's pure exit-code observation.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER_DIST = resolve(HERE, '..', 'dist', 'agent-worker.cjs');
const WORKER_SRC = resolve(HERE, '..', 'src', 'agent-worker.ts');

function waitForLineMatching(proc: ReturnType<typeof spawn>, regex: RegExp, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      // boot lines are JSON; scan line-by-line.
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (regex.test(line)) {
          cleanup();
          resolve(line);
          return;
        }
      }
    };
    const onErr = (chunk: Buffer) => { onData(chunk); };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`worker exited with code ${code} before line matching ${regex} was observed`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out after ${timeoutMs}ms waiting for line matching ${regex}`));
    }, timeoutMs);
    function cleanup() {
      proc.stdout?.off('data', onData);
      proc.stderr?.off('data', onErr);
      proc.off('exit', onExit);
      clearTimeout(timer);
    }
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onErr);
    proc.on('exit', onExit);
  });
}

test('agent-worker NEGATIVE: missing AGENT_ID exits with the right error', async () => {
  // The worker module-loads `engines/mcp.ts` which requires NATS_CREDS. Then
  // the worker itself requires AGENT_ID/OPERATOR_USER_ID/WORKSPACE_ID. We omit
  // AGENT_ID and assert the boot fails with a clear message.
  if (!existsSync(WORKER_DIST)) {
    throw new Error(`worker dist not found at ${WORKER_DIST} — run \`pnpm --filter @nomik/runtime-agent-worker run build\` first`);
  }

  const child = spawn('node', [WORKER_DIST], {
    env: {
      PATH: process.env.PATH || '',
      // deliberately NO AGENT_ID
      OPERATOR_USER_ID: 'test-op',
      WORKSPACE_ID: 'ws-test',
      NATS_CREDS: 'STUB',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });

  const exitCode = await new Promise<number>((res) => child.on('exit', (code) => res(code ?? -1)));
  assert.notEqual(exitCode, 0, 'worker must exit non-zero when AGENT_ID is missing');
  assert.match(stderr, /AGENT_ID/i, `worker must mention AGENT_ID in its error (got: ${stderr.slice(0, 200)})`);
});

test('agent-worker NEGATIVE: missing NATS_CREDS exits with the right error', async () => {
  if (!existsSync(WORKER_DIST)) {
    throw new Error(`worker dist not found at ${WORKER_DIST}`);
  }

  const child = spawn('node', [WORKER_DIST], {
    env: {
      PATH: process.env.PATH || '',
      AGENT_ID: 'test-agent',
      OPERATOR_USER_ID: 'test-op',
      WORKSPACE_ID: 'ws-test',
      // deliberately NO NATS_CREDS — engines/mcp.ts top-level check fires first
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
  const exitCode = await new Promise<number>((res) => child.on('exit', (code) => res(code ?? -1)));

  assert.notEqual(exitCode, 0, 'worker must exit non-zero when NATS_CREDS is missing');
  assert.match(stderr, /NATS_CREDS/i, `worker must mention NATS_CREDS in its error (got: ${stderr.slice(0, 200)})`);
});

test('agent-worker POSITIVE: full env + reachable NATS reaches worker_start', async () => {
  const TEST_NATS_URL = process.env.TEST_NATS_URL || 'nats://localhost:4222';
  const TEST_NATS_CREDS = process.env.TEST_NATS_CREDS;
  const TEST_ANTHROPIC_API_KEY = process.env.TEST_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY;

  if (!TEST_NATS_CREDS) {
    throw new Error('TEST_NATS_CREDS env var required (use scripts/setup/setup-nats-operator.mjs to generate a workspace user creds file)');
  }
  if (!TEST_ANTHROPIC_API_KEY) {
    throw new Error('TEST_ANTHROPIC_API_KEY (or ANTHROPIC_API_KEY) env var required — worker statically imports the Claude SDK');
  }
  if (!existsSync(WORKER_DIST)) {
    throw new Error(`worker dist not found at ${WORKER_DIST}`);
  }

  const child = spawn('node', [WORKER_DIST], {
    env: {
      PATH: process.env.PATH || '',
      AGENT_ID: 'integration-test-agent',
      OPERATOR_USER_ID: 'integration-test-op',
      WORKSPACE_ID: 'ws-integration-test',
      NATS_URL: TEST_NATS_URL,
      NATS_CREDS: TEST_NATS_CREDS,
      AGENT_MEMORY: '/tmp/agent-worker-integration-test',
      AGENT_ENGINE: 'claude',
      ANTHROPIC_API_KEY: TEST_ANTHROPIC_API_KEY,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const startLine = await waitForLineMatching(child, /"event":"worker_start"/, 15_000);
    const evt = JSON.parse(startLine);
    assert.equal(evt.event, 'worker_start');
    assert.equal(evt.engine, 'claude');
    assert.equal(evt.agent, 'integration-test-agent');
    assert.ok(typeof evt.threadRate === 'number', 'worker_start must report threadRate');
    assert.ok(typeof evt.maxSessions === 'number', 'worker_start must report maxSessions');
  } finally {
    child.kill('SIGTERM');
    // Give it a moment to clean up before the test exits.
    await new Promise((r) => setTimeout(r, 500));
    if (!child.killed) child.kill('SIGKILL');
  }
});
