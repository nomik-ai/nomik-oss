// WS-CONNECTORS-SDK — HubSpot Client helper. Factory-injection seam for tests.

import { Client } from '@hubspot/api-client';
import type { ConnectorActionContext } from '../../types';

interface OAuthCredential { access_token?: string }

export type HubspotClientFactory = (token: string) => Client;

let factory: HubspotClientFactory = (token) => new Client({ accessToken: token });

export function __setHubspotClientFactory(f: HubspotClientFactory | null): void {
  factory = f ?? ((token) => new Client({ accessToken: token }));
}

export function getHubspotClient(ctx: ConnectorActionContext): Client {
  const cred = ctx.credential as OAuthCredential | string | null;
  let token: string;
  if (cred && typeof cred === 'object' && typeof cred.access_token === 'string' && cred.access_token) token = cred.access_token;
  else if (typeof cred === 'string' && cred) token = cred;
  else throw new Error('hubspot: missing access_token in binding credential');
  return factory(token);
}
