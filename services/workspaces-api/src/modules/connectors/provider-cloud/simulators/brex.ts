// 🟣 PROVIDER-CLOUD — Brex public-API simulator (platform.brexapis.com).
//
// The REAL brex adapter is a raw-fetch REST passthrough (adapters/brex): the agent
// hands `{ path, method, query, body }` and the adapter forwards it verbatim over
// `fetch` with `Authorization: Bearer <access_token>` (caught by the undici layer).
// `parseBrexResponse` reads `body.message ?? body.error` on non-2xx and throws, so a
// wrong shape (or a non-modelled route) makes the real adapter throw — that is the
// correctness gate.
//
// Faithful to developer.brex.com / platform.brexapis.com:
//   - Money              = { amount (MINOR units / cents, int64, signed), currency (ISO-4217) }
//   - Lists are PAGES    = { items: [...], next_cursor: string|null }   (cursor/limit query)
//     EXCEPT /v2/accounts/card, which returns a BARE ARRAY of CardAccount.
//   - CardTransaction    = { id, card_id, description, amount, initiated_at_date,
//                            posted_at_date, type, merchant }
//   - CashTransaction    = { id, description, amount, initiated_at_date, posted_at_date,
//                            type, transfer_id }
//   - CardAccount        = { id, status, current_balance, available_balance,
//                            account_limit, current_statement_period }
//   - CashAccount        = { id, name, status, current_balance, available_balance,
//                            account_number, routing_number, primary }
//   - User               = { id, first_name, last_name, email, status, ... }
//   - Card               = { id, owner{type,user_id}, status, last_four, card_name, ... }
//   - Transfer (Payments)= { id, amount{amount,currency}, counterparty{...}, status,
//                            description, ... }   created via POST /v1/transfers (write).
//   - Error envelope     = { message } (real Brex returns RFC-7807-ish { message,status }).
//
// Data is the shared business universe (mock/providers/_seed.ts: Northwind Trading
// Co., VENDORS, PEOPLE) — a Brex card charge references the SAME vendor seen in the
// bank / QuickBooks / a downloaded receipt; cards are owned by our seed PEOPLE.
// Deterministic (no Date.now/Math.random). Writes mutate the per-workspace world so
// a follow-up read sees them.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import {
  VENDORS,
  PEOPLE,
  dateDaysAgo,
  dateDaysAhead,
  isoDaysAgo,
  pick,
  detInt,
  token,
} from '../../mock/providers/_seed';

// ── Real Brex API component shapes ───────────────────────────────────────────
interface Money { amount: number; currency: string; }
interface Merchant { raw_descriptor: string; mcc: string; country: string; }
interface StatementPeriod { start_date: string; end_date: string; }
interface CardTransaction {
  id: string; card_id: string | null; description: string; amount: Money;
  initiated_at_date: string; posted_at_date: string; type: string; merchant: Merchant | null;
}
interface CashTransaction {
  id: string; description: string; amount: Money | null;
  initiated_at_date: string; posted_at_date: string; type: string | null; transfer_id: string | null;
}
interface CardAccount {
  id: string; status: string; current_balance: Money; available_balance: Money;
  account_limit: Money; current_statement_period: StatementPeriod;
}
interface CashAccount {
  id: string; name: string; status: string; current_balance: Money;
  available_balance: Money; account_number: string; routing_number: string; primary: boolean;
}
interface User {
  id: string; first_name: string; last_name: string; email: string;
  status: string; department_id: string | null; manager_id: string | null;
}
interface Card {
  id: string; owner: { type: string; user_id: string }; status: string;
  last_four: string; card_name: string; card_type: string; spend_controls: { spend_limit: Money } | null;
}
interface Transfer {
  id: string; description: string | null; amount: Money;
  counterparty: { type: string; id: string | null; payment_instrument_id: string | null };
  status: string; created_at: string; estimated_delivery_date: string | null; payment_type: string;
}

export interface BrexWorld {
  cardTransactions: CardTransaction[];
  cashTransactions: CashTransaction[];
  cardAccounts: CardAccount[];
  cashAccount: CashAccount;
  users: User[];
  cards: Card[];
  transfers: Transfer[];
}

const MCC_BY_CATEGORY: Record<string, string> = {
  Software: '5734', Infrastructure: '5734', Travel: '4511', Office: '6513', Marketing: '7311', Payroll: '8999',
};
// Real CashTransactionType enum (developer.brex.com Transactions API), subset.
const CASH_TYPES = ['PAYMENT', 'BOOK_TRANSFER', 'CARD_COLLECTION', 'FEE', 'INTEREST'];

function cuid(prefix: string, i: number): string {
  return `${prefix}${token('', i * 31 + 7, 22)}`;
}

export function initBrexWorld(): BrexWorld {
  // Our team are the cardholders + Brex users.
  const users: User[] = PEOPLE.map((p, i) => ({
    id: cuid('user_', i),
    first_name: p.name.split(' ')[0],
    last_name: p.name.split(' ').slice(1).join(' ') || p.name,
    email: p.email,
    status: 'ACTIVE',
    department_id: i === 0 ? null : cuid('dept_', i % 3),
    manager_id: i === 0 ? null : cuid('user_', 0),
  }));

  const cards: Card[] = PEOPLE.map((p, i) => ({
    id: cuid('card_', i),
    owner: { type: 'USER', user_id: users[i].id },
    status: 'ACTIVE',
    last_four: String(1000 + detInt(i, 0, 8999)).slice(-4),
    card_name: `${p.name} — Corporate`,
    card_type: 'VIRTUAL',
    spend_controls: { spend_limit: { amount: detInt(i, 200_000, 1_000_000), currency: 'USD' } },
  }));

  // Card spend drawn from card-natural seed VENDORS (Software / Infra / Travel /
  // Marketing) so a Brex charge matches the SAME vendor in the bank / QuickBooks /
  // a downloaded receipt. Positive = debit (PURCHASE). Deterministic dates/ids.
  const cardVendors = VENDORS.filter((v) => ['Software', 'Infrastructure', 'Travel', 'Marketing'].includes(v.category));
  const cardTransactions: CardTransaction[] = [];
  cardVendors.forEach((v, k) => {
    // 3 monthly charges per vendor so the list is rich and amounts vary.
    for (let r = 0; r < 3; r++) {
      const i = k * 10 + r;
      const cents = detInt(i, Math.round(v.typicalAmountCents * 0.9), Math.round(v.typicalAmountCents * 1.1));
      const day = r * 30 + k * 2 + 3;
      const ownerIdx = k % PEOPLE.length;
      cardTransactions.push({
        id: cuid('txn_card_', i),
        card_id: cards[ownerIdx].id,
        description: v.name,
        amount: { amount: cents, currency: 'USD' },
        initiated_at_date: dateDaysAgo(day + 1),
        posted_at_date: dateDaysAgo(day),
        type: 'PURCHASE',
        merchant: { raw_descriptor: `${v.name.toUpperCase()} #${1000 + i}`, mcc: MCC_BY_CATEGORY[v.category] ?? '5734', country: 'USA' },
      });
    }
  });
  // ── Edge case: the SAME vendor double-billed on TWO different cards, same amount, days
  // apart — the literal "paying for the same tool twice, different cards" a duplicate-charge
  // audit must catch. Identical merchant + amount, distinct ids/cards/dates. (Notion also has
  // its normal monthly charges above, which VARY in amount — this fixed-$149 pair is the dup.)
  [{ card: cards[0].id, day: 9 }, { card: cards[1 % cards.length].id, day: 5 }].forEach((d, k) => {
    cardTransactions.push({
      id: cuid('txn_card_', 950 + k),
      card_id: d.card,
      description: 'Notion',
      amount: { amount: 14_900, currency: 'USD' },
      initiated_at_date: dateDaysAgo(d.day + 1),
      posted_at_date: dateDaysAgo(d.day),
      type: 'PURCHASE',
      merchant: { raw_descriptor: `NOTION.SO #${2000 + k}`, mcc: MCC_BY_CATEGORY['Software'] ?? '5734', country: 'USA' },
    });
  });

  // A refund + a rewards credit (credits = negative amount).
  cardTransactions.push({
    id: cuid('txn_card_', 900),
    card_id: cards[0].id,
    description: 'Delta Air Lines',
    amount: { amount: -28_400, currency: 'USD' },
    initiated_at_date: dateDaysAgo(20),
    posted_at_date: dateDaysAgo(18),
    type: 'REFUND',
    merchant: { raw_descriptor: 'DELTA AIR LINES #9001', mcc: '4511', country: 'USA' },
  });
  cardTransactions.push({
    id: cuid('txn_card_', 901),
    card_id: null,
    description: 'Brex Rewards credit',
    amount: { amount: -4_200, currency: 'USD' },
    initiated_at_date: dateDaysAgo(15),
    posted_at_date: dateDaysAgo(14),
    type: 'REWARDS_CREDIT',
    merchant: null,
  });

  const cashTransactions: CashTransaction[] = [];
  for (let i = 0; i < 24; i++) {
    const type = pick(CASH_TYPES, i);
    let cents: number;
    if (type === 'INTEREST') cents = detInt(i, 5_000, 120_000);
    else if (type === 'FEE') cents = -detInt(i, 1_500, 9_900);
    else cents = i % 3 === 0 ? detInt(i, 500_000, 25_000_000) : -detInt(i, 300_000, 8_500_000);
    const day = i * 5 + (i % 3);
    cashTransactions.push({
      id: cuid('txn_cash_', i),
      description:
        type === 'INTEREST' ? 'Brex Cash interest'
          : type === 'FEE' ? 'Wire fee'
          : type === 'CARD_COLLECTION' ? 'Card statement collection'
          : pick(['Vendor payment', 'Payroll funding', 'Customer deposit', 'Transfer to operating'], i),
      amount: { amount: cents, currency: 'USD' },
      initiated_at_date: dateDaysAgo(day + 1),
      posted_at_date: dateDaysAgo(day),
      type,
      transfer_id: type === 'PAYMENT' || type === 'BOOK_TRANSFER' ? cuid('xfer_', i) : null,
    });
  }

  const cardAccounts: CardAccount[] = [
    {
      id: cuid('acct_card_', 901), status: 'ACTIVE',
      current_balance: { amount: 1_284_300, currency: 'USD' },
      available_balance: { amount: 4_715_700, currency: 'USD' },
      account_limit: { amount: 6_000_000, currency: 'USD' },
      current_statement_period: { start_date: dateDaysAgo(12), end_date: dateDaysAhead(18) },
    },
  ];

  const cashAccount: CashAccount = {
    id: cuid('acct_cash_', 950), name: 'Brex Cash', status: 'ACTIVE',
    current_balance: { amount: 248_420_000, currency: 'USD' },
    available_balance: { amount: 247_980_000, currency: 'USD' },
    account_number: '987654321012', routing_number: '021000021', primary: true,
  };

  return { cardTransactions, cashTransactions, cardAccounts, cashAccount, users, cards, transfers: [] };
}

// ── Pagination (faithful to Brex's opaque base64 {limit,offset} cursor) ───────
const DEFAULT_LIMIT = 100;

function encodeCursor(limit: number, offset: number): string {
  return Buffer.from(JSON.stringify({ limit, offset })).toString('base64');
}
function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8')) as { offset?: unknown };
    const off = Number(parsed.offset);
    return Number.isFinite(off) && off >= 0 ? Math.floor(off) : 0;
  } catch {
    return 0;
  }
}
function paginate<T>(all: readonly T[], cursor: string | undefined, limit: number | undefined): { items: T[]; next_cursor: string | null } {
  const lim = limit && limit > 0 ? Math.floor(limit) : DEFAULT_LIMIT;
  const offset = decodeCursor(cursor);
  const items = all.slice(offset, offset + lim);
  const next = offset + lim < all.length ? encodeCursor(lim, offset + lim) : null;
  return { items, next_cursor: next };
}

function pageFromQuery<T>(all: readonly T[], req: SimRequest): { items: T[]; next_cursor: string | null } {
  const cursor = req.query.get('cursor') ?? undefined;
  const limitParam = req.query.get('limit');
  const limit = limitParam != null && limitParam !== '' && Number.isFinite(Number(limitParam)) ? Number(limitParam) : undefined;
  return paginate(all, cursor, limit);
}

// `posted_at_start` is RFC-3339 in the real API; our posted_at_date is a YYYY-MM-DD
// prefix, so a lexicographic compare on the shared ISO prefix is correct.
function filterPostedAtStart<T extends { posted_at_date: string }>(rows: readonly T[], req: SimRequest): T[] {
  const start = req.query.get('posted_at_start');
  let out = [...rows];
  if (start) out = out.filter((t) => t.posted_at_date >= start.slice(0, 10));
  out.sort((a, b) => (a.posted_at_date < b.posted_at_date ? 1 : -1)); // newest first
  return out;
}

// ── Errors (real Brex envelope: parseBrexResponse reads body.message) ──────────
function authError(): SimResponse {
  return json(401, { message: 'Invalid or expired access token.', status: 401 });
}
function notFound(message: string): SimResponse {
  return json(404, { message, status: 404 });
}
function badRequest(message: string): SimResponse {
  return json(400, { message, status: 400 });
}

// ── Simulator ────────────────────────────────────────────────────────────────
export function brexSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return authError();
  const w = getWorld(reqWorkspace(req), 'brex', initBrexWorld);
  const { method, path } = req;

  // ── Transactions API (v2) ───────────────────────────────────────────────────
  // GET /v2/transactions/card/primary — primary card account txns (page).
  if (method === 'GET' && path === '/v2/transactions/card/primary') {
    return json(200, pageFromQuery(filterPostedAtStart(w.cardTransactions, req), req));
  }
  // GET /v2/transactions/cash/{id} — cash account txns (page).
  const cashTx = path.match(/^\/v2\/transactions\/cash\/([^/]+)$/);
  if (method === 'GET' && cashTx) {
    const id = cashTx[1];
    if (id !== 'primary' && id !== w.cashAccount.id) return notFound(`Cash account not found: ${id}`);
    return json(200, pageFromQuery(filterPostedAtStart(w.cashTransactions, req), req));
  }

  // ── Accounts API (v2) ───────────────────────────────────────────────────────
  // GET /v2/accounts/card — BARE ARRAY of CardAccount (no page envelope).
  if (method === 'GET' && path === '/v2/accounts/card') {
    return json(200, w.cardAccounts);
  }
  // GET /v2/accounts/card/primary/statements — finalized statements (page).
  if (method === 'GET' && path === '/v2/accounts/card/primary/statements') {
    const card = w.cardAccounts[0];
    const statements = [{
      id: cuid('stmt_', 1),
      start_balance: card.current_balance,
      end_balance: card.available_balance,
      period: card.current_statement_period,
    }];
    return json(200, pageFromQuery(statements, req));
  }
  // GET /v2/accounts/cash — cash accounts (page).
  if (method === 'GET' && path === '/v2/accounts/cash') {
    return json(200, pageFromQuery([w.cashAccount], req));
  }
  // GET /v2/accounts/cash/primary — the primary cash account (bare object).
  if (method === 'GET' && path === '/v2/accounts/cash/primary') {
    return json(200, w.cashAccount);
  }
  // GET /v2/accounts/cash/{id} — a cash account by id (bare object).
  const cashAcct = path.match(/^\/v2\/accounts\/cash\/([^/]+)$/);
  if (method === 'GET' && cashAcct && cashAcct[1] !== 'primary') {
    const id = cashAcct[1];
    if (id !== w.cashAccount.id) return notFound(`Cash account not found: ${id}`);
    return json(200, w.cashAccount);
  }

  // ── Team API (v2): users + cards ────────────────────────────────────────────
  if (method === 'GET' && path === '/v2/users') {
    return json(200, pageFromQuery(w.users, req));
  }
  if (method === 'GET' && path === '/v2/users/me') {
    return json(200, w.users[0]);
  }
  const userId = path.match(/^\/v2\/users\/([^/]+)$/);
  if (method === 'GET' && userId && userId[1] !== 'me') {
    const u = w.users.find((x) => x.id === userId[1]);
    return u ? json(200, u) : notFound(`User not found: ${userId[1]}`);
  }
  if (method === 'GET' && path === '/v2/cards') {
    return json(200, pageFromQuery(w.cards, req));
  }
  const cardId = path.match(/^\/v2\/cards\/([^/]+)$/);
  if (method === 'GET' && cardId) {
    const c = w.cards.find((x) => x.id === cardId[1]);
    return c ? json(200, c) : notFound(`Card not found: ${cardId[1]}`);
  }

  // ── Payments API (v1): transfers — the WRITE path (money movement) ──────────
  if (method === 'GET' && path === '/v1/transfers') {
    return json(200, pageFromQuery(w.transfers, req));
  }
  const transferId = path.match(/^\/v1\/transfers\/([^/]+)$/);
  if (method === 'GET' && transferId) {
    const t = w.transfers.find((x) => x.id === transferId[1]);
    return t ? json(200, t) : notFound(`Transfer not found: ${transferId[1]}`);
  }
  if (method === 'POST' && path === '/v1/transfers') {
    const b = parseBody(req);
    const amt = b.amount && typeof b.amount === 'object' ? (b.amount as Record<string, unknown>) : undefined;
    if (!amt || amt.amount == null) return badRequest('amount.amount (minor units) is required.');
    const cp = b.counterparty && typeof b.counterparty === 'object' ? (b.counterparty as Record<string, unknown>) : undefined;
    const transfer: Transfer = {
      id: cuid('xfer_', w.transfers.length + 5000),
      description: typeof b.description === 'string' ? b.description : null,
      amount: { amount: Number(amt.amount) || 0, currency: typeof amt.currency === 'string' ? amt.currency : 'USD' },
      counterparty: {
        type: typeof cp?.type === 'string' ? (cp.type as string) : 'EXTERNAL',
        id: typeof cp?.id === 'string' ? (cp.id as string) : null,
        payment_instrument_id: typeof cp?.payment_instrument_id === 'string' ? (cp.payment_instrument_id as string) : null,
      },
      status: 'PROCESSING',
      created_at: isoDaysAgo(0),
      estimated_delivery_date: dateDaysAhead(2),
      payment_type: typeof b.payment_type === 'string' ? b.payment_type : 'ACH',
    };
    w.transfers.push(transfer);
    return json(200, transfer);
  }

  return notFound(`Unrecognized request: ${method} ${path}`);
}
