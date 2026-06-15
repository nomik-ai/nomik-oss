// 🟢 DOMAIN LAYER — INVOICING ENGINE: the MANAGED records-plane object_types (INVOICING-ENGINE-SPEC §2).
//
// invoice / line_item / payment / credit_note are stored as `workspace.record` rows, owned by this
// engine as MANAGED types — the generic records API renders them READ-ONLY and rejects generic writes;
// only the invoicing repository writes them (the goal/task idiom). This file is the single source of
// each type's shape, so the field_schema the DB validation trigger enforces is always engine-generated.
//
// Computed fields are native (RECORDS-PLANE-SPEC §3.2-3.5): subtotal/tax_total/amount_paid are ROLLUPS
// over linked records; total/balance_due are FORMULAS. The engine ALSO computes its own authoritative
// totals in code (domain/money) when it acts — these fields are the read-side truth for UI + agents.
//
// NOTE on rollups: they aggregate the STORED leaf field on linked records — so line_item.amount and
// line_item.tax_amount are stored (engine-written), and the invoice's rollups sum them. Never rollup a
// non-stored (formula/rollup) field. Relation/rollup/formula fields are non-scalar → NOT promotable, so
// they are never flagged sortable/filterable (the list path can't sort/filter on them).
//
// Version-aware ensure (the BoardTaskProjector idiom): each type has a SENTINEL field key. A stored def
// missing it predates the current shape → the engine re-defines (add-only). Bump the sentinel to the
// newest field key whenever this catalog grows, so older workspaces self-heal.

import type { FieldDef } from '../../records/domain/fieldSchema';
import type { ComputedLine, CreateDraftInput, RecordPaymentInput, CreateEstimateInput } from './types';

// ── relation kinds (record_link edge labels) ───────────────────────────────────────────────────────
export const REL = {
  invoiceCustomer: 'invoice_customer',
  invoiceLineItem: 'invoice_line_item',
  invoicePayment: 'invoice_payment',
  creditNoteInvoice: 'credit_note_invoice',
  estimateCustomer: 'estimate_customer',
  estimateLineItem: 'estimate_line_item',
  estimateInvoice: 'estimate_invoice',
} as const;

const INVOICE_STATUSES = ['draft', 'finalized', 'sent', 'viewed', 'partial', 'paid', 'overdue', 'void'] as const;

// ── invoice ──────────────────────────────────────────────────────────────────────────────────────
export const INVOICE_FIELD_DEFS: readonly FieldDef[] = [
  { key: 'title', type: 'text', label: 'Title', required: true },
  { key: 'invoice_number', type: 'text', label: 'Invoice #', maxLength: 60, sortable: true },
  { key: 'status', type: 'single_select', label: 'Status', options: [...INVOICE_STATUSES], required: true, filterable: true },
  { key: 'issue_date', type: 'date', label: 'Issue date', sortable: true },
  { key: 'due_date', type: 'date', label: 'Due date', sortable: true },
  { key: 'currency', type: 'text', label: 'Currency', maxLength: 3, required: true },
  { key: 'customer_name', type: 'text', label: 'Customer', maxLength: 200, required: true, sortable: true },
  { key: 'customer_address', type: 'long_text', label: 'Customer address' },
  { key: 'discount', type: 'currency', label: 'Discount' },
  { key: 'terms', type: 'text', label: 'Terms', maxLength: 120 },
  { key: 'notes', type: 'long_text', label: 'Notes' },
  { key: 'tax_mode', type: 'single_select', label: 'Tax mode', options: ['exclusive', 'inclusive'] },
  { key: 'due_in_days', type: 'number', label: 'Net terms (days)', minimum: 0 },
  // relations — surfaced from record_link, not stored
  { key: 'customer', type: 'relation', label: 'Customer record', relation: { kind: REL.invoiceCustomer, targetType: 'contact', direction: 'out' } },
  { key: 'line_items', type: 'relation', label: 'Line items', relation: { kind: REL.invoiceLineItem, targetType: 'line_item', direction: 'out' } },
  { key: 'payments', type: 'relation', label: 'Payments', relation: { kind: REL.invoicePayment, targetType: 'payment', direction: 'out' } },
  // rollups — aggregate the stored leaf on linked records. `display:'currency'` so the records UI formats
  // the cents value as money (the new computed-render hint), not a raw integer.
  { key: 'subtotal', type: 'rollup', label: 'Subtotal', rollup: { via: 'line_items', field: 'amount', fn: 'sum' }, display: 'currency' },
  { key: 'tax_total', type: 'rollup', label: 'Tax', rollup: { via: 'line_items', field: 'tax_amount', fn: 'sum' }, display: 'currency' },
  { key: 'amount_paid', type: 'rollup', label: 'Paid', rollup: { via: 'payments', field: 'amount', fn: 'sum' }, display: 'currency' },
  // formulas — derived on read; null-safe (an empty rollup/absent discount reads falsy → 0). Inline the
  // total in balance_due (a formula can't reference a sibling formula — only fields + relations + rollups).
  { key: 'total', type: 'formula', label: 'Total', formula: { expr: '(subtotal ? subtotal : 0) + (tax_total ? tax_total : 0) - (discount ? discount : 0)' }, display: 'currency' },
  { key: 'balance_due', type: 'formula', label: 'Balance due', formula: { expr: '((subtotal ? subtotal : 0) + (tax_total ? tax_total : 0) - (discount ? discount : 0)) - (amount_paid ? amount_paid : 0)' }, display: 'currency' },
  { key: 'external_refs', type: 'json', label: 'External refs' },
  { key: 'sent_at', type: 'datetime', label: 'Sent at' },
];
// Bump the sentinel to the newest field whenever this catalog grows → older workspaces re-define add-only.
export const INVOICE_SENTINEL = 'customer_address';

// ── line_item ──────────────────────────────────────────────────────────────────────────────────────
export const LINE_ITEM_FIELD_DEFS: readonly FieldDef[] = [
  { key: 'description', type: 'text', label: 'Description', maxLength: 500, required: true },
  { key: 'quantity', type: 'number', label: 'Quantity', minimum: 0, required: true },
  { key: 'unit_price', type: 'currency', label: 'Unit price', required: true },
  { key: 'amount', type: 'currency', label: 'Amount' },          // STORED — engine writes qty × unit_price
  { key: 'tax_rate', type: 'percent', label: 'Tax rate' },
  { key: 'tax_amount', type: 'currency', label: 'Tax' },         // STORED — engine writes amount × rate
  { key: 'position', type: 'number', label: 'Position', minimum: 0, sortable: true },
  { key: 'date', type: 'date', label: 'Date' },                  // optional service/delivery date per line
];
export const LINE_ITEM_SENTINEL = 'date';

// ── payment ──────────────────────────────────────────────────────────────────────────────────────
export const PAYMENT_FIELD_DEFS: readonly FieldDef[] = [
  { key: 'amount', type: 'currency', label: 'Amount', required: true, sortable: true },
  { key: 'paid_at', type: 'date', label: 'Paid at', sortable: true },
  { key: 'method', type: 'single_select', label: 'Method', options: ['card', 'bank_transfer', 'stripe', 'cash', 'check', 'other'], filterable: true },
  { key: 'reference', type: 'text', label: 'Reference', maxLength: 200 },
  { key: 'status', type: 'single_select', label: 'Status', options: ['pending', 'cleared', 'failed'], filterable: true },
  { key: 'external_ref', type: 'json', label: 'External ref' },
];
export const PAYMENT_SENTINEL = 'external_ref';

// ── credit_note (type + number series defined in P0; the void→credit-note flow is P4) ───────────────
export const CREDIT_NOTE_FIELD_DEFS: readonly FieldDef[] = [
  { key: 'title', type: 'text', label: 'Title', required: true },
  { key: 'credit_note_number', type: 'text', label: 'Credit note #', maxLength: 60, sortable: true },
  { key: 'status', type: 'single_select', label: 'Status', options: ['draft', 'issued', 'void'], required: true, filterable: true },
  { key: 'issue_date', type: 'date', label: 'Issue date', sortable: true },
  { key: 'currency', type: 'text', label: 'Currency', maxLength: 3, required: true },
  { key: 'customer_name', type: 'text', label: 'Customer', maxLength: 200, sortable: true },
  { key: 'amount', type: 'currency', label: 'Amount', sortable: true },
  { key: 'reason', type: 'long_text', label: 'Reason' },
  { key: 'invoice', type: 'relation', label: 'Invoice', relation: { kind: REL.creditNoteInvoice, targetType: 'invoice', direction: 'out' } },
];
export const CREDIT_NOTE_SENTINEL = 'reason';

// ── estimate (a quote; own gapless `EST-` series; converts to an invoice draft) ─────────────────────
export const ESTIMATE_FIELD_DEFS: readonly FieldDef[] = [
  { key: 'title', type: 'text', label: 'Title', required: true },
  { key: 'estimate_number', type: 'text', label: 'Estimate #', maxLength: 60, sortable: true },
  { key: 'status', type: 'single_select', label: 'Status', options: ['draft', 'sent', 'accepted', 'declined', 'converted'], required: true, filterable: true },
  { key: 'issue_date', type: 'date', label: 'Issue date', sortable: true },
  { key: 'valid_until', type: 'date', label: 'Valid until', sortable: true },
  { key: 'currency', type: 'text', label: 'Currency', maxLength: 3, required: true },
  { key: 'customer_name', type: 'text', label: 'Customer', maxLength: 200, required: true, sortable: true },
  { key: 'discount', type: 'currency', label: 'Discount' },
  { key: 'notes', type: 'long_text', label: 'Notes' },
  { key: 'converted_invoice_id', type: 'text', label: 'Converted invoice' },
  { key: 'customer', type: 'relation', label: 'Customer record', relation: { kind: REL.estimateCustomer, targetType: 'contact', direction: 'out' } },
  { key: 'line_items', type: 'relation', label: 'Line items', relation: { kind: REL.estimateLineItem, targetType: 'line_item', direction: 'out' } },
  { key: 'subtotal', type: 'rollup', label: 'Subtotal', rollup: { via: 'line_items', field: 'amount', fn: 'sum' }, display: 'currency' },
  { key: 'tax_total', type: 'rollup', label: 'Tax', rollup: { via: 'line_items', field: 'tax_amount', fn: 'sum' }, display: 'currency' },
  { key: 'total', type: 'formula', label: 'Total', formula: { expr: '(subtotal ? subtotal : 0) + (tax_total ? tax_total : 0) - (discount ? discount : 0)' }, display: 'currency' },
];
export const ESTIMATE_SENTINEL = 'converted_invoice_id';
export const ESTIMATE_TYPE_KEY = 'estimate';

// ── the managed-type catalog the version-aware ensure provisions ───────────────────────────────────
export interface ManagedTypeDef {
  key: string;
  label: string;
  fields: readonly FieldDef[];
  /** A stored def missing this key predates the current shape → re-define (add-only evolution). */
  sentinel: string;
}
export const INVOICING_TYPES: readonly ManagedTypeDef[] = [
  { key: 'invoice', label: 'Invoice', fields: INVOICE_FIELD_DEFS, sentinel: INVOICE_SENTINEL },
  { key: 'line_item', label: 'Line item', fields: LINE_ITEM_FIELD_DEFS, sentinel: LINE_ITEM_SENTINEL },
  { key: 'payment', label: 'Payment', fields: PAYMENT_FIELD_DEFS, sentinel: PAYMENT_SENTINEL },
  { key: 'credit_note', label: 'Credit note', fields: CREDIT_NOTE_FIELD_DEFS, sentinel: CREDIT_NOTE_SENTINEL },
  { key: 'estimate', label: 'Estimate', fields: ESTIMATE_FIELD_DEFS, sentinel: ESTIMATE_SENTINEL },
];

export const INVOICE_TYPE_KEY = 'invoice';
export const LINE_ITEM_TYPE_KEY = 'line_item';
export const CREDIT_NOTE_TYPE_KEY = 'credit_note';

/** Build the `fields` JSONB for an issued credit note (closed schema; nullable keys omitted). */
export function buildEstimateDraftFields(input: CreateEstimateInput, estimateNumber: string, issueDate: string): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    title: `${estimateNumber} · ${input.customerName}`,
    estimate_number: estimateNumber,
    status: 'draft',
    issue_date: issueDate,
    currency: input.currency,
    customer_name: input.customerName,
  };
  if (input.validUntil != null) fields.valid_until = input.validUntil;
  if (input.discountMinor != null) fields.discount = input.discountMinor;
  if (input.notes != null) fields.notes = input.notes;
  return fields;
}

export function buildCreditNoteFields(input: {
  number: string; currency: string; customerName: string; amountMinor: number; issueDate: string; reason?: string;
}): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    title: `${input.number} · ${input.customerName}`,
    credit_note_number: input.number,
    status: 'issued',
    issue_date: input.issueDate,
    currency: input.currency,
    customer_name: input.customerName,
    amount: input.amountMinor,
  };
  if (input.reason != null && input.reason !== '') fields.reason = input.reason;
  return fields;
}

// ── field builders (closed schema: required keys always present, nullables OMITTED — never `key: null`) ──
export function buildInvoiceDraftFields(input: CreateDraftInput): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    title: input.customerName, // a draft has no number yet; finalize re-titles with the number
    status: 'draft',
    currency: input.currency,
    customer_name: input.customerName,
    due_in_days: input.dueInDays ?? 30,
  };
  if (input.customerAddress != null) fields.customer_address = input.customerAddress;
  if (input.discountMinor != null) fields.discount = input.discountMinor;
  if (input.terms != null) fields.terms = input.terms;
  if (input.notes != null) fields.notes = input.notes;
  if (input.taxMode != null) fields.tax_mode = input.taxMode;
  return fields;
}

export function buildLineItemFields(line: ComputedLine): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    description: line.description,
    quantity: line.quantity,
    unit_price: line.unitPriceMinor,
    amount: line.amountMinor,
    tax_rate: line.taxRatePercent,
    tax_amount: line.taxAmountMinor,
    position: line.position,
  };
  if (line.date != null) fields.date = line.date;
  return fields;
}

export function buildPaymentFields(input: RecordPaymentInput): Record<string, unknown> {
  const fields: Record<string, unknown> = { amount: input.amountMinor, status: input.status ?? 'cleared' };
  if (input.paidAt != null) fields.paid_at = input.paidAt;
  if (input.method != null) fields.method = input.method;
  if (input.reference != null) fields.reference = input.reference;
  const ext = { ...(input.externalRef ?? {}) };
  if (input.idempotencyKey) (ext as Record<string, unknown>).key = input.idempotencyKey;
  if (Object.keys(ext).length > 0) fields.external_ref = ext;
  return fields;
}
