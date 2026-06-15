// 🟢 DOMAIN LAYER — INVOICING ENGINE: the four swappable PORTS (INVOICING-ENGINE-SPEC §16).
//
// Defined in P0 so the locked choices stay swappable and later phases plug in without touching the
// engine: TaxProvider (P1 OSS VAT + P3 Stripe-Tax adapter), PdfRenderer (P2 pdf-lib), EmailProvider
// (P2 Resend connector), EInvoiceFormatter (P2 Factur-X via node-zugferd). P0 ships only the
// TaxProvider's passthrough default — the others are the contracts their phase implements.

import type { Invoice } from './types';
import type { CompanyProfile } from './companyProfile';
import type { FacturXSeller } from './facturX';
import { taxAmountMinor } from './money';

// ── TaxProvider (used from P0; OssVatTaxProvider + ServiceTaxProvider land in P1/P3) ───────────────
export interface TaxContext {
  currency: string;
  sellerCountry?: string;
  buyerCountry?: string;
  /** Buyer VAT number — its presence on an intra-EU B2B sale drives reverse charge (P1). */
  buyerVatNumber?: string;
}

export interface TaxLineInput {
  amountMinor: number;
  /** Caller-supplied rate hint; a jurisdiction provider may override it. */
  taxRatePercent?: number;
}

export interface TaxResult {
  taxRatePercent: number;
  taxAmountMinor: number;
  /** Set by jurisdiction providers (P1) — e.g. 'reverse_charge', 'exempt'. */
  note?: string;
}

export interface TaxProvider {
  computeLineTax(line: TaxLineInput, ctx: TaxContext): Promise<TaxResult> | TaxResult;
}

/** P0 default: honour the per-line rate as-is, no jurisdiction logic. `OssVatTaxProvider` (EU/UK VAT +
 *  reverse charge) and the `ServiceTaxProvider` (Stripe Tax / Avalara, US sales tax) replace it in P1/P3. */
export class PassthroughTaxProvider implements TaxProvider {
  computeLineTax(line: TaxLineInput): TaxResult {
    const rate = line.taxRatePercent ?? 0;
    return { taxRatePercent: rate, taxAmountMinor: taxAmountMinor(line.amountMinor, rate) };
  }
}

// ── PdfRenderer (P2 — pdf-lib branded PDF / PDF-A-3 for Factur-X) ───────────────────────────────────
export interface RenderedDocument {
  bytes: Uint8Array;
  mimeType: string;
  filename: string;
}
export interface PdfRenderer {
  /** Render the human-readable PDF. `profile` (optional) brands it with the seller identity + logo;
   *  absent → the clean default template (no logo/seller block). */
  renderInvoice(invoice: Invoice, profile?: CompanyProfile | null): Promise<RenderedDocument>;
}

// ── EInvoiceFormatter (P2/P3 — Factur-X CII XML via node-zugferd; UBL behind the same port) ─────────
export interface StructuredInvoice {
  xml: string;
  mimeType: string;
  /** e.g. 'factur-x', 'ubl-2.1' — which format this is. */
  standard: string;
}
export interface EInvoiceFormatter {
  /** `seller` (optional) overrides the formatter's default seller for this invoice — wired from the
   *  workspace company profile so the embedded CII seller matches the visible PDF. */
  format(invoice: Invoice, seller?: FacturXSeller): Promise<StructuredInvoice>;
}

// ── EmailProvider (P2 — Resend default, behind a connector; Postmark/SES adapters) ──────────────────
export interface OutboundEmail {
  to: string;
  subject: string;
  html: string;
  attachments?: RenderedDocument[];
}
export interface EmailProvider {
  send(message: OutboundEmail): Promise<{ id: string }>;
}

/** P2 default: record the send without an external transport (the lifecycle + PDF attachment are real and
 *  verifiable; nothing leaves the box). A `ResendEmailProvider` / SES adapter replaces it behind this port
 *  when the `resend` dependency + API key are configured — the engine doesn't change. */
export class LogEmailProvider implements EmailProvider {
  constructor(private readonly log?: (e: { to: string; subject: string; attachments: number }) => void) {}
  async send(message: OutboundEmail): Promise<{ id: string }> {
    this.log?.({ to: message.to, subject: message.subject, attachments: message.attachments?.length ?? 0 });
    return { id: `log:${message.to}:${message.attachments?.length ?? 0}` };
  }
}
