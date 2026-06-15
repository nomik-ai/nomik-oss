// WS-CONNECTORS-SDK — Mercury connector action (full REST passthrough).
//
// One HTTP passthrough reaches any Mercury API endpoint (api.mercury.com/api/v1),
// not a curated slice. The client owns bearer auth + error parsing.

import type { ConnectorActionDefinition } from '../../types';
import { makeRestPassthroughAction, type RestPassthroughInput } from '../../restPassthrough';
import { fromMajor, money, str, type Money } from '../../moneyClassify';
import { getMercuryClient } from './client';

// Mandate metering (verified against docs.mercury.com): a payment is a POST to a
// /account/{id}/transactions (or the legacy /request-send-money) endpoint with a
// MAJOR-unit decimal dollar `amount` and the payee at `recipientId`. Mercury is
// USD by rail (no currency field), so we stamp USD. Conservative: any other shape
// → null (hold for approval).
function mercuryClassifyAmount(input: RestPassthroughInput): Money | null {
  if ((input.method ?? 'GET').toUpperCase() !== 'POST') return null;
  if (!/\/account\/[^/]+\/(transactions|request-send-money)\b/i.test((input.path ?? '').split('?')[0])) return null;
  const b = input.body;
  if (!b || typeof b !== 'object') return null;
  const body = b as Record<string, unknown>;
  return money(fromMajor(body.amount), str(body.recipientId), 'USD');
}

export const mercuryRequestAction: ConnectorActionDefinition<RestPassthroughInput> = {
  ...makeRestPassthroughAction({
    kind: 'mercury',
    description:
      'Call ANY Mercury API endpoint (base https://api.mercury.com/api/v1). Provide `path`, optional `method` ' +
      '(default GET), `query`, and `body`. Examples — list accounts: {path:"/accounts"}; account transactions: ' +
      '{path:"/account/{accountId}/transactions", query:{limit:50}}; send payment: ' +
      '{path:"/account/{accountId}/request-send-money", method:"POST", body:{recipientId:"…", amount:100}}. ' +
      'Reference: docs.mercury.com/reference.',
    getClient: (ctx) => getMercuryClient(ctx),
  }),
  classifyAmount: mercuryClassifyAmount,
};

export const mercuryActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  mercuryRequestAction as unknown as ConnectorActionDefinition,
]);
