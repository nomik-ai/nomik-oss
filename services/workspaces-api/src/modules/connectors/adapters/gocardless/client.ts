// WS-CONNECTORS-SDK — GoCardless client helper. Uses the official
// gocardless-nodejs SDK. Auth = bearer token from the binding's vault
// payload; environment routed via the SDK's Environments enum.

import gocardless, { GoCardlessClient, Environments } from 'gocardless-nodejs';
import type { ConnectorActionContext } from '../../types';

interface ApiKeyCredential {
  token?: string;
  env?: 'sandbox' | 'live';
}

export type GocardlessClientFactory = (token: string, env: Environments) => GoCardlessClient;
const defaultFactory: GocardlessClientFactory = (token, env) => gocardless(token, env);

let factory: GocardlessClientFactory = defaultFactory;
export function __setGocardlessClientFactory(f: GocardlessClientFactory | null): void {
  factory = f ?? defaultFactory;
}

export function getGocardlessClient(ctx: ConnectorActionContext): GoCardlessClient {
  const cred = ctx.credential as ApiKeyCredential | null;
  if (!cred || typeof cred !== 'object') throw new Error('gocardless: missing credential');
  if (typeof cred.token !== 'string' || !cred.token) throw new Error('gocardless: missing token in binding credential');
  const env = cred.env === 'live' ? Environments.Live : Environments.Sandbox;
  return factory(cred.token, env);
}
