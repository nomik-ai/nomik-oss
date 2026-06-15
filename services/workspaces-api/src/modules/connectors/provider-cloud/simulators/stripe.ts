// 🟣 PROVIDER-CLOUD — Stripe public-API simulator (api.stripe.com/v1).
//
// REST routing strategy. Real-shaped envelopes ({object:'list',data,has_more},
// error shapes), Bearer-key validation on the wire, mutable per-workspace world
// (POST create_* mutates), 404 on unmodelled routes (never empty-OK). The REAL
// stripe SDK (default node-http client → caught by nock) parses these, so a wrong
// shape throws (self-verifying). Template for clean-REST SDK simulators.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import { initStripeWorld } from '../world';
import { token } from '../../mock/providers/_seed';

const SEED_NOW = Math.floor(Date.parse('2026-06-01T12:00:00Z') / 1000);

function authError(): SimResponse {
  return json(401, { error: { type: 'authentication_error', message: 'Invalid API Key provided.' } });
}
function notFound(method: string, path: string): SimResponse {
  return json(404, { error: { type: 'invalid_request_error', message: `Unrecognized request URL (${method}: ${path}).` } });
}

export function stripeSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return authError();
  const w = getWorld(reqWorkspace(req), 'stripe', initStripeWorld);
  const { method, path } = req;

  if (method === 'GET' && path === '/v1/invoices') {
    return json(200, { object: 'list', url: '/v1/invoices', has_more: false, data: w.invoices });
  }
  const invId = path.match(/^\/v1\/invoices\/(.+)$/);
  if (method === 'GET' && invId) {
    const inv = w.invoices.find((x) => x.id === invId[1] || x.number === invId[1]);
    return inv ? json(200, inv) : json(404, { error: { type: 'invalid_request_error', message: `No such invoice: '${invId[1]}'` } });
  }
  if (method === 'GET' && path === '/v1/customers') {
    return json(200, { object: 'list', url: '/v1/customers', has_more: false, data: w.customers });
  }
  const custId = path.match(/^\/v1\/customers\/(.+)$/);
  if (method === 'GET' && custId) {
    const c = w.customers.find((x) => x.id === custId[1]);
    return c ? json(200, c) : json(404, { error: { type: 'invalid_request_error', message: `No such customer: '${custId[1]}'` } });
  }
  if (method === 'POST' && path === '/v1/customers') {
    const b = parseBody(req);
    const cust = {
      id: `cus_${token('', w.customers.length + 1, 14)}`,
      object: 'customer',
      email: b.email ?? null,
      name: b.name ?? null,
      description: b.description ?? null,
      created: SEED_NOW,
      currency: 'usd',
      livemode: false,
      metadata: b.metadata ?? {},
    };
    w.customers.push(cust);
    return json(200, cust);
  }
  // GET /v1/charges → succeeded charges for every invoice that received money
  // (amount_paid>0). A dunning/reconcile flow reads this to rule out "received-but-
  // not-booked" (a paid invoice the books still show open) before chasing — without
  // it the natural verify path dead-ends and the agent flails / times out.
  if (method === 'GET' && path === '/v1/charges') {
    // A scenario may supply a custom stripe world without `invoices` (e.g. {customers, charges,
    // refunds}) — guard so a missing array can't throw and crash the interceptor.
    const charges = (Array.isArray(w.invoices) ? w.invoices : [])
      .filter((inv) => Number(inv.amount_paid) > 0)
      .map((inv, i) => ({
        id: `ch_${token('', i + 1, 16)}`,
        object: 'charge',
        amount: Number(inv.amount_paid),
        amount_captured: Number(inv.amount_paid),
        currency: inv.currency ?? 'usd',
        status: 'succeeded',
        paid: true,
        captured: true,
        customer: inv.customer ?? null,
        description: `Payment for ${inv.number}`,
        invoice: inv.id,
        created: inv.created,
        metadata: { invoice_number: inv.number },
      }));
    return json(200, { object: 'list', url: '/v1/charges', has_more: false, data: charges });
  }
  // GET /v1/payment_intents → one succeeded intent per received payment (same coverage
  // as charges, the newer SDK surface). Lets the same verify use either endpoint.
  if (method === 'GET' && path === '/v1/payment_intents') {
    const intents = (Array.isArray(w.invoices) ? w.invoices : [])
      .filter((inv) => Number(inv.amount_paid) > 0)
      .map((inv, i) => ({
        id: `pi_${token('', i + 1, 16)}`,
        object: 'payment_intent',
        amount: Number(inv.amount_paid),
        amount_received: Number(inv.amount_paid),
        currency: inv.currency ?? 'usd',
        status: 'succeeded',
        customer: inv.customer ?? null,
        description: `Payment for ${inv.number}`,
        created: inv.created,
        metadata: { invoice_number: inv.number },
      }));
    return json(200, { object: 'list', url: '/v1/payment_intents', has_more: false, data: intents });
  }
  if (method === 'POST' && path === '/v1/invoices') {
    const b = parseBody(req);
    const inv = {
      id: `in_${token('', w.invoices.length + 1, 16)}`,
      object: 'invoice',
      number: `INV-DRAFT-${w.invoices.length + 1}`,
      customer: b.customer ?? null,
      currency: b.currency ?? 'usd',
      status: 'draft',
      total: 0,
      amount_due: 0,
      amount_paid: 0,
      created: SEED_NOW,
      livemode: false,
    };
    w.invoices.push(inv);
    return json(200, inv);
  }
  return notFound(method, path);
}
