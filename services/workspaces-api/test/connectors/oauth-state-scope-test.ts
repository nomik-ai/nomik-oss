#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING §15 — test:connector-oauth-state-scope.
//
// The signed OAuth state token must carry bindingScope intact (so the callback
// writes the right bound_principal_id), default a MISSING field to 'workspace'
// (the one-cycle absorber for tokens already in flight at deploy), and REJECT a
// tampered/illegal scope value.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connector-oauth-state-scope

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mintOAuthState, verifyOAuthState } from '../../src/modules/connectors/oauthState';
import { mintState, loadOAuthSecret } from '@nomik/platform';

// loadOAuthSecret reads this at CALL time (inside mint/verify, not at import) —
// so setting it here at module load, before any test runs, is sufficient.
process.env.CONNECTORS_OAUTH_STATE_SECRET ??=
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const WS = 'wssssss0-0000-0000-0000-000000000000';
const PRIN = 'aaaaaaaa-0000-0000-0000-000000000001';

test('round-trips bindingScope=principal', () => {
  const token = mintOAuthState({ workspaceId: WS, principalId: PRIN, kind: 'github', bindingScope: 'principal' });
  const out = verifyOAuthState(token);
  assert.ok(out);
  assert.equal(out!.bindingScope, 'principal');
  assert.equal(out!.principalId, PRIN);
});

test('round-trips bindingScope=workspace', () => {
  const token = mintOAuthState({ workspaceId: WS, principalId: PRIN, kind: 'slack', bindingScope: 'workspace' });
  assert.equal(verifyOAuthState(token)!.bindingScope, 'workspace');
});

test('absorber: a legacy token with NO bindingScope decodes as workspace', () => {
  // Mint a pre-spec payload (no bindingScope) with the same secret + primitive.
  const secret = loadOAuthSecret('CONNECTORS_OAUTH_STATE_SECRET');
  const legacy = mintState({ workspaceId: WS, principalId: PRIN, kind: 'github' }, { secret, ttlMs: 60_000 }).token;
  const out = verifyOAuthState(legacy);
  assert.ok(out, 'legacy token must still verify');
  assert.equal(out!.bindingScope, 'workspace');
});

test('rejects a tampered/illegal bindingScope value', () => {
  const secret = loadOAuthSecret('CONNECTORS_OAUTH_STATE_SECRET');
  const bogus = mintState({ workspaceId: WS, principalId: PRIN, kind: 'github', bindingScope: 'admin' }, { secret, ttlMs: 60_000 }).token;
  assert.equal(verifyOAuthState(bogus), null);
});
