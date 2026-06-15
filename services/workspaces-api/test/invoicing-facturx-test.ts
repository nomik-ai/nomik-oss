#!/usr/bin/env tsx
// INVOICING ENGINE — Factur-X (EN-16931 CII) DoD (INVOICING-ENGINE-SPEC §16). No DB/deps.
// Verifies the CII XML structure AND that the rendered PDF is a conformant PDF/A-3b carrier: embedded
// fonts (no base-14), an sRGB OutputIntent, the pdfaid+Factur-X XMP, and the factur-x.xml associated file
// (/AF, AFRelationship=Alternative). veraPDF/Schematron is the external validation gate (a Java tool).
//   pnpm exec tsx test/invoicing-facturx-test.ts

import { PDFDocument, PDFName } from 'pdf-lib';
import { buildCiiXml } from '../src/modules/invoicing/domain/facturX';
import { FacturXRenderer } from '../src/modules/invoicing/infrastructure/FacturXRenderer';
import { FacturXFormatter } from '../src/modules/invoicing/infrastructure/FacturXFormatter';
import { PdfInvoiceRenderer } from '../src/modules/invoicing/infrastructure/PdfInvoiceRenderer';
import type { Invoice, InvoiceLine } from '../src/modules/invoicing/domain/types';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra?: string) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? '  — ' + extra : '')); } };

function sample(): Invoice {
  const lines: InvoiceLine[] = [
    { id: 'l1', description: 'Consulting & review', quantity: 10, unitPriceMinor: 15000, amountMinor: 150000, taxRatePercent: 20, taxAmountMinor: 30000, position: 0 },
    { id: 'l2', description: 'Onboarding', quantity: 2, unitPriceMinor: 5000, amountMinor: 10000, taxRatePercent: 20, taxAmountMinor: 2000, position: 1 },
  ];
  return {
    id: 'inv-1', number: 'INV-2026-0001', status: 'finalized', currency: 'EUR', customerName: 'Acme SARL', customerId: null,
    issueDate: '2026-06-13', dueDate: '2026-07-13', sentAt: null, terms: 'Net 30', notes: 'Merci.',
    discountMinor: 0, subtotalMinor: 160000, taxTotalMinor: 32000, totalMinor: 192000, amountPaidMinor: 0, balanceDueMinor: 192000,
    lines, payments: [], createdAt: '2026-06-13T00:00:00Z', updatedAt: '2026-06-13T00:00:00Z',
  };
}

async function main() {
  const inv = sample();
  const xml = buildCiiXml(inv, { name: 'Acme Consulting', vatId: 'FR12345678901', countryCode: 'FR' });
  ok(xml.startsWith('<?xml'), 'CII is an XML document');
  ok(xml.includes('CrossIndustryInvoice'), 'CII root element present');
  ok(xml.includes('<ram:ID>INV-2026-0001</ram:ID>'), 'carries the invoice number (BT-1)');
  ok(xml.includes('urn:cen.eu:en16931:2017'), 'declares the EN-16931 guideline');
  ok(xml.includes('<ram:GrandTotalAmount>1920.00</ram:GrandTotalAmount>'), 'grand total in major units (1920.00)');
  ok(xml.includes('<ram:TaxTotalAmount currencyID="EUR">320.00</ram:TaxTotalAmount>'), 'tax total + currency');
  ok(xml.includes('FR12345678901'), 'seller VAT id (BT-31) included');
  ok(!/&(?!(amp|lt|gt|quot|apos);)/.test(xml), 'no unescaped ampersands (well-formed)');

  const plain = await new PdfInvoiceRenderer().renderInvoice(inv);
  const fx = await new FacturXRenderer(new PdfInvoiceRenderer(), new FacturXFormatter({ name: 'Acme Consulting', vatId: 'FR12345678901', countryCode: 'FR' })).render(inv);
  ok(new TextDecoder().decode(fx.bytes.slice(0, 5)) === '%PDF-', 'Factur-X output is a valid PDF');
  ok(fx.filename.endsWith('.facturx.pdf'), 'filename marks the Factur-X variant', fx.filename);
  ok((await PDFDocument.load(fx.bytes)).getPageCount() >= 1, 'Factur-X PDF re-parses');
  ok(fx.bytes.length > plain.bytes.length + 500, 'embedding the CII XML grew the PDF (attachment present)', `${plain.bytes.length} → ${fx.bytes.length}`);

  // ── PDF/A-3b conformance structure (INVOICING-ENGINE-SPEC §16) ──
  const fxDoc = await PDFDocument.load(fx.bytes);
  const cat = fxDoc.catalog;
  ok(!!cat.get(PDFName.of('OutputIntents')), 'catalog has /OutputIntents (ICC colour intent)');
  ok(!!cat.get(PDFName.of('AF')), 'catalog has /AF (associated files — PDF/A-3 §6.8)');
  ok(!!cat.get(PDFName.of('Metadata')), 'catalog has /Metadata (XMP stream)');
  ok(!!fxDoc.context.trailerInfo.ID, 'trailer carries a document /ID');

  const raw = new TextDecoder('latin1').decode(fx.bytes);
  ok(raw.includes('<pdfaid:part>3</pdfaid:part>'), 'XMP declares PDF/A part 3');
  ok(raw.includes('<pdfaid:conformance>B</pdfaid:conformance>'), 'XMP declares conformance level B');
  ok(raw.includes('urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#'), 'XMP carries the Factur-X extension schema');
  ok(raw.includes('<fx:DocumentFileName>factur-x.xml</fx:DocumentFileName>'), 'XMP names the embedded XML (factur-x.xml)');
  ok(raw.includes('GTS_PDFA1'), 'OutputIntent subtype is GTS_PDFA1');
  ok(raw.includes('DestOutputProfile'), 'OutputIntent embeds an ICC DestOutputProfile');
  ok(raw.includes('/AFRelationship /Alternative'), 'embedded XML AFRelationship = Alternative (Factur-X)');
  ok(raw.includes('factur-x.xml'), 'filespec names factur-x.xml');
  ok(raw.includes('/FontFile2'), 'fonts are EMBEDDED (FontFile2 present)');
  ok(!raw.includes('/BaseFont /Helvetica'), 'no base-14 Helvetica (PDF/A forbids non-embedded fonts)');

  console.log(`\n${fail === 0 ? '✅' : '❌'} invoicing Factur-X DoD — ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
