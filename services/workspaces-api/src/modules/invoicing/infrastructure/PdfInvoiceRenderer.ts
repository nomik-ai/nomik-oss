// 🟡 INFRASTRUCTURE LAYER — INVOICING ENGINE: the native branded invoice PDF (PdfRenderer port).
//
// Renders the Invoice aggregate to a clean A4 PDF with pdf-lib (already a dep — no headless browser).
// Money is formatted from integer minor units via Intl. This is the human-readable document; the
// machine-readable FR/EU Factur-X variant (PDF/A-3b + CII XML) layers on top of it via FacturXRenderer +
// pdfA.ts (INVOICING-ENGINE-SPEC §16). Fonts are EMBEDDED Montserrat TTFs (subset on the wire), not the
// base-14 StandardFonts — PDF/A forbids non-embedded fonts, so embedding here makes BOTH the plain and
// the Factur-X output conformant.
//
// BRANDING: the optional CompanyProfile supplies the seller identity (logo, company name + tagline +
// address, bank details, registration number) — the "from" half of the invoice. The layout mirrors a
// standard B2B invoice: logo top-left, INVOICE + number + dates top-right, seller (left) + customer
// (right) blocks, the bank block, the line-item table, totals, payment terms, and a footer carrying the
// legal name + address + company number. When no profile is set, the same template renders cleanly with
// the seller surfaces simply omitted.

import { PDFDocument, rgb, type PDFFont, type PDFImage, type PDFPage } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import type { PdfRenderer, RenderedDocument } from '../domain/ports';
import type { Invoice } from '../domain/types';
import type { CompanyProfile } from '../domain/companyProfile';
import { MONTSERRAT_REGULAR, MONTSERRAT_BOLD } from './assets/pdfaAssets';

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 50;
const RIGHT_COL = 320;        // left edge of the customer block (right half of the page)
const LOGO_MAX_W = 150;
const LOGO_MAX_H = 70;
const INK = rgb(0.09, 0.10, 0.13);
const MUTED = rgb(0.42, 0.45, 0.50);
const LINE = rgb(0.85, 0.86, 0.88);

function money(minor: number, currency: string): string {
  try { return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(minor / 100); }
  catch { return `${(minor / 100).toFixed(2)} ${currency}`; }
}

/** ISO YYYY-MM-DD → DD.MM.YYYY for display; pass-through if it isn't an ISO date. */
function fmtDate(iso?: string | null): string {
  if (!iso) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : iso;
}

/** Split a multi-line free-text address into trimmed non-empty lines (capped). */
function addrLines(s?: string | null): string[] {
  if (!s) return [];
  return s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 6);
}
const oneLineAddr = (s?: string | null): string => addrLines(s).join(', ');

export class PdfInvoiceRenderer implements PdfRenderer {
  async renderInvoice(invoice: Invoice, profile: CompanyProfile | null = null): Promise<RenderedDocument> {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(MONTSERRAT_REGULAR, { subset: true });
    const bold = await doc.embedFont(MONTSERRAT_BOLD, { subset: true });

    // Embed the logo best-effort — a corrupt/unsupported image must never fail the whole document.
    let logo: PDFImage | null = null;
    if (profile?.logo) {
      try {
        logo = profile.logo.mime === 'image/png'
          ? await doc.embedPng(profile.logo.bytes)
          : await doc.embedJpg(profile.logo.bytes);
      } catch { logo = null; }
    }

    let page = doc.addPage(A4);
    const right = A4[0] - MARGIN;
    let y = A4[1] - MARGIN;

    const text = (s: string, x: number, yy: number, size = 10, f: PDFFont = font, color = INK) =>
      page.drawText(s, { x, y: yy, size, font: f, color });
    const textRight = (s: string, xRight: number, yy: number, size = 10, f: PDFFont = font, color = INK) =>
      page.drawText(s, { x: xRight - f.widthOfTextAtSize(s, size), y: yy, size, font: f, color });
    const hline = (yy: number) => page.drawLine({ start: { x: MARGIN, y: yy }, end: { x: right, y: yy }, thickness: 0.75, color: LINE });
    const fit = (s: string, f: PDFFont, size: number, maxW: number): string => {
      if (!s || f.widthOfTextAtSize(s, size) <= maxW) return s ?? '';
      let t = s;
      while (t.length > 1 && f.widthOfTextAtSize(t + '…', size) > maxW) t = t.slice(0, -1);
      return t + '…';
    };
    const ensure = (need: number) => { if (y - need < MARGIN + 56) { page = doc.addPage(A4); y = A4[1] - MARGIN; } };

    // ── header band: logo (left) · INVOICE + number + dates (right) ──
    const bandTop = y;
    let logoH = 0;
    if (logo) {
      const scale = Math.min(LOGO_MAX_W / logo.width, LOGO_MAX_H / logo.height, 1);
      logoH = logo.height * scale;
      page.drawImage(logo, { x: MARGIN, y: bandTop - logoH, width: logo.width * scale, height: logoH });
    }
    textRight(invoice.number ? `INVOICE - ${invoice.number}` : 'INVOICE', right, bandTop - 6, 20, bold);
    let hy = bandTop - 28;
    if (invoice.issueDate) { textRight(`Invoice date: ${fmtDate(invoice.issueDate)}`, right, hy, 9, font, MUTED); hy -= 13; }
    if (invoice.dueDate) { textRight(`Due date: ${fmtDate(invoice.dueDate)}`, right, hy, 9, font, MUTED); hy -= 13; }
    textRight(invoice.status.toUpperCase(), right, hy, 8, font, MUTED); hy -= 13;
    y = Math.min(bandTop - logoH, hy) - 26;

    // ── parties: seller (left, from the profile) · customer (right) ──
    const partyTop = y;
    let ly = partyTop;
    if (profile) {
      if (profile.legalName) { text(fit(profile.legalName, bold, 11, RIGHT_COL - MARGIN - 12), MARGIN, ly, 11, bold); ly -= 15; }
      if (profile.description) { text(fit(profile.description, font, 9, RIGHT_COL - MARGIN - 12), MARGIN, ly, 9, font, MUTED); ly -= 13; }
      for (const a of addrLines(profile.address)) { text(fit(a, font, 9, RIGHT_COL - MARGIN - 12), MARGIN, ly, 9); ly -= 12; }
      const contact = [profile.email, profile.phone, profile.website].filter(Boolean).join('  ·  ');
      if (contact) { text(fit(contact, font, 9, RIGHT_COL - MARGIN - 12), MARGIN, ly, 9, font, MUTED); ly -= 12; }
      if (profile.vatId) { text(`VAT: ${profile.vatId}`, MARGIN, ly, 9, font, MUTED); ly -= 12; }
    }
    let ry = partyTop;
    text(fit(invoice.customerName || '—', bold, 11, right - RIGHT_COL), RIGHT_COL, ry, 11, bold); ry -= 15;
    for (const a of addrLines(invoice.customerAddress)) { text(fit(a, font, 9, right - RIGHT_COL), RIGHT_COL, ry, 9); ry -= 12; }
    y = Math.min(ly, ry) - 18;

    // ── bank block (left) ──
    if (profile && (profile.accountHolder || profile.bankName || profile.iban || profile.swiftBic)) {
      const bank = [
        profile.accountHolder,
        profile.bankName ? `Bank: ${profile.bankName}` : null,
        profile.swiftBic ? `SWIFT/BIC: ${profile.swiftBic}` : null,
        profile.iban ? `IBAN: ${profile.iban}` : null,
      ].filter(Boolean) as string[];
      ensure(bank.length * 13 + 12);
      for (const b of bank) { text(b, MARGIN, y, 9); y -= 13; }
      y -= 10;
    }

    // ── line-item table ──
    const hasDate = invoice.lines.some((l) => !!l.date);
    const COL_AMT = right, COL_VAT = right - 60, COL_PRICE = right - 120, COL_QTY = right - 195, COL_DATE = right - 250;
    const descRight = (hasDate ? COL_DATE : COL_QTY) - 70;
    hline(y); y -= 14;
    text('DESCRIPTION', MARGIN, y, 8, bold, MUTED);
    if (hasDate) textRight('DATE', COL_DATE, y, 8, bold, MUTED);
    textRight('QTY', COL_QTY, y, 8, bold, MUTED);
    textRight('UNIT PRICE', COL_PRICE, y, 8, bold, MUTED);
    textRight('VAT %', COL_VAT, y, 8, bold, MUTED);
    textRight('AMOUNT', COL_AMT, y, 8, bold, MUTED);
    y -= 8; hline(y); y -= 16;

    for (const l of invoice.lines) {
      ensure(18);
      text(fit(l.description, font, 10, descRight - MARGIN), MARGIN, y, 10);
      if (hasDate && l.date) textRight(fmtDate(l.date), COL_DATE, y, 9, font);
      textRight(String(l.quantity), COL_QTY, y, 10);
      textRight(money(l.unitPriceMinor, invoice.currency), COL_PRICE, y, 10);
      textRight(`${l.taxRatePercent ?? 0}%`, COL_VAT, y, 10);
      textRight(money(l.amountMinor, invoice.currency), COL_AMT, y, 10);
      y -= 20;
    }

    // ── totals (right-aligned block) ──
    ensure(96);
    y -= 6; hline(y); y -= 18;
    const totalRow = (label: string, value: number, strong = false) => {
      const f = strong ? bold : font;
      textRight(label, COL_PRICE, y, strong ? 11 : 10, f, strong ? INK : MUTED);
      textRight(money(value, invoice.currency), COL_AMT, y, strong ? 11 : 10, f);
      y -= strong ? 20 : 16;
    };
    totalRow('Subtotal', invoice.subtotalMinor);
    totalRow('Tax', invoice.taxTotalMinor);
    if (invoice.discountMinor > 0) totalRow('Discount', -invoice.discountMinor);
    totalRow('Total', invoice.totalMinor, true);
    if (invoice.amountPaidMinor > 0) { totalRow('Paid', -invoice.amountPaidMinor); totalRow('Balance due', invoice.balanceDueMinor, true); }

    // ── payment terms ──
    if (invoice.terms) {
      ensure(24); y -= 4;
      text('Payment terms:', MARGIN, y, 9, bold);
      text(invoice.terms, MARGIN + 92, y, 9, font, MUTED);
      y -= 16;
    }

    // ── notes ──
    if (invoice.notes) {
      ensure(40); y -= 8;
      text('Notes', MARGIN, y, 8, bold, MUTED); y -= 14;
      for (const ln of wrap(invoice.notes, 95)) { ensure(14); text(ln, MARGIN, y, 9, font, MUTED); y -= 12; }
    }

    drawFooter(page, font, bold, profile);
    const bytes = await doc.save();
    const safeNum = (invoice.number ?? `draft-${invoice.id.slice(0, 8)}`).replace(/[^A-Za-z0-9._-]/g, '_');
    return { bytes, mimeType: 'application/pdf', filename: `${safeNum}.pdf` };
  }
}

function wrap(s: string, width: number): string[] {
  const words = s.split(/\s+/); const out: string[] = []; let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > width) { if (line) out.push(line); line = w; } else { line = (line + ' ' + w).trim(); }
  }
  if (line) out.push(line);
  return out.slice(0, 8);
}

/** The footer: the seller's legal name + address + company number (centered) when a profile is set;
 *  the neutral "Generated by Nomik" otherwise. */
function drawFooter(page: PDFPage, font: PDFFont, bold: PDFFont, profile: CompanyProfile | null): void {
  const cx = A4[0] / 2;
  const center = (s: string, yy: number, size: number, f: PDFFont) =>
    page.drawText(s, { x: cx - f.widthOfTextAtSize(s, size) / 2, y: yy, size, font: f, color: MUTED });
  const sub = [oneLineAddr(profile?.address), profile?.registrationNumber ? `Company number: ${profile.registrationNumber}` : '']
    .filter(Boolean).join('   ·   ');
  if (profile && (profile.legalName || sub)) {
    if (profile.legalName) center(profile.legalName, MARGIN - 6, 8, bold);
    if (sub) center(sub, MARGIN - 16, 7, font);
  } else {
    page.drawText('Generated by Nomik', { x: MARGIN, y: MARGIN - 12, size: 7, font, color: MUTED });
  }
}
