#!/usr/bin/env node
// Phase C — human-only-enforcement gate (docs/specs/IDENTITY-UNIFICATION.md §6.1).
//
// Asserts that every PRIMITIVES[k] flagged `humanOnly: true` in
// packages/platform/src/capabilities has at least one enforcement site in
// the services tree. An enforcement site is either:
//   (a) a route mounts primitiveTag('<primitive.id>') — declarative attestation
//   (b) a controller body calls can(principal, '<primitive.id>', ...) — runtime
//
// Without this gate, a future contributor can add `humanOnly: true` to a
// primitive in capabilities/ but forget to wire enforcement on the route, and
// the primitive's contract is silently inert. CI fails the build instead.
//
// Pure file-based scan — no DB, no TS compile. Greps `services/**/*.ts` for
// the two patterns. Robust to formatting because the primitive id is the
// literal string argument; rg pattern + boundary regex catches it.
//
// Run: node --test test/human-only-enforcement-test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { PRIMITIVES } from '@nomik/platform';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(__filename), '..', '..', '..');
const SERVICES_DIR = resolve(REPO_ROOT, 'services');

function grep(pattern) {
  try {
    const out = execFileSync('grep', ['-rln', '-E', pattern, SERVICES_DIR, '--include=*.ts'], {
      encoding: 'utf8',
    });
    return out.split('\n').filter(Boolean);
  } catch (err) {
    if (err.status === 1) return []; // grep exit 1 == no match
    throw err;
  }
}

function hasEnforcement(primitiveId) {
  // (a) primitiveTag('<id>') at any route mount
  const tagPattern = `primitiveTag\\(['"]${primitiveId.replace(/\./g, '\\.')}['"]\\)`;
  const tagHits = grep(tagPattern);
  if (tagHits.length > 0) return { kind: 'primitiveTag', sites: tagHits };

  // (b) can(...primitiveId...) — looser pattern; the primitive id appears as
  // a literal string argument near a can( call. Greps for both within a
  // small window — accept any file that mentions both.
  const canHits = grep(`can\\(.*['"]${primitiveId.replace(/\./g, '\\.')}['"]`);
  if (canHits.length > 0) return { kind: 'can()', sites: canHits };

  return null;
}

// Documented deferrals. Each entry MUST cite an issue or spec line that
// retires it. Adding to this list without a citation will be flagged in
// code review — the deferral is the loud version of TODO, not a hide.
const DEFERRED_ENFORCEMENT = {
  // approval.resolve is currently enforced inside runtime-api's NATS approval
  // gateway + AgentMessagingController (websocket path). The HTTP resolve
  // endpoint (and its primitiveTag mount) ships with WS11's approval engine —
  // tracked in docs/specs/IDENTITY-UNIFICATION.md §10 (out of scope for the
  // initial migration; the websocket path already 403s agents via session-
  // identity binding).
  'approval.resolve': 'docs/specs/IDENTITY-UNIFICATION.md §10 — WS11 approval HTTP route',
};

test('humanOnly primitives all have runtime enforcement (route primitiveTag OR controller can())', () => {
  const humanOnlyPrimitives = Object.entries(PRIMITIVES)
    .filter(([, meta]) => meta && meta.humanOnly === true)
    .map(([id]) => id);

  assert.ok(humanOnlyPrimitives.length > 0, 'PRIMITIVES catalog must declare at least one humanOnly entry');

  const missing = [];
  const deferred = [];
  const found = [];
  for (const primitiveId of humanOnlyPrimitives) {
    const enforcement = hasEnforcement(primitiveId);
    if (enforcement) {
      found.push({ id: primitiveId, kind: enforcement.kind, count: enforcement.sites.length });
    } else if (DEFERRED_ENFORCEMENT[primitiveId]) {
      deferred.push({ id: primitiveId, reason: DEFERRED_ENFORCEMENT[primitiveId] });
    } else {
      missing.push(primitiveId);
    }
  }

  if (missing.length > 0) {
    const lines = [
      `Missing enforcement for humanOnly primitive(s): ${missing.join(', ')}`,
      '',
      'Each humanOnly primitive declared in packages/platform/src/capabilities must',
      'have at least one runtime enforcement site in services/. Either:',
      `  (a) mount primitiveTag('<primitive.id>') on the route in services/<svc>/.../routes/`,
      `  (b) call can(principal, '<primitive.id>', ctx) in the controller body`,
      '',
      'See docs/specs/IDENTITY-UNIFICATION.md §6.1 (test:human-only-enforcement).',
    ];
    assert.fail(lines.join('\n'));
  }

  // Diagnostic — log the enforcement table so reviewers can see which
  // primitive is enforced where.
  for (const f of found) {
    // eslint-disable-next-line no-console
    console.log(`  ✅ ${f.id} — via ${f.kind} (${f.count} site${f.count === 1 ? '' : 's'})`);
  }
  for (const d of deferred) {
    // eslint-disable-next-line no-console
    console.log(`  ⚠ DEFERRED ${d.id} — ${d.reason}`);
  }
});
