#!/usr/bin/env node
// Phase A — ErrorCodes catalog contract test (docs/specs/IDENTITY-UNIFICATION.md §1.5).
// Pure — no DB, no HTTP. Locks the 10-code catalog so every problem-details
// emission across the identity stack picks from this enum (not inline strings).
// Forbidden-pattern grep (test:identity-error-codes, Phase C) enforces no inline
// codes at call sites; this test enforces the catalog's shape.
//
// Run: node --test test/identity-error-codes-test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  IDENTITY_ERROR_CODES,
  ALL_ERROR_CODES,
  isErrorCode,
  ApiResponse,
} from '@nomik/platform';

test('IDENTITY_ERROR_CODES: catalog exposes all 24 documented codes', () => {
  const expected = [
    'auth_required',
    'token_revoked',
    'workspace_required',
    'workspace_mismatch',
    'not_a_member',
    'role_insufficient',
    'agent_forbidden',
    'capability_missing',
    'human_only_primitive',
    'workspace_inactive',
    // next-UX P1 (spaces) — 409 personal-space membership immutability.
    'workspace_personal_immutable',
    // ACTION-APPROVAL-GATE — 202 hold (D-AG-5).
    'approval_required',
    // WS5 voice (WS5-voice-agents.md §20 + §4.2).
    'voice_no_outbound_trunk',
    'voice_livekit_unconfigured',
    // WS-SSO-V1 — Google + GitHub OAuth at sign-in/up (WS-SSO-V1-GOOGLE-GITHUB.md §9).
    'provider_not_enabled',
    'invalid_return_to',
    'oauth_state_invalid',
    'oauth_provider_error',
    'idp_email_unverified',
    'email_requires_password_link',
    'provider_already_linked',
    'last_auth_method',
    'state_store_unavailable',
    // Open-core edition gate (CONSOLE-WORKSPACE-UNIFICATION.md §5) — assertCloudOnly().
    'edition_cloud_only',
  ];
  const actual = Object.values(IDENTITY_ERROR_CODES).sort();
  assert.deepEqual(actual, expected.sort(), 'every code must be in the catalog');
  assert.equal(actual.length, 24, 'catalog must contain exactly 24 codes (frozen — additions are PRs)');
});

test('ALL_ERROR_CODES: matches values + is frozen', () => {
  assert.equal(ALL_ERROR_CODES.length, 24);
  assert.throws(() => {
    // @ts-expect-error — runtime freeze check
    ALL_ERROR_CODES.push('rogue');
  }, /read only|frozen|extensible/i);
});

test('isErrorCode: type guard accepts catalog values + rejects others', () => {
  assert.equal(isErrorCode('auth_required'), true);
  assert.equal(isErrorCode('agent_forbidden'), true);
  assert.equal(isErrorCode('capability_missing'), true);
  assert.equal(isErrorCode('unknown_code'), false);
  assert.equal(isErrorCode(''), false);
  assert.equal(isErrorCode(null), false);
  assert.equal(isErrorCode(undefined), false);
  assert.equal(isErrorCode(42), false);
});

test('ApiResponse.problemDetails: carries the machine code through', () => {
  const body = ApiResponse.problemDetails(
    'forbidden',
    'Forbidden',
    403,
    'agent cannot do this',
    '/v1/foo',
    { code: 'agent_forbidden' },
  );
  assert.equal(body.code, 'agent_forbidden', 'code must round-trip onto the response body');
  assert.equal(body.status, 403);
  assert.equal(body.detail, 'agent cannot do this');
  // RFC 9457 `type` field stays the URL the dispatcher's prompt instruction
  // can ignore — `code` is the parseable identifier.
  assert.match(body.type, /\/problems\/forbidden$/);
});

test('ApiResponse.authenticationProblem: default code is auth_required, override flows through', () => {
  const def = ApiResponse.authenticationProblem('/v1/foo');
  assert.equal(def.code, 'auth_required');
  assert.equal(def.status, 401);

  const revoked = ApiResponse.authenticationProblem('/v1/foo', undefined, 'token_revoked');
  assert.equal(revoked.code, 'token_revoked');
  assert.equal(revoked.status, 401);
});

test('ApiResponse.forbiddenProblem: code is an explicit, mandatory parameter for new emissions', () => {
  const body = ApiResponse.forbiddenProblem('nope', '/v1/foo', undefined, 'agent_forbidden');
  assert.equal(body.code, 'agent_forbidden');
  assert.equal(body.status, 403);

  // Back-compat: existing call sites without code still produce a valid envelope
  // (code absent — Phase B/C migrates each emission to pass one).
  const legacy = ApiResponse.forbiddenProblem('nope', '/v1/foo');
  assert.equal(legacy.code, undefined);
  assert.equal(legacy.status, 403);
});

test('Every catalog code has an emission site in source (no vestigial enum values)', async () => {
  // Locks the spec's promise (§1.5): every IDENTITY_ERROR_CODES value carries
  // semantic weight. A code with zero emission sites is dead enum noise.
  // This is the "every abstraction has callers" doctrine §6 item applied to
  // the catalog itself.
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { dirname, resolve } = await import('node:path');
  const __filename = fileURLToPath(import.meta.url);
  const repoRoot = resolve(dirname(__filename), '..', '..', '..');
  const missing = [];
  for (const code of ALL_ERROR_CODES) {
    // Each code must appear somewhere outside the catalog file + tests as a
    // string literal or IDENTITY_ERROR_CODES.<CONST> reference. We grep
    // services/ + packages/platform/src/ for the value.
    let hits = 0;
    try {
      // Match the snake_case literal ('token_revoked'), the ERROR_CODES.TOKEN_REVOKED /
      // IDENTITY_ERROR_CODES.TOKEN_REVOKED enum access, OR the UPPER_SNAKE string form
      // ('OAUTH_STATE_INVALID'). The SSO stack emits via SSOError('OAUTH_STATE_INVALID') +
      // errorRedirect(code).toLowerCase() (WS-SSO-V1-GOOGLE-GITHUB.md §9), so the catalog
      // VALUE is produced from the UPPER key string — a real emission site, not the literal.
      const upper = code.toUpperCase();
      const pattern = `["']${code}["']|["']${upper}["']|(IDENTITY_)?ERROR_CODES\\.${upper}`;
      const out = execFileSync('grep', ['-rln', '-E', pattern, `${repoRoot}/services`, `${repoRoot}/packages/platform/src`, '--include=*.ts'], { encoding: 'utf8' });
      hits = out.split('\n').filter((p) => p && !p.endsWith('ErrorCodes.ts') && !p.includes('/test/')).length;
    } catch (e) {
      if (e.status !== 1) throw e;
    }
    if (hits === 0) missing.push(code);
  }
  assert.deepEqual(missing, [], `Codes with 0 emission sites: ${missing.join(', ')}`);
});
