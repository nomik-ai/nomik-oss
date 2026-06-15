// 🟢 DOMAIN LAYER — INVOICING ENGINE: core entities, inputs, errors (INVOICING-ENGINE-SPEC §2).
//
// Invoices live on the RECORDS plane as MANAGED records (object_type='invoice'|'line_item'|'payment'),
// so the engine is the ONLY writer. These are the in-memory shapes the use cases speak; money is always
// integer minor units. Totals (subtotal/tax/total/balance) are DERIVED — the engine computes them from
// the stored leaf amounts (a line's amount/tax) + payments + discount, the same truth the records-plane
// rollup/formula fields surface on read. There is no stored `total` column → no drift.

export type InvoiceStatus =
  | 'draft' | 'finalized' | 'sent' | 'viewed' | 'partial' | 'paid' | 'overdue' | 'void';

/** One line of an invoice draft, as the caller supplies it (unit price + quantity + optional tax rate). */
export interface DraftLineInput {
  description: string;
  quantity: number;
  unitPriceMinor: number;
  /** VAT/sales-tax rate as a percentage (e.g. 20 for 20%). Resolved through the TaxProvider; 0 if absent. */
  taxRatePercent?: number;
  /** Optional service/delivery date (ISO YYYY-MM-DD) shown in the line's Date column. */
  date?: string;
}

/** Create-a-draft input (numberless; a number is reserved only at finalize). */
export interface CreateDraftInput {
  currency: string;
  customerName: string;
  /** Optional multi-line free-text billing address shown under the customer name on the PDF. */
  customerAddress?: string;
  /** Optional link to a CRM `contact` record (when the CRM module is installed). */
  customerId?: string | null;
  lines: DraftLineInput[];
  discountMinor?: number;
  terms?: string;
  notes?: string;
  taxMode?: 'exclusive' | 'inclusive';
  /** Net terms in days → due_date = issue_date + dueInDays at finalize (default 30). */
  dueInDays?: number;
  /** Tax context for the TaxProvider (seller/buyer country, buyer VAT number — reverse charge). */
  sellerCountry?: string;
  buyerCountry?: string;
  buyerVatNumber?: string;
  /** Bypass the content-signature DEDUP guard — mint a genuine twin of an existing non-void invoice
   *  (rare; an intentional re-issue of an identical invoice). Default false. */
  allowDuplicate?: boolean;
}

/** Result of a create: the invoice + whether the dedup guard returned an EXISTING invoice instead of
 *  minting a new one (so the caller can say "that invoice already exists" rather than "created"). */
export interface CreateDraftResult {
  invoice: Invoice;
  deduped: boolean;
}

/** Import an EXISTING (e.g. paper/PDF, or migrated-from-another-system) invoice faithfully: its own
 *  external number + original issue/due dates + already-paid status are PRESERVED, and it does NOT draw
 *  from the gapless `INV-` sequence (an imported historical document keeps its real identity). Idempotent
 *  by `number` — importing the same number twice returns the existing record. */
export interface ImportInvoiceInput {
  /** The invoice's own number as printed on the source document (e.g. "2026-5"). The natural dedup key. */
  number: string;
  currency: string;
  customerName: string;
  customerAddress?: string;
  customerId?: string | null;
  lines: DraftLineInput[];
  discountMinor?: number;
  terms?: string;
  notes?: string;
  taxMode?: 'exclusive' | 'inclusive';
  /** Original issue date (ISO YYYY-MM-DD) as printed. Defaults to today only if absent. */
  issueDate?: string;
  /** Original due date (ISO YYYY-MM-DD). Defaults to issueDate + dueInDays (or +30) when absent. */
  dueDate?: string;
  dueInDays?: number;
  /** Already-collected amount in minor units → recorded as a cleared payment so the imported invoice
   *  carries its true paid/partial/paid-in-full status. 0/absent = unpaid. */
  paidAmountMinor?: number;
  paidAt?: string;
  /** Provenance, e.g. 'pdf', 'csv', 'stripe-migration' — stored in external_refs for the audit trail. */
  source?: string;
  sellerCountry?: string;
  buyerCountry?: string;
  buyerVatNumber?: string;
}

/** Record-a-payment input (manual desk entry OR a reconciled connector webhook). */
export interface RecordPaymentInput {
  amountMinor: number;
  method?: string;
  reference?: string;
  /** ISO YYYY-MM-DD; defaults to today in the use case. */
  paidAt?: string;
  status?: 'pending' | 'cleared' | 'failed';
  externalRef?: Record<string, unknown>;
  /** Webhook idempotency — a repeat event with the same key is a no-op (stored at external_ref.key). */
  idempotencyKey?: string;
  principalId?: string | null;
}

/** A computed line — leaf amounts resolved (amount = qty×unit_price, tax via the TaxProvider) and ready
 *  to persist. The engine writes these STORED so the invoice's subtotal/tax rollups aggregate them. */
export interface ComputedLine {
  description: string;
  quantity: number;
  unitPriceMinor: number;
  amountMinor: number;
  taxRatePercent: number;
  taxAmountMinor: number;
  position: number;
  /** Optional service/delivery date (ISO YYYY-MM-DD) shown in the line's Date column. */
  date?: string;
}

/** Persisted line, with its record id. */
export interface InvoiceLine extends ComputedLine {
  id: string;
}

export interface InvoicePayment {
  id: string;
  amountMinor: number;
  paidAt: string | null;
  method: string | null;
  reference: string | null;
  status: string | null;
}

/** The invoice aggregate the use cases return — leaves + engine-computed totals. */
export interface Invoice {
  id: string;
  number: string | null;
  status: InvoiceStatus;
  currency: string;
  customerName: string;
  customerAddress: string | null;
  customerId: string | null;
  issueDate: string | null;
  dueDate: string | null;
  sentAt: string | null;
  terms: string | null;
  notes: string | null;
  discountMinor: number;
  subtotalMinor: number;
  taxTotalMinor: number;
  totalMinor: number;
  amountPaidMinor: number;
  /** Sum of issued credit notes against this invoice (minor units) — reduces the balance owed. */
  creditedMinor: number;
  balanceDueMinor: number;
  lines: InvoiceLine[];
  payments: InvoicePayment[];
  createdAt: string;
  updatedAt: string;
}

/** Issue-a-credit-note input (the gapless-correct reversal of a finalized invoice). */
export interface IssueCreditNoteInput {
  amountMinor: number;
  reason?: string;
  principalId?: string | null;
}

/** A credit note — its own gapless series (`CN-…`), linked to the invoice it credits. */
export interface CreditNote {
  id: string;
  number: string | null;
  status: 'draft' | 'issued' | 'void';
  currency: string;
  customerName: string;
  amountMinor: number;
  reason: string | null;
  invoiceId: string;
  issueDate: string | null;
  createdAt: string;
}

/** Create-an-estimate input (a quote; numbered on create, converts to an invoice draft when accepted). */
export interface CreateEstimateInput {
  currency: string;
  customerName: string;
  customerId?: string | null;
  lines: DraftLineInput[];
  discountMinor?: number;
  notes?: string;
  validUntil?: string;
  principalId?: string | null;
}

export type EstimateStatus = 'draft' | 'sent' | 'accepted' | 'declined' | 'converted';

export interface Estimate {
  id: string;
  number: string | null;
  status: EstimateStatus;
  currency: string;
  customerName: string;
  customerId: string | null;
  issueDate: string | null;
  validUntil: string | null;
  discountMinor: number;
  subtotalMinor: number;
  taxTotalMinor: number;
  totalMinor: number;
  convertedInvoiceId: string | null;
  lines: InvoiceLine[];
  createdAt: string;
  updatedAt: string;
}

export class EstimateNotFoundError extends Error {
  constructor(readonly estimateId: string) {
    super(`estimate "${estimateId}" not found in this workspace`);
    this.name = 'EstimateNotFoundError';
  }
}

export class InvoiceNotFoundError extends Error {
  constructor(readonly invoiceId: string) {
    super(`invoice "${invoiceId}" not found in this workspace`);
    this.name = 'InvoiceNotFoundError';
  }
}

/** Thrown when an invoice can't make a requested lifecycle transition (e.g. finalizing a non-draft). */
export class InvalidInvoiceTransitionError extends Error {
  constructor(readonly invoiceId: string, from: InvoiceStatus, op: string) {
    super(`invoice "${invoiceId}" cannot ${op} from status "${from}"`);
    this.name = 'InvalidInvoiceTransitionError';
  }
}
