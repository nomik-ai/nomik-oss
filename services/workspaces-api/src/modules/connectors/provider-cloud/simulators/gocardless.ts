// 🟣 PROVIDER-CLOUD — GoCardless public-API simulator (api.gocardless.com /
// api-sandbox.gocardless.com).
//
// The REAL gocardless-nodejs SDK (got → node-http, caught by nock) builds the
// request and PARSES the reply, so a wrong shape throws (self-verifying). Faithful
// to developer.gocardless.com/api-reference:
//   - Lists are enveloped: `{ <resource>: [...], meta: { cursors: { after, before },
//     limit } }`. The SDK reads `list.<resource>` AND `list.meta.cursors.after`, so
//     BOTH keys must exist.
//   - Single-resource (find/create/cancel) responses use the same PLURAL key with a
//     bare object: `{ <resource>: { ... } }`. The SDK does `response.body[<resource>]`.
//   - Money is in MINOR units (£12.00 → 1200) alongside an ISO-4217 `currency`.
//   - Ids are PREFIX + 12 upper-alphanumeric chars (CU/BA/MD/PM/SB/PO/CR…).
//   - `created_at` is ISO-8601 UTC with ms precision (`…000Z`); date-only fields
//     (`charge_date`, `next_possible_charge_date`, `arrival_date`, `start_date`) are
//     `YYYY-MM-DD`.
//   - Writes go on the wire as `{ <resource>: {...params} }` (the SDK's payloadKey);
//     creating a payment mutates the world so a follow-up list/find reads it back.
//   - Errors use the real envelope `{ error: { message, errors:[{reason,message}],
//     type, request_id, code } }` so `ApiError.buildFromResponse` parses them and the
//     SDK throws a faithful AuthenticationError / InvalidStateError / ApiError.
//
// Data is the shared business universe (mock/providers/_seed.ts: Northwind Trading
// Co. CUSTOMERS) — the same companies that appear as Stripe/QuickBooks customers
// pay us via recurring GoCardless collections. Deterministic (no Date.now/Math.random).

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import {
  customerByKey,
  isoDaysAgo,
  dateDaysAgo,
  dateDaysAhead,
  pick,
  detInt,
  token,
} from '../../mock/providers/_seed';

// ── World ─────────────────────────────────────────────────────────────────────

interface Customer {
  id: string;
  created_at: string;
  email: string;
  given_name: string;
  family_name: string;
  company_name: string | null;
  country_code: string;
  language: string;
  metadata: Record<string, string>;
}
interface CustomerBankAccount {
  id: string;
  created_at: string;
  account_holder_name: string;
  account_number_ending: string;
  bank_name: string;
  currency: string;
  country_code: string;
  enabled: boolean;
  metadata: Record<string, string>;
  links: { customer: string };
}
interface Mandate {
  id: string;
  created_at: string;
  reference: string;
  scheme: string;
  status: string;
  next_possible_charge_date: string;
  metadata: Record<string, string>;
  links: { customer_bank_account: string; creditor: string; customer: string };
}
interface Payment {
  id: string;
  created_at: string;
  amount: number;
  currency: string;
  status: string;
  charge_date: string;
  description: string | null;
  reference: string | null;
  amount_refunded: number;
  metadata: Record<string, string>;
  links: { mandate: string; creditor: string; payout: string | null; subscription: string | null };
}
interface Subscription {
  id: string;
  created_at: string;
  amount: number;
  currency: string;
  status: string;
  name: string;
  interval: number;
  interval_unit: string;
  day_of_month: string | null;
  start_date: string;
  end_date: string | null;
  payment_reference: string | null;
  metadata: Record<string, string>;
  links: { mandate: string };
}
interface Payout {
  id: string;
  created_at: string;
  amount: number;
  currency: string;
  status: string;
  arrival_date: string;
  reference: string | null;
  deducted_fees: { gocardless_fee: number };
  links: { creditor: string };
}

export interface GoCardlessWorld {
  customers: Customer[];
  bankAccounts: CustomerBankAccount[];
  mandates: Mandate[];
  payments: Payment[];
  subscriptions: Subscription[];
  payouts: Payout[];
}

const BANKS = ['BARCLAYS BANK PLC', 'HSBC UK', 'LLOYDS BANK PLC', 'DEUTSCHE BANK AG', 'BNP PARIBAS'];
const SCHEME_BY_CCY: Record<string, string> = { GBP: 'bacs', EUR: 'sepa_core', USD: 'ach' };
const CREDITOR_ID = `CR${token('', 9001, 12).toUpperCase().replace(/[^A-Z0-9]/g, '0')}`;

/** GoCardless ids are PREFIX + 12 chars of upper-case alphanumerics. */
function gcId(prefix: string, i: number): string {
  return `${prefix}${token('', i * 23 + 11, 12).toUpperCase().replace(/[^A-Z0-9]/g, '0')}`;
}

// Universe overlay: our REAL seed customers on direct debit. Coherent with the rest
// of the mock business (same companies as Stripe/QuickBooks). EUR for EU-domiciled
// (sepa_core), GBP otherwise (bacs).
const UNIVERSE_KEYS = ['acme', 'brightfin', 'kleinwerk', 'helia'] as const;
const CCY_BY_COUNTRY: Record<string, string> = { DE: 'EUR', IT: 'EUR', FR: 'EUR' };
const PLAN_AMOUNT_MINOR = [49900, 29900, 88000, 54000];

export function initGocardlessWorld(): GoCardlessWorld {
  const customers: Customer[] = [];
  const bankAccounts: CustomerBankAccount[] = [];
  const mandates: Mandate[] = [];
  const payments: Payment[] = [];
  const subscriptions: Subscription[] = [];
  const payouts: Payout[] = [];

  UNIVERSE_KEYS.forEach((key, j) => {
    const seed = customerByKey(key);
    const [given, ...rest] = seed.contactName.split(' ');
    const family = rest.join(' ') || seed.name;
    const ci = 1000 + j;
    const currency = CCY_BY_COUNTRY[seed.country] ?? 'GBP';

    const customer: Customer = {
      id: gcId('CU', ci),
      created_at: isoDaysAgo(600 + j * 30),
      email: seed.contactEmail,
      given_name: given,
      family_name: family,
      company_name: seed.name,
      country_code: currency === 'EUR' ? seed.country : 'GB',
      language: currency === 'EUR' ? (seed.country === 'DE' ? 'de' : 'en') : 'en',
      metadata: { universe_key: seed.key },
    };
    const ba: CustomerBankAccount = {
      id: gcId('BA', ci),
      created_at: isoDaysAgo(599 + j * 30),
      account_holder_name: seed.name,
      account_number_ending: String(2000 + j * 211).slice(-2),
      bank_name: pick(BANKS, ci),
      currency,
      country_code: currency === 'EUR' ? seed.country : 'GB',
      enabled: true,
      metadata: {},
      links: { customer: customer.id },
    };
    const mandate: Mandate = {
      id: gcId('MD', ci),
      created_at: isoDaysAgo(598 + j * 30),
      reference: `MANDATE-${seed.key.toUpperCase()}`,
      scheme: SCHEME_BY_CCY[currency] ?? 'bacs',
      status: 'active',
      next_possible_charge_date: dateDaysAhead(5 + j),
      metadata: {},
      links: { customer_bank_account: ba.id, creditor: CREDITOR_ID, customer: customer.id },
    };
    const amount = PLAN_AMOUNT_MINOR[j % PLAN_AMOUNT_MINOR.length];
    const subscription: Subscription = {
      id: gcId('SB', ci),
      created_at: isoDaysAgo(597 + j * 30),
      amount,
      currency,
      status: 'active',
      name: `${seed.name} — Monthly Plan`,
      interval: 1,
      interval_unit: 'monthly',
      day_of_month: String(1 + j),
      start_date: dateDaysAgo(120 + j * 5),
      end_date: null,
      payment_reference: `SUB-${seed.key.toUpperCase()}`,
      metadata: {},
      links: { mandate: mandate.id },
    };
    // Last month paid_out, this month pending_submission.
    const recurring: Payment[] = [
      {
        id: gcId('PM', ci * 2),
        created_at: isoDaysAgo(31 + j),
        amount,
        currency,
        status: 'paid_out',
        charge_date: dateDaysAgo(30 + j),
        description: subscription.name,
        reference: `SUB-${seed.key.toUpperCase()}-2026-05`,
        amount_refunded: 0,
        metadata: {},
        links: { mandate: mandate.id, creditor: CREDITOR_ID, payout: gcId('PO', j % 12), subscription: subscription.id },
      },
      {
        id: gcId('PM', ci * 2 + 1),
        created_at: isoDaysAgo(1 + j),
        amount,
        currency,
        status: 'pending_submission',
        charge_date: dateDaysAhead(2 + j),
        description: subscription.name,
        reference: `SUB-${seed.key.toUpperCase()}-2026-06`,
        amount_refunded: 0,
        metadata: {},
        links: { mandate: mandate.id, creditor: CREDITOR_ID, payout: null, subscription: subscription.id },
      },
    ];

    customers.push(customer);
    bankAccounts.push(ba);
    mandates.push(mandate);
    subscriptions.push(subscription);
    payments.push(...recurring);
  });

  // A handful of payouts to our own creditor bank account.
  for (let i = 0; i < 6; i++) {
    payouts.push({
      id: gcId('PO', i),
      created_at: isoDaysAgo(i * 7 + 1),
      amount: detInt(i, 5_000, 480_000),
      currency: 'GBP',
      status: pick(['paid', 'paid', 'paid', 'pending'], i),
      arrival_date: dateDaysAgo(i * 7),
      reference: null,
      deducted_fees: { gocardless_fee: detInt(i, 50, 2_400) },
      links: { creditor: CREDITOR_ID },
    });
  }

  return { customers, bankAccounts, mandates, payments, subscriptions, payouts };
}

// ── Wire helpers ─────────────────────────────────────────────────────────────

const SEED_NOW = isoDaysAgo(0); // ms-precision ISO, the world's as-of instant.
const GC_LIMIT_DEFAULT = 500;
const GC_LIMIT_MAX = 500;

/** GoCardless list envelope: `{ <resource>: [...], meta: { cursors:{after,before},
 *  limit } }`. The mock returns everything in one page, so both cursors are null. */
function listEnvelope(resource: string, rows: unknown[], limit?: number): SimResponse {
  const lim = Math.min(Math.max(limit ?? GC_LIMIT_DEFAULT, 1), GC_LIMIT_MAX);
  return json(200, { [resource]: rows, meta: { cursors: { after: null, before: null }, limit: lim } });
}

/** Single-resource envelope: `{ <resource>: { ...object } }` (plural key, bare object). */
function oneEnvelope(resource: string, obj: unknown, statusCode = 200): SimResponse {
  return json(statusCode, { [resource]: obj });
}

/** Faithful GoCardless error envelope — parsed by ApiError.buildFromResponse. */
function gcError(statusCode: number, type: string, reason: string, message: string): SimResponse {
  return json(statusCode, {
    error: {
      message,
      errors: [{ reason, message }],
      documentation_url: `https://developer.gocardless.com/api-reference#${reason}`,
      type,
      request_id: 'req_simulator',
      code: statusCode,
    },
  });
}

function authError(): SimResponse {
  return gcError(401, 'invalid_api_usage', 'authentication_failed', 'Invalid token.');
}
function notFound(resourceWord: string, id: string): SimResponse {
  return gcError(404, 'invalid_api_usage', 'resource_not_found', `Resource not found. The ${resourceWord} '${id}' does not exist.`);
}
function unrecognized(method: string, path: string): SimResponse {
  return gcError(404, 'invalid_api_usage', 'not_found', `Resource not found (${method} ${path}).`);
}

function numFromBody(b: Record<string, unknown>, key: string): number | undefined {
  const v = b[key];
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v);
  return undefined;
}

// Map URL path segment → world collection + plural resource key.
const COLLECTIONS = {
  customers: 'customers',
  customer_bank_accounts: 'bankAccounts',
  mandates: 'mandates',
  payments: 'payments',
  subscriptions: 'subscriptions',
  payouts: 'payouts',
} as const;
type Segment = keyof typeof COLLECTIONS;

// ── Simulator ────────────────────────────────────────────────────────────────

export function gocardlessSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return authError();
  const w = getWorld(reqWorkspace(req), 'gocardless', initGocardlessWorld);
  const { method, path } = req;

  // Strip a leading slash; got sends the path without one but normalize anyway.
  const p = path.replace(/^\/+/, '');
  const segments = p.split('/').filter(Boolean); // e.g. ['payments'] or ['payments','PM123','actions','cancel']
  const resourceSeg = segments[0] as Segment | undefined;

  if (!resourceSeg || !(resourceSeg in COLLECTIONS)) return unrecognized(method, path);
  const worldKey = COLLECTIONS[resourceSeg];
  const rows = w[worldKey] as unknown as Array<Record<string, unknown>>;

  // ── Collection routes: /<resource> ─────────────────────────────────────────
  if (segments.length === 1) {
    if (method === 'GET') {
      let result = [...rows];
      const q = req.query;
      // GoCardless supports common filters on these resources.
      const customer = q.get('customer');
      const mandate = q.get('mandate');
      const subscription = q.get('subscription');
      const status = q.get('status');
      if (status) result = result.filter((r) => r.status === status);
      if (resourceSeg === 'payments') {
        if (mandate) result = result.filter((r) => (r.links as { mandate?: string })?.mandate === mandate);
        if (subscription) result = result.filter((r) => (r.links as { subscription?: string })?.subscription === subscription);
        if (customer) {
          const baIds = new Set(w.bankAccounts.filter((b) => b.links.customer === customer).map((b) => b.id));
          const mdIds = new Set(w.mandates.filter((m) => baIds.has(m.links.customer_bank_account)).map((m) => m.id));
          result = result.filter((r) => mdIds.has((r.links as { mandate: string }).mandate));
        }
      } else if (resourceSeg === 'mandates') {
        if (customer) result = result.filter((r) => (r.links as { customer?: string })?.customer === customer);
      } else if (resourceSeg === 'subscriptions') {
        if (mandate) result = result.filter((r) => (r.links as { mandate?: string })?.mandate === mandate);
        if (customer) {
          const mdIds = new Set(w.mandates.filter((m) => m.links.customer === customer).map((m) => m.id));
          result = result.filter((r) => mdIds.has((r.links as { mandate: string }).mandate));
        }
      } else if (resourceSeg === 'customer_bank_accounts') {
        if (customer) result = result.filter((r) => (r.links as { customer?: string })?.customer === customer);
      }
      const limitParam = q.get('limit');
      const limit = limitParam != null && limitParam !== '' ? Number(limitParam) : undefined;
      return listEnvelope(resourceSeg, result, Number.isFinite(limit) ? limit : undefined);
    }
    if (method === 'POST') {
      return createResource(resourceSeg, w, req);
    }
    return unrecognized(method, path);
  }

  // ── Member routes: /<resource>/:id and /<resource>/:id/actions/:action ──────
  const id = segments[1];
  const existing = rows.find((r) => r.id === id);

  // Action: POST /<resource>/:id/actions/<action>
  if (segments.length >= 3 && segments[2] === 'actions') {
    const action = segments[3];
    if (method !== 'POST') return unrecognized(method, path);
    if (!existing) return notFound(resourceSeg.replace(/s$/, ''), id);
    return runAction(resourceSeg, action, existing, req);
  }

  // GET /<resource>/:id (find)
  if (segments.length === 2 && method === 'GET') {
    if (!existing) return notFound(resourceSeg.replace(/s$/, ''), id);
    return oneEnvelope(resourceSeg, existing);
  }

  // PUT /<resource>/:id (update)
  if (segments.length === 2 && method === 'PUT') {
    if (!existing) return notFound(resourceSeg.replace(/s$/, ''), id);
    const body = parseBody(req);
    const patch = (body[resourceSeg] ?? body) as Record<string, unknown>;
    if (patch && typeof patch === 'object') {
      if (patch.metadata && typeof patch.metadata === 'object') {
        existing.metadata = { ...(existing.metadata as Record<string, string>), ...(patch.metadata as Record<string, string>) };
      }
    }
    return oneEnvelope(resourceSeg, existing);
  }

  return unrecognized(method, path);
}

// ── Create ───────────────────────────────────────────────────────────────────

function createResource(seg: Segment, w: GoCardlessWorld, req: SimRequest): SimResponse {
  const body = parseBody(req);
  // SDK wraps the request as { <resource>: {...params} } (payloadKey).
  const params = (body[seg] ?? body) as Record<string, unknown>;

  if (seg === 'payments') {
    const links = (params.links ?? {}) as { mandate?: string };
    const amount = numFromBody(params, 'amount');
    const currency = typeof params.currency === 'string' ? params.currency : undefined;
    if (!links.mandate) return gcError(422, 'validation_failed', 'blank', 'links[mandate] is required.');
    if (amount == null) return gcError(422, 'validation_failed', 'blank', 'amount is required.');
    if (!currency) return gcError(422, 'validation_failed', 'blank', 'currency is required.');
    const mandate = w.mandates.find((m) => m.id === links.mandate);
    if (!mandate) return notFound('mandate', links.mandate);
    // Real GoCardless rejects collection against a non-active mandate.
    if (mandate.status !== 'active') {
      return gcError(422, 'invalid_state', 'mandate_is_inactive', `The mandate ${links.mandate} is ${mandate.status}, so a payment cannot be created.`);
    }
    const payment: Payment = {
      id: gcId('PM', w.payments.length + 5000),
      created_at: SEED_NOW,
      amount,
      currency,
      status: 'pending_submission',
      charge_date: typeof params.charge_date === 'string' ? params.charge_date : mandate.next_possible_charge_date,
      description: typeof params.description === 'string' ? params.description : null,
      reference: typeof params.reference === 'string' ? params.reference : null,
      amount_refunded: 0,
      metadata: (params.metadata as Record<string, string>) ?? {},
      links: { mandate: links.mandate, creditor: mandate.links.creditor, payout: null, subscription: null },
    };
    w.payments.push(payment);
    return oneEnvelope('payments', payment, 201);
  }

  if (seg === 'customers') {
    const customer: Customer = {
      id: gcId('CU', w.customers.length + 5000),
      created_at: SEED_NOW,
      email: typeof params.email === 'string' ? params.email : '',
      given_name: typeof params.given_name === 'string' ? params.given_name : '',
      family_name: typeof params.family_name === 'string' ? params.family_name : '',
      company_name: typeof params.company_name === 'string' ? params.company_name : null,
      country_code: typeof params.country_code === 'string' ? params.country_code : 'GB',
      language: typeof params.language === 'string' ? params.language : 'en',
      metadata: (params.metadata as Record<string, string>) ?? {},
    };
    w.customers.push(customer);
    return oneEnvelope('customers', customer, 201);
  }

  if (seg === 'subscriptions') {
    const links = (params.links ?? {}) as { mandate?: string };
    const amount = numFromBody(params, 'amount');
    const currency = typeof params.currency === 'string' ? params.currency : undefined;
    if (!links.mandate) return gcError(422, 'validation_failed', 'blank', 'links[mandate] is required.');
    if (amount == null) return gcError(422, 'validation_failed', 'blank', 'amount is required.');
    if (!currency) return gcError(422, 'validation_failed', 'blank', 'currency is required.');
    const mandate = w.mandates.find((m) => m.id === links.mandate);
    if (!mandate) return notFound('mandate', links.mandate);
    const sub: Subscription = {
      id: gcId('SB', w.subscriptions.length + 5000),
      created_at: SEED_NOW,
      amount,
      currency,
      status: 'active',
      name: typeof params.name === 'string' ? params.name : '',
      interval: typeof params.interval === 'number' ? params.interval : 1,
      interval_unit: typeof params.interval_unit === 'string' ? params.interval_unit : 'monthly',
      day_of_month: typeof params.day_of_month === 'string' ? params.day_of_month : null,
      start_date: typeof params.start_date === 'string' ? params.start_date : dateDaysAhead(5),
      end_date: null,
      payment_reference: typeof params.payment_reference === 'string' ? params.payment_reference : null,
      metadata: (params.metadata as Record<string, string>) ?? {},
      links: { mandate: links.mandate },
    };
    w.subscriptions.push(sub);
    return oneEnvelope('subscriptions', sub, 201);
  }

  // Other creatable resources are not modelled in the universe — fail honestly.
  return gcError(422, 'invalid_api_usage', 'not_supported', `Creating ${seg} is not supported by this simulator.`);
}

// ── Actions (cancel etc.) ──────────────────────────────────────────────────────

function runAction(seg: Segment, action: string | undefined, existing: Record<string, unknown>, _req: SimRequest): SimResponse {
  if (action === 'cancel') {
    if (seg === 'mandates') {
      existing.status = 'cancelled';
      return oneEnvelope('mandates', existing);
    }
    if (seg === 'payments') {
      const status = existing.status as string;
      // Real GoCardless only allows cancelling not-yet-submitted payments.
      if (!['pending_customer_approval', 'pending_submission'].includes(status)) {
        return gcError(422, 'invalid_state', 'cancellation_not_allowed', `This payment cannot be cancelled as it is ${status}.`);
      }
      existing.status = 'cancelled';
      return oneEnvelope('payments', existing);
    }
    if (seg === 'subscriptions') {
      existing.status = 'cancelled';
      return oneEnvelope('subscriptions', existing);
    }
  }
  if (action === 'reinstate' && seg === 'mandates') {
    existing.status = 'pending_submission';
    return oneEnvelope('mandates', existing);
  }
  return gcError(422, 'invalid_api_usage', 'not_supported', `Action ${seg}.${action} is not supported by this simulator.`);
}
