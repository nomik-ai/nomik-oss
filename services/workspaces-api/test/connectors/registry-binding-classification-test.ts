#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING §15 — test:connector-registry-classification.
//
// Static (no-DB) coherence gate for the per-kind ScopePolicy (§4.0/§4.1). The
// `Record<ConnectorKind, ScopePolicy>` type already guarantees EXHAUSTIVENESS at
// compile time (a missing kind is a TS error); this gate adds the runtime
// cross-field coherence the type can't express, so a new connector cannot ship a
// scope hole:
//   - tokenIdentity:'user' must have a personal-scope surface somewhere (else it's
//     the GitHub/Slack "shared user token" leak masquerading as a feature);
//   - defaultScopeWhenEither only names modes that are actually 'either';
//   - the `either` set is exactly the 3 documented kinds;
//   - resolveInstallScope enforces the §6.2 rules incl. user-token loud-consent.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connector-registry-classification

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AUTH_METHODS, CONNECTOR_KINDS, type AuthMethod, type ConnectorKind } from '../../src/modules/connectors/types';
import {
  SCOPE_POLICY,
  principalBindingFor,
  tokenIdentityFor,
  resolveInstallScope,
} from '../../src/modules/connectors/scopePolicy';
import { MARKETPLACE_EITHER_KINDS } from '../../src/modules/connectors/marketplace/descriptors';

// The base 3 documented `either` kinds + the per-member identity connectors the
// descriptor-driven marketplace adds (LinkedIn/Calendly/… — CPB personal bindings).
const EXPECTED_EITHER: ReadonlyArray<ConnectorKind> = [
  'google_workspace', 'slack', 'github',
  ...(MARKETPLACE_EITHER_KINDS as readonly ConnectorKind[]),
];

test('every connector kind has a ScopePolicy (exhaustive)', () => {
  for (const kind of CONNECTOR_KINDS) {
    assert.ok(SCOPE_POLICY[kind], `missing ScopePolicy for kind '${kind}'`);
  }
  assert.equal(Object.keys(SCOPE_POLICY).length, CONNECTOR_KINDS.length, 'SCOPE_POLICY has stray keys');
});

test('the `either` set is exactly the 3 documented kinds (3 either / 31 workspace_only / 0 principal_only)', () => {
  const either: ConnectorKind[] = [];
  let workspaceOnly = 0;
  let principalOnly = 0;
  for (const kind of CONNECTOR_KINDS) {
    const p = SCOPE_POLICY[kind];
    const modes: PrincipalBindingValue[] = [p.default, ...Object.values(p.byAuthMode ?? {})] as PrincipalBindingValue[];
    if (modes.includes('either')) either.push(kind);
    if (p.default === 'workspace_only' && !p.byAuthMode) workspaceOnly++;
    if (modes.includes('principal_only')) principalOnly++;
  }
  assert.deepEqual([...either].sort(), [...EXPECTED_EITHER].sort(), 'unexpected `either` set');
  assert.equal(principalOnly, 0, 'no principal_only kinds expected in v1');
  assert.ok(workspaceOnly >= 30, `expected ~31 pure workspace_only kinds, got ${workspaceOnly}`);
});

test("tokenIdentity:'user' ⇒ a personal-scope surface exists (no shared-user-token leak)", () => {
  for (const kind of CONNECTOR_KINDS) {
    const p = SCOPE_POLICY[kind];
    // The effective tokenIdentity for any mode; if ANY mode is 'user' it must be
    // bindable as personal in some mode, else workspace-scoping it silently shares
    // the installer's own token (the exact bug this spec exists to kill).
    const userModes = AUTH_METHODS.filter((m) => tokenIdentityFor(kind, m) === 'user');
    if (userModes.length === 0) continue;
    const hasPersonalSurface = AUTH_METHODS.some((m) => {
      const b = principalBindingFor(kind, m);
      return tokenIdentityFor(kind, m) === 'user' && (b === 'either' || b === 'principal_only');
    });
    assert.ok(hasPersonalSurface, `kind '${kind}' has a user-token mode but no personal-scope surface — workspace scope would share the installer's token`);
  }
});

test('defaultScopeWhenEither only names modes that are actually `either`', () => {
  for (const kind of CONNECTOR_KINDS) {
    const p = SCOPE_POLICY[kind];
    for (const mode of Object.keys(p.defaultScopeWhenEither ?? {}) as AuthMethod[]) {
      assert.equal(principalBindingFor(kind, mode), 'either', `${kind}.defaultScopeWhenEither names '${mode}' which is not an 'either' mode`);
    }
  }
});

test('resolveInstallScope enforces §6.2 rules', () => {
  // workspace_only rejects an explicit principal request.
  const so = resolveInstallScope('stripe', 'oauth', 'principal');
  assert.equal(so.ok, false);
  assert.equal(so.error, 'invalid_binding_scope');

  // github oauth defaults to personal (ASK-CPB-2).
  const gh = resolveInstallScope('github', 'oauth');
  assert.equal(gh.ok, true);
  assert.equal(gh.scope, 'principal');
  assert.equal(gh.requiresShareConsent, false);

  // slack oauth defaults to workspace (ASK-CPB-1) AND, being a user token scoped to
  // the workspace, demands explicit share-personal-account consent.
  const sl = resolveInstallScope('slack', 'oauth');
  assert.equal(sl.scope, 'workspace');
  assert.equal(sl.requiresShareConsent, true);

  // google_workspace oauth defaults to personal; google_dwd is a SERVICE account →
  // workspace scope but NO loud-consent.
  const gwsOauth = resolveInstallScope('google_workspace', 'oauth');
  assert.equal(gwsOauth.scope, 'principal');
  const gwsDwd = resolveInstallScope('google_workspace', 'google_dwd');
  assert.equal(gwsDwd.scope, 'workspace');
  assert.equal(gwsDwd.requiresShareConsent, false, 'google_dwd is a service account, not the installer token');

  // github oauth installed at workspace scope IS a user-token share → loud consent.
  const ghWs = resolveInstallScope('github', 'oauth', 'workspace');
  assert.equal(ghWs.scope, 'workspace');
  assert.equal(ghWs.requiresShareConsent, true);
});

// local alias so the file is self-contained without importing the union type name
type PrincipalBindingValue = 'workspace_only' | 'principal_only' | 'either';
