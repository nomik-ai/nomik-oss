// 🔵 APPLICATION LAYER — INVOICING ENGINE: create an estimate / quote (INVOICING-ENGINE-SPEC §15.5).
//
// Mirrors CreateDraftInvoice's leaf-amount resolution (amount = qty × unit_price via domain/money; tax via
// the TaxProvider port), then persists the estimate + its line_item records. Numbered on create (own
// gapless `EST-` series). Convert to an invoice with ConvertEstimateToInvoice once accepted.

import type { InvoicingRepository } from '../domain/InvoicingRepository';
import type { TaxProvider } from '../domain/ports';
import { lineAmountMinor } from '../domain/money';
import type { CreateEstimateInput, ComputedLine, Estimate } from '../domain/types';

export class CreateEstimate {
  constructor(private readonly repo: InvoicingRepository, private readonly tax: TaxProvider) {}

  async execute(input: CreateEstimateInput, principalId: string | null = null): Promise<Estimate> {
    if (!input.currency) throw new Error('invalid estimate — currency is required');
    if (!input.customerName) throw new Error('invalid estimate — customerName is required');
    if (!input.lines || input.lines.length === 0) throw new Error('invalid estimate — at least one line is required');

    const ctx = { currency: input.currency };
    const lines: ComputedLine[] = [];
    for (let i = 0; i < input.lines.length; i++) {
      const l = input.lines[i];
      const amountMinor = lineAmountMinor(l.unitPriceMinor, l.quantity);
      const tax = await this.tax.computeLineTax({ amountMinor, taxRatePercent: l.taxRatePercent }, ctx);
      lines.push({
        description: l.description, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor,
        amountMinor, taxRatePercent: tax.taxRatePercent, taxAmountMinor: tax.taxAmountMinor, position: i, date: l.date,
      });
    }

    return this.repo.createEstimate({
      currency: input.currency,
      customerName: input.customerName,
      customerId: input.customerId ?? null,
      discountMinor: input.discountMinor,
      notes: input.notes,
      validUntil: input.validUntil,
      lines,
      principalId,
    });
  }
}
