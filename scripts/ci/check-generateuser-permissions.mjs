#!/usr/bin/env node
// AUDIT-3 regression guard (WORKFLOW-RUNNER-NATS-ISOLATION §14).
//
// Every runtime `generateUser(...)` MUST pass a `permissions:` option so the
// minted NATS user is least-privilege, not full-account. This guard scans all
// non-test source under services/*/src + packages/*/src, finds each
// generateUser(...) CALL (not the definition), and fails the build if any call
// omits `permissions:` in its argument span.
//
// Rationale: before this gate, all 9 call sites minted full-account users — an
// agent sandbox's NATS user could pub/sub any subject in its workspace account.
// See docs/specs/WORKFLOW-RUNNER-NATS-ISOLATION-AUDIT.md §2.
//
// Run: node scripts/check-generateuser-permissions.mjs  (or pnpm run test:generateuser-permissions)

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOTS = ['services', 'packages'];
const SKIP_DIR = new Set(['node_modules', 'dist', 'test', 'tests', '__tests__']);
const isTestFile = (f) => /\.(test|spec)\.(ts|mjs)$/.test(f) || /-test\.(ts|mjs)$/.test(f);
const isScannable = (f) => (f.endsWith('.ts') || f.endsWith('.mjs')) && !isTestFile(f);

function* walk(dir) {
  let entries;
  try { entries = readdirSync(dir); } catch { return; }
  for (const name of entries) {
    const full = join(dir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) {
      if (SKIP_DIR.has(name)) continue;
      yield* walk(full);
    } else if (isScannable(name)) {
      yield full;
    }
  }
}

/** Return the [start,end) span of the balanced (...) that begins at `open`. */
function balancedSpan(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return [open, i + 1]; }
  }
  return [open, src.length];
}

const violations = [];
const callRe = /(\bfunction\s+)?generateUser\s*\(/g;

for (const root of ROOTS) {
  for (const file of walk(join(process.cwd(), root))) {
    const src = readFileSync(file, 'utf8');
    callRe.lastIndex = 0;
    let m;
    while ((m = callRe.exec(src)) !== null) {
      if (m[1]) continue; // `function generateUser(` — the definition, not a call
      const open = callRe.lastIndex - 1; // index of '('
      const [s, e] = balancedSpan(src, open);
      const args = src.slice(s, e);
      // Skip empty-arg matches — those are the literal text `generateUser()`
      // inside error-message strings, not real calls (a real call always passes
      // accountSeed + principalId).
      if (/^\(\s*\)$/.test(args)) continue;
      if (!/\bpermissions\s*:/.test(args)) {
        const line = src.slice(0, m.index).split('\n').length;
        violations.push(`${file.replace(process.cwd() + '/', '')}:${line}`);
      }
    }
  }
}

if (violations.length > 0) {
  console.error('❌ generateUser() called without least-privilege `permissions:` (AUDIT-3):');
  for (const v of violations) console.error(`   - ${v}`);
  console.error('\nEvery runtime generateUser() must scope permissions (e.g. workspaceScopedUserPermissions / systemClaimsUserPermissions / an explicit set).');
  console.error('See docs/specs/WORKFLOW-RUNNER-NATS-ISOLATION-AUDIT.md §2.');
  process.exit(1);
}

console.log('✅ generateUser permissions guard: all runtime call sites scope `permissions:`');
