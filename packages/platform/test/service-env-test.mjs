#!/usr/bin/env node
// Contract tests for the service env discriminator + fail-fast boot validation.
//
// Proves: APP_ENV resolution (explicit + derived + invalid throws), the
// dev/transition/deployed behaviour matrix, required-var + localhost checks,
// and that the gate is FATAL only in an explicitly-migrated deployed tier.
// See docs/specs/PROVISIONING-LIFECYCLE.md §2.
//
//   pnpm --filter @nomik/platform run test:service-env

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveAppEnv, checkServiceEnv, assertServiceEnv } from '@nomik/platform';

const SPEC = {
  service: 'demo-api',
  vars: [
    { name: 'PLATFORM_VAULT_KEY', requiredInDeployed: true },
    { name: 'WORKSPACES_API_URL', requiredInDeployed: true, noLocalhostInDeployed: true },
  ],
};

test('resolveAppEnv: explicit values', () => {
  assert.deepEqual(resolveAppEnv({ APP_ENV: 'dev' }), { appEnv: 'dev', explicit: true });
  assert.deepEqual(resolveAppEnv({ APP_ENV: 'staging' }), { appEnv: 'staging', explicit: true });
  assert.deepEqual(resolveAppEnv({ APP_ENV: 'production' }), { appEnv: 'production', explicit: true });
  assert.deepEqual(resolveAppEnv({ APP_ENV: 'PROD' }), { appEnv: 'production', explicit: true });
});

test('resolveAppEnv: derived from NODE_ENV when APP_ENV unset (not explicit)', () => {
  assert.deepEqual(resolveAppEnv({}), { appEnv: 'dev', explicit: false });
  assert.deepEqual(resolveAppEnv({ NODE_ENV: 'development' }), { appEnv: 'dev', explicit: false });
  assert.deepEqual(resolveAppEnv({ NODE_ENV: 'production' }), { appEnv: 'production', explicit: false });
});

test('resolveAppEnv: invalid APP_ENV throws (a typo is a real bug)', () => {
  assert.throws(() => resolveAppEnv({ APP_ENV: 'staaging' }), /APP_ENV must be one of/);
});

test('checkServiceEnv: dev skips all checks', () => {
  const r = checkServiceEnv(SPEC, { APP_ENV: 'dev' });
  assert.equal(r.problems.length, 0);
});

test('checkServiceEnv: deployed flags missing required + localhost fallback', () => {
  const r = checkServiceEnv(SPEC, {
    APP_ENV: 'staging',
    WORKSPACES_API_URL: 'http://localhost:3103',
  });
  // PLATFORM_VAULT_KEY missing → 1 problem; WORKSPACES_API_URL localhost → 1 problem
  assert.equal(r.problems.length, 2);
  assert.match(r.problems.join('\n'), /PLATFORM_VAULT_KEY is required/);
  assert.match(r.problems.join('\n'), /points at localhost/);
});

test('checkServiceEnv: deployed passes when everything set to real values', () => {
  const r = checkServiceEnv(SPEC, {
    APP_ENV: 'production',
    PLATFORM_VAULT_KEY: 'a'.repeat(44),
    WORKSPACES_API_URL: 'https://workspaces.nomik.ai',
  });
  assert.equal(r.problems.length, 0);
});

test('assertServiceEnv: FATAL when APP_ENV explicitly set in a deployed tier', () => {
  assert.throws(
    () => assertServiceEnv(SPEC, { env: { APP_ENV: 'staging' } }),
    /refusing to boot[\s\S]*PLATFORM_VAULT_KEY/
  );
});

test('assertServiceEnv: WARN-only (never throws) during transition (APP_ENV unset)', () => {
  const logs = [];
  const r = assertServiceEnv(SPEC, {
    env: { NODE_ENV: 'production' }, // deployed-ish but APP_ENV unset
    log: (m) => logs.push(m),
  });
  assert.equal(r.appEnv, 'production');
  assert.equal(r.explicit, false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /WARN only/);
});

test('assertServiceEnv: no-op in dev', () => {
  const logs = [];
  const r = assertServiceEnv(SPEC, { env: { APP_ENV: 'dev' }, log: (m) => logs.push(m) });
  assert.equal(r.problems.length, 0);
  assert.equal(logs.length, 0);
});
