// WS-CONNECTORS-SDK — Plaid client helper. Uses the official `plaid` SDK
// (v42 — OpenAPI-generated). Auth shape is unusual: { client_id, secret,
// access_token? } per binding. The access_token is per-Item (one bank
// connection); a single binding can hold multiple Items, so individual
// actions accept an `access_token` input that overrides the binding default.

import { PlaidApi, Configuration, PlaidEnvironments } from 'plaid';
import type { ConnectorActionContext } from '../../types';

interface PlaidCredential {
  clientId?: string;
  secret?: string;
  /** Default access_token (single-Item bindings); per-action override exists. */
  access_token?: string;
  env?: 'sandbox' | 'development' | 'production';
}

export type PlaidEnv = 'sandbox' | 'development' | 'production';

export interface PlaidContext {
  client: PlaidApi;
  /** Default access_token from the vault payload, OR undefined when the
   *  binding doesn't pin a single Item. Actions that need an access_token
   *  fall back to this when the input omits it. */
  defaultAccessToken: string | undefined;
  env: PlaidEnv;
}

export type PlaidClientFactory = (clientId: string, secret: string, env: PlaidEnv) => PlaidApi;

const defaultFactory: PlaidClientFactory = (clientId, secret, env) => {
  const config = new Configuration({
    basePath: PlaidEnvironments[env],
    baseOptions: {
      headers: { 'PLAID-CLIENT-ID': clientId, 'PLAID-SECRET': secret },
    },
  });
  return new PlaidApi(config);
};

let factory: PlaidClientFactory = defaultFactory;

export function __setPlaidClientFactory(f: PlaidClientFactory | null): void {
  factory = f ?? defaultFactory;
}

export function getPlaidContext(ctx: ConnectorActionContext): PlaidContext {
  const cred = ctx.credential as PlaidCredential | null;
  if (!cred || typeof cred !== 'object') {
    throw new Error('plaid: missing credential');
  }
  if (typeof cred.clientId !== 'string' || !cred.clientId) {
    throw new Error('plaid: missing clientId in binding credential');
  }
  if (typeof cred.secret !== 'string' || !cred.secret) {
    throw new Error('plaid: missing secret in binding credential');
  }
  const env: PlaidEnv = cred.env === 'production' ? 'production'
    : cred.env === 'development' ? 'development'
    : 'sandbox';
  return {
    client: factory(cred.clientId, cred.secret, env),
    defaultAccessToken: cred.access_token,
    env,
  };
}

/** Helper for actions: resolve access_token from input → vault default →
 *  throw. */
export function resolveAccessToken(plaid: PlaidContext, input: { access_token?: string }): string {
  const t = input.access_token ?? plaid.defaultAccessToken;
  if (!t) throw new Error('plaid: access_token required (not in vault payload AND not in input)');
  return t;
}
