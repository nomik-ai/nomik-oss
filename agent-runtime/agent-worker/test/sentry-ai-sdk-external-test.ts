// AI-SDK-external CI gate (D-SEN-12, SENTRY-INTEGRATION.md §19.1).
//
// The silent failure mode: if @anthropic-ai/sdk / openai / @google/genai get accidentally
// inlined into dist/agent-worker.cjs (e.g. someone changes tsup.config.ts external to be a
// passlist instead of a denylist), Sentry's require-in-the-middle hooks can't patch them
// at module-load time. Result: Sentry.init succeeds, tracesSampler honored, AI Agents
// dashboard stays empty. No error fires. Three weeks later you notice no spans are recorded.
//
// This gate runs as part of the worker test suite. If the bundle is correct, each AI SDK
// appears as `require('<pkg>')` (external resolution at runtime) and NONE of the SDK's
// internal source markers appear in the bundle.

import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const BUNDLE = join(__dirname, '..', 'dist', 'agent-worker.cjs');

// Build the bundle first if it's missing or stale (>5 min old). The bundle is the test
// subject — without it, the test is meaningless.
test('agent-worker.cjs bundle exists (run pnpm build if missing)', () => {
  assert.ok(existsSync(BUNDLE), `Bundle missing: ${BUNDLE} — run \`pnpm build\` first`);
  const ageMs = Date.now() - statSync(BUNDLE).mtimeMs;
  if (ageMs > 5 * 60_000) {
    console.warn(`[sentry-ai-sdk-external] WARNING: bundle is ${Math.round(ageMs / 60_000)}min old — consider rebuilding`);
  }
});

const EXTERNAL_PACKAGES = [
  '@sentry/node',
  '@anthropic-ai/sdk',
  'openai',
  '@google/genai',
];

for (const pkg of EXTERNAL_PACKAGES) {
  test(`${pkg} is external (require call) in agent-worker.cjs — D-SEN-12`, () => {
    const bundle = readFileSync(BUNDLE, 'utf8');
    // tsup emits external imports as `require('pkg-name')` (single or double quotes depending
    // on the esbuild output mode). Inlined modules would have the SDK's source code in the
    // bundle, and NO require() call for that exact package name.
    const escaped = pkg.replace(/[/]/g, '\\/').replace(/-/g, '\\-');
    const requirePattern = new RegExp(`require\\(\\s*['"\\\`]${escaped}['"\\\`]\\s*\\)`);
    assert.match(bundle, requirePattern, `${pkg} should appear as require('${pkg}') — bundle external is broken`);
    // Inlined-package canary: if the SDK's internal source-file paths leak into the bundle,
    // it's NOT externalized. ~150KB+ of internal file-path comments would appear.
    const pnpmDirSegment = pkg.replace(/[/]/g, '+');
    const inlinedMarkerRe = new RegExp(`node_modules/\\.pnpm/${pnpmDirSegment.replace(/[-]/g, '\\-')}@`);
    assert.doesNotMatch(bundle, inlinedMarkerRe, `${pkg} appears to be INLINED — tsup external is broken`);
  });
}
