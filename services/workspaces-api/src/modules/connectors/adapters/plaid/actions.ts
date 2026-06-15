// WS-CONNECTORS-SDK — Plaid connector action (full SDK passthrough).
//
// One passthrough tool dispatches any PlaidApi method, so the whole Plaid API
// (plaid.com/docs/api) is reachable. Bespoke (not the shared factory) for one
// reason: a Plaid `access_token` is a per-Item vault secret the agent must never
// handle — when the binding pins a default Item we inject it into `params` so
// the agent calls e.g. transactionsGet WITHOUT ever seeing the token.

import { z } from 'zod';
import type { ConnectorActionDefinition, ConnectorActionContext, ConnectorActionResult } from '../../types';
import { resolveSdkMethod, sdkPassthroughInput } from '../../sdkPassthrough';
import { getPlaidContext } from './client';

// PlaidApi is axios-based (OpenAPI-generated) → responses carry the payload in `.data`.
const unwrapData = (raw: unknown): unknown =>
  raw && typeof raw === 'object' && 'data' in raw ? (raw as { data: unknown }).data : raw;

export const plaidApiAction: ConnectorActionDefinition<z.infer<typeof sdkPassthroughInput>> = {
  name: 'api',
  description:
    'Call ANY Plaid API method. `method` is the client path — e.g. "accountsGet", "accountsBalanceGet", ' +
    '"transactionsGet", "transactionsSync", "itemGet", "institutionsGetById", "identityGet", ' +
    '"authGet", "liabilitiesGet", "investmentsHoldingsGet". `params` is the request object. The Item ' +
    'access_token is filled automatically from the connection — DO NOT pass it; only pass the other ' +
    'fields. Examples — list accounts: {method:"accountsGet"}; transactions window: ' +
    '{method:"transactionsGet", params:{start_date:"2026-01-01", end_date:"2026-02-01"}}. ' +
    'Reference: plaid.com/docs/api.',
  inputSchema: sdkPassthroughInput,
  handler: async (input, ctx: ConnectorActionContext): Promise<ConnectorActionResult> => {
    const { client, defaultAccessToken } = getPlaidContext(ctx);
    const { fn, thisArg } = resolveSdkMethod(client, input.method);
    // Inject the binding's default Item token unless the call is positional or
    // already carries one — the agent never needs (or sees) the secret.
    let params = input.params ?? {};
    if (defaultAccessToken && !input.args && (params as { access_token?: unknown }).access_token === undefined) {
      params = { ...params, access_token: defaultAccessToken };
    }
    const raw = await (input.args
      ? (fn as (...a: unknown[]) => unknown).apply(thisArg, input.args)
      : fn.call(thisArg, params));
    const data = unwrapData(raw);
    return {
      data,
      widget: {
        schema: 'nomik.widget.v1',
        source: { connector: 'plaid', ref: `plaid.${input.method}` },
        blocks: [{ type: 'card.summary', title: input.method, body: '', footer: 'plaid' }],
      },
    };
  },
};

export const plaidActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  plaidApiAction as ConnectorActionDefinition,
]);
