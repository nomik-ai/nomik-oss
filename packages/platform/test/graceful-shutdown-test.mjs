#!/usr/bin/env node
// Contract tests for the shared port-first graceful-shutdown helper.
//
// Proves the four properties that the four services' divergent hand-rolled
// handlers each got wrong (see docs/specs/SERVICE-LIFECYCLE.md):
//   1. PORT-FIRST   — server.close() runs before onDrain, so the bind frees
//                     immediately (the EADDRINUSE-on-watch-restart fix).
//   2. RE-ENTRANT   — a second SIGTERM/SIGINT mid-shutdown is a no-op.
//   3. HARD DEADLINE— a hung drain still forces exit within timeoutMs.
//   4. DRAIN ERRORS — a throwing drain exits non-zero, not silently.
//
// Imports via the package root (resolves to dist) — same pattern as the other
// platform contract tests. Run after build:
//   pnpm --filter @nomik/platform run test:graceful-shutdown

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { createGracefulShutdown } from '@nomik/platform';

const silent = { info() {}, warn() {}, error() {} };

function listeningServer() {
  return new Promise((resolve) => {
    const srv = createServer((_req, res) => res.end('ok'));
    srv.listen(0, () => resolve(srv));
  });
}

test('port-first: frees the listener before drain completes, then exits 0', async () => {
  const srv = await listeningServer();
  let drained = false;
  let exitCode;

  const settled = new Promise((resolve) => {
    const { shutdown } = createGracefulShutdown({
      server: srv,
      logger: silent,
      onDrain: () => { drained = true; },
      exit: (code) => { exitCode = code; resolve(); },
    });
    shutdown('SIGTERM');
    // server.close() flips `listening` to false synchronously — the port is
    // released the instant shutdown runs, NOT after the drain.
    assert.equal(srv.listening, false, 'port must be free before drain finishes');
  });

  await settled;
  assert.equal(drained, true, 'onDrain ran');
  assert.equal(exitCode, 0, 'clean exit');
});

test('re-entrant: a second signal during shutdown is ignored (exactly one exit)', async () => {
  const srv = await listeningServer();
  let exitCount = 0;

  const settled = new Promise((resolve) => {
    const { shutdown } = createGracefulShutdown({
      server: srv,
      logger: silent,
      exit: () => { exitCount += 1; resolve(); },
    });
    shutdown('SIGTERM');
    shutdown('SIGINT'); // must be a no-op
  });

  await settled;
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(exitCount, 1, 'exit invoked exactly once despite two signals');
});

test('hard deadline: a hung drain still forces exit(1) within timeoutMs', async () => {
  const srv = await listeningServer();
  let exitCode;

  let exitCalls = 0;
  const settled = new Promise((resolve) => {
    const { shutdown } = createGracefulShutdown({
      server: srv,
      logger: silent,
      timeoutMs: 50,
      // Resolves AFTER the deadline — simulates a hung drain without leaking a
      // never-settling promise into the test runner. The finish() guard must
      // make this late resolution a no-op (no second exit).
      onDrain: () => new Promise((r) => setTimeout(r, 250)),
      exit: (code) => { exitCalls += 1; exitCode = code; resolve(); },
    });
    shutdown('SIGTERM');
    assert.equal(srv.listening, false, 'port freed even though drain hangs');
  });

  await settled;
  assert.equal(exitCode, 1, 'forced exit on deadline');
  // Let the slow drain resolve; the guard must NOT trigger a second exit.
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(exitCalls, 1, 'deadline + late drain resolution = exactly one exit');
});

test('drain error: a throwing drain exits non-zero, not silently', async () => {
  const srv = await listeningServer();
  let exitCode;

  const settled = new Promise((resolve) => {
    const { shutdown } = createGracefulShutdown({
      server: srv,
      logger: silent,
      onDrain: () => { throw new Error('drain boom'); },
      exit: (code) => { exitCode = code; resolve(); },
    });
    shutdown('SIGTERM');
  });

  await settled;
  assert.equal(exitCode, 1, 'drain failure surfaces as non-zero exit');
});
