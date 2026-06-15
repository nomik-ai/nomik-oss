#!/usr/bin/env tsx
// INVOICING ENGINE — P2 PDF render DoD (INVOICING-ENGINE-SPEC P2). Renders the Invoice aggregate to a
// branded PDF with pdf-lib and asserts it is a valid, parseable PDF that paginates long invoices. No DB.
//
//   pnpm exec tsx test/invoicing-pdf-test.ts   →  exit 0 = a real PDF is produced.

import { PDFDocument } from 'pdf-lib';
import { PdfInvoiceRenderer } from '../src/modules/invoicing/infrastructure/PdfInvoiceRenderer';
import type { Invoice, InvoiceLine } from '../src/modules/invoicing/domain/types';
import type { CompanyProfile } from '../src/modules/invoicing/domain/companyProfile';

// A minimal 1×1 PNG — enough to assert the logo embeds as an image XObject.
const PNG_1x1 = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='),
  (c) => c.charCodeAt(0),
);
const brandProfile: CompanyProfile = {
  legalName: 'Mako Innovations Ltd', address: 'Cactus Lane, Sottise\nGrand Baie\nMauritius', countryCode: 'MU',
  vatId: null, registrationNumber: 'BRN C25226246', email: 'hello@mako.test', phone: null, website: null,
  accountHolder: 'Gabriel Klein-Majcher', bankName: 'The Mauritius Commercial Bank Ltd.', iban: 'MU16MCBL09160004', swiftBic: 'MCBLMUMU',
  description: 'Boutique consulting', logo: { bytes: PNG_1x1, mime: 'image/png' },
};

let pass = 0, fail = 0;
const ok = (cond: boolean, msg: string, extra?: string) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra ? '  — ' + extra : '')); }
};

function sample(nLines = 2): Invoice {
  const lines: InvoiceLine[] = Array.from({ length: nLines }, (_, i) => ({
    id: `line-${i}`, description: `Consulting line ${i + 1} — discovery, build & review`, quantity: 10,
    unitPriceMinor: 15000, amountMinor: 150000, taxRatePercent: 20, taxAmountMinor: 30000, position: i,
  }));
  const subtotalMinor = lines.reduce((s, l) => s + l.amountMinor, 0);
  const taxTotalMinor = lines.reduce((s, l) => s + l.taxAmountMinor, 0);
  return {
    id: '11111111-2222-3333-4444-555555555555', number: 'INV-2026-0001', status: 'finalized', currency: 'EUR',
    customerName: 'Acme SARL', customerId: null, issueDate: '2026-06-13', dueDate: '2026-07-13',
    terms: 'Net 30', notes: 'Thank you for your business. Payment via the link on this invoice; bank details on request.',
    discountMinor: 5000, subtotalMinor, taxTotalMinor, totalMinor: subtotalMinor + taxTotalMinor - 5000,
    amountPaidMinor: 0, balanceDueMinor: subtotalMinor + taxTotalMinor - 5000, lines, payments: [],
    createdAt: '2026-06-13T00:00:00Z', updatedAt: '2026-06-13T00:00:00Z',
  };
}

async function main() {
  const renderer = new PdfInvoiceRenderer();
  const doc = await renderer.renderInvoice(sample());
  ok(new TextDecoder().decode(doc.bytes.slice(0, 5)) === '%PDF-', 'output is a valid PDF (%PDF- header)');
  ok(doc.bytes.length > 1500, 'PDF has non-trivial size', `${doc.bytes.length} bytes`);
  ok(doc.mimeType === 'application/pdf', 'mime type is application/pdf');
  ok(doc.filename === 'INV-2026-0001.pdf', 'filename derives from the invoice number', doc.filename);
  const parsed = await PDFDocument.load(doc.bytes);
  ok(parsed.getPageCount() >= 1, 'PDF re-parses with >= 1 page');

  const big = await renderer.renderInvoice(sample(60));
  const parsedBig = await PDFDocument.load(big.bytes);
  ok(parsedBig.getPageCount() >= 2, 'a long invoice paginates (>= 2 pages)', `${parsedBig.getPageCount()} pages`);

  // a draft (no number) still renders, filename falls back
  const draft = await renderer.renderInvoice({ ...sample(1), number: null, status: 'draft' });
  ok(/^draft-/.test(draft.filename) && draft.filename.endsWith('.pdf'), 'draft renders with a fallback filename', draft.filename);

  // ── branding: a company profile embeds the logo + seller identity ──
  const branded = await renderer.renderInvoice(sample(2), brandProfile);
  ok(branded.bytes.length > doc.bytes.length, 'branded PDF (logo + seller) is larger than the default', `${doc.bytes.length} → ${branded.bytes.length}`);
  ok((await PDFDocument.load(branded.bytes)).getPageCount() >= 1, 'branded PDF re-parses');
  ok(new TextDecoder('latin1').decode(branded.bytes).includes('/Image'), 'logo embedded as an image XObject (/Subtype /Image)');

  // a profile with no logo still renders (seller block only, no embedded image)
  const noLogo = await renderer.renderInvoice(sample(1), { ...brandProfile, logo: null });
  ok(!new TextDecoder('latin1').decode(noLogo.bytes).includes('/Image'), 'a profile without a logo embeds no image');

  // a line carrying a service date renders the Date column
  const base = sample(1);
  const withDate = await renderer.renderInvoice({ ...base, lines: [{ ...base.lines[0], date: '2026-06-03' }] }, brandProfile);
  ok((await PDFDocument.load(withDate.bytes)).getPageCount() >= 1, 'a line with a service date renders');

  console.log(`\n${fail === 0 ? '✅' : '❌'} invoicing PDF DoD — ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
