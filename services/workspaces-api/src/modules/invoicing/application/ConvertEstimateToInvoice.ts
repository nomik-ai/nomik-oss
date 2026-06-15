// 🔵 APPLICATION LAYER — INVOICING ENGINE: convert an accepted estimate to an invoice DRAFT.
//
// Reuses the invoice create path (the estimate's line items become the invoice's), marks the estimate
// 'converted', and links the two. Idempotent — a re-convert returns the already-created invoice.

import type { InvoicingRepository } from '../domain/InvoicingRepository';
import type { Estimate, Invoice } from '../domain/types';

export class ConvertEstimateToInvoice {
  constructor(private readonly repo: InvoicingRepository) {}

  async execute(estimateId: string, principalId: string | null = null): Promise<{ estimate: Estimate; invoice: Invoice }> {
    return this.repo.convertEstimate(estimateId, { principalId });
  }
}
