// WS-CONNECTORS-SDK — Intercom client helper.
import { IntercomClient } from 'intercom-client';
import type { ConnectorActionContext } from '../../types';

interface OAuthCredential { access_token?: string }

export type IntercomClientFactory = (token: string) => IntercomClient;
let factory: IntercomClientFactory = (token) => new IntercomClient({ token });

export function __setIntercomClientFactory(f: IntercomClientFactory | null): void {
  factory = f ?? ((token) => new IntercomClient({ token }));
}

export function getIntercomClient(ctx: ConnectorActionContext): IntercomClient {
  const cred = ctx.credential as OAuthCredential | string | null;
  let token: string;
  if (cred && typeof cred === 'object' && typeof cred.access_token === 'string' && cred.access_token) token = cred.access_token;
  else if (typeof cred === 'string' && cred) token = cred;
  else throw new Error('intercom: missing access_token in binding credential');
  return factory(token);
}
