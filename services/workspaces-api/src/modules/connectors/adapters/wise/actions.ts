// WS-CONNECTORS-SDK — Wise connector action (full REST passthrough).
//
// One HTTP passthrough reaches any Wise API endpoint, not a curated slice. The
// client owns bearer auth, the profileId default, and the sandbox/production base.

import type { ConnectorActionDefinition } from '../../types';
import { makeRestPassthroughAction, type RestPassthroughInput } from '../../restPassthrough';
import { fromMajor, money, str, type Money } from '../../moneyClassify';
import { getWiseClient } from './client';

// Mandate metering (verified against docs.wise.com): Wise SPLITS the amount from
// execution — the amount lives on the QUOTE create (POST .../quotes) as a
// MAJOR-unit decimal `sourceAmount`/`targetAmount`; the transfer-create and the
// fund step carry NO amount. So the only single call that can be metered is the
// quote, and only when it ALSO binds the recipient (`targetAccount`) — otherwise
// the payee is unknown and the call must hold for approval. We meter strictly:
// require a bound targetAccount AND a SOURCE-funded amount (sourceAmount, the
// known debit); a target-fixed quote (only targetAmount) leaves the source debit
// uncertain, so → null (hold). Errs toward approval, never under-meters.
function wiseClassifyAmount(input: RestPassthroughInput): Money | null {
  if ((input.method ?? 'GET').toUpperCase() !== 'POST') return null;
  if (!/\/quotes\b/i.test((input.path ?? '').split('?')[0])) return null;
  const b = input.body;
  if (!b || typeof b !== 'object') return null;
  const body = b as Record<string, unknown>;
  const payee =
    typeof body.targetAccount === 'number' && body.targetAccount > 0
      ? String(body.targetAccount)
      : str(body.targetAccount);
  if (!payee) return null; // recipient not bound at quote time → can't allowlist → hold
  // v3 = sourceCurrency; legacy v1 = source. Meter the SOURCE leg (the actual debit).
  const currency = str(body.sourceCurrency) ?? str(body.source);
  return money(fromMajor(body.sourceAmount), payee, currency);
}

export const wiseRequestAction: ConnectorActionDefinition<RestPassthroughInput> = {
  ...makeRestPassthroughAction({
    kind: 'wise',
    description:
      'Call ANY Wise API endpoint (base api.transferwise.com, sandbox per the connection). Provide `path`, ' +
      'optional `method` (default GET), `query`, and `body`. Examples — profiles: {path:"/v2/profiles"}; ' +
      'transfer activity (the money in/out history — use THIS to see incoming/outgoing payments): ' +
      '{path:"/v1/transfers", query:{profile:"{profileId}"}}; ' +
      'balances: {path:"/v4/profiles/{profileId}/balances", query:{types:"STANDARD"}}; create quote: ' +
      '{path:"/v3/profiles/{profileId}/quotes", method:"POST", body:{sourceCurrency:"USD", targetCurrency:"EUR", sourceAmount:100}}. ' +
      'NOTE: Wise has NO `/transactions` route and the old `/v1/borderless-accounts/{id}/statement` is not available — ' +
      'read activity via `/v1/transfers` and balances via `/v4/profiles/{profileId}/balances`. Reference: docs.wise.com/api-docs.',
    getClient: (ctx) => getWiseClient(ctx),
  }),
  classifyAmount: wiseClassifyAmount,
};

export const wiseActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  wiseRequestAction as unknown as ConnectorActionDefinition,
]);
