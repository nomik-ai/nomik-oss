#!/usr/bin/env node
// Test-convention hygiene gate — locks the backend test convention documented
// in `standards/TESTING.md` (WS-CONTAINER PR9):
//
//   1. Backend tests live in `<package>/test/`, named `<area>-test.ts`
//      (or `<area>-test.mjs` for legacy `packages/platform/test/` only).
//   2. Frontend tests live co-located under `src/**/*.test.ts` (vitest).
//   3. No `*.test.ts` in backend `services/*/test/` or `packages/*/test/`
//      — that's the frontend pattern and we don't mix.
//   4. No `*-test.mjs` outside `packages/platform/test/` — `.mjs` is legacy.
//
// A new file violating any of these fails CI. Existing files are grandfathered
// (the legacy `packages/platform/test/*.mjs` set is allowed; new mjs is not).
//
// Usage: pnpm --filter @nomik/platform run test:convention-hygiene

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');

// Recursive directory walk. Returns absolute paths.
function walk(dir, results = []) {
  let entries;
  try { entries = readdirSync(dir); } catch { return results; }
  for (const name of entries) {
    if (name === 'node_modules' || name === '.git' || name === 'dist' || name === '.next') continue;
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) walk(p, results);
    else results.push(p);
  }
  return results;
}

const SERVICES_DIR = join(REPO, 'services');
const PACKAGES_DIR = join(REPO, 'packages');
const APPS_DIR = join(REPO, 'apps');
const PLATFORM_TEST_DIR = join(REPO, 'packages', 'platform', 'test');

test('backend services/*/test/ → no `*.test.ts` (must be `*-test.ts`)', () => {
  const violations = [];
  if (!existsSync(SERVICES_DIR)) return;
  for (const svc of readdirSync(SERVICES_DIR)) {
    const testDir = join(SERVICES_DIR, svc, 'test');
    if (!existsSync(testDir)) continue;
    for (const f of walk(testDir)) {
      if (f.endsWith('.test.ts') || f.endsWith('.test.mjs') || f.endsWith('.test.js')) {
        violations.push(f.replace(REPO + '/', ''));
      }
    }
  }
  assert.deepEqual(
    violations, [],
    `Backend tests must follow the \`<area>-test.ts\` pattern (not \`*.test.ts\`). See standards/TESTING.md.\nViolations:\n  ${violations.join('\n  ')}`
  );
});

test('backend packages/*/test/ → no `*.test.ts` (must be `*-test.ts` or `*-test.mjs`)', () => {
  const violations = [];
  if (!existsSync(PACKAGES_DIR)) return;
  for (const pkg of readdirSync(PACKAGES_DIR)) {
    const testDir = join(PACKAGES_DIR, pkg, 'test');
    if (!existsSync(testDir)) continue;
    for (const f of walk(testDir)) {
      if (f.endsWith('.test.ts') || f.endsWith('.test.mjs') || f.endsWith('.test.js')) {
        violations.push(f.replace(REPO + '/', ''));
      }
    }
  }
  assert.deepEqual(
    violations, [],
    `Backend tests must follow the \`<area>-test.ts\` pattern (not \`*.test.ts\`). See standards/TESTING.md.\nViolations:\n  ${violations.join('\n  ')}`
  );
});

test('only `packages/platform/test/` may contain `*-test.mjs` (legacy grandfather)', () => {
  const violations = [];
  for (const root of [SERVICES_DIR, PACKAGES_DIR]) {
    if (!existsSync(root)) continue;
    for (const child of readdirSync(root)) {
      const testDir = join(root, child, 'test');
      if (!existsSync(testDir)) continue;
      // Skip the grandfathered location.
      if (testDir === PLATFORM_TEST_DIR) continue;
      for (const f of walk(testDir)) {
        if (f.endsWith('-test.mjs')) {
          violations.push(f.replace(REPO + '/', ''));
        }
      }
    }
  }
  assert.deepEqual(
    violations, [],
    `*.mjs tests are only allowed in packages/platform/test/ (legacy). New tests use *-test.ts. See standards/TESTING.md.\nViolations:\n  ${violations.join('\n  ')}`
  );
});

test('frontend apps/*-web/ → tests are co-located `*.test.ts` under src/, no `test/` dir at app root', () => {
  const violations = [];
  if (!existsSync(APPS_DIR)) return;
  for (const app of readdirSync(APPS_DIR)) {
    const testDir = join(APPS_DIR, app, 'test');
    if (existsSync(testDir)) {
      // It's a frontend app trying to use the backend pattern.
      violations.push(`${app}/test/ (use co-located src/**/*.test.ts instead)`);
    }
  }
  assert.deepEqual(
    violations, [],
    `Frontend tests are co-located with their source (src/**/*.test.ts), not in a top-level test/ dir. See standards/TESTING.md.\nViolations:\n  ${violations.join('\n  ')}`
  );
});
