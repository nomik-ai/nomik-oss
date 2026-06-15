// WS-CONNECTORS-SDK — Vapi client helper. Vapi auth is a single bearer token
// (api_key mode in our taxonomy) — credential shape is { apiKey }.

import { VapiClient } from '@vapi-ai/server-sdk';
import type { ConnectorActionContext } from '../../types';

interface ApiKeyCredential { apiKey?: string }

export type VapiClientFactory = (token: string) => VapiClient;
let factory: VapiClientFactory = (token) => new VapiClient({ token });

export function __setVapiClientFactory(f: VapiClientFactory | null): void {
  factory = f ?? ((token) => new VapiClient({ token }));
}

export function getVapiClient(ctx: ConnectorActionContext): VapiClient {
  const cred = ctx.credential as ApiKeyCredential | null;
  if (!cred || typeof cred !== 'object' || typeof cred.apiKey !== 'string' || !cred.apiKey) {
    throw new Error('vapi: missing apiKey in binding credential');
  }
  return factory(cred.apiKey);
}
