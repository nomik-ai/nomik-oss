// WS-CONNECTORS-SDK — Revolut Business connector action (full REST passthrough).
//
// One HTTP passthrough reaches any Revolut Business API endpoint, not a curated
// slice. The client owns bearer auth + the sandbox/production base.

import type { ConnectorActionDefinition } from '../../types';
import { makeRestPassthroughAction, type RestPassthroughInput } from '../../restPassthrough';
import { fromMajor, money, str, type Money } from '../../moneyClassify';
import { getRevolutClient } from './client';

// Mandate metering (verified against the Revolut Business OpenAPI spec): outbound
// SPEND is POST /pay (send to a counterparty) with a MAJOR-unit decimal `amount`,
// `currency`, and the payee at `receiver.counterparty_id`. NOT /transfer (moves
// money between the business's OWN accounts → no spend) and NOT /payment-drafts
// (a draft, not an executed payment). Conservative: any other shape → null (hold).
function revolutClassifyAmount(input: RestPassthroughInput): Money | null {
  if ((input.method ?? 'GET').toUpperCase() !== 'POST') return null;
  if (!/(^|\/)pay$/i.test((input.path ?? '').split('?')[0])) return null;
  const b = input.body;
  if (!b || typeof b !== 'object') return null;
  const body = b as Record<string, unknown>;
  const r = body.receiver && typeof body.receiver === 'object' ? (body.receiver as Record<string, unknown>) : undefined;
  // Top-level account_id is the SENDER's source account — the payee is the receiver.
  const payee = str(r?.counterparty_id) ?? str(r?.account_id);
  return money(fromMajor(body.amount), payee, str(body.currency));
}

export const revolutRequestAction: ConnectorActionDefinition<RestPassthroughInput> = {
  ...makeRestPassthroughAction({
    kind: 'revolut',
    description:
      'Call ANY Revolut Business API endpoint (base b2b.revolut.com/api/1.0, sandbox per the connection). ' +
      'Provide `path`, optional `method` (default GET), `query`, and `body`. Examples — list accounts: ' +
      '{path:"/accounts"}; list transactions: {path:"/transactions", query:{count:50}}; create payment: ' +
      '{path:"/pay", method:"POST", body:{request_id:"…", account_id:"…", receiver:{…}, amount:100, currency:"EUR"}}. ' +
      'Reference: developer.revolut.com/docs/business.',
    getClient: (ctx) => getRevolutClient(ctx),
  }),
  classifyAmount: revolutClassifyAmount,
};

export const revolutActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  revolutRequestAction as unknown as ConnectorActionDefinition,
]);
