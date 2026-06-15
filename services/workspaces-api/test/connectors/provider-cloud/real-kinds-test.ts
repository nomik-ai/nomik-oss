// 🟣 PROVIDER-CLOUD — PROVIDER_CLOUD_REAL_KINDS carve-out gate.
//
// Coexistence: under MOCK_PROVIDER_CLOUD, a kind named in PROVIDER_CLOUD_REAL_KINDS
// must reach the REAL provider while every other connector stays mocked. Proves
// the wire-level effect (which origins keep a simulator) AND the connect-path
// effect (isMockConnectable/isMockOAuthConnectable flip to false → real consent).
// google_workspace is the v1 real-kind; only its DEDICATED origins go real —
// www.googleapis.com (Drive/Calendar/marketplace) stays mocked.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { installProviderCloud, isMockConnectable, isMockOAuthConnectable } from '../../../src/modules/connectors/provider-cloud/install';
import { registeredOrigins, uninstallInterceptor } from '../../../src/modules/connectors/provider-cloud/interceptor';
import type { ConnectorKind } from '../../../src/modules/connectors/types';

const GMAIL = 'https://gmail.googleapis.com';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com';
const GOOGLEAPIS = 'https://www.googleapis.com';
const STRIPE = 'https://api.stripe.com';

const GW = 'google_workspace' as ConnectorKind;
const STRIPE_KIND = 'stripe' as ConnectorKind;

/** Run `fn` with env vars set, always restoring the prior values + interceptor. */
function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const prior: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prior[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    uninstallInterceptor();
    for (const [k, v] of Object.entries(prior)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('real-kind carve-out: google_workspace origins go REAL, the rest stay mocked', () => {
  withEnv({ MOCK_PROVIDER_CLOUD: '1', PROVIDER_CLOUD_REAL_KINDS: 'google_workspace' }, () => {
    installProviderCloud();
    const reg = registeredOrigins();

    // Carved out → NO interceptor (requests egress to real Google).
    assert.ok(!reg.has(GMAIL), 'gmail.googleapis.com is NOT registered (real)');
    assert.ok(!reg.has(GOOGLE_TOKEN), 'oauth2.googleapis.com token endpoint is NOT registered (real)');

    // Everything else still mocked — including Google's SHARED API origin.
    assert.ok(reg.has(STRIPE), 'api.stripe.com stays mocked');
    assert.ok(reg.has(GOOGLEAPIS), 'www.googleapis.com (Drive/Calendar/marketplace) stays mocked');

    // Connect path flips to real consent for the carved-out kind only.
    assert.equal(isMockConnectable(GW), false, 'google_workspace is not mock-connectable');
    assert.equal(isMockOAuthConnectable(GW), false, 'google_workspace oauthStart uses the real consent URL');
    assert.equal(isMockOAuthConnectable(STRIPE_KIND), true, 'stripe still mock-OAuth-connectable');
  });
});

test('no carve-out (default): google_workspace stays fully mocked', () => {
  withEnv({ MOCK_PROVIDER_CLOUD: '1', PROVIDER_CLOUD_REAL_KINDS: undefined }, () => {
    installProviderCloud();
    const reg = registeredOrigins();
    assert.ok(reg.has(GMAIL), 'gmail.googleapis.com is registered (mocked)');
    assert.ok(reg.has(GOOGLE_TOKEN), 'oauth2.googleapis.com is registered (mocked)');
    assert.equal(isMockOAuthConnectable(GW), true, 'google_workspace mock-OAuth-connectable by default');
  });
});

test('unsupported real-kind is ignored (stays mocked, no fail-close)', () => {
  withEnv({ MOCK_PROVIDER_CLOUD: '1', PROVIDER_CLOUD_REAL_KINDS: 'stripe_not_a_planned_real_kind' }, () => {
    installProviderCloud();
    assert.ok(registeredOrigins().has(GMAIL), 'unknown real-kind carves out nothing');
  });
});
