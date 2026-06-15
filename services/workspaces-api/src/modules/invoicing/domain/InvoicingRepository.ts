// 🟢 DOMAIN LAYER — INVOICING ENGINE: persistence contract (INVOICING-ENGINE-SPEC §14).
//
// The engine is the SOLE writer of the managed invoice/line_item/payment records — generic record
// writes 403 — so writes go through raw SQL in a transaction (the goal/board idiom), behind this port.
// Reads come back through the same port (the records substrate is read-open for managed types).

import type { Invoice, ComputedLine, RecordPaymentInput, IssueCreditNoteInput, CreditNote, Estimate } from './types';
import type { AgingSummary } from './aging';
import type { CompanyProfile, CompanyProfilePatch, CompanyLogo } from './companyProfile';

/** An estimate with leaf amounts already computed (amount + tax via the TaxProvider), ready to persist. */
export interface CreateEstimatePersistInput {
  currency: string;
  customerName: string;
  customerId?: string | null;
  discountMinor?: number;
  notes?: string;
  validUntil?: string;
  lines: ComputedLine[];
  principalId?: string | null;
}

/** A draft, with leaf amounts already computed (amount = qty×unit_price, tax via the TaxProvider). */
export interface CreateDraftPersistInput {
  currency: string;
  customerName: string;
  customerAddress?: string;
  customerId?: string | null;
  discountMinor?: number;
  terms?: string;
  notes?: string;
  taxMode?: 'exclusive' | 'inclusive';
  dueInDays: number;
  lines: ComputedLine[];
  principalId?: string | null;
  /** Content signature for the dedup guard — stored so a later create can find this invoice by substance. */
  contentSig?: string;
}

/** Import-an-existing-invoice persist input — like a draft but with the original number/dates + optional
 *  already-paid amount + provenance; finalized (or paid/partial) on insert WITHOUT the gapless sequence. */
export interface ImportInvoicePersistInput {
  number: string;
  currency: string;
  customerName: string;
  customerAddress?: string;
  customerId?: string | null;
  discountMinor?: number;
  terms?: string;
  notes?: string;
  taxMode?: 'exclusive' | 'inclusive';
  issueDate: string;
  dueDate: string;
  lines: ComputedLine[];
  paidAmountMinor?: number;
  paidAt?: string;
  source?: string;
  contentSig?: string;
  principalId?: string | null;
}

export interface FinalizePersistInput {
  /** Issue date (ISO `YYYY-MM-DD`) the use case stamps; due_date = issue + the draft's due_in_days. */
  issueDate: string;
  principalId?: string | null;
}

export interface InvoicingRepository {
  /** Version-aware provision of the four managed types in the active workspace (idempotent). */
  ensureTypes(): Promise<void>;
  /** Persist a draft (invoice + line_item records + links) atomically; returns the built aggregate. */
  createDraft(input: CreateDraftPersistInput): Promise<Invoice>;
  /** Find the most recent NON-VOID invoice with this content signature (the dedup guard), or null. */
  findByContentSignature(contentSig: string): Promise<Invoice | null>;
  /** Import an existing invoice faithfully (own number + original dates + optional paid amount), WITHOUT
   *  drawing the gapless sequence. Idempotent by `number` — returns the existing invoice if already imported. */
  importInvoice(input: ImportInvoicePersistInput): Promise<Invoice>;
  /** Reserve the next number (gapless, in-txn), stamp number + dates + status; draft-only. */
  finalize(invoiceId: string, input: FinalizePersistInput): Promise<Invoice>;
  /** Record a payment (manual or reconciled), recompute paid/partial status; idempotent on idempotencyKey.
   *  Rejected on a draft/void invoice (must be finalized first). */
  recordPayment(invoiceId: string, input: RecordPaymentInput): Promise<Invoice>;
  /** Mark an invoice sent (finalized→sent; a re-send keeps a later status), stamping sent_at. Draft/void rejected. */
  markSent(invoiceId: string, input: { sentAt: string; principalId?: string | null }): Promise<Invoice>;
  /** Issue a credit note (own gapless `CN-…` series) against a finalized+ invoice; a full credit voids it. */
  issueCreditNote(invoiceId: string, input: IssueCreditNoteInput): Promise<{ creditNote: CreditNote; invoice: Invoice }>;
  /** Void an invoice (draft/finalized/sent with NO cleared payments). A paid/partial invoice must be credited. */
  voidInvoice(invoiceId: string, input: { principalId?: string | null }): Promise<Invoice>;
  /** Read the invoice aggregate (leaves + engine-computed totals), or null if absent in this workspace. */
  getInvoice(invoiceId: string): Promise<Invoice | null>;
  /** AR-aging summary as of `asOf` (ISO date) — per-currency buckets over OPEN invoices' balances. */
  getAraging(asOf: string): Promise<AgingSummary[]>;

  /** Persist an estimate (own gapless `EST-` series) + its line_item records, atomically. */
  createEstimate(input: CreateEstimatePersistInput): Promise<Estimate>;
  /** Read the estimate aggregate (leaves + computed totals), or null if absent in this workspace. */
  getEstimate(estimateId: string): Promise<Estimate | null>;
  /** Convert an estimate to an invoice DRAFT (idempotent — a re-convert returns the existing invoice). */
  convertEstimate(estimateId: string, input: { principalId?: string | null }): Promise<{ estimate: Estimate; invoice: Invoice }>;

  /** The workspace's company profile (seller identity + branding), incl. the logo bytes, or null if unset. */
  getCompanyProfile(): Promise<CompanyProfile | null>;
  /** Upsert the editable text fields (PATCH: absent keys untouched, `null` clears). Returns the row. */
  upsertCompanyProfile(patch: CompanyProfilePatch): Promise<CompanyProfile>;
  /** Store/replace the company logo bytes; `null` clears it. */
  setCompanyLogo(logo: CompanyLogo | null): Promise<void>;
}
