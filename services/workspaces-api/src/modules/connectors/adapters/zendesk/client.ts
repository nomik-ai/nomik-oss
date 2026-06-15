// WS-CONNECTORS-SDK — Zendesk client helper. node-zendesk wraps the Zendesk
// Core API around a single client constructed from a subdomain + OAuth
// access token. Auth = OAuth2 access token from the binding's vault payload
// + per-binding `subdomain` (Zendesk hosts each tenant at
// `<subdomain>.zendesk.com` — there is no global host).
//
// 🚨 The vault payload MUST include `subdomain` alongside `access_token`.
// The OAuth callback flow captures the subdomain via a per-tenant
// authorize URL template (`https://<subdomain>.zendesk.com/oauth/authorizations/new`)
// or from a user-provided field at connect time.

import * as zendesk from 'node-zendesk';
import type { ConnectorActionContext } from '../../types';

interface OAuthCredential {
  access_token?: string;
  subdomain?: string;
}

// `node-zendesk` exposes a loose `any`-shaped client (it dynamically attaches
// sub-clients per ApiType). We keep the type intentionally permissive — the
// per-method shapes are typed in their own `*.d.ts` files but the parent
// aggregator is untyped at the top level.
export type ZendeskClientHandle = ReturnType<typeof zendesk.createClient>;

export type ZendeskClientFactory = (accessToken: string, subdomain: string) => ZendeskClientHandle;

const defaultFactory: ZendeskClientFactory = (accessToken, subdomain) =>
  zendesk.createClient({
    subdomain,
    token: accessToken,
    useOAuth: true,
  });

let factory: ZendeskClientFactory = defaultFactory;

export function __setZendeskClientFactory(f: ZendeskClientFactory | null): void {
  factory = f ?? defaultFactory;
}

export function getZendeskClient(ctx: ConnectorActionContext): ZendeskClientHandle {
  const cred = ctx.credential as OAuthCredential | null;
  if (!cred || typeof cred !== 'object') {
    throw new Error('zendesk: missing credential');
  }
  if (typeof cred.access_token !== 'string' || !cred.access_token) {
    throw new Error('zendesk: missing access_token in binding credential');
  }
  if (typeof cred.subdomain !== 'string' || !cred.subdomain) {
    throw new Error('zendesk: missing subdomain in binding credential — Zendesk hosts each tenant at <subdomain>.zendesk.com');
  }
  return factory(cred.access_token, cred.subdomain);
}
