// 🔵 APPLICATION LAYER — INVOICING ENGINE: import an EXISTING invoice (INVOICING-ENGINE-SPEC).
//
// "Import" is distinct from "create": the operator hands us an invoice that already exists on paper / in
// another system (e.g. a PDF "Invoice 2026-5") so it becomes a faithful reference for future billing. We
// preserve its OWN number + original issue/due dates + already-paid status, and we do NOT draw the gapless
// INV- sequence — an imported historical document keeps its real identity. The duplication incident came
// from the agent treating "import" as "create a fresh finalized invoice dated today"; this is the real
// thing. Idempotent by number (handled in the repository). Line amounts + tax are resolved here exactly
// like a draft so the imported totals match the source document.

import type { InvoicingRepository } from '../domain/InvoicingRepository';
import type { TaxProvider } from '../domain/ports';
import { lineAmountMinor } from '../domain/money';
import { contentSignature } from '../domain/contentSignature';
import type { ImportInvoiceInput, ComputedLine, Invoice } from '../domain/types';

/** issue date (ISO YYYY-MM-DD) + N days → ISO YYYY-MM-DD (pure UTC date math; no TZ drift). */
function addDaysISO(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export class ImportInvoice {
  constructor(private readonly repo: InvoicingRepository, private readonly tax: TaxProvider) {}

  async execute(input: ImportInvoiceInput, principalId: string | null = null): Promise<Invoice> {
    if (!input.number || !input.number.trim()) throw new Error('invalid import — the invoice number is required');
    if (!input.currency) throw new Error('invalid import — currency is required');
    if (!input.customerName) throw new Error('invalid import — customerName is required');
    if (!input.lines || input.lines.length === 0) throw new Error('invalid import — at least one line is required');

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

    const issueDate = input.issueDate ?? new Date().toISOString().slice(0, 10);
    const dueDate = input.dueDate ?? addDaysISO(issueDate, input.dueInDays ?? 30);
    const contentSig = contentSignature({
      currency: input.currency,
      customerName: input.customerName,
      discountMinor: input.discountMinor,
      lines,
    });

    return this.repo.importInvoice({
      number: input.number.trim(),
      currency: input.currency,
      customerName: input.customerName,
      customerAddress: input.customerAddress,
      customerId: input.customerId ?? null,
      discountMinor: input.discountMinor,
      terms: input.terms,
      notes: input.notes,
      taxMode: input.taxMode,
      issueDate,
      dueDate,
      paidAmountMinor: input.paidAmountMinor,
      paidAt: input.paidAt,
      source: input.source,
      contentSig,
      lines,
      principalId,
    });
  }
}
