#!/usr/bin/env node
// Dev auto-heal — free a TCP port before a dev server binds it.
//
// WHY: services run under `tsx --watch`. When a watch-reload (or a crashed/
// orphaned prior instance) leaves a process still holding the port, the fresh
// instance hits EADDRINUSE, the watcher gives up, and the OLD code keeps serving
// silently — so source edits look "deployed" but aren't. This guard runs as a
// `predev` step: it terminates whatever is LISTENing on the port so every
// `pnpm dev` (and the bootstrap launcher) starts clean on current code.
//
// Usage: node scripts/dev/free-port.mjs <port>
// Idempotent + always exits 0 (nothing listening is the happy path).

import { execSync } from 'node:child_process';

const port = process.argv[2];
if (!port || !/^\d+$/.test(port)) process.exit(0);

let pids = [];
try {
  // -t = terse (PIDs only); exits non-zero when nothing listens → caught below.
  const out = execSync(`lsof -nP -iTCP:${port} -sTCP:LISTEN -t`, {
    stdio: ['ignore', 'pipe', 'ignore'],
  }).toString().trim();
  pids = [...new Set(out.split('\n').map((s) => s.trim()).filter(Boolean))];
} catch {
  process.exit(0); // nothing on the port
}

let killed = 0;
for (const pid of pids) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n === process.pid) continue;
  try {
    process.kill(n, 'SIGTERM');
    killed++;
    console.error(`[free-port] :${port} was held by PID ${n} — sent SIGTERM so the dev server can bind clean`);
  } catch { /* already gone / not ours — ignore */ }
}

// Only when we actually freed something: give the OS a beat to release the
// socket before tsx binds. `pnpm` awaits this process before running `dev`.
if (killed > 0) await new Promise((resolve) => setTimeout(resolve, 800));
