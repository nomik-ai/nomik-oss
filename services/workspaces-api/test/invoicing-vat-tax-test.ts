#!/usr/bin/env tsx
// INVOICING ENGINE — OSS VAT + reverse-charge tax engine (INVOICING-ENGINE-SPEC §16). Pure, no DB.
//   pnpm exec tsx test/invoicing-vat-tax-test.ts

import { OssVatTaxProvider } from '../src/modules/invoicing/domain/ossVatTax';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra?: string) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? '  — ' + extra : '')); } };
const t = new OssVatTaxProvider();
const line = (amountMinor: number, taxRatePercent?: number) => ({ amountMinor, taxRatePercent });

// explicit per-line rate wins (operator stated it)
let r = t.computeLineTax(line(100000, 20), { currency: 'EUR', sellerCountry: 'FR' });
ok(r.taxRatePercent === 20 && r.taxAmountMinor === 20000, 'explicit per-line rate applied (20% on 100000 → 20000)', JSON.stringify(r));

// no per-line rate → seller-country standard rate
r = t.computeLineTax(line(100000), { currency: 'EUR', sellerCountry: 'FR' });
ok(r.taxRatePercent === 20 && r.taxAmountMinor === 20000, 'FR standard rate auto-applied (20%)', JSON.stringify(r));
r = t.computeLineTax(line(100000), { currency: 'EUR', sellerCountry: 'DE' });
ok(r.taxRatePercent === 19 && r.taxAmountMinor === 19000, 'DE standard rate auto-applied (19%)');

// intra-EU B2B cross-border WITH a buyer VAT id → reverse charge (0% + note)
r = t.computeLineTax(line(100000, 20), { currency: 'EUR', sellerCountry: 'FR', buyerCountry: 'DE', buyerVatNumber: 'DE123456789' });
ok(r.taxRatePercent === 0 && r.taxAmountMinor === 0 && r.note === 'reverse_charge', 'intra-EU B2B + buyer VAT → reverse charge (0%, overrides the line rate)', JSON.stringify(r));

// cross-border but NO buyer VAT (B2C) → seller VAT still charged
r = t.computeLineTax(line(100000, 20), { currency: 'EUR', sellerCountry: 'FR', buyerCountry: 'DE' });
ok(r.taxRatePercent === 20 && r.note === undefined, 'cross-border B2C (no buyer VAT) → seller VAT charged, no reverse charge');

// DOMESTIC (same country) with a buyer VAT → NOT reverse charge
r = t.computeLineTax(line(100000, 20), { currency: 'EUR', sellerCountry: 'FR', buyerCountry: 'FR', buyerVatNumber: 'FR123' });
ok(r.taxRatePercent === 20 && r.note === undefined, 'domestic sale (same country) is never reverse charge');

// non-EU seller standard (GB) + unknown jurisdiction → 0
ok(t.computeLineTax(line(100000), { currency: 'GBP', sellerCountry: 'GB' }).taxRatePercent === 20, 'GB standard rate (20%)');
ok(t.computeLineTax(line(100000), { currency: 'USD', sellerCountry: 'US' }).taxRatePercent === 0, 'unknown jurisdiction → 0% (no VAT applied)');

console.log(`\n${fail === 0 ? '✅' : '❌'} invoicing VAT tax DoD — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
