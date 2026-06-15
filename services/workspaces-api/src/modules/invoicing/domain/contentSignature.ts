// 🟢 DOMAIN LAYER — INVOICING ENGINE: the content signature that powers the create DEDUP guard.
//
// The agent drives invoices over multiple turns and, without a guard, re-issues the SAME invoice as a
// fresh number every time it re-derives the ask (the duplication incident: May was minted twice, as
// INV-2026-0001 AND INV-2026-0002). A content signature is the stable identity of an invoice's economic
// substance — customer + currency + discount + the exact line set. `CreateDraftInvoice` looks an existing
// NON-VOID invoice up by this signature before minting a new one and returns that one instead, so a
// repeated create is idempotent. Two genuinely-different invoices (a new month → a different line
// description, a changed quantity/price) hash differently and are never collapsed; an intentional twin
// can still be forced with `allowDuplicate`.

import { createHash } from 'node:crypto';
import type { ComputedLine } from './types';

export interface SignatureInput {
  currency: string;
  customerName: string;
  discountMinor?: number;
  lines: ReadonlyArray<Pick<ComputedLine, 'description' | 'quantity' | 'unitPriceMinor' | 'taxRatePercent'>>;
}

/** Deterministic sha256 over the invoice's normalized economic substance. Whitespace/case are folded on
 *  the human strings (customer, line descriptions) so trivial re-typing doesn't defeat the guard; amounts
 *  and quantities compare exactly. Line ORDER is preserved (re-ordering lines is a real edit). */
export function contentSignature(input: SignatureInput): string {
  const normalized = {
    cur: input.currency.trim().toUpperCase(),
    cust: input.customerName.trim().toLowerCase().replace(/\s+/g, ' '),
    disc: input.discountMinor ?? 0,
    lines: input.lines.map((l) => [
      l.description.trim().toLowerCase().replace(/\s+/g, ' '),
      l.quantity,
      l.unitPriceMinor,
      l.taxRatePercent ?? 0,
    ]),
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}
