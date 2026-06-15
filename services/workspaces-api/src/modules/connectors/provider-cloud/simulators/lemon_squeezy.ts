// 🟣 PROVIDER-CLOUD — Lemon Squeezy public-API simulator (api.lemonsqueezy.com/v1).
//
// The REAL lemon_squeezy adapter is a generic REST passthrough: the agent calls
// `lemon_squeezy.request({ path, method, query, body })` and the thin fetch client
// (adapters/lemon_squeezy/client.ts) builds `https://api.lemonsqueezy.com/v1{path}`
// with `Bearer <apiKey>` + `accept: application/vnd.api+json`, then returns the
// parsed JSON verbatim (throwing on non-2xx via parseLsResponse, which reads
// `errors[].detail`). So this simulator answers the real LS routes with the real
// JSON:API envelopes — the adapter's parse is the correctness gate.
//
// Lemon Squeezy speaks JSON:API v1.0:
//   • Single  → { jsonapi:{version:'1.0'}, links:{self}, data:{type,id,attributes,
//                 relationships,links} }
//   • List    → { jsonapi, links:{first,last,next?,prev?}, meta:{page:{currentPage,
//                 from,lastPage,perPage,to,total}}, data:[…] }
//   • Resource → { type, id (numeric STRING), attributes, relationships:{<rel>:{links:
//                 {related,self}}}, links:{self} }
//   • Money    → INTEGER CENTS + a parallel `*_formatted` string ("$49.00"); USD
//                mirrors (`*_usd`); `currency`/`currency_rate` present.
//   • Timestamps → ISO-8601 with microsecond precision + 'Z'.
//   • Lists page on page[number]/page[size] and filter on filter[status] etc.
//   • 4xx errors → JSON:API error documents { errors:[{status,title,detail}] }.
//
// Auth on the wire is Bearer (a missing/empty token → 401 JSON:API error doc).
// Tenancy: the apiKey carries `~ws~<id>~` (mockToken), so reqWorkspace scopes the
// world per workspace via the Authorization header.
//
// Data is the shared business universe (mock/providers/_seed.ts: Northwind Trading
// Co.) layered on a realistic SaaS storefront — the first universe AR invoices
// appear as Lemon-Squeezy (Merchant of Record) orders whose total in CENTS equals
// the invoice amount, reusing the universe customer, so cross-connector
// reconciliation stays coherent. Deterministic (no Date.now/Math.random).

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import {
  INVOICES as UNIVERSE_INVOICES,
  customerByKey,
  isoMicrosDaysAgo,
  pick,
  detInt,
  token,
} from '../../mock/providers/_seed';

const API = 'https://api.lemonsqueezy.com/v1';
const JSONAPI = { version: '1.0' } as const;
const STORE_ID = 18402;

// ── Stored attributes (the wire `type`/`id`/`relationships`/`links` derive at
//    serialize time; only attributes live in the world). ───────────────────────

interface FirstOrderItem {
  id: number; order_id: number; product_id: number; variant_id: number; price_id: number;
  product_name: string; variant_name: string; price: number; quantity: number;
  created_at: string; updated_at: string; test_mode: boolean;
}
interface OrderAttrs {
  store_id: number; customer_id: number; identifier: string; order_number: number;
  user_name: string; user_email: string; currency: string; currency_rate: string;
  subtotal: number; setup_fee: number; discount_total: number; tax: number; total: number; refunded_amount: number;
  subtotal_usd: number; setup_fee_usd: number; discount_total_usd: number; tax_usd: number; total_usd: number; refunded_amount_usd: number;
  tax_name: string | null; tax_rate: string; tax_inclusive: boolean;
  status: string; status_formatted: string; refunded: boolean; refunded_at: string | null;
  subtotal_formatted: string; setup_fee_formatted: string; discount_total_formatted: string;
  tax_formatted: string; total_formatted: string; refunded_amount_formatted: string;
  first_order_item: FirstOrderItem; urls: { receipt: string };
  created_at: string; updated_at: string; test_mode: boolean;
}
interface CustomerAttrs {
  store_id: number; name: string; email: string; status: string; city: string | null;
  region: string | null; country: string | null; total_revenue_currency: number; mrr: number;
  status_formatted: string; country_formatted: string | null;
  total_revenue_currency_formatted: string; mrr_formatted: string;
  urls: { customer_portal: string | null };
  created_at: string; updated_at: string; test_mode: boolean;
}
interface FirstSubscriptionItem {
  id: number; subscription_id: number; price_id: number; quantity: number; is_usage_based: boolean;
  created_at: string; updated_at: string;
}
interface SubscriptionAttrs {
  store_id: number; customer_id: number; order_id: number; order_item_id: number;
  product_id: number; variant_id: number; product_name: string; variant_name: string;
  user_name: string; user_email: string; status: string; status_formatted: string;
  card_brand: string | null; card_last_four: string | null;
  pause: { mode: 'void' | 'free'; resumes_at?: string | null } | null; cancelled: boolean;
  trial_ends_at: string | null; billing_anchor: number;
  first_subscription_item: FirstSubscriptionItem | null;
  urls: { update_payment_method: string; customer_portal: string; customer_portal_update_subscription: string };
  renews_at: string | null; ends_at: string | null;
  created_at: string; updated_at: string; test_mode: boolean;
}
interface ProductAttrs {
  store_id: number; name: string; slug: string; description: string; status: string;
  status_formatted: string; thumb_url: string; large_thumb_url: string;
  price: number; price_formatted: string; from_price: number | null; to_price: number | null;
  pay_what_you_want: boolean; buy_now_url: string;
  created_at: string; updated_at: string; test_mode: boolean;
}
interface StoreAttrs {
  name: string; slug: string; domain: string; url: string; avatar_url: string;
  plan: string; country: string; country_nicename: string; currency: string;
  total_sales: number; total_revenue: number; thirty_day_sales: number; thirty_day_revenue: number;
  created_at: string; updated_at: string;
}

interface Stored<A> { type: string; id: string; attributes: A; }
type Customer = Stored<CustomerAttrs>;
type Order = Stored<OrderAttrs>;
type Subscription = Stored<SubscriptionAttrs>;
type Product = Stored<ProductAttrs>;
type Store = Stored<StoreAttrs>;

export interface LemonSqueezyWorld {
  stores: Store[];
  customers: Customer[];
  orders: Order[];
  subscriptions: Subscription[];
  products: Product[];
}

// ── Seed pools ───────────────────────────────────────────────────────────────

const STOREFRONT_CUSTOMERS: { name: string; email: string; city: string; region: string; country: string }[] = [
  { name: 'John Doe', email: 'john.doe@example.com', city: 'Austin', region: 'TX', country: 'US' },
  { name: 'Hannah Schmidt', email: 'hannah.schmidt@example.de', city: 'Munich', region: 'BY', country: 'DE' },
  { name: 'Pierre Laurent', email: 'pierre.laurent@example.fr', city: 'Lyon', region: 'ARA', country: 'FR' },
  { name: 'Aiko Yamamoto', email: 'aiko.yamamoto@example.jp', city: 'Tokyo', region: '13', country: 'JP' },
  { name: 'Ravi Sharma', email: 'ravi.sharma@example.in', city: 'Bengaluru', region: 'KA', country: 'IN' },
  { name: 'Grace Lee', email: 'grace.lee@example.com', city: 'Seattle', region: 'WA', country: 'US' },
  { name: 'Oliver Brown', email: 'oliver.brown@example.co.uk', city: 'Manchester', region: 'ENG', country: 'GB' },
  { name: 'Sofia Rossi', email: 'sofia.rossi@example.it', city: 'Milan', region: '25', country: 'IT' },
  { name: 'Diego Fuentes', email: 'diego.fuentes@example.es', city: 'Madrid', region: 'MD', country: 'ES' },
  { name: 'Emma Dubois', email: 'emma.dubois@example.fr', city: 'Paris', region: 'IDF', country: 'FR' },
  { name: 'Sam Patel', email: 'sam.patel@example.com', city: 'Toronto', region: 'ON', country: 'CA' },
  { name: 'Lena Vogel', email: 'lena.vogel@example.de', city: 'Berlin', region: 'BE', country: 'DE' },
];
const PRODUCTS_POOL: { name: string; slug: string; price: number; variant: string }[] = [
  { name: 'Indie Dev License', slug: 'indie-dev-license', price: 4900, variant: 'Single Seat' },
  { name: 'Pro Template Pack', slug: 'pro-template-pack', price: 7900, variant: 'Lifetime' },
  { name: 'Founder Bundle', slug: 'founder-bundle', price: 19900, variant: 'All Access' },
  { name: 'Monthly Membership', slug: 'monthly-membership', price: 1900, variant: 'Monthly' },
];
const PRODUCT_ID = (i: number): number => 700 + i;
const VARIANT_ID = (i: number): number => 9000 + i;
const ORDER_STATUS = ['paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'refunded', 'refunded', 'refunded', 'pending', 'pending', 'failed'];
const SUB_STATUS = ['active', 'active', 'active', 'active', 'active', 'active', 'active', 'active', 'active', 'on_trial', 'on_trial', 'past_due', 'cancelled', 'expired', 'unpaid'];
const CARDS: { brand: string; last4: string }[] = [
  { brand: 'visa', last4: '4242' }, { brand: 'mastercard', last4: '5555' }, { brand: 'visa', last4: '0005' },
];
const COUNTRY_NAMES: Record<string, string> = {
  US: 'United States', DE: 'Germany', FR: 'France', JP: 'Japan', IN: 'India',
  GB: 'United Kingdom', IT: 'Italy', ES: 'Spain', CA: 'Canada',
};

const fmt = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
const titleCase = (s: string): string => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const productIndexByName = (name: string): number => {
  const i = PRODUCTS_POOL.findIndex((p) => p.name === name);
  return i >= 0 ? i : PRODUCTS_POOL.length - 1;
};

// ── World builder (universe-coherent) ──────────────────────────────────────────

export function initLemonSqueezyWorld(): LemonSqueezyWorld {
  const stores: Store[] = [
    {
      type: 'stores',
      id: String(STORE_ID),
      attributes: {
        name: 'Northwind Digital',
        slug: 'northwind-digital',
        domain: 'nimbus.lemonsqueezy.com',
        url: 'https://nimbus.lemonsqueezy.com',
        avatar_url: 'https://app.lemonsqueezy.com/images/stores/avatars/nimbus.png',
        plan: 'fresh',
        country: 'US',
        country_nicename: 'United States',
        currency: 'USD',
        total_sales: 1289,
        total_revenue: 4_812_900,
        thirty_day_sales: 142,
        thirty_day_revenue: 531_400,
        created_at: isoMicrosDaysAgo(720),
        updated_at: isoMicrosDaysAgo(1),
      },
    },
  ];

  const products: Product[] = PRODUCTS_POOL.map((p, i) => ({
    type: 'products',
    id: String(PRODUCT_ID(i)),
    attributes: {
      store_id: STORE_ID, name: p.name, slug: p.slug,
      description: `<p>${p.name} — ${p.variant}.</p>`,
      status: 'published', status_formatted: 'Published',
      thumb_url: `https://nimbus.lemonsqueezy.com/images/products/${PRODUCT_ID(i)}/thumb.png`,
      large_thumb_url: `https://nimbus.lemonsqueezy.com/images/products/${PRODUCT_ID(i)}/large.png`,
      price: p.price, price_formatted: fmt(p.price), from_price: null, to_price: null,
      pay_what_you_want: false,
      buy_now_url: `https://nimbus.lemonsqueezy.com/buy/${token('', i, 12)}`,
      created_at: isoMicrosDaysAgo(600 - i * 30), updated_at: isoMicrosDaysAgo(30 - i),
      test_mode: false,
    },
  }));

  const customers: Customer[] = STOREFRONT_CUSTOMERS.map((c, i) => {
    const revenue = detInt(i, 49, 1990) * 100 + detInt(i + 1, 0, 99);
    const mrr = i % 3 === 0 ? 0 : detInt(i, 19, 199) * 100;
    const id = 2000 + i;
    const status = i % 11 === 0 ? 'unsubscribed' : 'subscribed';
    return {
      type: 'customers',
      id: String(id),
      attributes: {
        store_id: STORE_ID, name: c.name, email: c.email, status,
        city: c.city, region: c.region, country: c.country,
        total_revenue_currency: revenue, mrr,
        status_formatted: titleCase(status), country_formatted: COUNTRY_NAMES[c.country] ?? c.country,
        total_revenue_currency_formatted: fmt(revenue), mrr_formatted: fmt(mrr),
        urls: { customer_portal: `https://nimbus.lemonsqueezy.com/billing?expires=0&signature=${token('', id, 32)}` },
        created_at: isoMicrosDaysAgo(540 - i * 26), updated_at: isoMicrosDaysAgo(i),
        test_mode: false,
      },
    };
  });

  // ~30 storefront orders (cents).
  const orders: Order[] = [];
  for (let i = 0; i < 30; i++) {
    const cust = pick(customers, i);
    const prodIdx = ((i % PRODUCTS_POOL.length) + PRODUCTS_POOL.length) % PRODUCTS_POOL.length;
    const prod = PRODUCTS_POOL[prodIdx];
    const status = ORDER_STATUS[i % ORDER_STATUS.length];
    const qty = (i % 2) + 1;
    const subtotal = prod.price * qty;
    const tax = 0;
    const total = subtotal + tax;
    const refunded = status === 'refunded';
    const refundedAmount = refunded ? total : 0;
    const createdAgo = detInt(i, 1, 330);
    const orderId = 50000 + i;
    orders.push({
      type: 'orders',
      id: String(orderId),
      attributes: {
        store_id: STORE_ID, customer_id: Number(cust.id),
        identifier: token('', i * 5 + 3, 8) + '-' + token('', i * 5 + 4, 4),
        order_number: 1000 + i, user_name: cust.attributes.name, user_email: cust.attributes.email,
        currency: 'USD', currency_rate: '1.0000',
        subtotal, setup_fee: 0, discount_total: 0, tax, total, refunded_amount: refundedAmount,
        subtotal_usd: subtotal, setup_fee_usd: 0, discount_total_usd: 0, tax_usd: tax, total_usd: total, refunded_amount_usd: refundedAmount,
        tax_name: null, tax_rate: '0', tax_inclusive: false,
        status, status_formatted: titleCase(status), refunded,
        refunded_at: refunded ? isoMicrosDaysAgo(Math.max(0, createdAgo - detInt(i, 1, 20))) : null,
        subtotal_formatted: fmt(subtotal), setup_fee_formatted: fmt(0), discount_total_formatted: fmt(0),
        tax_formatted: fmt(tax), total_formatted: fmt(total), refunded_amount_formatted: fmt(refundedAmount),
        first_order_item: {
          id: 90000 + i, order_id: orderId, product_id: PRODUCT_ID(prodIdx), variant_id: VARIANT_ID(prodIdx),
          price_id: 11000 + prodIdx, product_name: prod.name, variant_name: prod.variant,
          price: prod.price, quantity: qty,
          created_at: isoMicrosDaysAgo(createdAgo), updated_at: isoMicrosDaysAgo(createdAgo), test_mode: false,
        },
        urls: { receipt: `https://app.lemonsqueezy.com/my-orders/${token('', i * 5 + 3, 8)}-${token('', i * 5 + 4, 4)}?signature=${token('', orderId, 32)}` },
        created_at: isoMicrosDaysAgo(createdAgo), updated_at: isoMicrosDaysAgo(Math.max(0, createdAgo - 1)),
        test_mode: false,
      },
    });
  }

  // ~15 subscriptions (the Monthly Membership product drives these).
  const subscriptions: Subscription[] = [];
  const memberIdx = productIndexByName('Monthly Membership');
  for (let i = 0; i < 15; i++) {
    const cust = pick(customers, i * 2 + 1);
    const status = SUB_STATUS[i % SUB_STATUS.length];
    const card = pick(CARDS, i);
    const startAgo = detInt(i, 30, 360);
    const ended = status === 'cancelled' || status === 'expired';
    const orderId = 50000 + (i % 30);
    const subId = 80000 + i;
    const renewsAt = ended ? isoMicrosDaysAgo(detInt(i, 1, 30)) : isoMicrosDaysAgo(-(30 - (startAgo % 30)));
    subscriptions.push({
      type: 'subscriptions',
      id: String(subId),
      attributes: {
        store_id: STORE_ID, customer_id: Number(cust.id), order_id: orderId, order_item_id: 90000 + (i % 30),
        product_id: PRODUCT_ID(memberIdx), variant_id: VARIANT_ID(memberIdx),
        product_name: 'Monthly Membership', variant_name: 'Monthly',
        user_name: cust.attributes.name, user_email: cust.attributes.email,
        status, status_formatted: titleCase(status),
        card_brand: card.brand, card_last_four: card.last4,
        pause: status === 'paused' ? { mode: 'void', resumes_at: isoMicrosDaysAgo(-30) } : null,
        cancelled: status === 'cancelled',
        trial_ends_at: status === 'on_trial' ? isoMicrosDaysAgo(-14) : null,
        billing_anchor: detInt(i, 1, 28),
        first_subscription_item: {
          id: 70000 + i, subscription_id: subId, price_id: 11000 + memberIdx, quantity: 1, is_usage_based: false,
          created_at: isoMicrosDaysAgo(startAgo), updated_at: isoMicrosDaysAgo(startAgo),
        },
        urls: {
          update_payment_method: `https://nimbus.lemonsqueezy.com/subscription/${subId}/payment-details?expires=0&signature=${token('', subId, 32)}`,
          customer_portal: `https://nimbus.lemonsqueezy.com/billing?expires=0&signature=${token('', Number(cust.id), 32)}`,
          customer_portal_update_subscription: `https://nimbus.lemonsqueezy.com/billing/${subId}/update?expires=0&signature=${token('', subId * 3, 32)}`,
        },
        renews_at: ended ? null : renewsAt,
        ends_at: ended ? isoMicrosDaysAgo(detInt(i, 1, 30)) : null,
        created_at: isoMicrosDaysAgo(startAgo), updated_at: isoMicrosDaysAgo(Math.max(0, startAgo - 5)),
        test_mode: false,
      },
    });
  }

  // ── Shared universe coherence (ADDITIVE) ──────────────────────────────────
  // The SAME SMB customers who appear in stripe/quickbooks/the bank also bought
  // here through Lemon Squeezy (Merchant of Record). For the first ~5 universe AR
  // invoices, append the buying customer + a settled order whose total (in CENTS)
  // equals the invoice amount, so a downloaded Lemon-Squeezy receipt matches the
  // same business record across connectors.
  const universeInvoices = UNIVERSE_INVOICES.slice(0, 5);
  const universeCustIdByKey = new Map<string, number>();
  for (let j = 0; j < universeInvoices.length; j++) {
    const inv = universeInvoices[j];
    const sc = customerByKey(inv.customerKey);
    let customerId = universeCustIdByKey.get(sc.key);
    if (customerId === undefined) {
      customerId = 3000 + universeCustIdByKey.size;
      universeCustIdByKey.set(sc.key, customerId);
      const revenue = inv.amountCents;
      customers.push({
        type: 'customers',
        id: String(customerId),
        attributes: {
          store_id: STORE_ID, name: sc.contactName, email: sc.contactEmail, status: 'subscribed',
          city: sc.city, region: null, country: sc.country,
          total_revenue_currency: revenue, mrr: 0,
          status_formatted: 'Subscribed', country_formatted: COUNTRY_NAMES[sc.country] ?? sc.country,
          total_revenue_currency_formatted: fmt(revenue), mrr_formatted: fmt(0),
          urls: { customer_portal: `https://nimbus.lemonsqueezy.com/billing?expires=0&signature=${token('', customerId, 32)}` },
          created_at: isoMicrosDaysAgo(inv.issuedDaysAgo + 30), updated_at: isoMicrosDaysAgo(inv.issuedDaysAgo),
          test_mode: false,
        },
      });
    }
    const total = inv.amountCents;
    const orderId = 60000 + j;
    orders.push({
      type: 'orders',
      id: String(orderId),
      attributes: {
        store_id: STORE_ID, customer_id: customerId,
        identifier: token('', j * 7 + 101, 8) + '-' + token('', j * 7 + 102, 4),
        order_number: 2000 + j, user_name: sc.contactName, user_email: sc.contactEmail,
        currency: 'USD', currency_rate: '1.0000',
        subtotal: total, setup_fee: 0, discount_total: 0, tax: 0, total, refunded_amount: 0,
        subtotal_usd: total, setup_fee_usd: 0, discount_total_usd: 0, tax_usd: 0, total_usd: total, refunded_amount_usd: 0,
        tax_name: null, tax_rate: '0', tax_inclusive: false,
        status: 'paid', status_formatted: 'Paid', refunded: false, refunded_at: null,
        subtotal_formatted: fmt(total), setup_fee_formatted: fmt(0), discount_total_formatted: fmt(0),
        tax_formatted: fmt(0), total_formatted: fmt(total), refunded_amount_formatted: fmt(0),
        first_order_item: {
          id: 95000 + j, order_id: orderId, product_id: PRODUCT_ID(PRODUCTS_POOL.length - 1), variant_id: VARIANT_ID(PRODUCTS_POOL.length - 1),
          price_id: 12000 + j, product_name: `Invoice ${inv.number}`, variant_name: 'Merchant of Record',
          price: total, quantity: 1,
          created_at: isoMicrosDaysAgo(inv.issuedDaysAgo), updated_at: isoMicrosDaysAgo(inv.issuedDaysAgo), test_mode: false,
        },
        urls: { receipt: `https://app.lemonsqueezy.com/my-orders/${token('', j * 7 + 101, 8)}-${token('', j * 7 + 102, 4)}?signature=${token('', orderId, 32)}` },
        created_at: isoMicrosDaysAgo(inv.issuedDaysAgo), updated_at: isoMicrosDaysAgo(inv.issuedDaysAgo),
        test_mode: false,
      },
    });
  }

  return { stores, products, customers, orders, subscriptions };
}

// ── JSON:API serialization helpers ─────────────────────────────────────────────

const REL: Record<string, readonly string[]> = {
  stores: ['products', 'orders', 'subscriptions', 'customers', 'discounts', 'license-keys', 'webhooks'],
  orders: ['store', 'customer', 'order-items', 'subscriptions', 'license-keys', 'discount-redemptions'],
  subscriptions: ['store', 'customer', 'order', 'order-item', 'product', 'variant', 'subscription-items', 'subscription-invoices'],
  customers: ['store', 'orders', 'subscriptions', 'license-keys'],
  products: ['store', 'variants'],
};

function relationships(type: string, id: string): Record<string, { links: { related: string; self: string } }> {
  const out: Record<string, { links: { related: string; self: string } }> = {};
  for (const rt of REL[type] ?? []) {
    out[rt] = {
      links: {
        related: `${API}/${type}/${id}/${rt}`,
        self: `${API}/${type}/${id}/relationships/${rt}`,
      },
    };
  }
  return out;
}

function toWire<A>(r: Stored<A>): unknown {
  return {
    type: r.type,
    id: r.id,
    attributes: r.attributes,
    relationships: relationships(r.type, r.id),
    links: { self: `${API}/${r.type}/${r.id}` },
  };
}

function listDoc<A>(type: string, resources: readonly Stored<A>[], query: URLSearchParams): unknown {
  const total = resources.length;
  const perPage = Math.max(total, 1);
  const qs: string[] = [];
  for (const [k, v] of query.entries()) {
    if (k === 'page[number]' || k === 'page[size]') continue;
    qs.push(`${k}=${encodeURIComponent(v)}`);
  }
  const page = (n: number): string =>
    `${API}/${type}?${[`page[number]=${n}`, `page[size]=${perPage}`, ...qs].join('&')}`;
  return {
    jsonapi: JSONAPI,
    links: { first: page(1), last: page(1) },
    meta: { page: { currentPage: 1, from: total === 0 ? 0 : 1, lastPage: 1, perPage, to: total, total } },
    data: resources.map(toWire),
  };
}

function singleDoc<A>(r: Stored<A>): unknown {
  return { jsonapi: JSONAPI, links: { self: `${API}/${r.type}/${r.id}` }, data: toWire(r) };
}

/** JSON:API error document — parseLsResponse reads `errors[].detail ?? errors[].title`. */
function lsError(status: number, title: string, detail: string): SimResponse {
  return json(status, { jsonapi: JSONAPI, errors: [{ status: String(status), title, detail }] });
}

// ── Resource lookup table (collection ↔ world array). ──────────────────────────

type WorldKey = 'stores' | 'products' | 'customers' | 'orders' | 'subscriptions';
const COLLECTIONS: Record<string, WorldKey> = {
  stores: 'stores',
  products: 'products',
  customers: 'customers',
  orders: 'orders',
  subscriptions: 'subscriptions',
};

/** Apply LS `filter[<field>]=<value>` params against a resource's attributes. */
function applyFilters<A>(resources: Stored<A>[], query: URLSearchParams): Stored<A>[] {
  let out = resources;
  for (const [k, v] of query.entries()) {
    const m = /^filter\[([^\]]+)\]$/.exec(k);
    if (!m || v === '') continue;
    const field = m[1];
    out = out.filter((r) => {
      const av = (r.attributes as Record<string, unknown>)[field];
      return av !== undefined && String(av) === v;
    });
  }
  return out;
}

// ── Simulator ──────────────────────────────────────────────────────────────────

export function lemon_squeezySimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) {
    return lsError(401, 'Unauthorized', 'No API key was provided, or the key is invalid.');
  }
  const w = getWorld(reqWorkspace(req), 'lemon_squeezy', initLemonSqueezyWorld);
  const { method, path, query } = req;
  // The client builds /v1{path}; tolerate a missing /v1 prefix too.
  const p = path.replace(/^\/v1/, '').replace(/\/+$/, '') || '/';

  // GET /<collection> and GET /<collection>/<id>
  const collMatch = /^\/([a-z-]+)(?:\/([^/]+))?$/.exec(p);
  if (collMatch) {
    const collection = collMatch[1];
    const id = collMatch[2] ? decodeURIComponent(collMatch[2]) : undefined;
    const worldKey = COLLECTIONS[collection];

    if (worldKey) {
      const all = w[worldKey] as Stored<unknown>[];

      if (method === 'GET' && id === undefined) {
        const filtered = applyFilters([...all], query);
        return json(200, listDoc(collection, filtered, query));
      }
      if (method === 'GET' && id !== undefined) {
        const r = all.find((x) => x.id === id);
        if (!r) return lsError(404, 'Not Found', `No ${collection.replace(/s$/, '')} matches the given ID ${id}.`);
        return json(200, singleDoc(r));
      }

      // PATCH /subscriptions/{id} — update (e.g. cancel via { data:{ attributes:{ cancelled:true }}}).
      if (method === 'PATCH' && collection === 'subscriptions' && id !== undefined) {
        const sub = w.subscriptions.find((x) => x.id === id);
        if (!sub) return lsError(404, 'Not Found', `No subscription matches the given ID ${id}.`);
        const body = parseBody(req);
        const attrs = ((body.data as Record<string, unknown> | undefined)?.attributes ?? body) as Record<string, unknown>;
        return json(200, singleDoc(applySubscriptionUpdate(sub, attrs)));
      }

      // DELETE /subscriptions/{id} — cancel (LS keeps it active until period end).
      if (method === 'DELETE' && collection === 'subscriptions' && id !== undefined) {
        const sub = w.subscriptions.find((x) => x.id === id);
        if (!sub) return lsError(404, 'Not Found', `No subscription matches the given ID ${id}.`);
        return json(200, singleDoc(cancelSubscription(sub)));
      }
    }
  }

  // POST /refunds — refund an order (JSON:API: { data:{ type:'refunds', attributes:{ amount },
  // relationships:{ order:{ data:{ type:'orders', id } } } } }). LS returns the created refund.
  if (method === 'POST' && p === '/refunds') {
    return createRefund(w, parseBody(req));
  }

  return lsError(404, 'Not Found', `The route ${method} ${path} could not be found.`);
}

// ── Writes ──────────────────────────────────────────────────────────────────────

function applySubscriptionUpdate(sub: Subscription, attrs: Record<string, unknown>): Subscription {
  const a = sub.attributes;
  if (attrs.cancelled === true) {
    return cancelSubscription(sub);
  }
  if (attrs.pause && typeof attrs.pause === 'object') {
    const mode = (attrs.pause as Record<string, unknown>).mode === 'free' ? 'free' : 'void';
    a.pause = { mode, resumes_at: isoMicrosDaysAgo(-30) };
    a.status = 'paused';
    a.status_formatted = 'Paused';
  } else if (attrs.pause === null) {
    a.pause = null;
    if (a.status === 'paused') { a.status = 'active'; a.status_formatted = 'Active'; }
  }
  if (typeof attrs.billing_anchor === 'number') a.billing_anchor = attrs.billing_anchor;
  a.updated_at = isoMicrosDaysAgo(0);
  return sub;
}

function cancelSubscription(sub: Subscription): Subscription {
  const a = sub.attributes;
  // LS: cancelling sets status=cancelled + cancelled=true; ends_at = end of the
  // current paid period (the prior renews_at). renews_at clears.
  a.ends_at = a.renews_at ?? isoMicrosDaysAgo(-30);
  a.renews_at = null;
  a.status = 'cancelled';
  a.status_formatted = 'Cancelled';
  a.cancelled = true;
  a.updated_at = isoMicrosDaysAgo(0);
  return sub;
}

interface RefundAttrs {
  store_id: number; order_id: number; amount: number; amount_usd: number;
  currency: string; currency_rate: string; status: string; refunded_at: string;
  amount_formatted: string; created_at: string; updated_at: string; test_mode: boolean;
}

function createRefund(w: LemonSqueezyWorld, body: Record<string, unknown>): SimResponse {
  const data = (body.data as Record<string, unknown> | undefined) ?? body;
  const attrs = ((data.attributes as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>;
  const rels = (data.relationships as Record<string, unknown> | undefined) ?? {};

  // order id: from relationships.order.data.id, or a flat order_id on the body.
  let orderId: string | undefined;
  const orderRel = rels.order as Record<string, unknown> | undefined;
  const orderRelData = orderRel?.data as Record<string, unknown> | undefined;
  if (orderRelData?.id !== undefined) orderId = String(orderRelData.id);
  else if (attrs.order_id !== undefined) orderId = String(attrs.order_id);
  else if (body.order_id !== undefined) orderId = String(body.order_id);

  if (orderId === undefined) {
    return lsError(422, 'Validation Error', 'The order relationship (or order_id) is required.');
  }
  const order = w.orders.find((o) => o.id === orderId);
  if (!order) return lsError(404, 'Not Found', `No order matches the given ID ${orderId}.`);
  if (order.attributes.status !== 'paid') {
    return lsError(422, 'Validation Error', `Order ${orderId} is ${order.attributes.status}; only paid orders can be refunded.`);
  }

  const amountRaw = attrs.amount ?? body.amount;
  const amount = typeof amountRaw === 'number' ? amountRaw : order.attributes.total;
  if (amount <= 0 || amount > order.attributes.total) {
    return lsError(422, 'Validation Error', `Refund amount ${amount} must be between 1 and the order total ${order.attributes.total}.`);
  }

  // Mutate the order so a follow-up read reflects the refund.
  const oa = order.attributes;
  oa.status = 'refunded';
  oa.status_formatted = 'Refunded';
  oa.refunded = true;
  oa.refunded_at = isoMicrosDaysAgo(0);
  oa.refunded_amount = amount;
  oa.refunded_amount_usd = amount;
  oa.refunded_amount_formatted = fmt(amount);
  oa.updated_at = isoMicrosDaysAgo(0);

  const refundId = 40000 + w.orders.length + Number(orderId) % 1000;
  const refund: Stored<RefundAttrs> = {
    type: 'refunds',
    id: String(refundId),
    attributes: {
      store_id: STORE_ID, order_id: Number(orderId), amount, amount_usd: amount,
      currency: 'USD', currency_rate: '1.0000', status: 'refunded', refunded_at: isoMicrosDaysAgo(0),
      amount_formatted: fmt(amount), created_at: isoMicrosDaysAgo(0), updated_at: isoMicrosDaysAgo(0), test_mode: false,
    },
  };
  return json(201, singleDoc(refund));
}
