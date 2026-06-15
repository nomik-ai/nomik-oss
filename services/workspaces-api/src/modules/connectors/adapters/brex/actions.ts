// WS-CONNECTORS-SDK — Brex connector action (full REST passthrough).
//
// One HTTP passthrough reaches any Brex API endpoint (platform.brexapis.com),
// not a curated slice. The client owns OAuth bearer auth + error parsing.

import type { ConnectorActionDefinition } from '../../types';
import { makeRestPassthroughAction, type RestPassthroughInput } from '../../restPassthrough';
import { fromMinor, money, str, type Money } from '../../moneyClassify';
import { getBrexClient } from './client';

// Mandate metering (verified against developer.brex.com payments API): a transfer
// is POST /v1/transfers with a NESTED money object `amount: { amount, currency }`
// where the inner `amount` is a MINOR-unit integer (cents — "USD 7.00 → 700"),
// and the payee at `counterparty.id`. fromMinor uses the currency to convert
// (cents → dollars). Conservative: any other shape → null (hold).
function brexClassifyAmount(input: RestPassthroughInput): Money | null {
  if ((input.method ?? 'GET').toUpperCase() !== 'POST') return null;
  if (!/\/transfers\b/i.test((input.path ?? '').split('?')[0])) return null;
  const b = input.body;
  if (!b || typeof b !== 'object') return null;
  const body = b as Record<string, unknown>;
  const amt = body.amount && typeof body.amount === 'object' ? (body.amount as Record<string, unknown>) : undefined;
  if (!amt) return null;
  const currency = str(amt.currency);
  const cp = body.counterparty && typeof body.counterparty === 'object' ? (body.counterparty as Record<string, unknown>) : undefined;
  const payee = str(cp?.id) ?? str(body.counterparty);
  return money(fromMinor(amt.amount, currency), payee, currency);
}

export const brexRequestAction: ConnectorActionDefinition<RestPassthroughInput> = {
  ...makeRestPassthroughAction({
    kind: 'brex',
    description:
      'Call ANY Brex API endpoint (base https://platform.brexapis.com). Provide `path`, optional `method` ' +
      '(default GET), `query`, and `body`. Examples — list transactions: ' +
      '{path:"/v2/transactions/card/primary", query:{limit:50}}; list cards: {path:"/v2/cards"}; ' +
      'list users: {path:"/v2/users"}. Reference: developer.brex.com/openapi.',
    getClient: (ctx) => getBrexClient(ctx),
  }),
  classifyAmount: brexClassifyAmount,
};

export const brexActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  brexRequestAction as unknown as ConnectorActionDefinition,
]);
