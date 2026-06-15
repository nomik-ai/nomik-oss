// 🟢 DOMAIN LAYER — INVOICING ENGINE: OSS VAT tax engine (INVOICING-ENGINE-SPEC §16, the OssVatTaxProvider).
//
// Real EU/UK VAT with intra-EU B2B reverse charge — the self-hosted half of the locked TaxProvider seam.
// No external dep, no network (VIES VAT-number *validation* is a later online refinement; the reverse-
// charge RULE here keys on the presence of a buyer VAT id on a cross-border intra-EU sale, which is the
// EN-16931 trigger). US sales tax is NOT done here (it can't be accurate self-hosted) — that's the
// ServiceTaxProvider (Stripe Tax/Avalara) adapter behind the same port.

import type { TaxProvider, TaxLineInput, TaxContext, TaxResult } from './ports';
import { taxAmountMinor } from './money';

/** EU member standard VAT rates (%). Reduced rates / category exceptions are a later slice — this is the
 *  standard-rate floor every line gets unless the caller passes an explicit per-line rate. */
const EU_VAT_STANDARD: Readonly<Record<string, number>> = {
  AT: 20, BE: 21, BG: 20, HR: 25, CY: 19, CZ: 21, DK: 25, EE: 22, FI: 25.5, FR: 20,
  DE: 19, GR: 24, HU: 27, IE: 23, IT: 22, LV: 21, LT: 21, LU: 17, MT: 18, NL: 21,
  PL: 23, PT: 23, RO: 19, SK: 23, SI: 22, ES: 21, SE: 25,
};
const NON_EU_VAT: Readonly<Record<string, number>> = { GB: 20, CH: 8.1, NO: 25 };
const EU = new Set(Object.keys(EU_VAT_STANDARD));

export class OssVatTaxProvider implements TaxProvider {
  computeLineTax(line: TaxLineInput, ctx: TaxContext): TaxResult {
    const seller = (ctx.sellerCountry || 'FR').toUpperCase();
    const buyer = (ctx.buyerCountry || '').toUpperCase();

    // Intra-EU B2B cross-border with a buyer VAT id → REVERSE CHARGE: 0% here, the customer self-accounts
    // for VAT (EN-16931 category 'AE'). The legal override beats any per-line rate hint.
    if (EU.has(seller) && buyer && EU.has(buyer) && buyer !== seller && (ctx.buyerVatNumber ?? '').trim()) {
      return { taxRatePercent: 0, taxAmountMinor: 0, note: 'reverse_charge' };
    }

    // Otherwise: an explicit per-line rate (the caller stated it) wins; else the seller country's standard
    // rate; else 0 (unknown jurisdiction → no VAT applied, surfaced as a 0-rate line).
    const rate = line.taxRatePercent != null
      ? line.taxRatePercent
      : (EU_VAT_STANDARD[seller] ?? NON_EU_VAT[seller] ?? 0);
    return { taxRatePercent: rate, taxAmountMinor: taxAmountMinor(line.amountMinor, rate) };
  }
}
