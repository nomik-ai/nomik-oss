// 🔵 APPLICATION LAYER — INVOICING ENGINE: create a draft invoice (INVOICING-ENGINE-SPEC P0).
//
// Resolves each line's leaf amounts — amount = qty × unit_price (domain/money) and tax via the
// TaxProvider port (P0 passthrough; P1 OSS VAT) — then persists the draft + its line_item records
// atomically through the repository. A draft is numberless; a number is reserved only at finalize.
//
// DEDUP GUARD: before minting, it computes the invoice's content signature (customer + currency +
// discount + exact line set) and looks an existing NON-VOID invoice up by it. A repeated create — the
// agent re-deriving the same ask across turns, the duplication incident's root cause — returns THAT
// invoice instead of a twin. `allowDuplicate` forces a genuine new one.

import type { InvoicingRepository } from '../domain/InvoicingRepository';
import type { TaxProvider } from '../domain/ports';
import { lineAmountMinor } from '../domain/money';
import { contentSignature } from '../domain/contentSignature';
import type { CreateDraftInput, CreateDraftResult, ComputedLine } from '../domain/types';

export class CreateDraftInvoice {
  constructor(private readonly repo: InvoicingRepository, private readonly tax: TaxProvider) {}

  async execute(input: CreateDraftInput, principalId: string | null = null): Promise<CreateDraftResult> {
    if (!input.currency) throw new Error('invalid invoice — currency is required');
    if (!input.customerName) throw new Error('invalid invoice — customerName is required');
    if (!input.lines || input.lines.length === 0) throw new Error('invalid invoice — at least one line is required');

    const ctx = {
      currency: input.currency,
      sellerCountry: input.sellerCountry,
      buyerCountry: input.buyerCountry,
      buyerVatNumber: input.buyerVatNumber,
    };

    const lines: ComputedLine[] = [];
    for (let i = 0; i < input.lines.length; i++) {
      const l = input.lines[i];
      const amountMinor = lineAmountMinor(l.unitPriceMinor, l.quantity);
      const tax = await this.tax.computeLineTax({ amountMinor, taxRatePercent: l.taxRatePercent }, ctx);
      lines.push({
        description: l.description,
        quantity: l.quantity,
        unitPriceMinor: l.unitPriceMinor,
        amountMinor,
        taxRatePercent: tax.taxRatePercent,
        taxAmountMinor: tax.taxAmountMinor,
        position: i,
        date: l.date,
      });
    }

    const contentSig = contentSignature({
      currency: input.currency,
      customerName: input.customerName,
      discountMinor: input.discountMinor,
      lines,
    });

    // Dedup guard: an identical non-void invoice already exists → return it (idempotent create), unless
    // the caller explicitly wants a twin.
    if (!input.allowDuplicate) {
      const existing = await this.repo.findByContentSignature(contentSig);
      if (existing) return { invoice: existing, deduped: true };
    }

    const invoice = await this.repo.createDraft({
      currency: input.currency,
      customerName: input.customerName,
      customerAddress: input.customerAddress,
      customerId: input.customerId ?? null,
      discountMinor: input.discountMinor,
      terms: input.terms,
      notes: input.notes,
      taxMode: input.taxMode,
      dueInDays: input.dueInDays ?? 30,
      lines,
      contentSig,
      principalId,
    });
    return { invoice, deduped: false };
  }
}
