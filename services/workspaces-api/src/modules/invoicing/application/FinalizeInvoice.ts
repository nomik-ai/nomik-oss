// 🔵 APPLICATION LAYER — INVOICING ENGINE: finalize a draft (INVOICING-ENGINE-SPEC P0).
//
// Finalize is the irreversible draft → finalized transition: it reserves the next GAPLESS number and
// stamps issue/due dates, atomically (the repository runs next_number INSIDE the same transaction, so a
// rollback returns the number — no gap). Date "now" is resolved here (app layer); the repository derives
// due_date = issue_date + the draft's net terms. After finalize the invoice is immutable (corrections go
// through a credit note, not an edit).

import type { InvoicingRepository } from '../domain/InvoicingRepository';
import type { Invoice } from '../domain/types';

export class FinalizeInvoice {
  constructor(private readonly repo: InvoicingRepository) {}

  async execute(invoiceId: string, principalId: string | null = null): Promise<Invoice> {
    const issueDate = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    return this.repo.finalize(invoiceId, { issueDate, principalId });
  }
}
