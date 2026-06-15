// WS-CONNECTORS-SDK — Stripe connector action (full SDK passthrough).
//
// One passthrough tool dispatches any `stripe` SDK resource method, so the
// entire Stripe API (stripe.com/docs/api) is reachable, not a curated slice.
// The OAuth access token is the connected account's own key, so calls are
// already account-scoped — no Stripe-Account header injection needed.

import type { ConnectorActionDefinition } from '../../types';
import { makeSdkPassthroughAction, type SdkPassthroughInput } from '../../sdkPassthrough';
import { fromMinor, money, str, type Money } from '../../moneyClassify';
import { getStripeClient } from './client';

// Mandate metering (verified against stripe.com/docs/api): OUTBOUND spend is
// `payouts.create` (balance → your bank/card) and `transfers.create` (balance →
// a connected account). Both take `{amount, currency, destination}` where
// `amount` is a MINOR-unit integer (cents) — EXCEPT zero-decimal currencies
// (JPY, …) where it's already major; fromMinor handles that via the currency, so
// metering JPY can't silently under-count 100×. We gate on the METHOD allowlist,
// NOT the presence of amount/currency: paymentIntents.create / charges.create
// have the SAME shape but COLLECT money (inbound) — metering them as spend would
// be wrong. Anything else → null (no spend).
const STRIPE_SPEND_METHODS = new Set(['payouts.create', 'transfers.create']);

function stripeClassifyAmount(input: SdkPassthroughInput): Money | null {
  const method = typeof input.method === 'string' ? input.method.trim() : '';
  if (!STRIPE_SPEND_METHODS.has(method)) return null;
  // create() takes a single options object → `params`; tolerate a positional args[0].
  const p = input.params ?? (Array.isArray(input.args) ? input.args[0] : undefined);
  if (!p || typeof p !== 'object') return null;
  const params = p as Record<string, unknown>;
  const currency = str(params.currency);
  return money(fromMinor(params.amount, currency), str(params.destination), currency);
}

export const stripeApiAction: ConnectorActionDefinition<SdkPassthroughInput> = {
  ...makeSdkPassthroughAction({
    name: 'api',
    kind: 'stripe',
    description:
      'Call ANY Stripe API method. `method` is the resource path — e.g. "paymentIntents.create", ' +
      '"paymentIntents.retrieve", "customers.create", "customers.list", "customers.update", "invoices.create", ' +
      '"invoices.finalizeInvoice", "refunds.create", "subscriptions.create", "subscriptions.cancel", ' +
      '"charges.search", "checkout.sessions.create", "prices.list", "products.create". Create/list/update take a ' +
      'single object → use `params`. Methods that take an id first (retrieve/update/del/cancel) → use positional ' +
      '`args`. Examples — create: {method:"customers.create", params:{email:"a@b.com", name:"Acme"}}; ' +
      'retrieve: {method:"paymentIntents.retrieve", args:["pi_123"]}; update: ' +
      '{method:"customers.update", args:["cus_123", {metadata:{tier:"pro"}}]}. Reference: stripe.com/docs/api.',
    getClient: (ctx) => getStripeClient(ctx).client,
  }),
  classifyAmount: stripeClassifyAmount,
};

export const stripeActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  stripeApiAction as unknown as ConnectorActionDefinition,
]);
