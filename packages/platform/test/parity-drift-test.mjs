#!/usr/bin/env node
// WS7 §2.2 + §8 — parity-drift CI gate.
//
// Closes the "Parity holds: no UI-only admin action lacks a Nomik tool"
// acceptance bullet (§10) structurally: every UI-projected primitive in the
// @nomik/platform/capabilities registry must have at least one consumer in
// apps/*-web/src/**. A new webapp mutation added without a registry entry
// is the parity-drift class the Oracle's "operator parity" promise depends
// on — this test catches the class before it ships.
//
// Mechanism:
//   1. Enumerate PRIMITIVES with `surface: ['ui']` (or no `surface` =
//      defaults to all surfaces, which includes ui).
//   2. For each, grep apps/workspace-web/src (the single user-facing app) for
//      the bare id string (e.g. 'agent.create', 'member.invite'). At least one
//      match required.
//   3. PARITY_DRIFT_ALLOWLIST.txt covers UI-projected primitives that don't
//      have a webapp surface yet (e.g. squad.* land before the squad UI page
//      catches up). Allowlist entries MUST cite a reason — empty reasons
//      fail the test.
//
// Adding a new UI primitive: register it in PRIMITIVES → either reference
// it from a webapp file, OR add a `<id>  <reason>` line to the allowlist.
// Removing the allowlist entry forces the consumer wiring; the test fails
// fast on drift either way.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRIMITIVES } from '../dist/capabilities/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..', '..');
const WEB_ROOTS = [
  join(REPO, 'apps', 'workspace-web', 'src')
];
const ALLOWLIST_PATH = join(HERE, 'parity-drift-allowlist.txt');

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

/** Walk a dir tree; return absolute paths of *.ts / *.tsx / *.js / *.jsx /
 *  *.mjs files (the UI's source set). */
function walk(dir) {
  const out = [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      // Skip node_modules + build outputs + storybook caches.
      if (e.name === 'node_modules' || e.name === 'dist' || e.name === '.next' || e.name === '.vite') continue;
      out.push(...walk(p));
    } else if (/\.(tsx?|jsx?|mjs)$/.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

/** Slurp every UI file's contents into a single string for substring search.
 *  ~1MB of source for two apps; cheap to scan in memory. */
function slurpUiSources() {
  let blob = '';
  for (const root of WEB_ROOTS) {
    for (const f of walk(root)) {
      try { blob += readFileSync(f, 'utf8') + '\n'; } catch { /* skip unreadable */ }
    }
  }
  return blob;
}

/** Read the allowlist as a map of primitiveId → reason. Lines starting with
 *  `#` or empty are skipped. Format: `<id><whitespace><reason>`. */
function loadAllowlist() {
  let raw = '';
  try { raw = readFileSync(ALLOWLIST_PATH, 'utf8'); } catch { return new Map(); }
  const out = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^(\S+)\s+(.+)$/);
    if (!m) continue;
    out.set(m[1], m[2]);
  }
  return out;
}

console.log('── WS7 §2.2 parity-drift gate ──────────────────────────────────');
console.log(`Scanning ${WEB_ROOTS.length} webapp source roots…`);

const blob = slurpUiSources();
const allowlist = loadAllowlist();

// Every UI-surface primitive (explicit or default — primitive without
// `surface` defaults to ALL surfaces, which includes ui).
const uiPrimitives = Object.entries(PRIMITIVES)
  .filter(([, meta]) => !meta.surface || meta.surface.includes('ui'))
  .map(([id]) => id);

console.log(`${uiPrimitives.length} primitives are projected to the UI surface.`);

const offenders = [];
const allowlistHits = [];
for (const id of uiPrimitives) {
  // Grep for the bare id (surrounded by quote or non-word char). Substring
  // match is sufficient — the id is `<domain>.<verb>`, distinctive enough
  // that a chance match in unrelated UI text is implausible.
  const hit = blob.includes(`'${id}'`)
           || blob.includes(`"${id}"`)
           || blob.includes('`' + id + '`')
           || blob.includes(id + '"')
           || blob.includes(id + "'");
  if (hit) continue;
  if (allowlist.has(id)) {
    allowlistHits.push({ id, reason: allowlist.get(id) });
    continue;
  }
  offenders.push(id);
}

check(
  `every UI primitive has a webapp consumer (drifted: ${offenders.length === 0 ? 'none' : offenders.join(', ')})`,
  offenders.length === 0,
  offenders.length
    ? `add a useCapability('${offenders[0]}') reference in apps/*-web/src, OR add an allowlist entry to packages/platform/test/parity-drift-allowlist.txt with a reason`
    : ''
);

// Surface allowlist hits so the operator sees them — not a failure, but a
// reminder that these primitives are still un-wired.
if (allowlistHits.length > 0) {
  console.log(`\nℹ️  ${allowlistHits.length} primitive(s) currently allowlisted (no UI consumer yet):`);
  for (const { id, reason } of allowlistHits) console.log(`     • ${id} — ${reason}`);
}

// Allowlist entries that point at primitives no longer in the registry
// (e.g. someone deleted a primitive but forgot to clean the allowlist).
const stale = [...allowlist.keys()].filter((id) => !(id in PRIMITIVES));
check(
  `every allowlist entry corresponds to a real primitive (stale: ${stale.length === 0 ? 'none' : stale.join(', ')})`,
  stale.length === 0,
  stale.length ? `remove these from parity-drift-allowlist.txt — the primitives are gone from the registry` : ''
);

if (failures > 0) {
  console.error(`\n❌ parity drift FAILED: ${failures} assertion(s) did not hold`);
  process.exit(1);
}
console.log(`\n✅ parity holds: ${uiPrimitives.length - allowlistHits.length} primitives wired, ${allowlistHits.length} allowlisted`);
