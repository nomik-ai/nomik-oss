// 🟣 PROVIDER-CLOUD — Plaid public-API simulator (sandbox.plaid.com / production.plaid.com).
//
// SDK-passthrough strategy: the REAL `plaid` SDK (v42, axios on node-http → caught by
// the nock layer) builds POST requests to fixed REST paths (/accounts/get,
// /transactions/get, /transactions/sync, /accounts/balance/get, /item/get, …) with the
// request object in the JSON body and credentials on the wire via the
// `PLAID-CLIENT-ID` / `PLAID-SECRET` headers. The adapter's `api` action dispatches any
// PlaidApi method, then unwraps axios's `.data` envelope — so this simulator returns the
// Plaid payload DIRECTLY as the HTTP body (axios re-wraps it in `.data`, the adapter
// unwraps it). A wrong shape makes the OpenAPI-generated SDK / axios throw, so the test
// that calls the real adapter is the correctness gate.
//
// Tenancy: Plaid authenticates with the `PLAID-SECRET` header (NOT Authorization), so the
// default reqWorkspace helper (which reads authorization/x-api-key) can't see the
// workspace. We derive the workspace from the secret header here via workspaceFromAuth,
// because the mock secret embeds `~ws~<id>~` (state.ts/mockToken).
//
// Coherent with the shared universe (_seed.ts → Northwind Trading Co.): the checking
// account carries deposits from PAID universe invoices (money IN = NEGATIVE) and debits
// to universe VENDORS (money OUT = POSITIVE), so a reconciler matches a bank deposit to a
// Stripe/QuickBooks invoice and a vendor debit to a bill — exactly like the action-mock.
//
// Money unit: MAJOR-unit dollar floats (universe AMOUNTS are CENTS → /100). Sign
// convention mirrors real Plaid: amount POSITIVE = outflow, NEGATIVE = inflow.
// Deterministic (no Date.now()/Math.random()).

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { workspaceFromAuth } from '../state';
import { json } from '../helpers';
import {
  CUSTOMERS,
  VENDORS,
  INVOICES,
  customerByKey,
  dateDaysAgo,
  isoDaysAgo,
  pick,
  detInt,
  token,
} from '../../mock/providers/_seed';

// ── Real Plaid object shapes (mirror mock/providers/plaid.ts) ────────────────
interface Balances {
  available: number | null;
  current: number | null;
  limit: number | null;
  iso_currency_code: string | null;
  unofficial_currency_code: string | null;
  last_updated_datetime: string | null;
}
interface Account {
  account_id: string;
  balances: Balances;
  mask: string | null;
  name: string;
  official_name: string | null;
  type: string;
  subtype: string | null;
  verification_status: string | null;
  persistent_account_id: string;
  holder_category: string | null;
}
interface PFC { primary: string; detailed: string; confidence_level: string }
interface Location {
  address: string | null; city: string | null; region: string | null;
  postal_code: string | null; country: string | null;
  lat: number | null; lon: number | null; store_number: string | null;
}
interface PaymentMeta {
  by_order_of: string | null; payee: string | null; payer: string | null;
  payment_method: string | null; payment_processor: string | null;
  ppd_id: string | null; reason: string | null; reference_number: string | null;
}
interface Counterparty {
  name: string; type: string; entity_id: string | null;
  website: string | null; logo_url: string | null; confidence_level: string;
}
interface Transaction {
  account_id: string;
  account_owner: string | null;
  amount: number;
  iso_currency_code: string | null;
  unofficial_currency_code: string | null;
  category: string[] | null;
  category_id: string | null;
  check_number: string | null;
  date: string;
  datetime: string | null;
  authorized_date: string | null;
  authorized_datetime: string | null;
  location: Location;
  name: string;
  merchant_name: string | null;
  merchant_entity_id: string | null;
  logo_url: string | null;
  website: string | null;
  payment_meta: PaymentMeta;
  payment_channel: string;
  pending: boolean;
  pending_transaction_id: string | null;
  personal_finance_category: PFC;
  personal_finance_category_icon_url: string;
  transaction_id: string;
  transaction_code: string | null;
  transaction_type: string;
  counterparties: Counterparty[];
}
interface Item {
  item_id: string;
  institution_id: string;
  institution_name: string;
  webhook: string | null;
  auth_method: string | null;
  error: null;
  available_products: string[];
  billed_products: string[];
  products: string[];
  consented_products: string[];
  consent_expiration_time: string | null;
  update_type: string;
}
interface PlaidWorld { accounts: Account[]; transactions: Transaction[]; item: Item }

// [merchant, pfc.primary, pfc.detailed, legacy category[], legacy category_id, counterparty.type]
const MERCHANTS: ReadonlyArray<[string, string, string, string[], string, string]> = [
  ['Starbucks', 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_COFFEE', ['Food and Drink', 'Restaurants', 'Coffee Shop'], '13005043', 'merchant'],
  ['Uber', 'TRANSPORTATION', 'TRANSPORTATION_TAXIS_AND_RIDE_SHARES', ['Travel', 'Taxi'], '22016000', 'merchant'],
  ['Amazon', 'GENERAL_MERCHANDISE', 'GENERAL_MERCHANDISE_ONLINE_MARKETPLACES', ['Shops', 'Digital Purchase'], '19019000', 'marketplace'],
  ['Whole Foods', 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES', ['Shops', 'Supermarkets and Groceries'], '19047000', 'merchant'],
  ['Netflix', 'ENTERTAINMENT', 'ENTERTAINMENT_TV_AND_MOVIES', ['Service', 'Subscription'], '18068004', 'merchant'],
  ['Shell', 'TRANSPORTATION', 'TRANSPORTATION_GAS', ['Travel', 'Gas Stations'], '22009000', 'merchant'],
  ['Target', 'GENERAL_MERCHANDISE', 'GENERAL_MERCHANDISE_SUPERSTORES', ['Shops', 'Department Stores'], '19013000', 'merchant'],
  ['United Airlines', 'TRAVEL', 'TRAVEL_FLIGHTS', ['Travel', 'Airlines and Aviation Services'], '22001000', 'merchant'],
  ['Comcast', 'RENT_AND_UTILITIES', 'RENT_AND_UTILITIES_INTERNET_AND_CABLE', ['Service', 'Cable'], '18020004', 'merchant'],
  ['PG&E', 'RENT_AND_UTILITIES', 'RENT_AND_UTILITIES_GAS_AND_ELECTRICITY', ['Service', 'Utilities'], '18068000', 'merchant'],
];
const CITIES: ReadonlyArray<[string, string, string]> = [
  ['San Francisco', 'CA', '94103'], ['New York', 'NY', '10001'],
  ['Austin', 'TX', '78701'], ['Seattle', 'WA', '98101'],
];
const CONFIDENCE: ReadonlyArray<string> = ['VERY_HIGH', 'HIGH', 'MEDIUM'];

/** Plaid ids are ~37-char opaque alphanumeric strings (account_id / transaction_id). */
function plaidId(i: number): string {
  return token('', i * 17 + 3, 37);
}
function pfcIcon(primary: string): string {
  return `https://plaid-category-icons.plaid.com/PFC_${primary}.png`;
}
function emptyPaymentMeta(): PaymentMeta {
  return { by_order_of: null, payee: null, payer: null, payment_method: null, payment_processor: null, ppd_id: null, reason: null, reference_number: null };
}
/** A Plaid request_id (deterministic 14-char). */
function requestId(seq: number): string {
  return token('', seq * 23 + 7, 14);
}

export function initPlaidWorld(): PlaidWorld {
  const accounts: Account[] = [
    {
      account_id: plaidId(1),
      balances: { available: 18_420.55, current: 19_100.10, limit: null, iso_currency_code: 'USD', unofficial_currency_code: null, last_updated_datetime: isoDaysAgo(0) },
      mask: '0000', name: 'Plaid Checking', official_name: 'Plaid Gold Standard 0% Interest Checking',
      type: 'depository', subtype: 'checking', verification_status: null, persistent_account_id: token('', 7001, 60), holder_category: 'business',
    },
    {
      account_id: plaidId(2),
      balances: { available: 27_980.00, current: 28_400.00, limit: null, iso_currency_code: 'USD', unofficial_currency_code: null, last_updated_datetime: isoDaysAgo(0) },
      mask: '1111', name: 'Plaid Saving', official_name: 'Plaid Silver Standard 0.1% Interest Saving',
      type: 'depository', subtype: 'savings', verification_status: null, persistent_account_id: token('', 7002, 60), holder_category: 'business',
    },
    {
      account_id: plaidId(3),
      balances: { available: 6_410.00, current: 2_490.00, limit: 10_000, iso_currency_code: 'USD', unofficial_currency_code: null, last_updated_datetime: isoDaysAgo(0) },
      mask: '3333', name: 'Plaid Credit Card', official_name: 'Plaid Diamond 12.5% APR Interest Credit Card',
      type: 'credit', subtype: 'credit card', verification_status: null, persistent_account_id: token('', 7003, 60), holder_category: 'business',
    },
  ];

  const transactions: Transaction[] = [];
  for (let i = 0; i < 60; i++) {
    const [name, primary, detailed, legacy, categoryId, cpType] = pick(MERCHANTS, i);
    const isBill = primary === 'RENT_AND_UTILITIES' || primary === 'TRAVEL';
    const amount = isBill
      ? detInt(i, 80, 1_400) + detInt(i, 0, 99) / 100
      : detInt(i, 2, 350) + detInt(i, 50, 99) / 100; // money OUT = POSITIVE
    const pending = i % 10 === 0;
    const [city, region, postal] = pick(CITIES, i);
    const acct = pick(accounts, i).account_id;
    const channel = pick(['online', 'in store', 'other'], i);
    const inStore = channel === 'in store';
    const day = i * 2 + (i % 3);
    transactions.push({
      account_id: acct,
      account_owner: null,
      amount: Number(amount.toFixed(2)),
      iso_currency_code: 'USD',
      unofficial_currency_code: null,
      category: legacy,
      category_id: categoryId,
      check_number: null,
      date: dateDaysAgo(day),
      datetime: pending ? null : isoDaysAgo(day, 11),
      authorized_date: dateDaysAgo(day + 1),
      authorized_datetime: pending ? null : isoDaysAgo(day + 1, 10),
      location: {
        address: inStore ? `${100 + (i % 800)} Market St` : null,
        city: inStore ? city : null,
        region: inStore ? region : null,
        postal_code: inStore ? postal : null,
        country: inStore ? 'US' : null,
        lat: null, lon: null,
        store_number: inStore ? String(1000 + (i % 9000)) : null,
      },
      name: name.toUpperCase(),
      merchant_name: name,
      merchant_entity_id: token('', i * 31 + 11, 37),
      logo_url: `https://plaid-merchant-logos.plaid.com/${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.png`,
      website: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '')}.com`,
      payment_meta: emptyPaymentMeta(),
      payment_channel: channel,
      pending,
      pending_transaction_id: null,
      personal_finance_category: { primary, detailed, confidence_level: pick(CONFIDENCE, i) },
      personal_finance_category_icon_url: pfcIcon(primary),
      transaction_id: plaidId(100 + i),
      transaction_code: null,
      transaction_type: inStore ? 'place' : 'digital',
      counterparties: [{
        name, type: cpType, entity_id: token('', i * 31 + 11, 37),
        website: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '')}.com`,
        logo_url: `https://plaid-merchant-logos.plaid.com/${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.png`,
        confidence_level: pick(CONFIDENCE, i),
      }],
    });
  }

  // ── Shared-universe overlay on the checking account ──────────────────────────
  const checking = accounts[0].account_id;
  let u = 0;

  // (a) customer DEPOSITS from PAID invoices (money IN → NEGATIVE amount).
  const customerKeys = new Set(CUSTOMERS.map((c) => c.key));
  for (const inv of INVOICES.filter((iv) => iv.status === 'paid' && customerKeys.has(iv.customerKey)).slice(0, 4)) {
    const cust = customerByKey(inv.customerKey);
    const settledDaysAgo = inv.dueDaysAgo - 1;
    transactions.push({
      account_id: checking,
      account_owner: null,
      amount: Number((-inv.amountCents / 100).toFixed(2)),
      iso_currency_code: 'USD',
      unofficial_currency_code: null,
      category: ['Transfer', 'Deposit'],
      category_id: '21007000',
      check_number: null,
      date: dateDaysAgo(settledDaysAgo),
      datetime: isoDaysAgo(settledDaysAgo, 9),
      authorized_date: dateDaysAgo(settledDaysAgo),
      authorized_datetime: isoDaysAgo(settledDaysAgo, 9),
      location: { address: null, city: null, region: null, postal_code: null, country: null, lat: null, lon: null, store_number: null },
      name: `ACH DEPOSIT ${cust.name.toUpperCase()} ${inv.number}`,
      merchant_name: cust.name,
      merchant_entity_id: null,
      logo_url: null,
      website: null,
      payment_meta: { ...emptyPaymentMeta(), payer: cust.name, reference_number: inv.number, payment_method: 'ACH' },
      payment_channel: 'other',
      pending: false,
      pending_transaction_id: null,
      personal_finance_category: { primary: 'INCOME', detailed: 'INCOME_OTHER_INCOME', confidence_level: 'HIGH' },
      personal_finance_category_icon_url: pfcIcon('INCOME'),
      transaction_id: plaidId(200 + u),
      transaction_code: 'direct deposit',
      transaction_type: 'special',
      counterparties: [{ name: cust.name, type: 'merchant', entity_id: null, website: null, logo_url: null, confidence_level: 'HIGH' }],
    });
    u += 1;
  }

  // (b) vendor DEBITS to universe VENDORS (money OUT → POSITIVE amount).
  const vendorPfc: Record<string, [string, string, string[], string]> = {
    Infrastructure: ['GENERAL_SERVICES', 'GENERAL_SERVICES_OTHER_GENERAL_SERVICES', ['Service', 'Computing'], '18045000'],
    Software: ['GENERAL_SERVICES', 'GENERAL_SERVICES_OTHER_GENERAL_SERVICES', ['Service', 'Subscription'], '18045000'],
    Office: ['RENT_AND_UTILITIES', 'RENT_AND_UTILITIES_RENT', ['Service', 'Rent'], '18024000'],
    Payroll: ['TRANSFER_OUT', 'TRANSFER_OUT_OTHER_TRANSFER_OUT', ['Transfer', 'Payroll'], '21009000'],
    Marketing: ['GENERAL_SERVICES', 'GENERAL_SERVICES_ADVERTISING_AND_MARKETING', ['Service', 'Advertising'], '18003000'],
    Travel: ['TRAVEL', 'TRAVEL_FLIGHTS', ['Travel', 'Airlines and Aviation Services'], '22001000'],
  };
  for (const vendor of VENDORS.slice(0, 6)) {
    const [primary, detailed, legacy, categoryId] = vendorPfc[vendor.category] ?? vendorPfc.Software;
    const paidDaysAgo = 3 + u * 4;
    transactions.push({
      account_id: checking,
      account_owner: null,
      amount: Number((vendor.typicalAmountCents / 100).toFixed(2)),
      iso_currency_code: 'USD',
      unofficial_currency_code: null,
      category: legacy,
      category_id: categoryId,
      check_number: null,
      date: dateDaysAgo(paidDaysAgo),
      datetime: isoDaysAgo(paidDaysAgo, 8),
      authorized_date: dateDaysAgo(paidDaysAgo),
      authorized_datetime: isoDaysAgo(paidDaysAgo, 8),
      location: { address: null, city: 'San Francisco', region: 'CA', postal_code: null, country: 'US', lat: null, lon: null, store_number: null },
      name: vendor.name.toUpperCase(),
      merchant_name: vendor.name,
      merchant_entity_id: token('', 5000 + u, 37),
      logo_url: `https://plaid-merchant-logos.plaid.com/${vendor.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.png`,
      website: `${vendor.name.toLowerCase().replace(/[^a-z0-9]+/g, '')}.com`,
      payment_meta: { ...emptyPaymentMeta(), payee: vendor.name },
      payment_channel: 'online',
      pending: false,
      pending_transaction_id: null,
      personal_finance_category: { primary, detailed, confidence_level: 'HIGH' },
      personal_finance_category_icon_url: pfcIcon(primary),
      transaction_id: plaidId(300 + u),
      transaction_code: null,
      transaction_type: 'digital',
      counterparties: [{
        name: vendor.name, type: 'merchant', entity_id: token('', 5000 + u, 37),
        website: `${vendor.name.toLowerCase().replace(/[^a-z0-9]+/g, '')}.com`,
        logo_url: `https://plaid-merchant-logos.plaid.com/${vendor.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.png`,
        confidence_level: 'HIGH',
      }],
    });
    u += 1;
  }

  const item: Item = {
    item_id: plaidId(900),
    institution_id: 'ins_109508',
    institution_name: 'First Platypus Bank',
    webhook: null,
    auth_method: null,
    error: null,
    available_products: ['balance', 'identity', 'auth'],
    billed_products: ['transactions'],
    products: ['transactions'],
    consented_products: ['transactions', 'balance'],
    consent_expiration_time: null,
    update_type: 'background',
  };
  return { accounts, transactions, item };
}

// ── Wire helpers ─────────────────────────────────────────────────────────────

/** Plaid auth lives in the PLAID-SECRET header (not Authorization). Derive the
 *  workspace from it; the mock secret embeds `~ws~<id>~`. Client_id/secret may also
 *  appear in the request body (real Plaid accepts both), so accept that too. */
function plaidWorkspace(req: SimRequest, body: Record<string, unknown>): string {
  const secret = req.headers['plaid-secret'] ?? (typeof body.secret === 'string' ? body.secret : '');
  return workspaceFromAuth(secret);
}

/** Has the request presented BOTH a client-id and a secret (header or body)? */
function hasPlaidAuth(req: SimRequest, body: Record<string, unknown>): boolean {
  const clientId = req.headers['plaid-client-id'] ?? (typeof body.client_id === 'string' ? body.client_id : '');
  const secret = req.headers['plaid-secret'] ?? (typeof body.secret === 'string' ? body.secret : '');
  return Boolean(clientId) && Boolean(secret);
}

/** Parse the JSON request body (Plaid is always application/json). */
function plaidBody(req: SimRequest): Record<string, unknown> {
  const raw = req.body;
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Throw a real Plaid error envelope at a given HTTP status. axios treats >=400 as a
 *  rejection (the SDK throws), so the body must mirror plaid.com/docs/errors. */
function plaidError(opts: { error_type: string; error_code: string; error_message: string; display_message: string | null; status: number; causes?: unknown[] }): SimResponse {
  const body = {
    error_type: opts.error_type,
    error_code: opts.error_code,
    error_code_reason: null,
    error_message: opts.error_message,
    display_message: opts.display_message,
    request_id: token('', opts.error_code.length * 13 + 1, 14),
    causes: opts.causes ?? [],
    status: opts.status,
    documentation_url: `https://plaid.com/docs/errors/${opts.error_type.toLowerCase()}/#${opts.error_code.toLowerCase()}`,
    suggested_action: null,
  };
  return json(opts.status, body);
}

function authError(): SimResponse {
  return plaidError({
    error_type: 'INVALID_INPUT', error_code: 'INVALID_API_KEYS', status: 400,
    error_message: 'invalid client_id or secret provided', display_message: null,
  });
}

function filterByIds(accounts: Account[], ids?: string[]): Account[] {
  if (!ids || ids.length === 0) return accounts;
  const set = new Set(ids);
  return accounts.filter((a) => set.has(a.account_id));
}

// ── Simulator ────────────────────────────────────────────────────────────────

export function plaidSimulator(req: SimRequest): SimResponse {
  const body = plaidBody(req);
  if (!hasPlaidAuth(req, body)) return authError();
  if (req.method !== 'POST') {
    return plaidError({
      error_type: 'INVALID_REQUEST', error_code: 'INVALID_API_KEYS', status: 400,
      error_message: `the ${req.method} method is not supported`, display_message: null,
    });
  }
  const w = getWorld(plaidWorkspace(req, body), 'plaid', initPlaidWorld);
  const path = req.path.replace(/\/+$/, '');

  // POST /accounts/get → { accounts, item, request_id }
  if (path === '/accounts/get') {
    const options = body.options as { account_ids?: string[] } | undefined;
    const accounts = filterByIds(w.accounts, options?.account_ids);
    return json(200, { accounts, item: w.item, request_id: requestId(w.transactions.length) });
  }

  // POST /accounts/balance/get → same shape (full accounts with balances)
  if (path === '/accounts/balance/get') {
    const options = body.options as { account_ids?: string[] } | undefined;
    const accounts = filterByIds(w.accounts, options?.account_ids);
    return json(200, { accounts, item: w.item, request_id: requestId(w.accounts.length + 1) });
  }

  // POST /item/get → { item, status, request_id }
  if (path === '/item/get') {
    return json(200, {
      item: w.item,
      status: {
        transactions: { last_successful_update: isoDaysAgo(0), last_failed_update: null },
        last_webhook: null,
      },
      request_id: requestId(99),
    });
  }

  // POST /transactions/get → { accounts, transactions, total_transactions, item, request_id }
  if (path === '/transactions/get') {
    const startDate = String(body.start_date ?? '');
    const endDate = String(body.end_date ?? '');
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!dateRe.test(startDate) || !dateRe.test(endDate)) {
      return plaidError({
        error_type: 'INVALID_REQUEST', error_code: 'INVALID_FIELD', status: 400,
        error_message: 'the date provided is invalid; dates must be formatted as YYYY-MM-DD',
        display_message: null,
      });
    }
    if (endDate < startDate) {
      return plaidError({
        error_type: 'INVALID_REQUEST', error_code: 'INVALID_FIELD', status: 400,
        error_message: 'end_date must be greater than or equal to start_date', display_message: null,
      });
    }
    const options = body.options as { account_ids?: string[]; count?: number; offset?: number } | undefined;
    const count = options?.count ?? 100;
    const offset = options?.offset ?? 0;
    let txns = w.transactions.filter((t) => t.date >= startDate && t.date <= endDate);
    if (options?.account_ids && options.account_ids.length > 0) {
      const set = new Set(options.account_ids);
      txns = txns.filter((t) => set.has(t.account_id));
    }
    txns.sort((a, b) => (a.date < b.date ? 1 : -1));
    const total = txns.length;
    txns = txns.slice(offset, offset + count);
    const accounts = filterByIds(w.accounts, options?.account_ids);
    return json(200, { accounts, transactions: txns, total_transactions: total, item: w.item, request_id: requestId(total + offset) });
  }

  // POST /transactions/sync → { added, modified, removed, next_cursor, has_more, accounts, transactions_update_status, request_id }
  if (path === '/transactions/sync') {
    const cursor = typeof body.cursor === 'string' ? body.cursor : undefined;
    const count = typeof body.count === 'number' ? body.count : undefined;
    const all = [...w.transactions].sort((a, b) => (a.date < b.date ? 1 : -1));
    const isInitial = !cursor;
    const added = isInitial ? all.slice(0, count ?? all.length) : [];
    return json(200, {
      added,
      modified: [] as Transaction[],
      removed: [] as Array<{ transaction_id: string; account_id: string }>,
      next_cursor: token('', all.length * 29 + 5, 88),
      has_more: false,
      accounts: w.accounts,
      transactions_update_status: 'HISTORICAL_UPDATE_COMPLETE',
      request_id: requestId(all.length + 2),
    });
  }

  // POST /sandbox/transactions/create (WRITE) — adds transactions to the Item so a
  // follow-up /transactions/get reads them back. Real response is just { request_id }.
  if (path === '/sandbox/transactions/create') {
    const incoming = Array.isArray(body.transactions) ? (body.transactions as Array<Record<string, unknown>>) : [];
    if (incoming.length === 0) {
      return plaidError({
        error_type: 'INVALID_REQUEST', error_code: 'INVALID_FIELD', status: 400,
        error_message: 'transactions must be a non-empty array', display_message: null,
      });
    }
    const checking = w.accounts[0].account_id;
    incoming.forEach((t, i) => {
      const amount = Number(t.amount) || 0;
      const date = typeof t.date_posted === 'string' ? t.date_posted
        : typeof t.date_transacted === 'string' ? t.date_transacted
        : dateDaysAgo(0);
      const name = String(t.description ?? 'SANDBOX TRANSACTION');
      const iso = typeof t.iso_currency_code === 'string' ? t.iso_currency_code : 'USD';
      w.transactions.push({
        account_id: checking,
        account_owner: null,
        amount: Number(amount.toFixed(2)),
        iso_currency_code: iso,
        unofficial_currency_code: null,
        category: ['Service'],
        category_id: '18000000',
        check_number: null,
        date,
        datetime: null,
        authorized_date: date,
        authorized_datetime: null,
        location: { address: null, city: null, region: null, postal_code: null, country: null, lat: null, lon: null, store_number: null },
        name,
        merchant_name: name,
        merchant_entity_id: null,
        logo_url: null,
        website: null,
        payment_meta: emptyPaymentMeta(),
        payment_channel: 'other',
        pending: false,
        pending_transaction_id: null,
        personal_finance_category: { primary: 'GENERAL_SERVICES', detailed: 'GENERAL_SERVICES_OTHER_GENERAL_SERVICES', confidence_level: 'LOW' },
        personal_finance_category_icon_url: pfcIcon('GENERAL_SERVICES'),
        transaction_id: plaidId(400 + w.transactions.length + i),
        transaction_code: null,
        transaction_type: 'digital',
        counterparties: [],
      });
    });
    return json(200, { request_id: requestId(w.transactions.length + 7) });
  }

  // Unmodelled route → real-shaped 400 (never empty-OK).
  return plaidError({
    error_type: 'INVALID_REQUEST', error_code: 'INVALID_API_KEYS', status: 400,
    error_message: `unrecognized request URL (POST: ${path})`, display_message: null,
  });
}
