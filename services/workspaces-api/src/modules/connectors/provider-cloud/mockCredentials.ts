// 🟣 PROVIDER-CLOUD — per-kind mock credential factory.
//
// After the action-swap mock is deleted, mock bindings must carry a REAL-shaped
// credential (the kind's adapter builds its client from it) — not the old dummy
// {apiKey:'mock'}. The tenancy-bearing field embeds the workspace via mockToken's
// `~ws~<id>~` marker so the simulator scopes the world by tenant. Host-config
// providers use the fixed "northwind" instances that match the registered
// simulator origins (install.ts). Shapes are the proven ones from each provider's
// self-verification test (test/connectors/provider-cloud/<kind>-test.ts).

import { mockToken } from './state';
import type { ConnectorKind } from '../types';
import { MARKETPLACE_DESCRIPTORS } from '../marketplace/descriptors';
import { marketplaceMockCredential } from './marketplaceMock';

type Cred = Record<string, unknown>;

const MARKETPLACE_BY_KIND = new Map(MARKETPLACE_DESCRIPTORS.map((d) => [d.kind, d]));

const FACTORY: Partial<Record<ConnectorKind, (ws: string) => Cred>> = {
  // Templates
  stripe: (ws) => ({ access_token: mockToken('sk_test_mock', ws, 'stripe') }),
  mercury: (ws) => ({ token: mockToken('mercury_secret', ws, 'mercury') }),
  slack: (ws) => ({ access_token: mockToken('xoxb-mock', ws, 'slack') }),
  // SDK passthrough (bearer)
  github: (ws) => ({ access_token: mockToken('gho_', ws, 'github') }),
  notion: (ws) => ({ access_token: mockToken('secret_mock', ws, 'notion') }),
  hubspot: (ws) => ({ access_token: mockToken('pat-na1', ws, 'hubspot') }),
  linear: (ws) => ({ access_token: mockToken('lin_oauth', ws, 'linear') }),
  intercom: (ws) => ({ access_token: mockToken('intercom_pat', ws, 'intercom') }),
  google_workspace: (ws) => ({ access_token: mockToken('ya29.mock', ws, 'google_workspace') }),
  vapi: (ws) => ({ apiKey: mockToken('vapi_sk', ws, 'vapi') }),
  // SDK passthrough — host-config (instance is part of the URL → fixed northwind)
  jira: (ws) => ({ access_token: mockToken('jira_oauth', ws, 'jira'), cloudid: 'mock-cloud-id' }),
  salesforce: (ws) => ({ access_token: mockToken('00Dxx0000mock', ws, 'salesforce'), instance_url: 'https://northwind.my.salesforce.com' }),
  zendesk: (ws) => ({ access_token: mockToken('zd_oauth', ws, 'zendesk'), subdomain: 'northwind' }),
  supabase: (ws) => ({ url: 'https://northwind.supabase.co', serviceRoleKey: mockToken('service_role_mock', ws, 'supabase') }),
  airtable: (ws) => ({ apiKey: mockToken('patMockToken', ws, 'airtable'), baseId: 'appNorthwind00000001' }),
  // SDK passthrough — non-bearer auth schemes
  twilio: (ws) => ({ accountSid: 'AC0a1b2c3d4e5f60718293a4b5c6d7e8f9', authToken: mockToken('tok', ws, 'twilio') }),
  // REST passthrough (raw fetch)
  cloudflare: (ws) => ({ apiToken: mockToken('cf_token', ws, 'cloudflare'), accountId: 'mock-account', zoneId: 'mock-zone' }),
  whatsapp: (ws) => ({ accessToken: mockToken('EAAB', ws, 'whatsapp'), phoneNumberId: '106540352242922' }),
  brex: (ws) => ({ access_token: mockToken('brex_at', ws, 'brex') }),
  ramp: (ws) => ({ access_token: mockToken('rmp_tok', ws, 'ramp') }),
  qonto: (ws) => ({ login: 'northwind-trading-1234', secretKey: mockToken('qsecret', ws, 'qonto') }),
  wise: (ws) => ({ token: mockToken('wise_tok', ws, 'wise'), profileId: 28310022, env: 'production' }),
  revolut: (ws) => ({ access_token: mockToken('revolut_oauth', ws, 'revolut'), env: 'production' }),
  paddle: (ws) => ({ apiKey: mockToken('pdl_live', ws, 'paddle') }),
  lemon_squeezy: (ws) => ({ apiKey: mockToken('lstk', ws, 'lemon_squeezy') }),
  gocardless: (ws) => ({ token: mockToken('sandbox_token', ws, 'gocardless'), env: 'sandbox' }),
  // Multi-field
  plaid: (ws) => ({ clientId: 'test_client_id', secret: mockToken('secret', ws, 'plaid'), access_token: `access-sandbox-${mockToken('tok', ws, 'plaid')}` }),
  zapier: (ws) => ({
    destinations: [
      { id: 'finance-feed', label: 'Finance feed', url: `https://hooks.zapier.com/hooks/catch/${mockToken('', ws, 'zapier')}-finance` },
      { id: 'ops-feed', label: 'Ops feed', url: `https://hooks.zapier.com/hooks/catch/${mockToken('', ws, 'zapier')}-ops` },
    ],
    signing_secret: 'whsec_test',
  }),
  // New real adapter
  quickbooks: (ws) => ({ access_token: mockToken('qb', ws, 'quickbooks'), realm_id: 'mock-realm-9130' }),
};

/** The real-shaped, workspace-scoped mock credential for a kind, or null if the
 *  kind has no simulator (LLM cost-card kinds, voice-key kinds). Covers the 29
 *  bespoke head kinds + all 694 descriptor-driven marketplace kinds. */
export function mockCredentialFor(kind: ConnectorKind, workspaceId: string): Cred | null {
  const f = FACTORY[kind];
  if (f) return f(workspaceId);
  const d = MARKETPLACE_BY_KIND.get(kind);
  if (d) return marketplaceMockCredential(d, workspaceId);
  return null;
}

/** Kinds with a wire-level simulator (have a mock credential): head + marketplace. */
export function providerCloudKinds(): ConnectorKind[] {
  return [...Object.keys(FACTORY), ...MARKETPLACE_DESCRIPTORS.map((d) => d.kind)] as ConnectorKind[];
}
