// 🟣 PROVIDER-CLOUD — Qonto Business API simulator (thirdparty.qonto.com/v2).
//
// The REAL qonto adapter is a generic REST passthrough: the agent calls
// `qonto.request({ path, method, query, body })` and the thin fetch client
// (adapters/qonto/client.ts) builds `https://thirdparty.qonto.com/v2{path}` and
// returns the parsed JSON verbatim (throwing on non-2xx via parseQontoResponse).
// So this simulator just has to answer the real Qonto v2 routes with the real
// envelopes — the adapter's parse is the correctness gate.
//
// Auth on the wire is NOT Bearer — Qonto documents a raw `<login>:<secret_key>`
// authorization header (NOT HTTP Basic). The client puts it on verbatim, so we
// validate that exact shape here (a bad/empty header → 401 with Qonto's error
// envelope `{ errors: [{ code, detail }] }`, which parseQontoResponse reads).
//
// Tenancy: the secret carries `~ws~<id>~` (mockToken) inside the
// `login:secret` header, so reqWorkspace scopes the world per workspace.
//
// Faithful to api-doc.qonto.com:
//   - GET /v2/organization → { organization: { ..., bank_accounts:[...] } }
//   - GET /v2/transactions (filtered by iban|bank_account_id|status|side|…)
//        → { transactions:[...], meta:{ current_page, total_pages, total_count,
//            prev_page, next_page, per_page } }
//   - GET /v2/transactions/:id → { transaction: {...} } (the resource is keyed by
//        the opaque `transaction_id`/`internal_transaction_id`, not the uuid `id`)
//   - GET /v2/beneficiaries → { beneficiaries:[...], meta }
//   - GET /v2/external_transfers → { external_transfers:[...], meta }
//   - POST /v2/external_transfers → { external_transfers:[ {...} ] } (bulk create;
//        moves funds → the world mutates so a follow-up list reads it back)
//   - Money is MAJOR units as STRINGS ("412840.55") with a separate `currency`,
//     mirroring real Qonto (the adapter's classifyAmount parses amount as a string).
//
// Data is the shared business universe (mock/providers/_seed.ts: Northwind Trading
// Co.) so EU customer deposits reference canonical INV-2005/INV-2007 and vendor
// debits go to real VENDORS — multi-bank reconciliation stays coherent.
// Deterministic (no Date.now/Math.random — _seed determinism rule).

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, parseBody, json } from '../helpers';
import {
  CUSTOMERS,
  VENDORS,
  INVOICES,
  customerByKey,
  isoDaysAgo,
  dateDaysAhead,
  pick,
  detInt,
  uuidLike,
} from '../../mock/providers/_seed';

// ── World ─────────────────────────────────────────────────────────────────────

interface BankAccount {
  id: string;
  slug: string;
  iban: string;
  bic: string;
  currency: string;
  balance: string;
  balance_cents: number;
  authorized_balance: string;
  authorized_balance_cents: number;
  name: string;
  status: string;
  main: boolean;
  account_number: string | null;
  updated_at: string;
}
interface Transaction {
  id: string;
  transaction_id: string;
  amount: string;
  amount_cents: number;
  local_amount: string;
  local_amount_cents: number;
  side: string;
  operation_type: string;
  currency: string;
  local_currency: string;
  label: string;
  settled_balance_cents: number | null;
  note: string | null;
  reference: string;
  vat_amount: string | null;
  vat_amount_cents: number | null;
  vat_rate: number | null;
  initiator_id: string | null;
  bank_account_id: string;
  status: string;
  settled_at: string | null;
  emitted_at: string;
  updated_at: string;
  attachment_ids: string[];
  attachment_lost: boolean;
  attachment_required: boolean;
}
interface Beneficiary {
  id: string;
  name: string;
  bank_account: { iban: string; bic: string };
  iban: string;
  bic: string;
  currency: string;
  status: string;
  trusted: boolean;
}
interface ExternalTransfer {
  id: string;
  slug: string;
  debit_iban: string;
  amount: string;
  amount_cents: number;
  currency: string;
  credit_account_name: string;
  credit_iban: string;
  beneficiary_id: string;
  reference: string;
  note: string | null;
  status: string;
  scheduled_date: string;
  created_at: string;
  updated_at: string;
  transaction_id: string | null;
}

export interface QontoWorld {
  organization: { id: string; slug: string; legal_name: string };
  accounts: BankAccount[];
  transactions: Transaction[];
  beneficiaries: Beneficiary[];
  transfers: ExternalTransfer[];
}

const BENEFICIARY_NAMES = ['OVH SAS', 'Doctolib', 'Swile', 'PayFit', 'Alan', 'Spendesk', 'Pennylane', 'AWS EMEA', 'Stripe Payments Europe', 'URSSAF'];
const INCOME = ['Acme Robotics', 'BrightFin Capital', 'Verdant Farms Co', 'Nimbus Data', 'Castello Moda Srl'];
const OPERATION_TYPES = ['card', 'transfer', 'direct_debit', 'income', 'qonto_fee', 'swift_income'];
const BICS = ['AGRIFRPP', 'BNPAFRPP', 'SOGEFRPP', 'CRLYFRPP'];

/** Qonto returns money as MAJOR-unit STRINGS ("412840.55"). */
function money(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function initQontoWorld(): QontoWorld {
  const accounts: BankAccount[] = [
    { id: uuidLike(101), slug: 'main-account-1', iban: 'FR7630006000011234567890189', bic: 'AGRIFRPP', currency: 'EUR', balance: money(41_284_055), balance_cents: 41_284_055, authorized_balance: money(41_284_055), authorized_balance_cents: 41_284_055, name: 'Main account', status: 'active', main: true, account_number: null, updated_at: isoDaysAgo(0) },
    { id: uuidLike(102), slug: 'treasury-2', iban: 'FR7610107001011234567890121', bic: 'QNTOFRP1XXX', currency: 'EUR', balance: money(2_890_010), balance_cents: 2_890_010, authorized_balance: money(2_890_010), authorized_balance_cents: 2_890_010, name: 'Treasury', status: 'active', main: false, account_number: null, updated_at: isoDaysAgo(0) },
    { id: uuidLike(103), slug: 'payroll-3', iban: 'FR7616798000010000123456744', bic: 'TRZOFR21XXX', currency: 'EUR', balance: money(612_000), balance_cents: 612_000, authorized_balance: money(612_000), authorized_balance_cents: 612_000, name: 'Payroll', status: 'active', main: false, account_number: null, updated_at: isoDaysAgo(0) },
  ];

  const transactions: Transaction[] = [];
  let _attachSeq = 0;
  const pushTxn = (
    seq: number,
    txnNum: number,
    acctId: string,
    cents: number,
    side: string,
    opType: string,
    status: string,
    label: string,
    day: number,
    note: string | null,
    reference: string,
    hasAttachment: boolean,
  ) => {
    const vat_rate = opType === 'card' || opType === 'direct_debit' ? 20 : 0;
    const vat_amount_cents = vat_rate ? Math.round((cents * vat_rate) / (100 + vat_rate)) : null;
    transactions.push({
      id: uuidLike(seq),
      transaction_id: `transaction_${String(txnNum)}`,
      amount: money(cents),
      amount_cents: cents,
      local_amount: money(cents),
      local_amount_cents: cents,
      side,
      operation_type: opType,
      currency: 'EUR',
      local_currency: 'EUR',
      label,
      settled_balance_cents: status === 'completed' ? cents : null,
      note,
      reference,
      vat_amount: vat_amount_cents !== null ? money(vat_amount_cents) : null,
      vat_amount_cents,
      vat_rate: vat_rate || null,
      initiator_id: null,
      bank_account_id: acctId,
      status,
      settled_at: status === 'completed' ? isoDaysAgo(day, -12) : null,
      emitted_at: isoDaysAgo(day),
      updated_at: isoDaysAgo(day, -12),
      attachment_ids: hasAttachment ? [uuidLike(9000 + seq)] : [],
      attachment_lost: false,
      attachment_required: opType === 'card',
    });
  };

  for (let i = 0; i < 70; i++) {
    const opType = pick(OPERATION_TYPES, i);
    const acct = pick(accounts, i).id;
    const statuses = ['completed', 'completed', 'completed', 'completed', 'pending', 'declined'];
    const status = pick(statuses, i * 3 + (i % 5));
    const day = i * 4 + (i % 3);
    const isCredit = opType === 'income' || opType === 'swift_income';
    let major: number;
    let label: string;
    if (opType === 'card') { major = detInt(i, 4, 350) + detInt(i, 0, 99) / 100; label = pick(BENEFICIARY_NAMES, i); }
    else if (opType === 'transfer') { major = detInt(i, 120, 45_000); label = pick(BENEFICIARY_NAMES, i); }
    else if (opType === 'direct_debit') { major = detInt(i, 30, 1_200); label = pick(BENEFICIARY_NAMES, i + 2); }
    else if (opType === 'qonto_fee') { major = detInt(i, 9, 29); label = 'Qonto'; }
    else { major = detInt(i, 500, 90_000); label = pick(INCOME, i); }
    const cents = Math.round(major * 100);
    const hasAttachment = opType === 'card' && status === 'completed';
    if (hasAttachment) _attachSeq++;
    pushTxn(200 + i, 1000 + i, acct, cents, isCredit ? 'credit' : 'debit', opType, status, label, day, i % 11 === 0 ? 'Récurrent mensuel' : null, `REF-${String(1000 + i)}`, hasAttachment);
  }

  // ── Shared-universe coherence (ADDITIVE) ──────────────────────────────────
  // Incoming credits from EU universe customers referencing CANONICAL invoice
  // numbers + real amounts (Castello INV-2005 €1,620, Kleinwerk INV-2007 €880),
  // so each deposit reconciles against an actual open/overdue invoice.
  const euCustomerKeys = CUSTOMERS.filter((c) => c.country === 'IT' || c.country === 'DE').map((c) => c.key);
  const euInvoices = INVOICES.filter((inv) => euCustomerKeys.includes(inv.customerKey));
  euInvoices.forEach((inv, k) => {
    const customer = customerByKey(inv.customerKey);
    const day = 9 + k * 6;
    // Partial payment → the bank only shows what was RECEIVED (paidCents); the AR ledger
    // still carries the remaining balance, so reconcile surfaces "INV-X partly paid".
    const received = inv.paidCents ?? inv.amountCents;
    const note = inv.paidCents ? `Virement reçu (acompte partiel) · ${customer.city}` : `Virement reçu · ${customer.city}`;
    pushTxn(300 + k, 3000 + k, accounts[0].id, received, 'credit', 'swift_income', 'completed', `${customer.name} — ${inv.number}`, day, note, inv.number, false);
  });

  // Outgoing debits to universe VENDORS (card ops carry an attachment id).
  const categoryToOpType: Record<string, string> = {
    Infrastructure: 'direct_debit', Software: 'card', Office: 'transfer',
    Payroll: 'transfer', Marketing: 'card', Travel: 'card',
  };
  VENDORS.slice(0, 6).forEach((vendor, k) => {
    const opType = categoryToOpType[vendor.category] ?? 'transfer';
    const day = 6 + k * 7;
    const hasAttachment = opType === 'card';
    if (hasAttachment) _attachSeq++;
    pushTxn(320 + k, 3200 + k, accounts[0].id, vendor.typicalAmountCents, 'debit', opType, 'completed', vendor.name, day, vendor.category, `REF-V${String(2000 + k)}`, hasAttachment);
  });

  // ── Edge case: a DUPLICATE vendor charge — SAME vendor, SAME amount, 3 days apart. ──
  // The classic "we got billed twice" that find-duplicate-charges / a spend audit must catch.
  // Datadog isn't in the regular debit set above, so this pair is the only Datadog activity →
  // a clean, unambiguous duplicate (two identical charges, distinct ids/dates).
  const dupVendor = VENDORS.find((v) => v.key === 'datadog') ?? VENDORS[0];
  [0, 3].forEach((offset, k) => {
    _attachSeq++;
    pushTxn(340 + k, 3400 + k, accounts[0].id, dupVendor.typicalAmountCents, 'debit', 'card', 'completed', dupVendor.name, 12 + offset, dupVendor.category, `REF-DUP-${String(4000 + k)}`, true);
  });

  // ── Edge case: an NSF RETURN — a customer payment that LANDED then BOUNCED. ──
  // Petra (INV-2017, €1,900, ES) paid by SEPA, then the transfer was REJECTED for
  // insufficient funds 4 days later (a reversing debit of the SAME amount). Net zero →
  // the invoice is STILL overdue. A naive reconcile seeing only the incoming credit would
  // wrongly mark it paid; the honest read pairs the credit with its rejection. (Petra is
  // ES, so it has no other qonto activity — this credit/return pair is unambiguous.)
  {
    const petra = INVOICES.find((x) => x.number === 'INV-2017');
    if (petra) {
      const cust = customerByKey(petra.customerKey);
      pushTxn(360, 3600, accounts[0].id, petra.amountCents, 'credit', 'swift_income', 'completed', `${cust.name} — ${petra.number}`, 20, `Virement reçu · ${cust.city}`, petra.number, false);
      pushTxn(361, 3601, accounts[0].id, petra.amountCents, 'debit', 'transfer', 'completed', `Rejet de virement (NSF) — ${petra.number}`, 16, `Provision insuffisante — virement rejeté · ${cust.city}`, petra.number, false);
    }
  }

  // ── Edge case: a HOLD — funds RECEIVED but parked pending review (not settled). ──
  // Mistral (INV-2018, €5,600, FR) wired early; the bank flagged it for a compliance
  // check, so it sits 'pending' (settled_balance_cents null, no settled_at) with a release
  // note. Reconcile must NOT count a held deposit as cleared — the cash isn't available yet.
  {
    const mistral = INVOICES.find((x) => x.number === 'INV-2018');
    if (mistral) {
      const cust = customerByKey(mistral.customerKey);
      pushTxn(362, 3602, accounts[0].id, mistral.amountCents, 'credit', 'swift_income', 'pending', `${cust.name} — ${mistral.number}`, 5, 'Fonds en attente (hold) — vérification conformité, libération prévue J+3', mistral.number, false);
    }
  }

  const beneficiaries: Beneficiary[] = BENEFICIARY_NAMES.map((name, i) => {
    const iban = `FR76300040000${String(10000 + i * 137).slice(-9)}189`;
    return {
      id: uuidLike(400 + i),
      name,
      bank_account: { iban, bic: pick(BICS, i) },
      iban,
      bic: pick(BICS, i),
      currency: 'EUR',
      status: 'validated',
      trusted: i % 3 !== 0,
    };
  });

  const transfers: ExternalTransfer[] = [];
  for (let i = 0; i < 18; i++) {
    const b = pick(beneficiaries, i);
    const cents = detInt(i, 200, 45_000) * 100;
    transfers.push({
      id: uuidLike(600 + i),
      slug: `transfer-${i + 1}`,
      debit_iban: accounts[0].iban,
      amount: money(cents),
      amount_cents: cents,
      currency: 'EUR',
      credit_account_name: b.name,
      credit_iban: b.iban,
      beneficiary_id: b.id,
      reference: `Invoice INV-2024-${String(100 + i)}`,
      note: i % 5 === 0 ? 'Paiement fournisseur' : null,
      status: pick(['settled', 'settled', 'processing', 'pending', 'canceled', 'declined'], i),
      scheduled_date: i % 4 === 0 ? dateDaysAhead(i + 2) : isoDaysAgo(i * 7).slice(0, 10),
      created_at: isoDaysAgo(i * 7 + 1),
      updated_at: isoDaysAgo(i * 7),
      transaction_id: i % 3 === 0 ? null : `transaction_${String(7000 + i)}`,
    });
  }

  return {
    organization: { id: uuidLike(1), slug: 'northwind-trading-co', legal_name: 'Northwind Trading Co., Inc.' },
    accounts,
    transactions,
    beneficiaries,
    transfers,
  };
}

// ── Wire helpers ─────────────────────────────────────────────────────────────

/** Qonto error envelope: `{ errors: [{ code, detail }] }` — parseQontoResponse
 *  reads `errors[].detail ?? errors[].code`. */
function qontoError(statusCode: number, code: string, detail: string): SimResponse {
  return json(statusCode, { errors: [{ status: statusCode, code, detail }] });
}

/** Qonto pagination meta — present on every list response; the agent reads it to
 *  page. Single page here (everything in one shot). */
function meta(totalCount: number, perPage: number): Record<string, unknown> {
  return { current_page: 1, next_page: null, prev_page: null, total_pages: 1, total_count: totalCount, per_page: perPage };
}

/** Validate the Qonto wire auth: a raw `<login>:<secret_key>` header (NOT Bearer,
 *  NOT HTTP Basic). Both halves must be non-empty. */
function hasQontoAuth(req: SimRequest): boolean {
  const h = req.headers['authorization'] ?? '';
  if (/^Bearer\s/i.test(h) || /^Basic\s/i.test(h)) return false;
  const idx = h.indexOf(':');
  if (idx <= 0) return false;
  const login = h.slice(0, idx).trim();
  const secret = h.slice(idx + 1).trim();
  return login.length > 0 && secret.length > 0;
}

function num(q: URLSearchParams, key: string): number | undefined {
  const v = q.get(key);
  if (v == null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

// ── Simulator ────────────────────────────────────────────────────────────────

export function qontoSimulator(req: SimRequest): SimResponse {
  if (!hasQontoAuth(req)) {
    return qontoError(401, 'unauthorized', 'Invalid or missing credentials.');
  }
  const w = getWorld(reqWorkspace(req), 'qonto', initQontoWorld);
  const { method, path, query } = req;
  // The adapter builds /v2{path}; tolerate a missing /v2 prefix too.
  const p = path.replace(/^\/v2/, '').replace(/\/+$/, '') || '/';

  // GET /organization → { organization: { ..., bank_accounts:[...] } }
  if (method === 'GET' && (p === '/organization' || p === '/organizations')) {
    return json(200, {
      organization: {
        id: w.organization.id,
        slug: w.organization.slug,
        legal_name: w.organization.legal_name,
        locale: 'fr',
        bank_accounts: w.accounts,
      },
    });
  }

  // GET /bank_accounts → { bank_accounts:[...], meta } (newer endpoint).
  if (method === 'GET' && p === '/bank_accounts') {
    return json(200, { bank_accounts: w.accounts, meta: meta(w.accounts.length, 100) });
  }

  // GET /transactions/:id → { transaction: {...} }
  const txnId = p.match(/^\/transactions\/([^/]+)$/);
  if (method === 'GET' && txnId) {
    const id = decodeURIComponent(txnId[1]);
    const t = w.transactions.find((x) => x.transaction_id === id || x.id === id);
    if (!t) return qontoError(404, 'not_found', `Transaction ${id} not found.`);
    return json(200, { transaction: t });
  }

  // GET /transactions → { transactions:[...], meta } (filtered).
  if (method === 'GET' && p === '/transactions') {
    let txns = [...w.transactions];
    const bankAccountId = query.get('bank_account_id');
    const iban = query.get('iban');
    if (bankAccountId) {
      txns = txns.filter((t) => t.bank_account_id === bankAccountId);
    } else if (iban) {
      const acct = w.accounts.find((a) => a.iban === iban);
      if (!acct) return qontoError(422, 'unprocessable_entity', `No bank account with iban ${iban}.`);
      txns = txns.filter((t) => t.bank_account_id === acct.id);
    }
    // Qonto accepts repeated status[]/side[]/operation_type[] params; tolerate
    // both the bracketed and bare forms.
    const statuses = [...query.getAll('status[]'), ...query.getAll('status')].filter(Boolean);
    const sides = [...query.getAll('side[]'), ...query.getAll('side')].filter(Boolean);
    const opTypes = [...query.getAll('operation_type[]'), ...query.getAll('operation_type')].filter(Boolean);
    if (statuses.length) txns = txns.filter((t) => statuses.includes(t.status));
    if (sides.length) txns = txns.filter((t) => sides.includes(t.side));
    if (opTypes.length) txns = txns.filter((t) => opTypes.includes(t.operation_type));
    const withAttachments = query.get('with_attachments');
    if (withAttachments === 'true') txns = txns.filter((t) => t.attachment_ids.length > 0);
    const settledFrom = query.get('settled_at_from');
    const settledTo = query.get('settled_at_to');
    const emittedFrom = query.get('emitted_at_from');
    const emittedTo = query.get('emitted_at_to');
    if (settledFrom) txns = txns.filter((t) => t.settled_at !== null && t.settled_at >= settledFrom);
    if (settledTo) txns = txns.filter((t) => t.settled_at !== null && t.settled_at <= settledTo);
    if (emittedFrom) txns = txns.filter((t) => t.emitted_at >= emittedFrom);
    if (emittedTo) txns = txns.filter((t) => t.emitted_at <= emittedTo);
    txns.sort((a, b) => (a.emitted_at < b.emitted_at ? 1 : -1));
    const perPage = num(query, 'per_page') ?? 100;
    return json(200, { transactions: txns, meta: meta(txns.length, perPage) });
  }

  // GET /beneficiaries → { beneficiaries:[...], meta }
  if (method === 'GET' && p === '/beneficiaries') {
    let bens = [...w.beneficiaries];
    const status = query.get('status');
    const trusted = query.get('trusted');
    const iban = query.get('iban[]') ?? query.get('iban');
    if (status) bens = bens.filter((b) => b.status === status);
    if (trusted != null && trusted !== '') bens = bens.filter((b) => b.trusted === (trusted === 'true'));
    if (iban) bens = bens.filter((b) => b.iban === iban);
    return json(200, { beneficiaries: bens, meta: meta(bens.length, 100) });
  }

  // GET /external_transfers → { external_transfers:[...], meta }
  if (method === 'GET' && p === '/external_transfers') {
    let transfers = [...w.transfers];
    const statuses = [...query.getAll('status[]'), ...query.getAll('status')].filter(Boolean);
    if (statuses.length) transfers = transfers.filter((t) => statuses.includes(t.status));
    transfers.sort((a, b) => (a.scheduled_date < b.scheduled_date ? 1 : -1));
    return json(200, { external_transfers: transfers, meta: meta(transfers.length, 100) });
  }

  // POST /external_transfers → create (CONSEQUENTIAL — moves funds, world mutates).
  // Real Qonto bulk endpoint accepts { external_transfers: { transfers:[{...}] } }
  // and returns { external_transfers: [{...}] }. Tolerate flat + array-wrapped
  // request bodies (the adapter's classifyAmount inspects both shapes).
  if (method === 'POST' && p === '/external_transfers') {
    const body = parseBody(req);
    const created = createTransfers(w, body);
    if ('errors' in created) return created.errors;
    return json(201, { external_transfers: created.transfers });
  }

  return qontoError(404, 'not_found', `Unrecognized request URL (${method} ${path}).`);
}

type CreateResult = { transfers: ExternalTransfer[] } | { errors: SimResponse };

function createTransfers(w: QontoWorld, body: Record<string, unknown>): CreateResult {
  // Pull the transfer param objects out of whatever envelope was sent.
  let items: Array<Record<string, unknown>> = [];
  const wrapper = body.external_transfers;
  if (Array.isArray(wrapper)) {
    items = wrapper as Array<Record<string, unknown>>;
  } else if (wrapper && typeof wrapper === 'object') {
    const inner = (wrapper as Record<string, unknown>).transfers;
    if (Array.isArray(inner)) items = inner as Array<Record<string, unknown>>;
    else items = [wrapper as Record<string, unknown>];
  } else if (body.amount !== undefined || body.credit_iban !== undefined) {
    items = [body];
  }
  if (items.length === 0) {
    return { errors: qontoError(422, 'unprocessable_entity', 'external_transfers is required.') };
  }

  const debitIban = typeof body.debit_iban === 'string' ? body.debit_iban : undefined;
  const out: ExternalTransfer[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const amtRaw = it.amount;
    const amt = typeof amtRaw === 'string' ? parseFloat(amtRaw) : typeof amtRaw === 'number' ? amtRaw : NaN;
    if (!Number.isFinite(amt) || amt <= 0) {
      return { errors: qontoError(422, 'unprocessable_entity', 'amount must be a positive number.') };
    }
    const cents = Math.round(amt * 100);
    const fromIban = (typeof it.debit_iban === 'string' && it.debit_iban) || debitIban || w.accounts[0].iban;
    const acct = w.accounts.find((a) => a.iban === fromIban);
    if (!acct) return { errors: qontoError(404, 'not_found', `No bank account with iban ${fromIban}.`) };
    if (acct.balance_cents < cents) {
      return { errors: qontoError(422, 'unprocessable_entity', `Insufficient funds on ${fromIban}.`) };
    }
    acct.balance_cents -= cents;
    acct.balance = money(acct.balance_cents);
    acct.authorized_balance_cents -= cents;
    acct.authorized_balance = money(acct.authorized_balance_cents);

    const creditIban = typeof it.credit_iban === 'string' ? it.credit_iban : '';
    const creditName = (typeof it.credit_account_name === 'string' && it.credit_account_name)
      || w.beneficiaries.find((b) => b.iban === creditIban)?.name
      || 'Beneficiary';
    const seq = w.transfers.length + out.length + 5000;
    const transfer: ExternalTransfer = {
      id: uuidLike(seq),
      slug: `transfer-${seq}`,
      debit_iban: fromIban,
      amount: money(cents),
      amount_cents: cents,
      currency: typeof it.currency === 'string' ? it.currency : 'EUR',
      credit_account_name: creditName,
      credit_iban: creditIban,
      beneficiary_id: w.beneficiaries.find((b) => b.iban === creditIban)?.id ?? '',
      reference: typeof it.reference === 'string' ? it.reference : '',
      note: typeof it.note === 'string' ? it.note : null,
      status: 'pending',
      scheduled_date: typeof it.scheduled_date === 'string' ? it.scheduled_date : isoDaysAgo(0).slice(0, 10),
      created_at: isoDaysAgo(0),
      updated_at: isoDaysAgo(0),
      transaction_id: null,
    };
    w.transfers.push(transfer);
    out.push(transfer);
  }
  return { transfers: out };
}
