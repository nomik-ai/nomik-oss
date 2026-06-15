// 🟣 PROVIDER-CLOUD — Ramp Developer API simulator (api.ramp.com/developer/v1).
//
// Raw-fetch REST-passthrough strategy (the real adapter wraps `fetch` in a thin
// client → caught by the undici layer). The path IS the wire path
// (/developer/v1/...). Bearer OAuth2 auth on every call. Real Ramp envelopes:
//   • list endpoints  → {data:[...], page:{next: <url|null>}}  (DeveloperAPINestedPage,
//     cursor pagination ?start=&page_size=N, 2–100, default 20)
//   • single resource → the bare object
//   • error           → {error_v2:{message, notes}}  (parseRampResponse reads
//                        error_v2.message + error_v2.notes)
//
// Operations covered, all faithful to docs.ramp.com/developer-api:
//   GET  /developer/v1/transactions            (read, list envelope + filters)
//   GET  /developer/v1/transactions/{id}        (read, single)
//   GET  /developer/v1/cards                     (read, list envelope)
//   GET  /developer/v1/users                      (read, list envelope)
//   POST /developer/v1/bills                       (WRITE — bill pay, the money path
//                                                   the adapter's classifyAmount sums;
//                                                   mutates the world)
//   GET  /developer/v1/bills                        (read, list envelope — read-back)
//   GET  /developer/v1/bills/{id}                    (read, single — read-back)
//
// Mutable per-workspace world (POST /bills mutates → a follow-up GET reads it back).
// Unmodelled routes → 404 with the real error envelope (NEVER empty-OK). The REAL
// Ramp adapter parses these, so a wrong shape makes it throw (self-verifying).

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import { isoDaysAgo, pick, detInt, uuidLike, VENDORS, PEOPLE, OUR_COMPANY } from '../../mock/providers/_seed';

// ── World shapes (real Ramp wire shapes) ─────────────────────────────────────

interface AccountingCategory {
  category_id: string;
  category_name: string;
  tracking_category_remote_id: string;
  tracking_category_remote_name: string;
  tracking_category_remote_type: string;
}
interface CardHolder {
  department_id: string; department_name: string; employee_id: string;
  first_name: string; last_name: string;
  location_id: string; location_name: string; user_id: string;
}
interface Transaction {
  id: string;
  amount: number; // MAJOR-unit (dollars), per spec example `amount: 90.0`
  currency_code: string;
  merchant_name: string; merchant_id: string; merchant_descriptor: string;
  sk_category_id: number; sk_category_name: string;
  state: string;
  user_transaction_time: string; accounting_date: string; settlement_date: string;
  synced_at: string | null; sync_status: string; card_present: boolean;
  card_holder: CardHolder; card_id: string;
  accounting_categories: AccountingCategory[];
  receipts: string[]; memo: string | null;
}
interface SpendingRestrictions {
  amount: number; // smallest currency unit (cents for USD)
  interval: string;
  transaction_amount_limit: number | null;
  suspended: boolean;
  categories: number[];
  blocked_categories: number[];
  auto_lock_date: string | null;
}
interface Card {
  id: string; cardholder_id: string; cardholder_name: string;
  display_name: string; last_four: string; state: string;
  created_at: string; expiration: string; entity_id: string;
  card_program_id: string | null; has_program_overridden: boolean;
  spending_restrictions: SpendingRestrictions; is_physical: boolean;
}
interface RampUser {
  id: string; first_name: string; last_name: string; email: string;
  role: string; status: string; department_id: string | null;
  location_id: string | null; manager_id: string | null;
  business_id: string; phone: string | null; is_manager: boolean;
}
// CurrencyAmount (Ramp minor-unit money object) — used on bill line_items.
interface CurrencyAmount { amount: number; currency_code: string }
interface BillLineItem {
  amount: CurrencyAmount;
  memo: string | null;
  accounting_field_selections: unknown[];
}
interface Bill {
  id: string;
  invoice_number: string | null;
  invoice_currency: string;
  amount: CurrencyAmount;
  status: { status: string; sub_status: string | null };
  vendor: { id: string; name: string | null; remote_name: string | null };
  line_items: BillLineItem[];
  created_at: string;
  due_at: string | null;
  issued_at: string | null;
  memo: string | null;
  payment: { id: string | null; status: string | null } | null;
}
interface RampWorld {
  transactions: Transaction[];
  cards: Card[];
  users: RampUser[];
  bills: Bill[];
}

// ── Seed data (coherent with the shared Northwind universe) ──────────────────

const MERCHANTS = ['Amazon Web Services', 'Google', 'Slack Technologies', 'Notion Labs', 'Figma', 'Uber', 'DoorDash', 'United Airlines', 'Marriott', 'Apple', 'Adobe', 'Zoom', 'GitHub', 'WeWork', 'Staples'];
const SK_CATEGORIES: ReadonlyArray<[number, string]> = [
  [40, 'SaaS / Software'], [9, 'Airlines'], [13, 'Restaurants'],
  [33, 'Office Supplies'], [3, 'Advertising'], [22, 'Lodging'],
];
const HOLDERS: ReadonlyArray<[string, string]> = [['Jane', 'Cooper'], ['Robert', 'Fox'], ['Esther', 'Howard'], ['Devon', 'Lane']];
const STATES = ['CLEARED', 'CLEARED', 'CLEARED', 'CLEARED', 'CLEARED', 'CLEARED', 'CLEARED', 'CLEARED', 'PENDING', 'DECLINED'];
const DEPARTMENTS: ReadonlyArray<[string, string]> = [
  ['dept_eng', 'Engineering'], ['dept_sales', 'Sales'], ['dept_ops', 'Operations'], ['dept_marketing', 'Marketing'],
];
const LOCATIONS: ReadonlyArray<[string, string]> = [
  ['loc_sf', 'San Francisco'], ['loc_ny', 'New York'], ['loc_aus', 'Austin'], ['loc_rem', 'Remote'],
];
const BUSINESS_ID = uuidLike(2900);

function accountingCategory(i: number, skId: number, skName: string): AccountingCategory {
  return {
    category_id: uuidLike(3900 + (i % 64)),
    category_name: skName,
    tracking_category_remote_id: String(skId),
    tracking_category_remote_name: skName,
    tracking_category_remote_type: 'GL_ACCOUNT',
  };
}

export function initRampWorld(): RampWorld {
  const cards: Card[] = HOLDERS.map(([first, last], i) => {
    const limit = detInt(i, 100_000, 1_000_000); // cents (smallest currency unit)
    return {
      id: uuidLike(3100 + i), cardholder_id: uuidLike(3200 + i), cardholder_name: `${first} ${last}`,
      display_name: `${first} ${last} — ${pick(['Virtual', 'Physical'], i)}`,
      last_four: String(4000 + i * 137).slice(-4),
      state: pick(['ACTIVE', 'ACTIVE', 'ACTIVE', 'SUSPENDED'], i),
      created_at: isoDaysAgo(120 + i * 9), expiration: pick(['0227', '0828', '1129', '0330'], i),
      entity_id: uuidLike(3000), card_program_id: null, has_program_overridden: i % 3 === 0,
      spending_restrictions: {
        amount: limit, interval: pick(['MONTHLY', 'WEEKLY', 'MONTHLY', 'YEARLY'], i),
        transaction_amount_limit: i % 2 === 0 ? Math.round(limit / 4) : null,
        suspended: i === 3, categories: [], blocked_categories: [], auto_lock_date: null,
      },
      is_physical: i % 2 === 0,
    };
  });

  // Ramp users drawn from the shared Northwind PEOPLE roster.
  const users: RampUser[] = PEOPLE.map((p, i) => {
    const [first, ...rest] = p.name.split(' ');
    const last = rest.join(' ');
    const [deptId] = pick(DEPARTMENTS, i);
    const [locId] = pick(LOCATIONS, i);
    return {
      id: uuidLike(2700 + i),
      first_name: first, last_name: last, email: p.email,
      role: i === 0 ? 'BUSINESS_OWNER' : i === 5 ? 'BUSINESS_ADMIN' : 'EMPLOYEE',
      status: 'USER_ACTIVE',
      department_id: deptId, location_id: locId,
      manager_id: i === 0 ? null : uuidLike(2700),
      business_id: BUSINESS_ID,
      phone: i === 0 ? OUR_COMPANY.phone : null,
      is_manager: i === 0 || i === 1,
    };
  });

  const transactions: Transaction[] = [];
  for (let i = 0; i < 40; i++) {
    const mi = i % MERCHANTS.length;
    const big = i % 8 === 0;
    const major = big ? detInt(i, 1_200, 45_000) : detInt(i, 4, 480) + detInt(i, 0, 99) / 100;
    const state = pick(STATES, i * 3 + (i % 4));
    const [first, last] = pick(HOLDERS, i);
    const [skId, skName] = pick(SK_CATEGORIES, i);
    const [deptId, deptName] = pick(DEPARTMENTS, i);
    const [locId, locName] = pick(LOCATIONS, i);
    const day = i * 3 + (i % 4);
    const cleared = state === 'CLEARED';
    transactions.push({
      id: uuidLike(3300 + i),
      amount: Number(major.toFixed(2)), currency_code: 'USD',
      merchant_name: MERCHANTS[mi], merchant_id: uuidLike(3500 + mi),
      merchant_descriptor: MERCHANTS[mi].toUpperCase().slice(0, 22),
      sk_category_id: skId, sk_category_name: skName, state,
      user_transaction_time: isoDaysAgo(day),
      accounting_date: cleared ? isoDaysAgo(day - 1) : isoDaysAgo(day),
      settlement_date: cleared ? isoDaysAgo(day - 1) : isoDaysAgo(day),
      synced_at: cleared ? isoDaysAgo(day - 2) : null,
      sync_status: cleared ? 'SYNCED' : 'NOT_SYNC_READY', card_present: i % 4 === 0,
      card_holder: {
        department_id: deptId, department_name: deptName, employee_id: uuidLike(3250 + (i % HOLDERS.length)),
        first_name: first, last_name: last, location_id: locId, location_name: locName,
        user_id: uuidLike(3200 + (i % HOLDERS.length)),
      },
      card_id: cards[i % cards.length].id,
      accounting_categories: cleared ? [accountingCategory(i, skId, skName)] : [],
      receipts: cleared ? [uuidLike(3700 + i)] : [],
      memo: i % 6 === 0 ? 'Client lunch' : null,
    });
  }

  // ── UNIVERSE-COHERENT vendor card spend (shared VENDORS) ────────────────────
  const VENDOR_SK: Record<string, [number, string]> = {
    Infrastructure: [40, 'SaaS / Software'], Software: [40, 'SaaS / Software'], Office: [33, 'Office Supplies'],
    Marketing: [3, 'Advertising'], Travel: [9, 'Airlines'],
  };
  const cardVendors = VENDORS.filter((v) => v.category !== 'Payroll');
  cardVendors.forEach((v, i) => {
    const major = v.typicalAmountCents / 100;
    const state = pick(STATES, i + 7);
    const [first, last] = pick(HOLDERS, i + 2);
    const [deptId, deptName] = pick(DEPARTMENTS, i + 2);
    const [locId, locName] = pick(LOCATIONS, i + 2);
    const day = i * 5 + 2;
    const [skId, skName] = VENDOR_SK[v.category] ?? [40, 'SaaS / Software'];
    const cleared = state === 'CLEARED';
    transactions.push({
      id: uuidLike(3400 + i),
      amount: Number(major.toFixed(2)), currency_code: 'USD',
      merchant_name: v.name, merchant_id: uuidLike(3600 + i),
      merchant_descriptor: v.name.toUpperCase().slice(0, 22),
      sk_category_id: skId, sk_category_name: skName, state,
      user_transaction_time: isoDaysAgo(day),
      accounting_date: cleared ? isoDaysAgo(day - 1) : isoDaysAgo(day),
      settlement_date: cleared ? isoDaysAgo(day - 1) : isoDaysAgo(day),
      synced_at: cleared ? isoDaysAgo(day - 2) : null,
      sync_status: cleared ? 'SYNCED' : 'NOT_SYNC_READY', card_present: false,
      card_holder: {
        department_id: deptId, department_name: deptName, employee_id: uuidLike(3250 + ((i + 2) % HOLDERS.length)),
        first_name: first, last_name: last, location_id: locId, location_name: locName,
        user_id: uuidLike(3200 + ((i + 2) % HOLDERS.length)),
      },
      card_id: cards[(i + 2) % cards.length].id,
      accounting_categories: cleared ? [accountingCategory(70 + i, skId, skName)] : [],
      receipts: cleared ? [uuidLike(3800 + i)] : [],
      memo: v.cadence === 'monthly' ? `${v.name} — monthly` : null,
    });
  });

  // ── Seed bills (AP) drawn from the shared VENDORS — a couple already in the
  // ledger so a GET /bills returns realistic universe-coherent data even before
  // any write. Amounts are MINOR-unit (cents) on the CurrencyAmount, per spec. ──
  const billVendors = VENDORS.filter((v) => v.cadence === 'monthly').slice(0, 3);
  const bills: Bill[] = billVendors.map((v, i) => {
    const minor = v.typicalAmountCents;
    const vendorId = uuidLike(2600 + i);
    return {
      id: uuidLike(2500 + i),
      invoice_number: `BILL-${3001 + i}`,
      invoice_currency: 'USD',
      amount: { amount: minor, currency_code: 'USD' },
      status: { status: i === 0 ? 'OPEN' : 'PAID', sub_status: null },
      vendor: { id: vendorId, name: v.name, remote_name: v.name },
      line_items: [
        { amount: { amount: minor, currency_code: 'USD' }, memo: `${v.name} — ${v.category}`, accounting_field_selections: [] },
      ],
      created_at: isoDaysAgo(30 + i * 5),
      due_at: isoDaysAgo(-(15 - i * 5)),
      issued_at: isoDaysAgo(30 + i * 5),
      memo: `${v.name} monthly`,
      payment: i === 0 ? null : { id: uuidLike(2400 + i), status: 'PAID' },
    };
  });

  return { transactions, cards, users, bills };
}

// ── Pagination (Ramp DeveloperAPINestedPage) ─────────────────────────────────

const PUBLIC_BASE = 'https://api.ramp.com/developer/v1';

function paginate<T extends { id: string }>(
  rows: T[], resource: string, start: string | undefined, pageSizeRaw: string | null,
): { data: T[]; page: { next: string | null } } {
  const parsed = pageSizeRaw != null ? Number(pageSizeRaw) : NaN;
  const pageSize = Math.min(100, Math.max(2, Number.isFinite(parsed) ? parsed : 20));
  let from = 0;
  if (start) {
    const idx = rows.findIndex((r) => r.id === start);
    from = idx >= 0 ? idx + 1 : rows.length;
  }
  const slice = rows.slice(from, from + pageSize);
  const hasNext = from + pageSize < rows.length;
  const next = hasNext && slice.length > 0
    ? `${PUBLIC_BASE}/${resource}?start=${slice[slice.length - 1].id}&page_size=${pageSize}`
    : null;
  return { data: slice, page: { next } };
}

// ── Errors (real Ramp error_v2 envelope) ─────────────────────────────────────

function authError(): SimResponse {
  return json(401, {
    error_v2: { message: 'The access token is invalid or has expired.', notes: 'invalid_token' },
    error: 'invalid_token',
    error_description: 'The access token is invalid or has expired.',
  });
}
function notFound(message: string): SimResponse {
  return json(404, { error_v2: { message, notes: 'resource_not_found' } });
}
function badRequest(message: string): SimResponse {
  return json(400, { error_v2: { message, notes: 'invalid_request' } });
}

// ── Simulator ────────────────────────────────────────────────────────────────

export function rampSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return authError();
  const w = getWorld(reqWorkspace(req), 'ramp', initRampWorld);
  const { method, path, query } = req;

  // ── Transactions ──
  if (method === 'GET' && path === '/developer/v1/transactions') {
    let txns = [...w.transactions];
    const fromDate = query.get('from_date');
    const toDate = query.get('to_date');
    const state = query.get('state');
    const departmentId = query.get('department_id');
    const merchantId = query.get('merchant_id');
    const cardId = query.get('card_id');
    const skCat = query.get('sk_category_id');
    const minAmount = query.get('min_amount');
    const maxAmount = query.get('max_amount');
    if (fromDate) txns = txns.filter((t) => t.user_transaction_time >= fromDate);
    if (toDate) txns = txns.filter((t) => t.user_transaction_time <= toDate);
    if (state && state !== 'ALL') txns = txns.filter((t) => t.state === state);
    if (departmentId) txns = txns.filter((t) => t.card_holder.department_id === departmentId);
    if (merchantId) txns = txns.filter((t) => t.merchant_id === merchantId);
    if (cardId) txns = txns.filter((t) => t.card_id === cardId);
    if (skCat) txns = txns.filter((t) => t.sk_category_id === Number(skCat));
    if (minAmount) txns = txns.filter((t) => t.amount >= Number(minAmount));
    if (maxAmount) txns = txns.filter((t) => t.amount <= Number(maxAmount));
    const asc = query.get('order_by_date_asc') === 'true' && query.get('order_by_date_desc') !== 'true';
    txns.sort((a, b) =>
      a.user_transaction_time === b.user_transaction_time ? 0
        : (a.user_transaction_time < b.user_transaction_time ? -1 : 1) * (asc ? 1 : -1));
    return json(200, paginate(txns, 'transactions', query.get('start') ?? undefined, query.get('page_size')));
  }
  const txnId = path.match(/^\/developer\/v1\/transactions\/([^/]+)$/);
  if (method === 'GET' && txnId) {
    const t = w.transactions.find((x) => x.id === txnId[1]);
    return t ? json(200, t) : notFound(`No transaction found with id ${txnId[1]}`);
  }

  // ── Cards ──
  if (method === 'GET' && path === '/developer/v1/cards') {
    let cards = [...w.cards];
    const displayName = query.get('display_name');
    const isActivated = query.get('is_activated');
    const isTerminated = query.get('is_terminated');
    if (displayName) {
      const q = displayName.toLowerCase();
      cards = cards.filter((c) => c.display_name.toLowerCase().includes(q));
    }
    if (isActivated != null) cards = cards.filter((c) => (c.state !== 'UNACTIVATED') === (isActivated === 'true'));
    if (isTerminated != null) cards = cards.filter((c) => (c.state === 'TERMINATED') === (isTerminated === 'true'));
    return json(200, paginate(cards, 'cards', query.get('start') ?? undefined, query.get('page_size')));
  }
  const cardId = path.match(/^\/developer\/v1\/cards\/([^/]+)$/);
  if (method === 'GET' && cardId) {
    const c = w.cards.find((x) => x.id === cardId[1]);
    return c ? json(200, c) : notFound(`No card found with id ${cardId[1]}`);
  }

  // ── Users ──
  if (method === 'GET' && path === '/developer/v1/users') {
    let users = [...w.users];
    const dept = query.get('department_id');
    const loc = query.get('location_id');
    if (dept) users = users.filter((u) => u.department_id === dept);
    if (loc) users = users.filter((u) => u.location_id === loc);
    return json(200, paginate(users, 'users', query.get('start') ?? undefined, query.get('page_size')));
  }
  const userId = path.match(/^\/developer\/v1\/users\/([^/]+)$/);
  if (method === 'GET' && userId) {
    const u = w.users.find((x) => x.id === userId[1]);
    return u ? json(200, u) : notFound(`No user found with id ${userId[1]}`);
  }

  // ── Bills (read) ──
  if (method === 'GET' && path === '/developer/v1/bills') {
    let bills = [...w.bills];
    const status = query.get('status');
    if (status) bills = bills.filter((b) => b.status.status === status);
    return json(200, paginate(bills, 'bills', query.get('start') ?? undefined, query.get('page_size')));
  }
  const billId = path.match(/^\/developer\/v1\/bills\/([^/]+)$/);
  if (method === 'GET' && billId) {
    const b = w.bills.find((x) => x.id === billId[1]);
    return b ? json(200, b) : notFound(`No bill found with id ${billId[1]}`);
  }

  // ── Bills (WRITE — bill pay / money movement) ──
  if (method === 'POST' && path === '/developer/v1/bills') {
    const body = parseBody(req);
    const rawItems = body.line_items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      return badRequest('line_items is required and must be a non-empty array');
    }
    const currency = (typeof body.invoice_currency === 'string' && body.invoice_currency)
      || (typeof body.currency === 'string' && body.currency) || 'USD';
    let totalMinor = 0;
    const line_items: BillLineItem[] = [];
    for (const it of rawItems) {
      if (!it || typeof it !== 'object') return badRequest('each line_item must be an object');
      const raw = (it as Record<string, unknown>).amount;
      const n = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : NaN;
      if (!Number.isInteger(n) || n <= 0) return badRequest('each line_item.amount must be a positive integer (minor units)');
      totalMinor += n;
      line_items.push({
        amount: { amount: n, currency_code: currency },
        memo: typeof (it as Record<string, unknown>).memo === 'string' ? String((it as Record<string, unknown>).memo) : null,
        accounting_field_selections: [],
      });
    }
    const vendorId = typeof body.vendor_id === 'string' ? body.vendor_id : null;
    if (!vendorId) return badRequest('vendor_id is required');
    const seq = w.bills.length;
    const bill: Bill = {
      id: uuidLike(2550 + seq),
      invoice_number: typeof body.invoice_number === 'string' ? body.invoice_number : null,
      invoice_currency: currency,
      amount: { amount: totalMinor, currency_code: currency },
      status: { status: 'OPEN', sub_status: 'PENDING_APPROVAL' },
      vendor: { id: vendorId, name: null, remote_name: null },
      line_items,
      created_at: isoDaysAgo(0),
      due_at: typeof body.due_at === 'string' ? body.due_at : null,
      issued_at: typeof body.issued_at === 'string' ? body.issued_at : isoDaysAgo(0),
      memo: typeof body.memo === 'string' ? body.memo : null,
      payment: null,
    };
    w.bills.push(bill);
    return json(200, bill);
  }

  return notFound(`Unknown route: ${method} ${path}`);
}
