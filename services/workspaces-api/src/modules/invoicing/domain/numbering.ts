// 🟢 DOMAIN LAYER — INVOICING ENGINE: invoice-number formatting (INVOICING-ENGINE-SPEC §3).
//
// The gapless integer the `next_number(scope)` SQL function assigns is formatted for display here.
// P0 is `PREFIX-YYYY-NNNN` (e.g. INV-2026-0001). Per-workspace prefix/pad + a yearly RESET of the
// counter are P1 (Finance settings) — P0 keeps a single monotonic series and stamps the issue year.

export interface NumberFormat {
  /** Series prefix — 'INV' (invoices), 'CN' (credit notes), 'EST' (estimates). */
  prefix: string;
  /** Issue year, stamped into the number (display only in P0; not a counter reset key yet). */
  year: number;
  /** Zero-pad width for the sequence (default 4 → 0001). */
  pad?: number;
}

export function formatNumber(seq: number, fmt: NumberFormat): string {
  const pad = fmt.pad ?? 4;
  return `${fmt.prefix}-${fmt.year}-${String(seq).padStart(pad, '0')}`;
}

/** The numbering scope (a `number_sequence` row key) per document series. */
export const NUMBER_SCOPE = {
  invoice: 'invoice',
  creditNote: 'credit_note',
  estimate: 'estimate',
} as const;
