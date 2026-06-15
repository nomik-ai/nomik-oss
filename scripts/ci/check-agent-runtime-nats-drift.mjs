#!/usr/bin/env node
// Drift detector for in-container agent-runtime NATS connection options.
//
// Why: agent-runtime/ files (agent-worker.ts ·
// mcp-agent-server/src/index.ts) cannot import from `@nomik/platform`
// because they're bundled into a separate Docker image. They INLINE the
// SOTA connect knobs (noEcho, waitOnFirstConnect, pingInterval, …) so the
// container ships with the same hygiene as the *-api services.
//
// Risk: a future env knob added to `natsConnectionDefaults()` in platform
// won't auto-propagate to the agent-runtime files. This script makes the
// drift detectable at CI time instead of waiting for a prod incident.
//
// Strategy: pure source-text scan — no NATS install, no test runner. Read
// each agent-runtime file's `connect({…})` literal, extract the set of
// option names, and compare to the required set we hard-code here.
//
// Run:  pnpm run check:agent-runtime-nats-drift

import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

// The set of NATS connect options the in-container files MUST inline. Drawn
// from packages/platform/src/config/poolConfig.ts `natsConnectionDefaults()`.
// When platform adds/renames a knob, add it here too — that's intentional;
// the assertion is "container files mirror platform defaults".
const REQUIRED_INLINE_OPTIONS = new Set([
  'reconnect',
  'maxReconnectAttempts',
  'reconnectTimeWait',
  'reconnectJitter',
  'pingInterval',
  'maxPingOut',
  'noEcho',
  'waitOnFirstConnect',
]);

// Files that contain an inline `connect({…})` call and need the full set.
// timeout is per-callsite naming so we don't enforce it here.
// (persistent-daemon.ts retired in SANDBOX-MEMORY-DIET Phase 1, 2026-05-30 —
// registry heartbeat + JWT renewal moved into agent-worker.ts which is already
// listed below; agent-worker.ts already inlines the full NATS option set.)
const TARGET_FILES = [
  'agent-runtime/agent-worker/src/agent-worker.ts',
  'agent-runtime/mcp-agent-server/src/index.ts',
];

const errors = [];

for (const rel of TARGET_FILES) {
  const path = resolve(ROOT, rel);
  if (!existsSync(path)) {
    errors.push(`${rel}: file missing (was it renamed? update REQUIRED_INLINE_OPTIONS or TARGET_FILES)`);
    continue;
  }
  const src = readFileSync(path, 'utf8');

  // Find each `connect({ ... })` block — naive bracket scan from `connect(` to
  // the next balanced `})`. There are ≤2 such calls per file in practice; the
  // O(n) scan is fine.
  const callRegex = /connect\(\s*\{/g;
  let m;
  let foundAny = false;
  while ((m = callRegex.exec(src)) !== null) {
    const start = m.index + m[0].length - 1; // points at the `{`
    // Walk forward, balancing braces, to find the matching `}`.
    let depth = 0;
    let end = -1;
    for (let i = start; i < src.length; i++) {
      const c = src[i];
      if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end === -1) {
      errors.push(`${rel}: unbalanced \`connect({\` near offset ${m.index}`);
      continue;
    }
    foundAny = true;
    const body = src.slice(start, end + 1);
    const presentOptions = new Set();
    // Pull every top-level `name:` key. Comments inside the body are ignored
    // by the regex's `\b` boundary.
    const keyRegex = /(?:^|[\s,{])(\w+)\s*:/g;
    let k;
    while ((k = keyRegex.exec(body)) !== null) {
      presentOptions.add(k[1]);
    }
    const missing = [...REQUIRED_INLINE_OPTIONS].filter((opt) => !presentOptions.has(opt));
    if (missing.length > 0) {
      errors.push(`${rel}: connect({...}) at offset ${m.index} is MISSING required SOTA options: ${missing.join(', ')}`);
    }
  }
  if (!foundAny) {
    errors.push(`${rel}: no \`connect({\` call found — drift detector cannot verify`);
  }
}

if (errors.length > 0) {
  console.error('❌ agent-runtime NATS drift detected:');
  for (const e of errors) console.error('  • ' + e);
  console.error('');
  console.error('Each agent-runtime connect({...}) call MUST inline every option in');
  console.error('REQUIRED_INLINE_OPTIONS so the container ships with the same SOTA');
  console.error('hygiene as @nomik/platform `natsConnectionDefaults()`.');
  process.exit(1);
}

console.log(`✅ agent-runtime NATS drift OK — ${TARGET_FILES.length} files inline all ${REQUIRED_INLINE_OPTIONS.size} required options.`);
process.exit(0);
