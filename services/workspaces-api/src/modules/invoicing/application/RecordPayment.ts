// 🔵 APPLICATION LAYER — INVOICING ENGINE: record a payment (INVOICING-ENGINE-SPEC P3).
//
// Closes the money loop: a payment against a finalized invoice recomputes its paid/partial status. Used
// by the manual money desk AND by the webhook-reconcile subscriber (which passes an idempotencyKey so a
// re-delivered Stripe event is a no-op). "Today" is resolved here (app layer) when no paidAt is given.

import type { InvoicingRepository } from '../domain/InvoicingRepository';
import type { Invoice, RecordPaymentInput } from '../domain/types';

export class RecordPayment {
  constructor(private readonly repo: InvoicingRepository) {}

  async execute(invoiceId: string, input: RecordPaymentInput, principalId: string | null = null): Promise<Invoice> {
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new Error('invalid payment — amountMinor must be a positive integer (minor units)');
    }
    const paidAt = input.paidAt ?? new Date().toISOString().slice(0, 10);
    return this.repo.recordPayment(invoiceId, { ...input, paidAt, principalId });
  }
}
