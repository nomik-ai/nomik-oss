// 🟣 PROVIDER-CLOUD — Paddle Billing v2 simulator (api.paddle.com / sandbox-api.paddle.com).
//
// The REAL paddle adapter (adapters/paddle) is a raw-fetch REST passthrough: the
// agent hands `{ path, method, query, body }` and the adapter forwards it verbatim
// over `fetch` with `Authorization: Bearer <apiKey>` against the Paddle Billing v2
// base (api.paddle.com for production, sandbox-api.paddle.com for sandbox) — caught
// by the undici layer. `parsePaddleResponse` reads `body.error.detail` on non-2xx
// and throws, so a wrong-shaped reply (or a non-modelled route) makes the real
// adapter throw — that is the correctness gate.
//
// Faithful to developer.paddle.com (Paddle Billing v2):
//   • Money is MINOR-unit STRINGS (e.g. "2900" = $29.00) on every totals field.
//   • currency_code is the UPPERCASE 3-letter ISO-4217 code (seed uses "USD").
//   • Timestamps are ISO-8601 / RFC-3339 UTC strings.
//   • Entity ids are `{prefix}_{26 lowercase-alphanumeric}` (ctm_/pro_/pri_/txn_/
//     sub_/adj_), matching Paddle's `^ctm_[a-z\d]{26}$`-style pattern.
//   • LIST endpoints return Paddle's envelope: `{ data:[…], meta:{ request_id,
//     pagination:{ per_page, next, has_more, estimated_total } } }`.
//   • Single-entity reads return `{ data:{…}, meta:{ request_id } }`.
//   • Errors surface Paddle's shape: `{ error:{ type, code, detail, documentation_url },
//     meta:{ request_id } }` at the matching HTTP status.
//
// Data is the shared business universe (mock/providers/_seed.ts: Northwind Trading
// Co., INVOICES, CUSTOMERS) — Paddle is the Merchant of Record for a slice of
// Northwind's AR, so a Paddle transaction references the SAME INV-200x + customer +
// amount seen in stripe / quickbooks / the bank. Deterministic (no Date.now/Math.random).
// Writes mutate the per-workspace world so a follow-up read sees them.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import {
  INVOICES as UNIVERSE_INVOICES,
  customerByKey,
  isoDaysAgo,
  pick,
  detInt,
  token,
} from '../../mock/providers/_seed';

// ── Entity shapes (faithful to Paddle Billing v2 object schemas) ──────────────
interface UnitPrice { amount: string; currency_code: string; }
interface BillingCycle { interval: 'day' | 'week' | 'month' | 'year'; frequency: number; }
type ImportMeta = { external_id: string | null; imported_from: string } | null;

interface Customer {
  id: string; name: string | null; email: string;
  status: 'active' | 'archived'; custom_data: Record<string, unknown> | null;
  locale: string; marketing_consent: boolean;
  created_at: string; updated_at: string; import_meta: ImportMeta;
}
interface Product {
  id: string; name: string; description: string | null;
  type: 'standard' | 'custom'; tax_category: string; image_url: string | null;
  custom_data: Record<string, unknown> | null; status: 'active' | 'archived';
  import_meta: ImportMeta; created_at: string; updated_at: string;
}
interface Price {
  id: string; product_id: string; type: 'standard' | 'custom';
  name: string | null; description: string;
  billing_cycle: BillingCycle | null; trial_period: BillingCycle | null;
  tax_mode: 'account_setting' | 'external' | 'internal' | 'location';
  unit_price: UnitPrice; unit_price_overrides: never[];
  quantity: { minimum: number; maximum: number };
  status: 'active' | 'archived'; custom_data: Record<string, unknown> | null;
  import_meta: ImportMeta; created_at: string; updated_at: string;
}
interface Totals {
  subtotal: string; discount: string; tax: string; total: string;
  credit: string; credit_to_balance: string; balance: string;
  grand_total: string; fee: string | null; earnings: string | null;
  currency_code: string;
}
interface LineItem { price_id: string; quantity: number; totals: { subtotal: string; discount: string; tax: string; total: string }; product_id: string; }
interface TxnDetails { tax_rates_used: never[]; totals: Totals; line_items: LineItem[]; }
interface TxnItem { price_id: string; quantity: number; proration: null; }
type TxnStatus = 'draft' | 'ready' | 'billed' | 'paid' | 'completed' | 'canceled' | 'past_due';
type TxnOrigin = 'api' | 'subscription_recurring' | 'web';
interface BillingPeriod { starts_at: string; ends_at: string; }
interface Transaction {
  id: string; status: TxnStatus; customer_id: string | null;
  address_id: string | null; business_id: string | null;
  custom_data: Record<string, unknown> | null; origin: TxnOrigin;
  subscription_id: string | null; invoice_id: string | null; invoice_number: string | null;
  collection_mode: 'automatic' | 'manual'; discount_id: string | null;
  currency_code: string; billing_period: BillingPeriod | null;
  details: TxnDetails; items: TxnItem[]; payments: never[];
  created_at: string; updated_at: string; billed_at: string | null; revised_at: string | null;
}
type SubStatus = 'active' | 'canceled' | 'past_due' | 'paused' | 'trialing';
interface SubItem { status: 'active' | 'inactive' | 'trialing'; quantity: number; recurring: boolean; created_at: string; updated_at: string; previously_billed_at: string | null; next_billed_at: string | null; trial_dates: null; price: Price; product: Product; }
interface Subscription {
  id: string; status: SubStatus; customer_id: string;
  address_id: string | null; business_id: string | null; currency_code: string;
  created_at: string; updated_at: string; started_at: string | null;
  first_billed_at: string | null; next_billed_at: string | null;
  paused_at: string | null; canceled_at: string | null;
  collection_mode: 'automatic' | 'manual';
  current_billing_period: BillingPeriod | null; billing_cycle: BillingCycle;
  scheduled_change: null; items: SubItem[]; custom_data: Record<string, unknown> | null;
  import_meta: ImportMeta;
}
interface AdjustmentItem { id: string; item_id: string; type: 'full' | 'partial' | 'tax' | 'proration'; amount: string | null; proration: null; totals: { subtotal: string; tax: string; total: string }; }
interface AdjustmentTotals { subtotal: string; tax: string; total: string; fee: string; earnings: string; currency_code: string; }
interface Adjustment {
  id: string; action: string; type: 'full' | 'partial'; transaction_id: string;
  subscription_id: string | null; customer_id: string; reason: string;
  credit_applied_to_balance: boolean | null; currency_code: string;
  status: 'pending_approval' | 'approved' | 'rejected' | 'reversed';
  items: AdjustmentItem[]; totals: AdjustmentTotals; payout_totals: null;
  created_at: string; updated_at: string;
}

export interface PaddleWorld {
  customers: Customer[]; products: Product[]; prices: Price[];
  transactions: Transaction[]; subscriptions: Subscription[]; adjustments: Adjustment[];
}

// ── Paddle id minting (deterministic) ─────────────────────────────────────────
// Real Paddle ids are `{prefix}_{26 lowercase-alphanumeric}`. token() yields a
// deterministic [a-f0-9] string; 26 chars of it satisfies `[a-z\d]{26}`.
function paddleId(prefix: string, i: number): string {
  return `${prefix}_${token('', i, 26)}`;
}

const SEED_CUSTOMERS: { name: string; email: string; locale: string }[] = [
  { name: 'Anna Becker', email: 'anna.becker@example.com', locale: 'de' },
  { name: 'Marco Conti', email: 'marco.conti@example.com', locale: 'it' },
  { name: 'Yuki Tanaka', email: 'yuki.tanaka@example.com', locale: 'ja' },
  { name: 'Emma Dubois', email: 'emma.dubois@example.com', locale: 'fr' },
  { name: 'Sam Patel', email: 'sam.patel@example.com', locale: 'en' },
  { name: 'Lena Vogel', email: 'lena.vogel@example.com', locale: 'de' },
  { name: 'Diego Fuentes', email: 'diego.fuentes@example.com', locale: 'es' },
  { name: 'Grace Lee', email: 'grace.lee@example.com', locale: 'en' },
  { name: 'Oliver Brown', email: 'oliver.brown@example.com', locale: 'en-GB' },
  { name: 'Priya Nair', email: 'priya.nair@example.com', locale: 'en' },
  { name: 'Tom Müller', email: 'tom.muller@example.com', locale: 'de' },
  { name: 'Sofia Rossi', email: 'sofia.rossi@example.com', locale: 'it' },
];
const SEED_PRODUCTS: { slug: string; name: string; description: string; tax_category: string }[] = [
  { slug: 'nimbus_pro', name: 'Nimbus Pro', description: 'Nimbus Pro plan — for individuals and small teams.', tax_category: 'saas' },
  { slug: 'nimbus_teams', name: 'Nimbus Teams', description: 'Nimbus Teams plan — collaboration for growing teams.', tax_category: 'saas' },
  { slug: 'onboarding', name: 'Onboarding Setup', description: 'One-off guided onboarding and account setup.', tax_category: 'standard' },
];
const SEED_PRICES: { slug: string; product_slug: string; name: string; description: string; amount: string; interval: 'month' | 'year' | null }[] = [
  { slug: 'pro_monthly', product_slug: 'nimbus_pro', name: 'Pro Monthly', description: 'Pro Monthly', amount: '2900', interval: 'month' },
  { slug: 'pro_annual', product_slug: 'nimbus_pro', name: 'Pro Annual', description: 'Pro Annual', amount: '29000', interval: 'year' },
  { slug: 'teams_monthly', product_slug: 'nimbus_teams', name: 'Teams Monthly', description: 'Teams Monthly', amount: '9900', interval: 'month' },
  { slug: 'teams_annual', product_slug: 'nimbus_teams', name: 'Teams Annual', description: 'Teams Annual', amount: '99000', interval: 'year' },
  { slug: 'setup', product_slug: 'onboarding', name: 'Onboarding Setup', description: 'Onboarding Setup', amount: '19900', interval: null },
];
const SEED_TXN_STATUS: TxnStatus[] = [
  ...(Array(23).fill('completed') as TxnStatus[]),
  'billed', 'billed', 'billed', 'past_due', 'past_due', 'paid', 'draft',
];
const SEED_SUB_STATUS: SubStatus[] = ['active', 'active', 'active', 'active', 'active', 'active', 'active', 'active', 'active', 'active', 'active', 'trialing', 'past_due', 'canceled', 'paused'];

// Build Paddle `details.totals` (minor-unit strings): tax ~8.5%, fee ~5% of total,
// earnings = total − fee. fee/earnings are null until completed (real Paddle).
function buildTotals(subtotalMinor: number, status: TxnStatus): Totals {
  const tax = Math.round(subtotalMinor * 0.085);
  const total = subtotalMinor + tax;
  const settled = status === 'completed';
  const fee = settled ? Math.round(total * 0.05) : null;
  const earnings = settled && fee !== null ? total - fee : null;
  const s = (n: number): string => String(n);
  return {
    subtotal: s(subtotalMinor), discount: '0', tax: s(tax), total: s(total),
    credit: '0', credit_to_balance: '0', balance: status === 'completed' || status === 'paid' ? '0' : s(total),
    grand_total: s(total), fee: fee === null ? null : s(fee), earnings: earnings === null ? null : s(earnings),
    currency_code: 'USD',
  };
}

export function initPaddleWorld(): PaddleWorld {
  const productId = new Map<string, string>(SEED_PRODUCTS.map((p, i) => [p.slug, paddleId('pro', 1000 + i)]));
  const priceIdBySlug = new Map<string, string>(SEED_PRICES.map((p, i) => [p.slug, paddleId('pri', 2000 + i)]));

  const customers: Customer[] = SEED_CUSTOMERS.map((c, i) => ({
    id: paddleId('ctm', i + 1),
    name: c.name, email: c.email,
    status: i % 11 === 0 ? 'archived' : 'active',
    custom_data: null, locale: c.locale, marketing_consent: i % 3 === 0,
    created_at: isoDaysAgo(540 - i * 28), updated_at: isoDaysAgo(540 - i * 28 - 1),
    import_meta: null,
  }));
  const products: Product[] = SEED_PRODUCTS.map((p, i) => ({
    id: productId.get(p.slug)!, name: p.name, description: p.description,
    type: 'standard', tax_category: p.tax_category, image_url: null,
    custom_data: null, status: 'active', import_meta: null,
    created_at: isoDaysAgo(600), updated_at: isoDaysAgo(600 - i),
  }));
  const prices: Price[] = SEED_PRICES.map((p, i) => ({
    id: priceIdBySlug.get(p.slug)!, product_id: productId.get(p.product_slug)!, type: 'standard',
    name: p.name, description: p.description,
    unit_price: { amount: p.amount, currency_code: 'USD' },
    billing_cycle: p.interval ? { interval: p.interval, frequency: 1 } : null,
    trial_period: null, tax_mode: 'account_setting', unit_price_overrides: [],
    quantity: { minimum: 1, maximum: 100 }, status: 'active', custom_data: null,
    import_meta: null, created_at: isoDaysAgo(600), updated_at: isoDaysAgo(600 - i),
  }));
  const pricesById = new Map(prices.map((p) => [p.id, p]));
  const productById = new Map(products.map((p) => [p.id, p]));

  const lineItemsFor = (items: { price_id: string; quantity: number; subtotalMinor: number }[]): LineItem[] =>
    items.map((it) => {
      const tax = Math.round(it.subtotalMinor * 0.085);
      const price = pricesById.get(it.price_id);
      return {
        price_id: it.price_id, quantity: it.quantity,
        totals: { subtotal: String(it.subtotalMinor), discount: '0', tax: String(tax), total: String(it.subtotalMinor + tax) },
        product_id: price ? price.product_id : '',
      };
    });

  // ~30 transactions on the seed catalog.
  const transactions: Transaction[] = [];
  for (let i = 0; i < 30; i++) {
    const c = pick(customers, i);
    const status = SEED_TXN_STATUS[i % SEED_TXN_STATUS.length];
    const price = pick(prices, i);
    const qty = (i % 3) + 1;
    const subtotalMinor = Number(price.unit_price.amount) * qty;
    const invoiced = status === 'completed' || status === 'billed' || status === 'paid' || status === 'past_due';
    const billedAgo = detInt(i, 1, 330);
    const recurring = Boolean(price.billing_cycle);
    transactions.push({
      id: paddleId('txn', i + 1), status, customer_id: c.id,
      address_id: null, business_id: null, custom_data: null,
      origin: recurring ? 'subscription_recurring' : 'web',
      subscription_id: null, invoice_id: null,
      invoice_number: invoiced ? `112-${10001 + i}` : null,
      collection_mode: recurring ? 'automatic' : 'manual',
      discount_id: null, currency_code: 'USD', billing_period: null,
      details: { tax_rates_used: [], totals: buildTotals(subtotalMinor, status), line_items: lineItemsFor([{ price_id: price.id, quantity: qty, subtotalMinor }]) },
      items: [{ price_id: price.id, quantity: qty, proration: null }],
      payments: [],
      created_at: isoDaysAgo(billedAgo + 1), updated_at: isoDaysAgo(billedAgo),
      billed_at: status === 'draft' ? null : isoDaysAgo(billedAgo), revised_at: null,
    });
  }

  // ~15 subscriptions on recurring prices.
  const recurringPrices = prices.filter((p) => p.billing_cycle);
  const subscriptions: Subscription[] = [];
  for (let i = 0; i < 15; i++) {
    const c = pick(customers, i * 3 + 1);
    const status = SEED_SUB_STATUS[i % SEED_SUB_STATUS.length];
    const price = pick(recurringPrices, i);
    const product = productById.get(price.product_id)!;
    const startAgo = detInt(i, 30, 360);
    const periodStart = isoDaysAgo(startAgo % 30);
    const periodEnd = isoDaysAgo(-(30 - (startAgo % 30)));
    const ended = status === 'canceled' || status === 'paused';
    const itemStatus: 'active' | 'inactive' | 'trialing' = status === 'trialing' ? 'trialing' : ended ? 'inactive' : 'active';
    subscriptions.push({
      id: paddleId('sub', i + 1), status, customer_id: c.id,
      address_id: null, business_id: null, currency_code: 'USD',
      created_at: isoDaysAgo(startAgo), updated_at: isoDaysAgo(startAgo % 30),
      started_at: isoDaysAgo(startAgo), first_billed_at: isoDaysAgo(startAgo),
      next_billed_at: ended ? null : periodEnd,
      paused_at: status === 'paused' ? isoDaysAgo(startAgo % 30) : null,
      canceled_at: status === 'canceled' ? isoDaysAgo(startAgo % 30) : null,
      collection_mode: 'automatic',
      current_billing_period: { starts_at: periodStart, ends_at: periodEnd },
      billing_cycle: price.billing_cycle!, scheduled_change: null,
      items: [{
        status: itemStatus, quantity: 1, recurring: true,
        created_at: isoDaysAgo(startAgo), updated_at: isoDaysAgo(startAgo % 30),
        previously_billed_at: isoDaysAgo(startAgo % 30), next_billed_at: ended ? null : periodEnd,
        trial_dates: null, price, product,
      }],
      custom_data: null, import_meta: null,
    });
  }

  // ── Shared business universe (Northwind): Paddle is MoR for a slice of AR.
  // Append ~5 universe customers + one transaction each tied to a universe INVOICE,
  // so a Paddle transaction references the SAME INV-200x + customer + amount the
  // rest of the universe sees (stripe / quickbooks / bank). Money stays minor-unit
  // STRINGS (= amountCents), currency UPPERCASE, dates ISO-8601. Stable Paddle ids
  // derived from a high offset so they never collide with the generated ids above.
  const localeByCountry: Record<string, string> = { US: 'en', IT: 'it', DE: 'de', FR: 'fr', GB: 'en-GB' };
  const setupPriceId = priceIdBySlug.get('setup')!;
  for (let i = 0; i < Math.min(5, UNIVERSE_INVOICES.length); i++) {
    const inv = UNIVERSE_INVOICES[i];
    const uc = customerByKey(inv.customerKey);
    if (!customers.some((c) => c.email === uc.contactEmail)) {
      customers.push({
        id: paddleId('ctm', 5000 + i), name: uc.name, email: uc.contactEmail,
        status: 'active', custom_data: null, locale: localeByCountry[uc.country] ?? 'en',
        marketing_consent: false, created_at: isoDaysAgo(inv.issuedDaysAgo),
        updated_at: isoDaysAgo(inv.issuedDaysAgo), import_meta: null,
      });
    }
    const customer = customers.find((c) => c.email === uc.contactEmail)!;
    const status: TxnStatus = inv.status === 'paid' ? 'paid' : 'billed';
    const total = inv.amountCents;
    const txnTotals: Totals = {
      subtotal: String(total), discount: '0', tax: '0', total: String(total),
      credit: '0', credit_to_balance: '0', balance: status === 'paid' ? '0' : String(total),
      grand_total: String(total), fee: null, earnings: null, currency_code: 'USD',
    };
    transactions.push({
      id: paddleId('txn', 5000 + i), status, customer_id: customer.id,
      address_id: null, business_id: null, custom_data: null, origin: 'web',
      subscription_id: null, invoice_id: null,
      invoice_number: inv.number, // the SAME INV-200x the rest of the universe references
      collection_mode: 'manual', discount_id: null, currency_code: 'USD', billing_period: null,
      details: { tax_rates_used: [], totals: txnTotals, line_items: lineItemsFor([{ price_id: setupPriceId, quantity: 1, subtotalMinor: total }]) },
      items: [{ price_id: setupPriceId, quantity: 1, proration: null }],
      payments: [],
      created_at: isoDaysAgo(inv.issuedDaysAgo + 1), updated_at: isoDaysAgo(inv.issuedDaysAgo),
      billed_at: isoDaysAgo(inv.issuedDaysAgo), revised_at: null,
    });
  }

  return { customers, products, prices, transactions, subscriptions, adjustments: [] };
}

// ── Paddle envelope + error helpers ───────────────────────────────────────────
// Deterministic UUID-ish request_id derived from a seq (no Date.now/Math.random).
function requestId(seq: number): string {
  const h = (n: number, l: number) => token('', n, l);
  return `${h(seq, 8)}-${h(seq + 1, 4)}-4${h(seq + 2, 3)}-a${h(seq + 3, 3)}-${h(seq + 4, 12)}`;
}

type Pagination = { per_page: number; next: string | null; has_more: boolean; estimated_total: number };
function listEnvelope<T>(items: T[], perPage: number, seq: number): { data: T[]; meta: { request_id: string; pagination: Pagination } } {
  return {
    data: items,
    meta: { request_id: requestId(seq), pagination: { per_page: perPage, next: null, has_more: false, estimated_total: items.length } },
  };
}
function entityEnvelope<T>(entity: T, seq: number): { data: T; meta: { request_id: string } } {
  return { data: entity, meta: { request_id: requestId(seq) } };
}

const STATUS_BY_CODE: Record<string, number> = {
  authentication_missing: 403,
  invalid_token: 403,
  forbidden: 403,
  entity_not_found: 404,
  not_found: 404,
  invalid_field: 400,
  invalid_url: 404,
};

function paddleError(code: string, detail: string, type: 'request_error' | 'api_error' = 'request_error', seq = 1): SimResponse {
  const statusCode = STATUS_BY_CODE[code] ?? 400;
  return json(statusCode, {
    error: { type, code, detail, documentation_url: `https://developer.paddle.com/errors/shared/${code}` },
    meta: { request_id: requestId(seq) },
  });
}

// Filter helpers honour Paddle's comma-list `status[]`-style query params (e.g.
// ?status=active or ?status=active,trialing). The real client forwards the agent's
// query verbatim; the simulator reads the raw value.
function statusFilter(req: SimRequest): string[] | null {
  const v = req.query.get('status');
  if (!v) return null;
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

// ── Simulator ────────────────────────────────────────────────────────────────
export function paddleSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) {
    return paddleError('authentication_missing', 'Authentication information is missing from the request.', 'request_error', 1);
  }
  const w = getWorld(reqWorkspace(req), 'paddle', initPaddleWorld);
  const { method, path } = req;
  // request_id seq derived from world size so it varies but stays deterministic.
  const seq = w.transactions.length + w.customers.length + 1;

  // ── Transactions ─────────────────────────────────────────────────────────
  if (method === 'GET' && path === '/transactions') {
    let txns = w.transactions;
    const status = statusFilter(req);
    if (status) txns = txns.filter((t) => status.includes(t.status));
    const customerId = req.query.get('customer_id');
    if (customerId) {
      const ids = customerId.split(',').map((s) => s.trim());
      txns = txns.filter((t) => t.customer_id != null && ids.includes(t.customer_id));
    }
    return json(200, listEnvelope(txns, 30, seq));
  }
  // GET /transactions/{id}/invoice — invoice PDF link (single-entity, { data:{ url } }).
  const txnInvoice = path.match(/^\/transactions\/([^/]+)\/invoice$/);
  if (method === 'GET' && txnInvoice) {
    const id = txnInvoice[1];
    const txn = w.transactions.find((t) => t.id === id);
    if (!txn) return paddleError('entity_not_found', `Entity ${id} not found`, 'request_error', seq);
    if (!(txn.status === 'billed' || txn.status === 'paid' || txn.status === 'completed')) {
      return paddleError('transaction_invoice_pdf_unavailable', `Transaction ${id} has no invoice to generate a PDF for`, 'request_error', seq);
    }
    const url = `https://paddle-invoice-service.s3.amazonaws.com/${id}/invoice.pdf`;
    return json(200, entityEnvelope({ url }, seq));
  }
  const txnId = path.match(/^\/transactions\/([^/]+)$/);
  if (method === 'GET' && txnId) {
    const txn = w.transactions.find((t) => t.id === txnId[1]);
    return txn ? json(200, entityEnvelope(txn, seq)) : paddleError('entity_not_found', `Entity ${txnId[1]} not found`, 'request_error', seq);
  }
  // POST /transactions — create a one-off charge (write).
  if (method === 'POST' && path === '/transactions') {
    const b = parseBody(req);
    const customerId = typeof b.customer_id === 'string' ? b.customer_id : '';
    const rawItems = Array.isArray(b.items) ? (b.items as Array<Record<string, unknown>>) : [];
    if (rawItems.length === 0) return paddleError('invalid_field', 'items: must contain at least one item', 'request_error', seq);
    const c = w.customers.find((x) => x.id === customerId);
    if (customerId && !c) return paddleError('entity_not_found', `Entity ${customerId} not found`, 'request_error', seq);
    const lineParts: { price_id: string; quantity: number; subtotalMinor: number }[] = [];
    let subtotalMinor = 0;
    for (const it of rawItems) {
      const priceId = typeof it.price_id === 'string' ? it.price_id : '';
      const quantity = Number(it.quantity) || 1;
      const price = w.prices.find((p) => p.id === priceId);
      if (!price) return paddleError('entity_not_found', `Entity ${priceId} not found`, 'request_error', seq);
      const part = Number(price.unit_price.amount) * quantity;
      subtotalMinor += part;
      lineParts.push({ price_id: priceId, quantity, subtotalMinor: part });
    }
    const idx = w.transactions.length;
    const status: TxnStatus = 'billed';
    const lineItemsFor = (parts: typeof lineParts): LineItem[] => parts.map((it) => {
      const tax = Math.round(it.subtotalMinor * 0.085);
      const price = w.prices.find((p) => p.id === it.price_id);
      return {
        price_id: it.price_id, quantity: it.quantity,
        totals: { subtotal: String(it.subtotalMinor), discount: '0', tax: String(tax), total: String(it.subtotalMinor + tax) },
        product_id: price ? price.product_id : '',
      };
    });
    const collectionMode = b.collection_mode === 'manual' ? 'manual' : 'automatic';
    const txn: Transaction = {
      id: paddleId('txn', 9000 + idx), status, customer_id: customerId || null,
      address_id: null, business_id: null, custom_data: null, origin: 'api',
      subscription_id: null, invoice_id: null, invoice_number: `112-${10001 + idx}`,
      collection_mode: collectionMode, discount_id: null, currency_code: 'USD', billing_period: null,
      details: { tax_rates_used: [], totals: buildTotals(subtotalMinor, status), line_items: lineItemsFor(lineParts) },
      items: lineParts.map((it) => ({ price_id: it.price_id, quantity: it.quantity, proration: null })),
      payments: [],
      created_at: isoDaysAgo(0), updated_at: isoDaysAgo(0), billed_at: isoDaysAgo(0), revised_at: null,
    };
    w.transactions.push(txn);
    return json(201, entityEnvelope(txn, seq));
  }

  // ── Subscriptions ────────────────────────────────────────────────────────
  if (method === 'GET' && path === '/subscriptions') {
    let subs = w.subscriptions;
    const status = statusFilter(req);
    if (status) subs = subs.filter((s) => status.includes(s.status));
    const customerId = req.query.get('customer_id');
    if (customerId) {
      const ids = customerId.split(',').map((s) => s.trim());
      subs = subs.filter((s) => ids.includes(s.customer_id));
    }
    return json(200, listEnvelope(subs, 50, seq));
  }
  // POST /subscriptions/{id}/cancel — cancel a subscription (write).
  const subCancel = path.match(/^\/subscriptions\/([^/]+)\/cancel$/);
  if (method === 'POST' && subCancel) {
    const sub = w.subscriptions.find((s) => s.id === subCancel[1]);
    if (!sub) return paddleError('entity_not_found', `Entity ${subCancel[1]} not found`, 'request_error', seq);
    const b = parseBody(req);
    const now = isoDaysAgo(0);
    if (b.effective_from === 'next_billing_period') {
      sub.updated_at = now; // schedule intent; status stays active until period end
    } else {
      sub.status = 'canceled';
      sub.canceled_at = now;
      sub.next_billed_at = null;
      sub.updated_at = now;
      for (const it of sub.items) { it.status = 'inactive'; it.next_billed_at = null; }
    }
    return json(200, entityEnvelope(sub, seq));
  }
  const subId = path.match(/^\/subscriptions\/([^/]+)$/);
  if (method === 'GET' && subId) {
    const sub = w.subscriptions.find((s) => s.id === subId[1]);
    return sub ? json(200, entityEnvelope(sub, seq)) : paddleError('entity_not_found', `Entity ${subId[1]} not found`, 'request_error', seq);
  }

  // ── Customers ────────────────────────────────────────────────────────────
  if (method === 'GET' && path === '/customers') {
    let customers = w.customers;
    const status = statusFilter(req);
    if (status) customers = customers.filter((c) => status.includes(c.status));
    return json(200, listEnvelope(customers, 50, seq));
  }
  if (method === 'POST' && path === '/customers') {
    const b = parseBody(req);
    const email = typeof b.email === 'string' ? b.email : '';
    if (!email) return paddleError('invalid_field', 'email: this field is required', 'request_error', seq);
    const existing = w.customers.find((c) => c.email === email);
    if (existing) {
      return json(409, {
        error: {
          type: 'request_error', code: 'customer_already_exists',
          detail: `customer email conflicts with customer of id ${existing.id}`,
          documentation_url: 'https://developer.paddle.com/errors/customers/customer_already_exists',
        },
        meta: { request_id: requestId(seq) },
      });
    }
    const now = isoDaysAgo(0);
    const customer: Customer = {
      id: paddleId('ctm', 8000 + w.customers.length), name: typeof b.name === 'string' ? b.name : null,
      email, status: 'active', custom_data: (b.custom_data as Record<string, unknown>) ?? null,
      locale: typeof b.locale === 'string' ? b.locale : 'en', marketing_consent: false,
      created_at: now, updated_at: now, import_meta: null,
    };
    w.customers.push(customer);
    return json(201, entityEnvelope(customer, seq));
  }
  const customerId = path.match(/^\/customers\/([^/]+)$/);
  if (method === 'GET' && customerId) {
    const c = w.customers.find((x) => x.id === customerId[1]);
    return c ? json(200, entityEnvelope(c, seq)) : paddleError('entity_not_found', `Entity ${customerId[1]} not found`, 'request_error', seq);
  }

  // ── Products ─────────────────────────────────────────────────────────────
  if (method === 'GET' && path === '/products') {
    return json(200, listEnvelope(w.products, 50, seq));
  }
  const productIdPath = path.match(/^\/products\/([^/]+)$/);
  if (method === 'GET' && productIdPath) {
    const p = w.products.find((x) => x.id === productIdPath[1]);
    return p ? json(200, entityEnvelope(p, seq)) : paddleError('entity_not_found', `Entity ${productIdPath[1]} not found`, 'request_error', seq);
  }

  // ── Prices ───────────────────────────────────────────────────────────────
  if (method === 'GET' && path === '/prices') {
    return json(200, listEnvelope(w.prices, 50, seq));
  }
  const priceIdPath = path.match(/^\/prices\/([^/]+)$/);
  if (method === 'GET' && priceIdPath) {
    const p = w.prices.find((x) => x.id === priceIdPath[1]);
    return p ? json(200, entityEnvelope(p, seq)) : paddleError('entity_not_found', `Entity ${priceIdPath[1]} not found`, 'request_error', seq);
  }

  // ── Adjustments (refunds / credits) ──────────────────────────────────────
  if (method === 'GET' && path === '/adjustments') {
    return json(200, listEnvelope(w.adjustments, 50, seq));
  }
  if (method === 'POST' && path === '/adjustments') {
    const b = parseBody(req);
    const action = b.action === 'credit' ? 'credit' : 'refund';
    const transactionId = typeof b.transaction_id === 'string' ? b.transaction_id : '';
    const txn = w.transactions.find((t) => t.id === transactionId);
    if (!txn) return paddleError('entity_not_found', `Entity ${transactionId} not found`, 'request_error', seq);
    const type: 'full' | 'partial' = b.type === 'partial' ? 'partial' : 'full';
    const reason = typeof b.reason === 'string' ? b.reason : '';
    const t = txn.details.totals;
    const idx = w.adjustments.length;
    const now = isoDaysAgo(0);
    const adjustment: Adjustment = {
      id: paddleId('adj', 1000 + idx), action, type, transaction_id: transactionId,
      subscription_id: txn.subscription_id, customer_id: txn.customer_id ?? '',
      reason, credit_applied_to_balance: action === 'credit' ? true : null,
      currency_code: txn.currency_code, status: 'approved',
      items: [{
        id: paddleId('adjitm', 1000 + idx), item_id: paddleId('txnitm', 1000 + idx),
        type, amount: t.total, proration: null,
        totals: { subtotal: t.subtotal, tax: t.tax, total: t.total },
      }],
      totals: { subtotal: t.subtotal, tax: t.tax, total: t.total, fee: '0', earnings: `-${t.total}`, currency_code: txn.currency_code },
      payout_totals: null, created_at: now, updated_at: now,
    };
    w.adjustments.push(adjustment);
    return json(201, entityEnvelope(adjustment, seq));
  }

  // ── Event types (a cheap read used by the agent to probe connectivity) ───
  if (method === 'GET' && path === '/event-types') {
    return json(200, listEnvelope([
      { name: 'transaction.completed', description: 'Occurs when a transaction is completed.', group: 'Transaction', available_versions: [1] },
      { name: 'subscription.canceled', description: 'Occurs when a subscription is canceled.', group: 'Subscription', available_versions: [1] },
    ], 200, seq));
  }

  return paddleError('not_found', `The requested resource could not be found: ${method} ${path}`, 'request_error', seq);
}
