// 🟡 INFRASTRUCTURE LAYER — INVOICING ENGINE: compose a Factur-X PDF/A-3b (branded PDF + embedded CII XML).
//
// Renders the human-readable PDF (PdfRenderer — already embeds fonts), embeds the EN-16931 CII XML as the
// `factur-x.xml` associated file, and hardens the document to PDF/A-3b (OutputIntent + XMP + /AF + doc id)
// via pdfA.ts. The output is a single PDF that is both human-readable and machine-processable by any
// Factur-X / EN-16931 reader. Saved without object streams (broadest PDF/A tool compatibility).
// The final veraPDF/Schematron validation is the external gate — see INVOICING-ENGINE-SPEC §16.

import { PDFDocument } from 'pdf-lib';
import type { PdfRenderer, EInvoiceFormatter, RenderedDocument } from '../domain/ports';
import type { Invoice } from '../domain/types';
import { type CompanyProfile, profileToSeller } from '../domain/companyProfile';
import { applyFacturXPdfA3b } from './pdfA';

export class FacturXRenderer {
  constructor(private readonly pdf: PdfRenderer, private readonly formatter: EInvoiceFormatter) {}

  async render(invoice: Invoice, profile?: CompanyProfile | null): Promise<RenderedDocument> {
    const base = await this.pdf.renderInvoice(invoice, profile); // embedded-font A4 PDF, branded
    const { xml } = await this.formatter.format(invoice, profileToSeller(profile ?? null));
    const doc = await PDFDocument.load(base.bytes);
    applyFacturXPdfA3b(doc, { invoiceId: invoice.id, invoiceNumber: invoice.number ?? 'DRAFT', xml });
    const bytes = await doc.save({ useObjectStreams: false });
    const stem = base.filename.replace(/\.pdf$/i, '');
    return { bytes, mimeType: 'application/pdf', filename: `${stem}.facturx.pdf` };
  }
}
