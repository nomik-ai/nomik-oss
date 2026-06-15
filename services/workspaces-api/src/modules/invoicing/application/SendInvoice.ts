// 🔵 APPLICATION LAYER — INVOICING ENGINE P2: send a finalized invoice (INVOICING-ENGINE-SPEC P2).
//
// Renders the branded PDF and emails it through the EmailProvider port (wired to PlatformEmailProvider,
// which delegates to @nomik/platform's shared sender → Resend when configured, else dev-console), then
// marks the invoice sent. A draft/void invoice is rejected (finalize first). The agent-initiated send +
// the `outbound` approval gate are a later increment; a human send through the UI is self-authorizing.

import type { InvoicingRepository } from '../domain/InvoicingRepository';
import type { PdfRenderer, EmailProvider } from '../domain/ports';
import { InvoiceNotFoundError, InvalidInvoiceTransitionError, type Invoice } from '../domain/types';

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export class SendInvoice {
  constructor(
    private readonly repo: InvoicingRepository,
    private readonly pdf: PdfRenderer,
    private readonly email: EmailProvider,
  ) {}

  async execute(invoiceId: string, input: { to: string }, principalId: string | null = null): Promise<Invoice> {
    if (!input.to || !EMAIL_RE.test(input.to)) throw new Error('invalid send — a recipient email is required');
    const invoice = await this.repo.getInvoice(invoiceId);
    if (!invoice) throw new InvoiceNotFoundError(invoiceId);
    if (invoice.status === 'draft' || invoice.status === 'void') {
      throw new InvalidInvoiceTransitionError(invoiceId, invoice.status, 'send');
    }
    const profile = await this.repo.getCompanyProfile();
    const doc = await this.pdf.renderInvoice(invoice, profile);
    const label = invoice.number ?? 'draft';
    await this.email.send({
      to: input.to,
      subject: `Invoice ${label}`,
      html: `<p>Hi,</p><p>Please find invoice <strong>${label}</strong> attached.</p>`,
      attachments: [doc],
    });
    // getInvoice resolved the (possibly number-shaped) input to the canonical id — reuse it so markSent
    // never re-runs the lookup and can't drift from the row we just rendered + emailed.
    return this.repo.markSent(invoice.id, { sentAt: new Date().toISOString(), principalId });
  }
}
