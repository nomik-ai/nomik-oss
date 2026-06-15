// 🟣 PROVIDER-CLOUD — Wise (TransferWise) public-API simulator.
//
// Raw-fetch REST passthrough (api.wise.com / api.sandbox.transferwise.tech). The
// real adapter (adapters/wise/client.ts) is a thin fetch client: `Bearer <token>`
// auth on every call, the agent's {path, method, query, body} forwarded verbatim,
// and parseWiseResponse() that throws on non-2xx reading the {errors:[{code,
// message}]} envelope (falling back to {error}). So a wrong-shaped reply makes the
// real adapter throw — green is the gate.
//
// Wire shapes verified against transferwise/api-docs (source/includes/reference):
//   • GET  /v2/profiles                                  → bare array of profiles
//   • GET  /v1/transfers (?profile&status&…)             → bare array of transfers
//   • GET  /v1/transfers/{id}                            → single transfer object
//   • GET  /v1/accounts | /v2/accounts (recipients)      → bare array
//   • GET  /v4/profiles/{pid}/balances (?types=STANDARD) → bare array of balances
//   • POST /v3/profiles/{pid}/quotes                     → quote + paymentOptions[]
//   • POST /v1/transfers                                 → transfer (write, mutates)
//   • POST /v3/profiles/{pid}/transfers/{tid}/payments   → {type,status,errorCode}
// `created` is the "yyyy-mm-dd hh:MM:ss" SPACE form; transfer ids are NUMERIC
// int64; amounts are MAJOR units. Coherent with the shared universe (_seed.ts):
// real EU vendors we pay (Hetzner DE) + the two non-US customers we invoice
// (Castello IT, Kleinwerk DE) land in recipient.accountHolderName +
// details.reference so a Wise leg ties to the same QuickBooks bill / invoice.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import { SEED_AS_OF_MS, CUSTOMERS, VENDORS, customerByKey } from '../../mock/providers/_seed';

// ── Wire types (the real Wise objects the adapter parses) ─────────────────────

interface Profile {
  id: number;
  type: 'personal' | 'business';
  details: Record<string, unknown>;
}
interface Recipient {
  id: number;
  profile: number;
  accountHolderName: string;
  currency: string;
  country: string | null;
  type: string;
  legalEntityType: 'PRIVATE' | 'BUSINESS';
  ownedByCustomer: boolean;
}
interface Transfer {
  id: number;
  user: number;
  targetAccount: number;
  sourceAccount: number | null;
  quote: number;
  quoteUuid: string;
  status: string;
  reference: string;
  rate: number;
  created: string;
  business: number;
  transferRequest: number | null;
  details: { reference: string };
  hasActiveIssues: boolean;
  sourceCurrency: string;
  sourceValue: number;
  targetCurrency: string;
  targetValue: number;
  customerTransactionId: string;
}
interface Balance {
  id: number;
  currency: string;
  type: 'STANDARD' | 'SAVINGS';
  name: string | null;
  icon: string | null;
  amount: { value: number; currency: string };
  reservedAmount: { value: number; currency: string };
  cashAmount: { value: number; currency: string };
  totalWorth: { value: number; currency: string };
  creationTime: string;
  modificationTime: string;
  visible: boolean;
  investmentState: string;
}

export interface WiseWorld {
  profiles: Profile[];
  recipients: Recipient[];
  transfers: Transfer[];
  balances: Balance[];
  funded: Record<string, boolean>;
}

const OUR_USER_ID = 28310000;
const PERSONAL_PROFILE = 28310011;
const BUSINESS_PROFILE = 28310022;

// The real Wise transfer status lifecycle (docs.wise.com tracking guide).
const STATUSES = [
  'outgoing_payment_sent', 'outgoing_payment_sent', 'outgoing_payment_sent',
  'processing', 'incoming_payment_waiting', 'cancelled', 'funds_refunded',
] as const;
const PAIRS: ReadonlyArray<[string, string, number]> = [
  ['EUR', 'GBP', 0.85], ['USD', 'EUR', 0.92], ['GBP', 'USD', 1.27], ['USD', 'INR', 83.2], ['EUR', 'PHP', 62.5],
];
const RECIPIENT_NAMES = ['Joe Bloggs', 'Mat Newman', 'Acme Supplies Ltd', 'Globex GmbH', 'Tata Consultancy', 'Manila Freelance Co'];
const REFERENCES = ['Invoice INV-2024-118', 'Invoice INV-2024-204', 'Contractor payment May', 'Q2 services', 'Software license renewal'];

function pick<T>(pool: readonly T[], i: number): T {
  return pool[((i % pool.length) + pool.length) % pool.length];
}
/** Deterministic int in [min,max] from an index (no Math.random). */
function detInt(i: number, min: number, max: number): number {
  const x = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
  const f = x - Math.floor(x);
  return min + Math.floor(f * (max - min + 1));
}
/** Wise `created` is "yyyy-mm-dd hh:MM:ss" (SPACE, UTC). */
function wiseStamp(n: number): string {
  return new Date(SEED_AS_OF_MS - n * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
}
/** ISO-8601 with 'Z' (balances creation/modification time). */
function isoStamp(n: number): string {
  return new Date(SEED_AS_OF_MS - n * 86_400_000).toISOString().replace(/\.\d{3}Z$/, '.000Z');
}
/** Deterministic UUID-ish for quoteUuid / customerTransactionId. */
function quoteUuid(i: number): string {
  const seg = (n: number, l: number) => Math.abs((i + 1) * 2654435761 * (n + 7)).toString(16).padStart(l, '0').slice(-l);
  return `${seg(1, 8)}-${seg(2, 4)}-4${seg(3, 3)}-a${seg(4, 3)}-${seg(5, 12)}`;
}
/** Deterministic INTEGER quote id (distinct from the v2 quoteUuid). */
function quoteId(i: number): number {
  return 16000000 + i;
}

// ── World builder (coherent with the shared universe) ─────────────────────────

function buildWorld(): WiseWorld {
  const profiles: Profile[] = [
    {
      id: PERSONAL_PROFILE,
      type: 'personal',
      details: { firstName: 'Jordan', lastName: 'Lee', dateOfBirth: '1985-04-12', phoneNumber: '+14155550142', primaryAddress: null },
    },
    {
      id: BUSINESS_PROFILE,
      type: 'business',
      details: {
        name: 'Northwind Trading Co., Inc.', registrationNumber: '4451180', companyType: 'LIMITED',
        companyRole: 'OWNER', webpage: 'https://northwind.example', primaryAddress: null,
        businessCategory: 'IT_SERVICES', descriptionOfBusiness: 'IT_SERVICES',
      },
    },
  ];

  const recipients: Recipient[] = RECIPIENT_NAMES.map((accountHolderName, i) => ({
    id: 700000001 + i,
    profile: BUSINESS_PROFILE,
    accountHolderName,
    currency: pick(['GBP', 'EUR', 'USD', 'INR', 'PHP'], i),
    country: pick(['GB', 'DE', 'US', 'IN', 'PH'], i),
    type: pick(['iban', 'sort_code', 'aba', 'email'], i),
    legalEntityType: /\b(Ltd|GmbH|Co|Consultancy)\b/.test(accountHolderName) ? 'BUSINESS' : 'PRIVATE',
    ownedByCustomer: false,
  }));

  const transfers: Transfer[] = [];
  for (let i = 0; i < 24; i++) {
    const [src, tgt, baseRate] = pick(PAIRS, i);
    const sourceValue = detInt(i, 100, 50_000);
    const rate = Number((baseRate * (0.98 + detInt(i, 0, 40) / 1000)).toFixed(4));
    const targetValue = Number((sourceValue * rate).toFixed(2));
    const status: string = pick(STATUSES, i * 3 + (i % 4));
    const reference = pick(REFERENCES, i);
    transfers.push({
      id: 50000001 + i,
      user: OUR_USER_ID,
      targetAccount: recipients[i % recipients.length].id,
      sourceAccount: null,
      quote: quoteId(i),
      quoteUuid: quoteUuid(i),
      status,
      reference,
      rate,
      created: wiseStamp(i * 6 + (i % 5)),
      business: BUSINESS_PROFILE,
      transferRequest: null,
      details: { reference },
      hasActiveIssues: status === 'bounced_back' || status === 'charged_back',
      sourceCurrency: src,
      sourceValue,
      targetCurrency: tgt,
      targetValue,
      customerTransactionId: quoteUuid(i + 100),
    });
  }

  // ── Universe-tied international transfers (coherent with _seed.ts) ──────────
  const hetzner = VENDORS.find((v) => v.key === 'hetzner') ?? VENDORS[0];
  const figma = VENDORS.find((v) => v.key === 'figma') ?? VENDORS[1];
  const castello = customerByKey('castello'); // Castello Moda Srl — Milano, IT
  const kleinwerk = CUSTOMERS.find((c) => c.key === 'kleinwerk') ?? castello; // Kleinwerk GmbH — Berlin, DE

  const baseRecipientId = recipients.reduce((m, r) => Math.max(m, r.id), 700000000) + 1;
  const uRecipients: Recipient[] = [
    { id: baseRecipientId + 0, profile: BUSINESS_PROFILE, accountHolderName: hetzner.name, currency: 'EUR', country: 'DE', type: 'iban', legalEntityType: 'BUSINESS', ownedByCustomer: false },
    { id: baseRecipientId + 1, profile: BUSINESS_PROFILE, accountHolderName: castello.name, currency: 'EUR', country: 'IT', type: 'iban', legalEntityType: 'BUSINESS', ownedByCustomer: false },
    { id: baseRecipientId + 2, profile: BUSINESS_PROFILE, accountHolderName: kleinwerk.name, currency: 'EUR', country: 'DE', type: 'iban', legalEntityType: 'BUSINESS', ownedByCustomer: false },
    { id: baseRecipientId + 3, profile: BUSINESS_PROFILE, accountHolderName: figma.name, currency: 'USD', country: 'US', type: 'aba', legalEntityType: 'BUSINESS', ownedByCustomer: false },
  ];
  recipients.push(...uRecipients);

  const baseTransferId = transfers.reduce((m, t) => Math.max(m, t.id), 50000000) + 1;
  const usdEur = 0.92;
  const uTransfers: Transfer[] = [
    {
      id: baseTransferId + 0, user: OUR_USER_ID, targetAccount: uRecipients[0].id, sourceAccount: null,
      quote: quoteId(200), quoteUuid: quoteUuid(200), status: 'outgoing_payment_sent',
      reference: `${hetzner.name} hosting — monthly`, rate: 1.0, created: wiseStamp(8),
      business: BUSINESS_PROFILE, transferRequest: null, details: { reference: `${hetzner.name} hosting — monthly` },
      hasActiveIssues: false, sourceCurrency: 'EUR', sourceValue: hetzner.typicalAmountCents / 100,
      targetCurrency: 'EUR', targetValue: hetzner.typicalAmountCents / 100, customerTransactionId: quoteUuid(300),
    },
    {
      id: baseTransferId + 1, user: OUR_USER_ID, targetAccount: uRecipients[3].id, sourceAccount: null,
      quote: quoteId(201), quoteUuid: quoteUuid(201), status: 'outgoing_payment_sent',
      reference: `${figma.name} subscription`, rate: Number((1 / usdEur).toFixed(4)), created: wiseStamp(14),
      business: BUSINESS_PROFILE, transferRequest: null, details: { reference: `${figma.name} subscription` },
      hasActiveIssues: false, sourceCurrency: 'EUR', sourceValue: Number(((figma.typicalAmountCents / 100) * usdEur).toFixed(2)),
      targetCurrency: 'USD', targetValue: figma.typicalAmountCents / 100, customerTransactionId: quoteUuid(301),
    },
    {
      id: baseTransferId + 2, user: OUR_USER_ID, targetAccount: uRecipients[1].id, sourceAccount: null,
      quote: quoteId(202), quoteUuid: quoteUuid(202), status: 'incoming_payment_waiting',
      reference: `${castello.name} — INV-2005`, rate: usdEur, created: wiseStamp(3),
      business: BUSINESS_PROFILE, transferRequest: null, details: { reference: `${castello.name} — INV-2005` },
      hasActiveIssues: false, sourceCurrency: 'EUR', sourceValue: 1620.0,
      targetCurrency: 'USD', targetValue: Number((1620.0 / usdEur).toFixed(2)), customerTransactionId: quoteUuid(302),
    },
    {
      id: baseTransferId + 3, user: OUR_USER_ID, targetAccount: uRecipients[2].id, sourceAccount: null,
      quote: quoteId(203), quoteUuid: quoteUuid(203), status: 'outgoing_payment_sent',
      reference: `${kleinwerk.name} — INV-2007`, rate: 1.0, created: wiseStamp(21),
      business: BUSINESS_PROFILE, transferRequest: null, details: { reference: `${kleinwerk.name} — INV-2007` },
      hasActiveIssues: false, sourceCurrency: 'EUR', sourceValue: 880.0,
      targetCurrency: 'EUR', targetValue: 880.0, customerTransactionId: quoteUuid(303),
    },
  ];
  transfers.push(...uTransfers);

  // ── Balances (the business profile's multi-currency wallets) ───────────────
  const balances: Balance[] = [
    {
      id: 41000001, currency: 'USD', type: 'STANDARD', name: null, icon: null,
      amount: { value: 201706.71, currency: 'USD' }, reservedAmount: { value: 0, currency: 'USD' },
      cashAmount: { value: 201706.71, currency: 'USD' }, totalWorth: { value: 201706.71, currency: 'USD' },
      creationTime: isoStamp(420), modificationTime: isoStamp(1), visible: true, investmentState: 'NOT_INVESTED',
    },
    {
      id: 41000002, currency: 'EUR', type: 'STANDARD', name: null, icon: null,
      amount: { value: 84250.5, currency: 'EUR' }, reservedAmount: { value: 1620.0, currency: 'EUR' },
      cashAmount: { value: 84250.5, currency: 'EUR' }, totalWorth: { value: 84250.5, currency: 'EUR' },
      creationTime: isoStamp(380), modificationTime: isoStamp(2), visible: true, investmentState: 'NOT_INVESTED',
    },
    {
      id: 41000003, currency: 'GBP', type: 'STANDARD', name: null, icon: null,
      amount: { value: 32980.0, currency: 'GBP' }, reservedAmount: { value: 0, currency: 'GBP' },
      cashAmount: { value: 32980.0, currency: 'GBP' }, totalWorth: { value: 32980.0, currency: 'GBP' },
      creationTime: isoStamp(360), modificationTime: isoStamp(3), visible: true, investmentState: 'NOT_INVESTED',
    },
  ];

  return { profiles, recipients, transfers, balances, funded: {} };
}

// ── Error envelope (parseWiseResponse reads errors[0].message / .code) ────────

function err(statusCode: number, code: string, message: string): SimResponse {
  return json(statusCode, { errors: [{ code, message }] });
}
function nextTransferId(w: WiseWorld): number {
  return w.transfers.reduce((m, t) => Math.max(m, t.id), 50000000) + 1;
}

// ── Router ────────────────────────────────────────────────────────────────────

export function wiseSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) {
    // Wise returns 401 with the OAuth-style envelope on a bad/absent token.
    return json(401, { error: 'invalid_token', error_description: 'Token is invalid or expired' });
  }
  const w = getWorld(reqWorkspace(req), 'wise', buildWorld);
  const { method, path, query } = req;

  // GET /v2/profiles → bare array of profiles
  if (method === 'GET' && path === '/v2/profiles') {
    return json(200, w.profiles);
  }
  // GET /v2/profiles/{id} → single profile
  const oneProfile = path.match(/^\/v[12]\/profiles\/(\d+)$/);
  if (method === 'GET' && oneProfile) {
    const p = w.profiles.find((x) => x.id === Number(oneProfile[1]));
    return p ? json(200, p) : err(404, 'PROFILE_NOT_FOUND', `Profile ${oneProfile[1]} not found`);
  }

  // GET /v4/profiles/{pid}/balances → bare array of balances
  const balances = path.match(/^\/v4\/profiles\/(\d+)\/balances$/);
  if (method === 'GET' && balances) {
    const types = (query.get('types') ?? '').toUpperCase();
    let list = w.balances;
    if (types) list = list.filter((b) => types.split(',').includes(b.type));
    return json(200, list);
  }

  // GET /v1/accounts | /v2/accounts (recipient accounts) → bare array
  if (method === 'GET' && (path === '/v1/accounts' || path === '/v2/accounts')) {
    return json(200, w.recipients);
  }
  // GET /v1/accounts/{id} → single recipient
  const oneRecipient = path.match(/^\/v[12]\/accounts\/(\d+)$/);
  if (method === 'GET' && oneRecipient) {
    const r = w.recipients.find((x) => x.id === Number(oneRecipient[1]));
    return r ? json(200, r) : err(404, 'RECIPIENT_NOT_FOUND', `Recipient ${oneRecipient[1]} not found`);
  }

  // GET /v1/transfers/{id} → single transfer
  const oneTransfer = path.match(/^\/v1\/transfers\/(\d+)$/);
  if (method === 'GET' && oneTransfer) {
    const t = w.transfers.find((x) => x.id === Number(oneTransfer[1]));
    return t ? json(200, t) : err(404, 'TRANSFER_NOT_FOUND', `Transfer ${oneTransfer[1]} not found`);
  }

  // GET /v1/transfers (?profile&status&sourceCurrency&targetCurrency&offset&limit) → bare array
  if (method === 'GET' && path === '/v1/transfers') {
    let transfers = [...w.transfers];
    const status = query.get('status');
    const sourceCurrency = query.get('sourceCurrency');
    const targetCurrency = query.get('targetCurrency');
    const createdDateStart = query.get('createdDateStart');
    const createdDateEnd = query.get('createdDateEnd');
    if (status) transfers = transfers.filter((t) => t.status === status);
    if (sourceCurrency) transfers = transfers.filter((t) => t.sourceCurrency === sourceCurrency);
    if (targetCurrency) transfers = transfers.filter((t) => t.targetCurrency === targetCurrency);
    if (createdDateStart) transfers = transfers.filter((t) => t.created.slice(0, 10) >= createdDateStart.slice(0, 10));
    if (createdDateEnd) transfers = transfers.filter((t) => t.created.slice(0, 10) <= createdDateEnd.slice(0, 10));
    transfers.sort((a, b) => (a.created < b.created ? 1 : -1));
    const offset = Number(query.get('offset') ?? '0') || 0;
    const limitRaw = query.get('limit');
    const limit = limitRaw ? Number(limitRaw) : undefined;
    transfers = transfers.slice(offset, limit ? offset + limit : undefined);
    return json(200, transfers);
  }

  // POST /v3/profiles/{pid}/quotes → quote + paymentOptions[]
  const quote = path.match(/^\/v3\/profiles\/(\d+)\/quotes$/);
  if (method === 'POST' && quote) {
    const b = parseBody(req);
    const sourceCurrency = String(b.sourceCurrency ?? '');
    const targetCurrency = String(b.targetCurrency ?? '');
    if (!sourceCurrency || !targetCurrency) {
      return err(422, 'QUOTE_INVALID', 'sourceCurrency and targetCurrency are required');
    }
    const pair = PAIRS.find((p) => p[0] === sourceCurrency && p[1] === targetCurrency);
    const rate = pair ? pair[2] : 1.0;
    const seed = sourceCurrency.length + targetCurrency.length;
    const fee = Number((detInt(seed, 1, 25) + 0.42).toFixed(2));
    const sourceAmountIn = typeof b.sourceAmount === 'number' ? b.sourceAmount : Number(b.sourceAmount);
    const targetAmountIn = typeof b.targetAmount === 'number' ? b.targetAmount : Number(b.targetAmount);
    const hasSource = Number.isFinite(sourceAmountIn) && sourceAmountIn > 0;
    const src = hasSource ? sourceAmountIn : (Number.isFinite(targetAmountIn) ? Number((targetAmountIn / rate).toFixed(2)) : 0);
    const tgt = !hasSource && Number.isFinite(targetAmountIn) ? targetAmountIn : Number(((src - fee) * rate).toFixed(2));
    const payOut = (b.payOut as string) ?? 'BANK_TRANSFER';
    const targetAccount = typeof b.targetAccount === 'number' ? b.targetAccount : null;
    return json(200, {
      id: quoteUuid(seed),
      sourceCurrency,
      targetCurrency,
      sourceAmount: src,
      targetAmount: tgt,
      payOut,
      preferredPayIn: 'BALANCE',
      rate,
      rateType: 'FIXED',
      rateExpirationTime: new Date(SEED_AS_OF_MS + 30 * 60_000).toISOString().replace(/\.\d{3}Z$/, '.000Z'),
      createdTime: new Date(SEED_AS_OF_MS).toISOString().replace(/\.\d{3}Z$/, '.000Z'),
      profile: Number(quote[1]),
      targetAccount,
      payInCountry: null,
      paymentOptions: [
        {
          disabled: false,
          estimatedDelivery: new Date(SEED_AS_OF_MS + 86_400_000).toISOString().replace(/\.\d{3}Z$/, '.000Z'),
          formattedEstimatedDelivery: 'by tomorrow',
          fee: { transferwise: fee, payIn: 0, discount: 0, partner: 0, total: fee },
          sourceAmount: src,
          targetAmount: tgt,
          sourceCurrency,
          targetCurrency,
          payIn: 'BALANCE',
          payOut,
          allowedProfileTypes: ['PERSONAL', 'BUSINESS'],
        },
      ],
    });
  }

  // POST /v1/transfers → create transfer (write — mutates the world)
  if (method === 'POST' && path === '/v1/transfers') {
    const b = parseBody(req);
    const targetAccount = Number(b.targetAccount);
    if (!Number.isFinite(targetAccount)) {
      return err(422, 'TARGET_ACCOUNT_REQUIRED', 'targetAccount is required');
    }
    const recipient = w.recipients.find((r) => r.id === targetAccount);
    if (!recipient) {
      return err(422, 'RECIPIENT_NOT_FOUND', `Recipient account ${targetAccount} not found`);
    }
    const customerTransactionId = String(b.customerTransactionId ?? quoteUuid(nextTransferId(w)));
    const details = (b.details && typeof b.details === 'object' ? b.details : {}) as { reference?: string };
    const reference = String(details.reference ?? '');
    const quoteNum = typeof b.quote === 'number' ? b.quote : Number(b.quote);
    const id = nextTransferId(w);
    const transfer: Transfer = {
      id,
      user: OUR_USER_ID,
      targetAccount,
      sourceAccount: null,
      quote: Number.isFinite(quoteNum) ? quoteNum : quoteId(id),
      quoteUuid: typeof b.quoteUuid === 'string' ? b.quoteUuid : quoteUuid(id),
      status: 'incoming_payment_waiting',
      reference,
      rate: 1.0,
      created: wiseStamp(0),
      business: BUSINESS_PROFILE,
      transferRequest: null,
      details: { reference },
      hasActiveIssues: false,
      sourceCurrency: recipient.currency,
      sourceValue: 0,
      targetCurrency: recipient.currency,
      targetValue: 0,
      customerTransactionId,
    };
    w.transfers.push(transfer);
    return json(200, transfer);
  }

  // POST /v3/profiles/{pid}/transfers/{tid}/payments → fund transfer (write)
  const fund = path.match(/^\/v3\/profiles\/(\d+)\/transfers\/(\d+)\/payments$/);
  if (method === 'POST' && fund) {
    const tid = Number(fund[2]);
    const t = w.transfers.find((x) => x.id === tid);
    if (!t) return err(404, 'TRANSFER_NOT_FOUND', `Transfer ${tid} not found`);
    const b = parseBody(req);
    if (String(b.type ?? '') !== 'BALANCE') {
      return err(422, 'PAYMENT_TYPE_INVALID', 'Only { type: "BALANCE" } is supported');
    }
    if (t.status !== 'incoming_payment_waiting') {
      // Real fund endpoint returns 200 with an errorCode for an unfundable transfer.
      return json(200, { type: 'BALANCE', status: 'REJECTED', errorCode: 'transfer.not.fundable' });
    }
    t.status = 'processing';
    w.funded[String(tid)] = true;
    return json(200, { type: 'BALANCE', status: 'COMPLETED', errorCode: null });
  }

  return err(404, 'NOT_FOUND', `Not found: ${method} ${path}`);
}
