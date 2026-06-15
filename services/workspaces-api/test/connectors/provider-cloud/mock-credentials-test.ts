// 🟣 PROVIDER-CLOUD — provisioning credential factory verification.
//
// mockBind vaults mockCredentialFor(kind, ws) so the live dispatch path (decrypt →
// real adapter → wire sim) works. This proves: (1) every wire-mocked kind has a
// credential carrying the workspace tenancy marker (~ws~), and (2) the minted
// credential actually drives the real adapter against the simulator (spot-checked
// across the routing patterns). The other kinds' shapes are byte-identical to
// their passing per-provider tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mockCredentialFor, providerCloudKinds } from '../../../src/modules/connectors/provider-cloud/mockCredentials';
import { installProviderCloud } from '../../../src/modules/connectors/provider-cloud/install';
import { uninstallInterceptor } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds } from '../../../src/modules/connectors/provider-cloud/state';
import { stripeApiAction } from '../../../src/modules/connectors/adapters/stripe/actions';
import { mercuryRequestAction } from '../../../src/modules/connectors/adapters/mercury/actions';
import { quickbooksRequestAction } from '../../../src/modules/connectors/adapters/quickbooks/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ctx = (credential: unknown): ConnectorActionContext => ({ bindingId: 'b', workspaceId: 'ws', principalId: 'p', credential });

test('every wire-mocked kind has a credential carrying the workspace tenancy marker', () => {
  const ws = 'ws-tenant-7';
  const kinds = providerCloudKinds();
  assert.ok(kinds.length >= 29, `expected ≥29 wire-mocked kinds, got ${kinds.length}`);
  for (const kind of kinds) {
    const cred = mockCredentialFor(kind, ws);
    assert.ok(cred && typeof cred === 'object', `${kind}: credential present`);
    assert.ok(JSON.stringify(cred).includes(`~ws~${ws}~`), `${kind}: credential carries the ~ws~${ws}~ tenancy marker`);
  }
});

test('minted credentials drive the real adapters against the simulators (stripe / mercury / quickbooks)', async () => {
  installProviderCloud();
  try {
    const s = await stripeApiAction.handler({ method: 'invoices.list' }, ctx(mockCredentialFor('stripe', 'wsA')));
    assert.equal((s.data as { object: string }).object, 'list');

    const m = await mercuryRequestAction.handler({ path: '/accounts' }, ctx(mockCredentialFor('mercury', 'wsA')));
    assert.ok(Array.isArray((m.data as { accounts: unknown[] }).accounts));

    const q = await quickbooksRequestAction.handler(
      { path: '/query', query: { query: 'select * from Invoice' } },
      ctx(mockCredentialFor('quickbooks', 'wsA')),
    );
    assert.ok(Array.isArray((q.data as { QueryResponse: { Invoice: unknown[] } }).QueryResponse.Invoice));
  } finally {
    uninstallInterceptor();
    clearWorlds();
  }
});

test('tenancy: credentials for different workspaces carry different markers', () => {
  const a = JSON.stringify(mockCredentialFor('stripe', 'ws1'));
  const b = JSON.stringify(mockCredentialFor('stripe', 'ws2'));
  assert.ok(a.includes('~ws~ws1~') && b.includes('~ws~ws2~') && a !== b);
});
