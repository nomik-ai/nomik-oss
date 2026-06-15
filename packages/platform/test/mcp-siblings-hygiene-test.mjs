#!/usr/bin/env node
// MCP siblings hygiene gate — locks the POST-DIET (2026-06-01) sandbox MCP discipline.
//
// History: pre-diet, the sandbox ran three sibling MCP servers — mcp-shell-server and
// mcp-skills-server (plain-JS, stateless, zero-dep) next to mcp-agent-server (the
// principal-coupled routing server). The diet refactor (P7a cf6570ca, P7b 2b3c1c69)
// COLLAPSED the two stateless siblings into the agent-worker via InMemoryTransport
// (agent-worker/src/mcp/inMemoryShell.ts + inMemorySkills.ts, wired from engineHost.ts
// and engines/mcp.ts), and the service convergence made mcp-agent-server a built TS
// package (tsup → dist/index.cjs). This gate locks that world:
//
//   1. The collapse is PERMANENT — the old sibling dirs must not be resurrected as
//      runnable packages (no package.json / index.js / src/). An absent dir is fine;
//      a new standalone server there is a regression.
//   2. The in-worker replacements EXIST, are WIRED (imported outside their own dir),
//      and carry the old stateless discipline forward: no principal-env coupling
//      (OPERATOR_USER_ID / OPERATOR_NAME / WORKSPACE_ID) and no collision-prone
//      static fallback on identity envs.
//   3. mcp-agent-server is a built TS package BY DESIGN (main: dist/index.cjs,
//      build: tsup, src/ present) and still refuses to boot without the full
//      principal envelope — the strict-read + throw in src/index.ts.
//
// Source-shape only — no broker, no docker. Runtime coverage for mcp-agent-server
// lives in its own verify-*.mjs scripts; the in-memory servers are covered by the
// agent-worker test suite.
//
// Usage: pnpm --filter @nomik/platform run test:mcp-siblings-hygiene

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');

// Collapsed siblings — must stay in-worker; their replacements must hold the line.
const COLLAPSED = [
  {
    name: 'mcp-shell-server',
    dir: 'agent-runtime/mcp-shell-server',
    replacement: 'agent-runtime/agent-worker/src/mcp/inMemoryShell.ts',
  },
  {
    name: 'mcp-skills-server',
    dir: 'agent-runtime/mcp-skills-server',
    replacement: 'agent-runtime/agent-worker/src/mcp/inMemorySkills.ts',
  },
];

// Routing server — MUST require the principal strictly.
const PRINCIPAL = { name: 'mcp-agent-server', dir: 'agent-runtime/mcp-agent-server' };

const failures = [];
const ok = (msg) => console.log('  ✓', msg);
const bad = (msg) => { failures.push(msg); console.error('  ✗', msg); };

// Identity envs whose value must never fall back to a static literal — a fixed
// fallback means two sandboxes silently share an identity (the WS-ISO collision
// class). A random fallback (e.g. `|| uuidv4()`) is fine; a literal is not.
const ID_NAMES = '(AGENT_ID|USER_ID|OPERATOR_USER_ID|OPERATOR_NAME|WORKSPACE_ID|PRINCIPAL_[A-Z_]+)';
const STATIC_FALLBACK = new RegExp(
  `process\\.env\\.${ID_NAMES}\\s*(\\|\\||\\?\\?)\\s*['"\`]`,
  'g'
);

// ---------------------------------------------------------------------------
// 1. Collapsed siblings: the old dirs must stay non-runnable.
// ---------------------------------------------------------------------------
function assertStaysCollapsed(srv) {
  const resurrection = ['package.json', 'index.js', 'src'].filter((p) =>
    existsSync(join(REPO, srv.dir, p))
  );
  if (resurrection.length) {
    bad(`${srv.name}: ${srv.dir} must stay collapsed into agent-worker — found ${resurrection.join(', ')} (resurrecting a standalone server reverts diet P7)`);
  } else {
    ok(`${srv.name}: not resurrected as a standalone package`);
  }
}

// ---------------------------------------------------------------------------
// 2. In-worker replacements: exist, wired, and stateless-discipline preserved.
// ---------------------------------------------------------------------------
function assertReplacementExists(srv) {
  if (!existsSync(join(REPO, srv.replacement))) {
    bad(`${srv.name}: in-worker replacement missing (${srv.replacement})`);
    return false;
  }
  ok(`${srv.name}: in-worker replacement present (${srv.replacement})`);
  return true;
}

function assertReplacementWired(srv) {
  // The module must be imported from OUTSIDE agent-worker/src/mcp/ — an orphaned
  // replacement means the collapse silently lost the capability.
  const base = srv.replacement.split('/').pop().replace(/\.ts$/, '');
  let hits = '';
  try {
    hits = execFileSync(
      'grep',
      ['-rl', '--include=*.ts', base, join(REPO, 'agent-runtime/agent-worker/src')],
      { encoding: 'utf8' }
    );
  } catch {
    // grep exits 1 on zero matches — hits stays ''
  }
  const importers = hits.split('\n').filter((f) => f && !f.includes('/mcp/inMemory'));
  if (importers.length === 0) {
    bad(`${srv.name}: replacement ${base} is not wired anywhere in agent-worker/src (orphaned module)`);
  } else {
    ok(`${srv.name}: replacement wired (${importers.length} import site${importers.length === 1 ? '' : 's'})`);
  }
}

function assertReplacementStateless(srv) {
  const src = readFileSync(join(REPO, srv.replacement), 'utf8');
  const banned = ['OPERATOR_USER_ID', 'OPERATOR_NAME', 'WORKSPACE_ID'].filter((n) =>
    new RegExp(`process\\.env\\.${n}\\b`).test(src)
  );
  if (banned.length) {
    bad(`${srv.name}: replacement must stay principal-free (found: ${banned.join(', ')}) — principal coupling is mcp-agent-server's job`);
  } else {
    ok(`${srv.name}: replacement has no principal-env coupling`);
  }
  STATIC_FALLBACK.lastIndex = 0;
  const fallbacks = src.match(STATIC_FALLBACK) ?? [];
  if (fallbacks.length) {
    bad(`${srv.name}: collision-prone static identity fallback in replacement: ${fallbacks.join(' · ')}`);
  } else {
    ok(`${srv.name}: no collision-prone identity fallbacks`);
  }
}

// ---------------------------------------------------------------------------
// 3. mcp-agent-server: built TS package, strict principal envelope.
// ---------------------------------------------------------------------------
function assertBuiltPackageShape(srv) {
  const pkgPath = join(REPO, srv.dir, 'package.json');
  if (!existsSync(pkgPath)) { bad(`${srv.name}: package.json missing`); return; }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (pkg.main !== 'dist/index.cjs') {
    bad(`${srv.name}: package.json main must be "dist/index.cjs" (built TS package by design), got: ${pkg.main}`);
  } else {
    ok(`${srv.name}: main → dist/index.cjs`);
  }
  if (!/\btsup\b/.test(pkg.scripts?.build ?? '')) {
    bad(`${srv.name}: scripts.build must invoke tsup, got: ${pkg.scripts?.build}`);
  } else {
    ok(`${srv.name}: builds with tsup`);
  }
  if (!existsSync(join(REPO, srv.dir, 'src', 'index.ts'))) {
    bad(`${srv.name}: src/index.ts missing`);
  } else {
    ok(`${srv.name}: src/index.ts present`);
  }
}

function assertRequiresPrincipal(srv) {
  const indexPath = join(REPO, srv.dir, 'src', 'index.ts');
  if (!existsSync(indexPath)) return; // already reported by assertBuiltPackageShape
  const src = readFileSync(indexPath, 'utf8');
  const required = ['OPERATOR_USER_ID', 'OPERATOR_NAME', 'WORKSPACE_ID'];
  const missing = required.filter((n) => !new RegExp(`process\\.env\\.${n}\\b`).test(src));
  if (missing.length) {
    bad(`${srv.name}: routing server MUST read principal env strictly (missing: ${missing.join(', ')})`);
  } else {
    ok(`${srv.name}: reads all 3 principal envs`);
  }
  if (!/throw new Error\([^)]*OPERATOR_USER_ID[^)]*\)/.test(src)) {
    bad(`${srv.name}: must refuse to boot without principal (throw on missing OPERATOR_USER_ID)`);
  } else {
    ok(`${srv.name}: refuses to boot without principal`);
  }
}

// ---------------------------------------------------------------------------

console.log('MCP siblings hygiene gate (post-diet discipline):');
console.log('');
console.log('Collapsed siblings (in-worker via InMemoryTransport since diet P7):');
for (const srv of COLLAPSED) {
  console.log(`[${srv.name}]`);
  assertStaysCollapsed(srv);
  if (assertReplacementExists(srv)) {
    assertReplacementWired(srv);
    assertReplacementStateless(srv);
  }
}
console.log('');
console.log('Routing server (principal-required, built TS package by design):');
console.log(`[${PRINCIPAL.name}]`);
assertBuiltPackageShape(PRINCIPAL);
assertRequiresPrincipal(PRINCIPAL);

console.log('');
if (failures.length) {
  console.error(`❌ MCP siblings hygiene FAILED (${failures.length} issue${failures.length === 1 ? '' : 's'})`);
  process.exit(1);
}
console.log('✅ MCP siblings hygiene holds');
