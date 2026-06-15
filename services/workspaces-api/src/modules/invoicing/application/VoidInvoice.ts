// 🔵 APPLICATION LAYER — INVOICING ENGINE: void an invoice (INVOICING-ENGINE-SPEC §15.5).
//
// Voids a draft/finalized/sent invoice that has NO cleared payments. A paid/partial invoice is NOT
// voided (that would break the audit trail) — it must be reversed with a credit note instead.

import type { InvoicingRepository } from '../domain/InvoicingRepository';
import type { Invoice } from '../domain/types';

export class VoidInvoice {
  constructor(private readonly repo: InvoicingRepository) {}

  async execute(invoiceId: string, principalId: string | null = null): Promise<Invoice> {
    return this.repo.voidInvoice(invoiceId, { principalId });
  }
}
