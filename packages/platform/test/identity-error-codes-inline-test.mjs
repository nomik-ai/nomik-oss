#!/usr/bin/env node
// Phase C — forbidden-pattern grep gate (docs/specs/IDENTITY-UNIFICATION.md §6.1).
//
// Asserts no controller passes an inline string literal as the `code` argument
// to ApiResponse / problem(...) emissions for identity 401/403 responses. Every
// code MUST come from packages/platform/src/http/ErrorCodes via the
// IDENTITY_ERROR_CODES enum. Inline strings silently break the contract that
// the MCP dispatcher relies on.
//
// Mirrors the existing test:operator-id-purge / test:provider-key-purge style
// (pre-existing CI greps that fail on forbidden source patterns).
//
// Run: node --test test/identity-error-codes-inline-test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { ALL_ERROR_CODES } from '@nomik/platform';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(__filename), '..', '..', '..');
const SERVICES_DIR = resolve(REPO_ROOT, 'services');

function grep(pattern) {
  try {
    const out = execFileSync('grep', ['-rn', '-E', pattern, SERVICES_DIR, '--include=*.ts'], {
      encoding: 'utf8',
    });
    return out.split('\n').filter(Boolean);
  } catch (err) {
    if (err.status === 1) return []; // no match
    throw err;
  }
}

test('every identity error code in source comes from the catalog (no inline literals)', () => {
  // Find every call site that passes a string literal in the `code` position
  // of problem-detail emissions. The catalog values look like snake_case so
  // we grep for the IDENTITY_ERROR_CODES import + cross-check every literal
  // used near the emission helpers.
  //
  // The signal we care about: someone writing
  //     problem(res, 403, 'forbidden', 'Forbidden', 'msg', 'agent_forbidden')
  // instead of
  //     problem(res, 403, 'forbidden', 'Forbidden', 'msg', IDENTITY_ERROR_CODES.AGENT_FORBIDDEN)
  //
  // Approach: any controller that emits a 401/403 via `problem(` or
  // `ApiResponse.forbiddenProblem(` MUST either import IDENTITY_ERROR_CODES
  // or be on the exempt list (controllers that don't yet emit codes — those
  // are tracked by Phase B/C progress).

  const inlineLiteralPattern = `["'](${ALL_ERROR_CODES.join('|')})["']`;
  const hits = grep(inlineLiteralPattern);

  // Filter out matches that are ACTUALLY the catalog itself or the test files.
  const offending = hits.filter((line) => {
    if (line.includes('/test/')) return false;
    if (line.includes('IDENTITY_ERROR_CODES')) return false; // accessing the enum is fine
    if (line.includes('ErrorCodes.ts')) return false; // the catalog definition
    // Comments aren't emissions — the gate is about controllers passing string
    // literals where they should pass IDENTITY_ERROR_CODES.<NAME>. A doc
    // comment that quotes a code name (e.g. describing a 3rd-party payload
    // field that HAPPENS to share the spelling) is not a contract violation.
    // Match `path:lineno:<comment>` shape from grep -n output.
    const codeAfterLineno = line.replace(/^[^:]+:\d+:\s*/, '');
    if (codeAfterLineno.startsWith('//') || codeAfterLineno.startsWith('*')) return false;
    return true;
  });

  if (offending.length > 0) {
    const lines = [
      `Found inline identity-code string literal(s) — must use IDENTITY_ERROR_CODES.<NAME> from @nomik/platform:`,
      ...offending.map((h) => `  ${h}`),
      '',
      'See docs/specs/IDENTITY-UNIFICATION.md §1.5 + D-IDU-3.',
    ];
    assert.fail(lines.join('\n'));
  }
});
