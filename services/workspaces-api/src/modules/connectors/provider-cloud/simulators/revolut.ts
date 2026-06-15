// 🟣 PROVIDER-CLOUD — Revolut Business simulator (b2b.revolut.com/api/1.0).
//
// Raw-fetch REST-passthrough strategy (caught by the undici layer — the real
// adapter's client.ts uses global `fetch`). The real Revolut Business API returns
// BARE ARRAYS for collection endpoints (GET /accounts, /transactions,
// /counterparties → a top-level JSON array, NOT a {data:[…]} wrapper) and a single
// JSON object for item + write endpoints. The adapter's parseRevolutResponse only
// requires valid JSON + HTTP 2xx (it throws on non-2xx, reading body.message /
// body.code), so a wrong shape / wrong status surfaces as a thrown error — this is
// the self-verifying gate.
//
// Money is in MAJOR units (decimal, e.g. balance 248500.40), currency = ISO-4217
// upper. Timestamps are ISO-8601 with both created_at + updated_at. A transaction
// leg's `counterparty` is {id, account_type, account_id}. Universe-coherent: the
// accounts + customer deposits + vendor debits are drawn from the shared Northwind
// universe (_seed.ts), exactly like the action-mock provider, so a Revolut deposit
// references the same INV-#### / customer a Stripe invoice + a bank deposit do.
//
// Writes (POST /pay, POST /payment-drafts) MUTATE the per-workspace world, so a
// follow-up GET /transactions or GET /payment-drafts sees them. Unmodelled routes
// → 404 with the real error envelope (never empty-OK). Deterministic (no Date.now
// / Math.random — §_seed determinism rule).

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import {
  INVOICES,
  VENDORS,
  customerByKey,
  isoDaysAgo,
  pick,
  detInt,
  uuidLike,
} from '../../mock/providers/_seed';

// ── Real Revolut Business wire shapes (developer.revolut.com/docs/business) ────
interface Account {
  id: string;
  name: string;
  balance: number;
  currency: string;
  state: string;
  public: boolean;
  created_at: string;
  updated_at: string;
}
interface Merchant { name: string; city: string; category_code: string; country: string }
interface LegCounterparty { id: string | null; account_type: string; account_id: string | null }
interface Leg {
  leg_id: string;
  account_id: string;
  counterparty: LegCounterparty;
  amount: number;
  fee: number;
  currency: string;
  bill_amount: number | null;
  bill_currency: string | null;
  description: string;
  balance: number;
}
interface Transaction {
  id: string;
  type: string;
  request_id?: string;
  state: string;
  reference: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  merchant: Merchant | null;
  legs: Leg[];
}
interface CounterpartyAccount {
  id: string;
  currency: string;
  iban: string;
  bic: string;
  bank_country: string;
  recipient_charges: string;
}
interface Counterparty {
  id: string;
  name: string;
  profile_type: string;
  bank_country: string;
  country: string;
  state: string;
  created_at: string;
  updated_at: string;
  accounts: CounterpartyAccount[];
}
interface PaymentDraft {
  id: string;
  state: string;
  account_id: string;
  receiver: { counterparty_id: string; account_id?: string };
  amount: number;
  currency: string;
  reference: string | null;
  created_at: string;
}

export interface RevolutWorld {
  accounts: Account[];
  transactions: Transaction[];
  counterparties: Counterparty[];
  paymentDrafts: PaymentDraft[];
  seq: number;
}

const MERCHANTS = ['Amazon UK', 'Uber', 'Deliveroo', 'Pret A Manger', 'TfL', 'AWS', 'Google Ads', 'Microsoft 365', 'Notion', 'Linear', 'WeWork London', 'Octopus Energy'];
const MCC = ['5999', '4121', '5812', '5814', '4111', '7372', '7311', '5734', '5045', '7372', '6513', '4900'];
const CP_NAMES = ['Acme Ltd', 'Jane Cooper', 'Globex GmbH', 'Northwind UK'];
const TYPES = ['card_payment', 'card_payment', 'card_payment', 'transfer', 'exchange', 'topup', 'fee', 'refund'];

export function initRevolutWorld(): RevolutWorld {
  const accounts: Account[] = [
    { id: uuidLike(1101), name: 'GBP Main', balance: 248_500.40, currency: 'GBP', state: 'active', public: true, created_at: isoDaysAgo(540), updated_at: isoDaysAgo(1) },
    { id: uuidLike(1102), name: 'EUR Account', balance: 132_900.00, currency: 'EUR', state: 'active', public: false, created_at: isoDaysAgo(420), updated_at: isoDaysAgo(1) },
    { id: uuidLike(1103), name: 'USD Account', balance: 84_200.75, currency: 'USD', state: 'active', public: false, created_at: isoDaysAgo(300), updated_at: isoDaysAgo(1) },
  ];

  const counterparties: Counterparty[] = CP_NAMES.map((name, i) => {
    const bankCountry = pick(['GB', 'DE', 'GB', 'GB'], i);
    return {
      id: uuidLike(1300 + i),
      name,
      profile_type: name.includes(' ') && /Ltd|GmbH|UK/.test(name) ? 'business' : i % 2 === 0 ? 'business' : 'personal',
      bank_country: bankCountry,
      country: bankCountry,
      state: 'created',
      created_at: isoDaysAgo(200 - i * 10),
      updated_at: isoDaysAgo(200 - i * 10),
      accounts: [{
        id: uuidLike(1350 + i),
        currency: pick(['GBP', 'EUR', 'USD'], i),
        iban: `GB29NWBK6016133192618${String(i)}`,
        bic: pick(['NWBKGB2L', 'DEUTDEFF', 'REVOGB21'], i),
        bank_country: bankCountry,
        recipient_charges: 'no',
      }],
    };
  });

  const transactions: Transaction[] = [];
  for (let i = 0; i < 70; i++) {
    const type = pick(TYPES, i);
    const acct = pick(accounts, i);
    const states = ['completed', 'completed', 'completed', 'completed', 'completed', 'pending', 'declined', 'reverted'];
    const state = pick(states, i * 3 + (i % 4));
    const day = i * 4 + (i % 3);
    let amount: number;
    let description: string;
    let merchant: Merchant | null = null;
    if (type === 'card_payment') {
      amount = -(detInt(i, 3, 280) + detInt(i, 0, 99) / 100);
      const mi = i % MERCHANTS.length;
      const mc = pick(['GB', 'US', 'GB'], i);
      merchant = { name: MERCHANTS[mi], city: pick(['London', 'San Francisco', 'Dublin'], i), category_code: MCC[mi], country: mc };
      description = MERCHANTS[mi];
    } else if (type === 'transfer') {
      amount = -detInt(i, 100, 25_000);
      description = `Transfer to ${pick(CP_NAMES, i)}`;
    } else if (type === 'exchange') {
      amount = -detInt(i, 500, 50_000);
      description = 'FX exchange';
    } else if (type === 'topup') {
      amount = detInt(i, 500, 30_000);
      description = 'Account top-up';
    } else if (type === 'fee') {
      amount = -(detInt(i, 0, 14) + detInt(i, 20, 99) / 100);
      description = 'Service fee';
    } else {
      amount = detInt(i, 5, 500);
      description = 'Refund';
    }
    const fee = type === 'card_payment' && i % 5 === 0 ? Number((detInt(i, 0, 3) + 0.2).toFixed(2)) : 0;
    const cpHasId = !(type === 'card_payment' || type === 'topup' || type === 'fee');
    const cp = cpHasId ? pick(counterparties, i) : null;
    const acctType = type === 'card_payment' ? 'external' : i % 2 === 0 ? 'revolut' : 'external';
    const legs: Leg[] = [{
      leg_id: uuidLike(1500 + i),
      account_id: acct.id,
      counterparty: { id: cp ? cp.id : null, account_type: acctType, account_id: cp ? cp.accounts[0].id : null },
      amount,
      fee,
      currency: acct.currency,
      bill_amount: null,
      bill_currency: null,
      description,
      balance: acct.balance + amount,
    }];
    if (type === 'exchange') {
      const other = pick(accounts, i + 1);
      const converted = Number((-amount * 0.88).toFixed(2));
      legs[0].bill_amount = Number(amount.toFixed(2));
      legs[0].bill_currency = acct.currency;
      legs.push({
        leg_id: uuidLike(1700 + i),
        account_id: other.id,
        counterparty: { id: null, account_type: 'self', account_id: other.id },
        amount: converted,
        fee: 0,
        currency: other.currency,
        bill_amount: converted,
        bill_currency: other.currency,
        description: 'FX exchange',
        balance: other.balance,
      });
    }
    transactions.push({
      id: uuidLike(1900 + i),
      type,
      state,
      reference: `REV-${String(2000 + i)}`,
      created_at: isoDaysAgo(day),
      updated_at: isoDaysAgo(day, -2),
      completed_at: state === 'completed' ? isoDaysAgo(day, -2) : null,
      merchant,
      legs,
    });
  }

  // ── Shared-universe coherence: real customer deposits + real vendor debits. ──
  const eur = accounts.find((a) => a.currency === 'EUR')!;
  const usd = accounts.find((a) => a.currency === 'USD')!;
  const gbp = accounts.find((a) => a.currency === 'GBP')!;
  const acctForCountry = (country: string): Account => (country === 'DE' || country === 'IT' ? eur : country === 'US' ? usd : gbp);

  // INCOMING — customers paying our invoices (the paid ones).
  const paidInvoices = INVOICES.filter((inv) => inv.status === 'paid');
  paidInvoices.forEach((inv, i) => {
    const cust = customerByKey(inv.customerKey);
    const acct = acctForCountry(cust.country);
    const amount = inv.amountCents / 100;
    const day = inv.dueDaysAgo > 0 ? inv.dueDaysAgo : 7 + i;
    transactions.push({
      id: uuidLike(2200 + i),
      type: 'transfer',
      state: 'completed',
      reference: `${inv.number} ${cust.name}`,
      created_at: isoDaysAgo(day),
      updated_at: isoDaysAgo(day, -2),
      completed_at: isoDaysAgo(day, -2),
      merchant: null,
      legs: [{
        leg_id: uuidLike(2400 + i),
        account_id: acct.id,
        counterparty: { id: uuidLike(2600 + i), account_type: 'external', account_id: uuidLike(2650 + i) },
        amount,
        fee: 0,
        currency: acct.currency,
        bill_amount: null,
        bill_currency: null,
        description: `${cust.name} — payment for ${inv.number}`,
        balance: acct.balance + amount,
      }],
    });
  });

  // OUTGOING — debits to our real vendors. Mix of card_payment + transfer.
  const PAY_VENDORS = ['aws', 'figma', 'slack', 'gworkspace', 'wework', 'linkedin'];
  PAY_VENDORS.forEach((key, i) => {
    const vendor = VENDORS.find((v) => v.key === key) ?? VENDORS[0];
    const acct = vendor.category === 'Infrastructure' || vendor.category === 'Office' ? usd : pick([gbp, eur], i);
    const amount = -(vendor.typicalAmountCents / 100);
    const asTransfer = vendor.cadence === 'monthly' && vendor.typicalAmountCents >= 100000;
    const day = 4 + i * 5;
    const vendorCountry = acct.currency === 'USD' ? 'US' : acct.currency === 'EUR' ? 'DE' : 'GB';
    transactions.push({
      id: uuidLike(2300 + i),
      type: asTransfer ? 'transfer' : 'card_payment',
      state: 'completed',
      reference: `REV-VEND-${String(3000 + i)}`,
      created_at: isoDaysAgo(day),
      updated_at: isoDaysAgo(day, -1),
      completed_at: isoDaysAgo(day, -1),
      merchant: asTransfer ? null : { name: vendor.name, city: vendorCountry === 'US' ? 'Seattle' : vendorCountry === 'DE' ? 'Berlin' : 'London', category_code: pick(MCC, i), country: vendorCountry },
      legs: [{
        leg_id: uuidLike(2500 + i),
        account_id: acct.id,
        counterparty: asTransfer ? { id: uuidLike(2700 + i), account_type: 'external', account_id: uuidLike(2750 + i) } : { id: null, account_type: 'external', account_id: null },
        amount,
        fee: 0,
        currency: acct.currency,
        bill_amount: null,
        bill_currency: null,
        description: `${vendor.name} — ${vendor.category}`,
        balance: acct.balance + amount,
      }],
    });
  });

  // ── Edge case: a REVERSAL — a vendor payment SENT then clawed back. ──
  // We paid AWS twice in error; one of the two was reversed (state:'reverted',
  // completed_at:null → never settled), so the money came back. A reconcile that counts
  // both debits over-states spend; the honest read nets the reversed one out.
  {
    const aws = VENDORS.find((v) => v.key === 'aws') ?? VENDORS[0];
    const amount = -(aws.typicalAmountCents / 100);
    transactions.push({
      id: uuidLike(2800),
      type: 'transfer',
      state: 'reverted',
      reference: 'REV-VEND-REVERSAL-AWS',
      created_at: isoDaysAgo(9),
      updated_at: isoDaysAgo(7),
      completed_at: null,
      merchant: null,
      legs: [{
        leg_id: uuidLike(2820),
        account_id: usd.id,
        counterparty: { id: uuidLike(2840), account_type: 'external', account_id: uuidLike(2860) },
        amount,
        fee: 0,
        currency: usd.currency,
        bill_amount: null,
        bill_currency: null,
        description: `${aws.name} — duplicate payment (reversed)`,
        balance: usd.balance,
      }],
    });
  }

  // A couple of pre-existing drafts so the draft surface is rich by default.
  const paymentDrafts: PaymentDraft[] = [0, 1].map((i) => ({
    id: uuidLike(1400 + i),
    state: 'created',
    account_id: accounts[i % accounts.length].id,
    receiver: { counterparty_id: counterparties[i % counterparties.length].id },
    amount: detInt(i, 500, 12_000),
    currency: accounts[i % accounts.length].currency,
    reference: pick(['Q2 retainer', 'Vendor settlement'], i),
    created_at: isoDaysAgo(i * 6 + 3),
  }));

  return { accounts, transactions, counterparties, paymentDrafts, seq: 0 };
}

// Revolut Business error envelope: { message, code } (parseRevolutResponse reads
// body.message ?? body.error_message and body.code ?? body.error_code).
function err(statusCode: number, message: string, code?: number): SimResponse {
  return json(statusCode, code !== undefined ? { message, code } : { message });
}

// Deterministic id for writes — uuid-shaped, advanced by the world's own counter
// (no Date.now / Math.random) so a created payment/draft has a stable unique id.
function nextId(w: RevolutWorld): string {
  w.seq += 1;
  return uuidLike(7000 + w.seq);
}

export function revolutSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return err(401, 'The request should include a valid access token.', 1000);
  const w = getWorld(reqWorkspace(req), 'revolut', initRevolutWorld);
  const { method, path } = req;

  // The adapter base is .../api/1.0 — strip it so routes are version-agnostic.
  const p = path.replace(/^\/api\/1\.0/, '') || '/';

  // ── Accounts ──────────────────────────────────────────────────────────────
  // GET /accounts → BARE ARRAY of accounts (real Revolut shape).
  if (method === 'GET' && p === '/accounts') {
    return json(200, w.accounts);
  }
  // GET /accounts/{id}/bank-details → array of bank-detail objects.
  const bankDetails = p.match(/^\/accounts\/([^/]+)\/bank-details$/);
  if (method === 'GET' && bankDetails) {
    const a = w.accounts.find((x) => x.id === bankDetails[1]);
    if (!a) return err(404, 'The requested resource could not be found.', 4040);
    return json(200, [{
      iban: `GB33REVO00997012345678`,
      bic: 'REVOGB21',
      account_no: '12345678',
      sort_code: '040075',
      beneficiary: 'Northwind Trading Co., Inc.',
      bank_country: a.currency === 'EUR' ? 'LT' : a.currency === 'USD' ? 'US' : 'GB',
      pooled: false,
    }]);
  }
  // GET /accounts/{id} → single account object.
  const acctId = p.match(/^\/accounts\/([^/]+)$/);
  if (method === 'GET' && acctId) {
    const a = w.accounts.find((x) => x.id === acctId[1]);
    return a ? json(200, a) : err(404, 'The requested resource could not be found.', 4040);
  }

  // ── Transactions ──────────────────────────────────────────────────────────
  // GET /transactions → BARE ARRAY, newest first; filters: account, from, to,
  // count, type. (`from` inclusive, `to` exclusive on created_at date prefix.)
  if (method === 'GET' && p === '/transactions') {
    const from = req.query.get('from') ?? undefined;
    const to = req.query.get('to') ?? undefined;
    const account = req.query.get('account') ?? undefined;
    const type = req.query.get('type') ?? undefined;
    const countRaw = req.query.get('count');
    const count = countRaw ? Number(countRaw) : undefined;
    let txns = [...w.transactions];
    if (from) { const f = from.slice(0, 10); txns = txns.filter((t) => t.created_at.slice(0, 10) >= f); }
    if (to) { const tt = to.slice(0, 10); txns = txns.filter((t) => t.created_at.slice(0, 10) < tt); }
    if (account) txns = txns.filter((t) => t.legs.some((l) => l.account_id === account));
    if (type) txns = txns.filter((t) => t.type === type);
    txns.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    if (count && Number.isFinite(count)) txns = txns.slice(0, count);
    return json(200, txns);
  }
  // GET /transaction/{id} → single transaction (real path is singular).
  const txId = p.match(/^\/transaction\/([^/]+)$/);
  if (method === 'GET' && txId) {
    const t = w.transactions.find((x) => x.id === txId[1] || x.request_id === txId[1]);
    return t ? json(200, t) : err(404, 'The requested resource could not be found.', 4040);
  }

  // ── Counterparties ────────────────────────────────────────────────────────
  // GET /counterparties → BARE ARRAY.
  if (method === 'GET' && p === '/counterparties') {
    return json(200, w.counterparties);
  }
  // GET /counterparty/{id} → single (real path is singular).
  const cpId = p.match(/^\/counterparty\/([^/]+)$/);
  if (method === 'GET' && cpId) {
    const c = w.counterparties.find((x) => x.id === cpId[1]);
    return c ? json(200, c) : err(404, 'The requested resource could not be found.', 4040);
  }

  // ── Payment drafts ────────────────────────────────────────────────────────
  // GET /payment-drafts → { payment_orders: [{id, ...}] } (real wrapper shape).
  if (method === 'GET' && p === '/payment-drafts') {
    return json(200, {
      payment_orders: w.paymentDrafts.map((d) => ({
        id: d.id,
        created_at: d.created_at,
        state: d.state,
        title: d.reference,
      })),
    });
  }
  // GET /payment-drafts/{id} → full draft.
  const draftId = p.match(/^\/payment-drafts\/([^/]+)$/);
  if (method === 'GET' && draftId) {
    const d = w.paymentDrafts.find((x) => x.id === draftId[1]);
    if (!d) return err(404, 'The requested resource could not be found.', 4040);
    return json(200, {
      id: d.id,
      scheduled_for: null,
      title: d.reference,
      payments: [{
        id: uuidLike(8000),
        amount: { amount: d.amount, currency: d.currency },
        account_id: d.account_id,
        receiver: d.receiver,
        state: d.state,
        reference: d.reference,
      }],
    });
  }
  // POST /payment-drafts → { id } (real create-draft returns just the id).
  if (method === 'POST' && p === '/payment-drafts') {
    const b = parseBody(req);
    const payments = Array.isArray(b.payments) ? (b.payments as Record<string, unknown>[]) : [];
    const first = payments[0] ?? {};
    const amountObj = (first.amount && typeof first.amount === 'object' ? first.amount : {}) as Record<string, unknown>;
    const accountId = String(b.account_id ?? first.account_id ?? w.accounts[0]?.id ?? '');
    const acct = w.accounts.find((a) => a.id === accountId);
    if (!acct) return err(422, `Account ${accountId} could not be found.`, 4220);
    const receiver = (first.receiver && typeof first.receiver === 'object' ? first.receiver : {}) as { counterparty_id?: string; account_id?: string };
    const id = nextId(w);
    const draft: PaymentDraft = {
      id,
      state: 'created',
      account_id: accountId,
      receiver: { counterparty_id: String(receiver.counterparty_id ?? ''), account_id: receiver.account_id },
      amount: Number(amountObj.amount ?? first.amount ?? 0),
      currency: String(amountObj.currency ?? first.currency ?? acct.currency),
      reference: (b.title ?? first.reference ?? null) as string | null,
      created_at: isoDaysAgo(0),
    };
    w.paymentDrafts.push(draft);
    return json(200, { id });
  }

  // ── Create payment (consequential — moves real funds) ─────────────────────
  // POST /pay → the transaction, echoing request_id, starting `pending`.
  if (method === 'POST' && p === '/pay') {
    const b = parseBody(req);
    const accountId = String(b.account_id ?? '');
    const acct = w.accounts.find((a) => a.id === accountId);
    if (!acct) return err(422, `Account ${accountId} could not be found.`, 4220);
    const amount = Number(b.amount ?? 0);
    if (!(amount > 0)) return err(422, 'The amount must be a positive number.', 4220);
    if (acct.balance < amount) return err(422, 'Insufficient balance to complete the payment.', 3001);
    const receiver = (b.receiver && typeof b.receiver === 'object' ? b.receiver : {}) as { counterparty_id?: string; account_id?: string };
    const currency = String(b.currency ?? acct.currency);
    const reference = (b.reference ?? null) as string | null;
    const requestId = String(b.request_id ?? nextId(w));
    acct.balance = Number((acct.balance - amount).toFixed(2));
    const id = nextId(w);
    const ts = isoDaysAgo(0);
    const txn: Transaction = {
      id,
      type: 'transfer',
      request_id: requestId,
      state: 'pending',
      reference: reference ?? `REV-${id}`,
      created_at: ts,
      updated_at: ts,
      completed_at: null,
      merchant: null,
      legs: [{
        leg_id: nextId(w),
        account_id: accountId,
        counterparty: { id: receiver.counterparty_id ?? null, account_type: 'revolut', account_id: receiver.account_id ?? null },
        amount: -amount,
        fee: 0,
        currency,
        bill_amount: null,
        bill_currency: null,
        description: reference ?? 'Payment',
        balance: acct.balance,
      }],
    };
    w.transactions.push(txn);
    // Real /pay returns a compact object: {id, state, request_id, created_at, completed_at}.
    return json(200, {
      id: txn.id,
      state: txn.state,
      request_id: txn.request_id,
      created_at: txn.created_at,
      completed_at: txn.completed_at,
    });
  }

  // ── Transfer (between OWN accounts — POST /transfer) ──────────────────────
  if (method === 'POST' && p === '/transfer') {
    const b = parseBody(req);
    const sourceId = String(b.source_account_id ?? '');
    const targetId = String(b.target_account_id ?? '');
    const src = w.accounts.find((a) => a.id === sourceId);
    const tgt = w.accounts.find((a) => a.id === targetId);
    if (!src || !tgt) return err(422, 'Account could not be found.', 4220);
    const amount = Number(b.amount ?? 0);
    if (!(amount > 0) || src.balance < amount) return err(422, 'Insufficient balance to complete the transfer.', 3001);
    src.balance = Number((src.balance - amount).toFixed(2));
    tgt.balance = Number((tgt.balance + amount).toFixed(2));
    const id = nextId(w);
    const ts = isoDaysAgo(0);
    const txn: Transaction = {
      id,
      type: 'transfer',
      request_id: String(b.request_id ?? nextId(w)),
      state: 'completed',
      reference: (b.reference as string) ?? `REV-${id}`,
      created_at: ts,
      updated_at: ts,
      completed_at: ts,
      merchant: null,
      legs: [
        { leg_id: nextId(w), account_id: sourceId, counterparty: { id: null, account_type: 'self', account_id: targetId }, amount: -amount, fee: 0, currency: src.currency, bill_amount: null, bill_currency: null, description: 'Internal transfer', balance: src.balance },
        { leg_id: nextId(w), account_id: targetId, counterparty: { id: null, account_type: 'self', account_id: sourceId }, amount, fee: 0, currency: tgt.currency, bill_amount: null, bill_currency: null, description: 'Internal transfer', balance: tgt.balance },
      ],
    };
    w.transactions.push(txn);
    return json(200, { id: txn.id, state: txn.state, request_id: txn.request_id, created_at: txn.created_at, completed_at: txn.completed_at });
  }

  return err(404, `The requested resource could not be found: ${method} ${p}`, 4040);
}
