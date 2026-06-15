// WS-CONNECTORS-SDK — Linear SDK helper.
import { LinearClient } from '@linear/sdk';
import type { ConnectorActionContext } from '../../types';

interface OAuthCredential { access_token?: string }

export type LinearClientFactory = (token: string) => LinearClient;
let factory: LinearClientFactory = (token) => new LinearClient({ accessToken: token });

export function __setLinearClientFactory(f: LinearClientFactory | null): void {
  factory = f ?? ((token) => new LinearClient({ accessToken: token }));
}

export function getLinearClient(ctx: ConnectorActionContext): LinearClient {
  const cred = ctx.credential as OAuthCredential | string | null;
  let token: string;
  if (cred && typeof cred === 'object' && typeof cred.access_token === 'string' && cred.access_token) token = cred.access_token;
  else if (typeof cred === 'string' && cred) token = cred;
  else throw new Error('linear: missing access_token in binding credential');
  return factory(token);
}
