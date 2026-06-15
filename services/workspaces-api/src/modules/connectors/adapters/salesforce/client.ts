// WS-CONNECTORS-SDK — Salesforce client helper. jsforce wraps the Salesforce
// REST + SOAP + Bulk APIs around a single Connection instance constructed
// with the OAuth `instance_url` + `access_token` returned from the
// Salesforce OAuth callback.
//
// 🚨 The vault payload MUST include `instance_url` alongside `access_token`.
// Salesforce returns an org-specific subdomain (e.g.
// https://mycorp.my.salesforce.com) and EVERY subsequent API call hits that
// host — there is no global endpoint. The OAuth controller's
// `onTokenExchanged` hook (per WS-CONNECTORS-MARKETPLACE §5.1) captures both
// fields into the vault payload at callback time.

import { Connection } from 'jsforce';
import type { ConnectorActionContext } from '../../types';

interface OAuthCredential {
  access_token?: string;
  instance_url?: string;
  // jsforce can also self-refresh with refresh_token + an OAuth2 helper; we
  // don't wire auto-refresh yet — dispatch surfaces a 401 back to the
  // operator who re-auths.
  refresh_token?: string;
}

export type SalesforceClientFactory = (accessToken: string, instanceUrl: string) => Connection;
const defaultFactory: SalesforceClientFactory = (accessToken, instanceUrl) =>
  new Connection({ accessToken, instanceUrl, version: '60.0' });

let factory: SalesforceClientFactory = defaultFactory;

export function __setSalesforceClientFactory(f: SalesforceClientFactory | null): void {
  factory = f ?? defaultFactory;
}

export function getSalesforceClient(ctx: ConnectorActionContext): Connection {
  const cred = ctx.credential as OAuthCredential | null;
  if (!cred || typeof cred !== 'object') {
    throw new Error('salesforce: missing credential');
  }
  if (typeof cred.access_token !== 'string' || !cred.access_token) {
    throw new Error('salesforce: missing access_token in binding credential');
  }
  if (typeof cred.instance_url !== 'string' || !cred.instance_url) {
    throw new Error('salesforce: missing instance_url in binding credential — Salesforce OAuth must capture both fields at callback time');
  }
  return factory(cred.access_token, cred.instance_url);
}
