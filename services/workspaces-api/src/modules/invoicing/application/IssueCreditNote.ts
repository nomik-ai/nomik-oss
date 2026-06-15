// 🔵 APPLICATION LAYER — INVOICING ENGINE: issue a credit note (INVOICING-ENGINE-SPEC §15.5).
//
// The gapless-correct way to reverse a finalized invoice (you never delete or edit a finalized invoice).
// A full credit voids the invoice; a partial credit leaves it open. The credit note gets its own gapless
// `CN-…` series.

import type { InvoicingRepository } from '../domain/InvoicingRepository';
import type { CreditNote, Invoice, IssueCreditNoteInput } from '../domain/types';

export class IssueCreditNote {
  constructor(private readonly repo: InvoicingRepository) {}

  async execute(invoiceId: string, input: IssueCreditNoteInput, principalId: string | null = null): Promise<{ creditNote: CreditNote; invoice: Invoice }> {
    return this.repo.issueCreditNote(invoiceId, { ...input, principalId });
  }
}
