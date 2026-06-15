// 🟣 PROVIDER-CLOUD — boot-time install (env-gated).
//
// MOCK_PROVIDER_CLOUD set ⇒ install the dual-layer interceptor + register every
// provider simulator so the REAL connector stack runs against the simulated
// provider cloud. Independent of MOCK_CONNECTORS (the action-swap mock) — mutually
// exclusive modes by env, so getConnector() is never touched. Unset ⇒ no-op ⇒
// byte-identical production. The nock layer catches node-http SDKs (stripe-default,
// slack, twilio, …) so even own-agent SDKs run their REAL default transport — NO
// adapter edits. Each simulator was self-verified by running its REAL adapter
// against it (test/connectors/provider-cloud/<kind>-test.ts). See
// docs/specs/MOCK-PROVIDER-CLOUD.md.

import { registerSimulator, type Simulator } from './interceptor';
import { liveEnv } from '../../../infrastructure/config/environment';
import { isMockOAuthKind, oauthTokenEndpointCount, registerOAuthStubs, withOAuthTokenEndpoints } from './oauth';
import { isRealKind, realOrigins } from './realKinds';
import { currentWorkspaceIsReal } from './egressContext';
import { mockCredentialFor } from './mockCredentials';
import type { ConnectorKind } from '../types';
import { marketplaceSimulator, marketplaceOrigins } from './marketplaceMock';
// Templates
import { stripeSimulator } from './simulators/stripe';
import { mercurySimulator } from './simulators/mercury';
import { slackSimulator } from './simulators/slack';
// Fan-out (self-verified)
import { airtableSimulator } from './simulators/airtable';
import { brexSimulator } from './simulators/brex';
import { cloudflareSimulator } from './simulators/cloudflare';
import { githubSimulator } from './simulators/github';
import { gocardlessSimulator } from './simulators/gocardless';
import { google_workspaceSimulator } from './simulators/google_workspace';
import { hubspotSimulator } from './simulators/hubspot';
import { intercomSimulator } from './simulators/intercom';
import { jiraSimulator } from './simulators/jira';
import { lemon_squeezySimulator } from './simulators/lemon_squeezy';
import { linearSimulator } from './simulators/linear';
import { notionSimulator } from './simulators/notion';
import { paddleSimulator } from './simulators/paddle';
import { plaidSimulator } from './simulators/plaid';
import { qontoSimulator } from './simulators/qonto';
import { rampSimulator } from './simulators/ramp';
import { revolutSimulator } from './simulators/revolut';
import { salesforceSimulator } from './simulators/salesforce';
import { supabaseSimulator } from './simulators/supabase';
import { twilioSimulator } from './simulators/twilio';
import { vapiSimulator } from './simulators/vapi';
import { whatsappSimulator } from './simulators/whatsapp';
import { wiseSimulator } from './simulators/wise';
import { zapierSimulator } from './simulators/zapier';
import { zendeskSimulator } from './simulators/zendesk';
import { quickbooksSimulator } from './simulators/quickbooks';

export function providerCloudEnabled(): boolean {
  return liveEnv.mockProviderCloud();
}

// [origins, simulator] — origins are the host(s) the real adapter targets in the
// mock context (sandbox + prod where the adapter chooses by credential/env). The
// host-config providers (salesforce/supabase/zendesk) use a fixed "northwind"
// instance the mock binding credential points at.
const SIMULATORS: ReadonlyArray<readonly [readonly string[], Simulator]> = [
  [['https://api.stripe.com'], stripeSimulator],
  [['https://api.mercury.com'], mercurySimulator],
  [['https://slack.com'], slackSimulator],
  [['https://api.airtable.com'], airtableSimulator],
  [['https://platform.brexapis.com'], brexSimulator],
  [['https://api.cloudflare.com'], cloudflareSimulator],
  [['https://api.github.com'], githubSimulator],
  [['https://api.gocardless.com', 'https://api-sandbox.gocardless.com'], gocardlessSimulator],
  [['https://gmail.googleapis.com', 'https://www.googleapis.com'], google_workspaceSimulator],
  [['https://api.hubapi.com'], hubspotSimulator],
  [['https://api.intercom.io'], intercomSimulator],
  [['https://api.atlassian.com'], jiraSimulator],
  [['https://api.lemonsqueezy.com'], lemon_squeezySimulator],
  [['https://api.linear.app'], linearSimulator],
  [['https://api.notion.com'], notionSimulator],
  [['https://api.paddle.com', 'https://sandbox-api.paddle.com'], paddleSimulator],
  [['https://production.plaid.com', 'https://sandbox.plaid.com'], plaidSimulator],
  [['https://thirdparty.qonto.com'], qontoSimulator],
  [['https://api.ramp.com'], rampSimulator],
  [['https://b2b.revolut.com', 'https://sandbox-b2b.revolut.com'], revolutSimulator],
  [['https://northwind.my.salesforce.com'], salesforceSimulator],
  [['https://northwind.supabase.co'], supabaseSimulator],
  [['https://api.twilio.com'], twilioSimulator],
  [['https://api.vapi.ai'], vapiSimulator],
  [['https://graph.facebook.com'], whatsappSimulator],
  [['https://api.wise.com', 'https://api.sandbox.transferwise.tech'], wiseSimulator],
  [['https://hooks.zapier.com'], zapierSimulator],
  [['https://northwind.zendesk.com'], zendeskSimulator],
  [['https://quickbooks.api.intuit.com'], quickbooksSimulator],
];

/** Wrap a head simulator so that, on an origin it SHARES with marketplace
 *  descriptors, the paths it doesn't model defer to the descriptor-driven generic.
 *  Several marketplace connectors resolve to a head origin in the mock world —
 *  youtube/google_search_console → www.googleapis.com, the facebook/meta cluster →
 *  graph.facebook.com, github_actions/dependabot → api.github.com, confluence →
 *  api.atlassian.com, intercom_articles → api.intercom.io, zendesk_guide → the
 *  zendesk host. A head sim owns its own product's routes and 404s everything else,
 *  so a 404 on a shared origin is precisely the signal to hand off to the generic
 *  (which answers any marketplace path for that origin via descriptorFor).
 *  Mock-only; the lone cost is that a head *resource* 404 on these few origins
 *  yields a generic 200 instead — acceptable since forward-progress calls dominate
 *  training/QA and the head sims' own 404 assertions run against the raw sim. */
function withMarketplaceFallback(head: Simulator): Simulator {
  return (req) => {
    const res = head(req);
    if (res.statusCode === 404) {
      const mp = marketplaceSimulator(req);
      if (mp.statusCode !== 404) return mp;
    }
    return res;
  };
}

/** Register every simulator (not env-gated; exposed for tests). */
export function installProviderCloud(): void {
  const mpOrigins = new Set(marketplaceOrigins());
  // PROVIDER_CLOUD_REAL_KINDS carve-out: origins routed to the REAL provider are
  // NOT registered, so the real SDK request egresses (the interceptor's netConnect
  // allowlist holds the matching hole). See realKinds.ts.
  const real = realOrigins();
  // Bespoke head simulators first (more specific; win on any origin collision).
  // Where a head origin is ALSO claimed by marketplace descriptors, wrap it so the
  // co-located marketplace connectors aren't shadowed into 404s. EVERY simulator
  // additionally gets the OAuth token-endpoint wrapper (MOCK-CONNECT-PARITY P3):
  // 9 of the 16 token origins are also an API sim's origin, and registerSimulator
  // is first-wins per origin — the wrapper answers the exact token (POST, path)
  // first-chance and delegates everything else untouched.
  for (const [origins, sim] of SIMULATORS) {
    for (const origin of origins) {
      if (real.has(origin)) continue;
      registerSimulator(origin, withOAuthTokenEndpoints(mpOrigins.has(origin) ? withMarketplaceFallback(sim) : sim));
    }
  }
  // The marketplace connectors: ONE generic descriptor-driven simulator on every
  // descriptor's resolved origin. Origins shared with a head sim already hold the
  // composite above (registerSimulator is first-wins); this covers all the rest.
  for (const origin of mpOrigins) {
    if (real.has(origin)) continue;
    registerSimulator(origin, withOAuthTokenEndpoints(marketplaceSimulator));
  }
  // Standalone token stubs LAST: first-wins makes this a no-op on collision
  // origins and registers the token-only stub on the orphans.
  registerOAuthStubs();
}

/** MOCK-CONNECT-PARITY P1/P4 — can the PRODUCT connect path terminate in the
 *  simulator for this kind? (mock cloud on + a wire simulator exists). LLM
 *  cost-card kinds have no factory entry ⇒ false ⇒ real engine keys flow
 *  untouched. */
export function isMockConnectable(kind: ConnectorKind): boolean {
  // A real-kind (PROVIDER_CLOUD_REAL_KINDS) connects against the REAL provider, so
  // it is NOT mock-connectable: oauthStart falls to the real consent URL and the
  // catalog `configured` flag reflects real client_id/secret presence.
  // SAME for a real-WORKSPACE (PROVIDER_CLOUD_REAL_WORKSPACES) — read from the egress
  // ALS, which the connector routes bind: in that workspace the connect path must
  // terminate at the REAL provider (real consent URL + real token exchange) so the
  // operator can connect their actual account, while every other workspace stays mock.
  return liveEnv.mockProviderCloud() && !isRealKind(kind) && !currentWorkspaceIsReal() && mockCredentialFor(kind, '__probe__') !== null;
}

/** MOCK-CONNECT-PARITY P2 — additionally requires a simulated token endpoint
 *  (whatsapp's Embedded Signup is excluded; see oauth.ts header). Drives the
 *  catalog `configured` decoration + oauthStart's mock-authorize branch. */
export function isMockOAuthConnectable(kind: ConnectorKind): boolean {
  return isMockConnectable(kind) && isMockOAuthKind(kind);
}

interface BootLogger {
  info: (obj: Record<string, unknown>, msg?: string) => void;
}

/** Called once at service boot. No-op unless MOCK_PROVIDER_CLOUD is set. */
export function installProviderCloudIfEnabled(logger?: BootLogger): void {
  if (!providerCloudEnabled()) return;
  installProviderCloud();
  logger?.info(
    { providers: SIMULATORS.length, oauthTokenEndpoints: oauthTokenEndpointCount() },
    'provider-cloud wire-level interceptor installed (MOCK_PROVIDER_CLOUD)',
  );
}
