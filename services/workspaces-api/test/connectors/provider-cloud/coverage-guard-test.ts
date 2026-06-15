// 🟣 PROVIDER-CLOUD — coverage guard. Proves EVERY marketplace descriptor is
// reachable through the installed interceptor, by driving each connector's REAL
// factory action exactly as the agent would. This is the regression fence for the
// two coverage holes closed alongside it:
//   • bare host placeholders ('{baseUrl}') resolving to a scheme-less, unparseable
//     origin → never registered (was: mirakl / dpd / shopware / mitid).
//   • marketplace connectors sharing an origin with a head simulator being shadowed
//     into 404s (was: youtube / google_search_console on googleapis.com, the
//     facebook+meta cluster on graph.facebook.com, github_actions / dependabot on
//     api.github.com, confluence on atlassian.com, intercom_articles on intercom.io,
//     zendesk_guide on the zendesk host).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installProviderCloud } from '../../../src/modules/connectors/provider-cloud/install';
import { uninstallInterceptor } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds } from '../../../src/modules/connectors/provider-cloud/state';
import { marketplaceMockCredential, descriptorOrigin } from '../../../src/modules/connectors/provider-cloud/marketplaceMock';
import { MARKETPLACE_CONNECTORS, MARKETPLACE_DESCRIPTORS } from '../../../src/modules/connectors/marketplace/descriptors';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const BY_KIND = new Map(MARKETPLACE_DESCRIPTORS.map((d) => [d.kind, d]));

/** Drive a marketplace connector's real REST-passthrough action through the wire. */
function callMarketplace(kind: string, input: unknown, ws = 'wsGuard') {
  const conn = (MARKETPLACE_CONNECTORS as Record<string, { actions: Array<{ handler: (i: unknown, c: ConnectorActionContext) => Promise<{ data: unknown }> }> }>)[kind];
  const action = conn.actions[0];
  const credential = marketplaceMockCredential(BY_KIND.get(kind)!, ws);
  return action.handler(input, { bindingId: 'b', workspaceId: ws, principalId: 'p', credential });
}

// Invariant 1 (pure) — every descriptor resolves to a concrete (scheme+host) origin
// the interceptor can register. Catches the scheme-less-placeholder hole.
test('coverage guard: every marketplace descriptor resolves to a concrete origin', () => {
  const bad = MARKETPLACE_DESCRIPTORS.filter((d) => !descriptorOrigin(d));
  assert.equal(bad.length, 0, `descriptors with no parseable mock origin: ${bad.map((d) => d.kind).join(', ')}`);
});

// Invariant 2 (end-to-end) — every REST-passthrough descriptor's real action reaches
// a simulator and gets a non-error reply. The engine throws on http>=400 and the
// interceptor fail-closes (disableNetConnect) on an unregistered origin, so a clean
// return IS reachability. The 2 SDK-passthrough descriptors (square / sumup) use a
// different action contract (method/params, not path) — they're covered by Invariant
// 1 + their SDK round-trip is a separate fidelity concern — so skip them here.
test('coverage guard: every marketplace descriptor is reachable (no shadowing, no dead origin)', async () => {
  installProviderCloud();
  try {
    const rest = MARKETPLACE_DESCRIPTORS.filter((d) => !d.sdkPackage);
    const broken: string[] = [];
    for (const d of rest) {
      try {
        const res = await callMarketplace(d.kind, { path: '/' });
        if (!res || typeof res.data === 'undefined') broken.push(`${d.kind}: empty response`);
      } catch (e) {
        broken.push(`${d.kind}: ${(e as Error).message}`);
      }
    }
    assert.equal(
      broken.length,
      0,
      `unreachable marketplace connectors (${broken.length}/${rest.length}):\n  ${broken.slice(0, 50).join('\n  ')}`,
    );
  } finally {
    uninstallInterceptor();
    clearWorlds();
  }
});

// Named regression fence — the exact connectors that were broken before this fix.
test('coverage guard: the 18 previously-broken connectors are now reachable', async () => {
  const FIXED = [
    'mirakl', 'dpd', 'shopware', 'mitid', // were: scheme-less, unparseable origin
    'youtube', 'google_search_console', 'whatsapp_business', 'meta_ads', // were: shadowed by a head sim
    'facebook', 'facebook_dms', 'facebook_groups', 'facebook_marketplace',
    'instagram_shop', 'github_actions', 'dependabot', 'confluence',
    'intercom_articles', 'zendesk_guide',
  ];
  installProviderCloud();
  try {
    for (const kind of FIXED) {
      assert.ok(BY_KIND.has(kind), `${kind} is a known marketplace descriptor`);
      const res = await callMarketplace(kind, { path: '/' });
      assert.ok(res && typeof res.data !== 'undefined', `${kind} should be reachable, got no data`);
    }
  } finally {
    uninstallInterceptor();
    clearWorlds();
  }
});
