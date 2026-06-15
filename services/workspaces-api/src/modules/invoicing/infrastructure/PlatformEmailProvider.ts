// 🟡 INFRASTRUCTURE LAYER — INVOICING ENGINE P2: the real email transport behind the EmailProvider port.
//
// Bridges the invoicing EmailProvider port to @nomik/platform's ONE shared sender (sendEmail), so an
// invoice email goes out the same pipe as verify/invite mail: provider selection (EMAIL_PROVIDER =
// resend | dev-console), the from-address (EMAIL_FROM), and the suppression + idempotency hooks all
// apply here too, with the branded PDF carried as a base64 attachment. No second Resend client, no
// env-branching in the composition root — dev logs via DevConsoleProvider, prod sends via Resend when
// RESEND_API_KEY is set. A non-2xx from Resend throws (fail-loud), surfacing as a clean send error.

import { sendEmail } from '@nomik/platform';
import type { EmailProvider, OutboundEmail } from '../domain/ports';

/** html → plain-text body. sendEmail requires a non-empty text body for text-only clients; the invoice
 *  email body is a single short paragraph, so a tag-strip + whitespace-collapse yields a clean fallback. */
function htmlToText(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

export class PlatformEmailProvider implements EmailProvider {
  async send(message: OutboundEmail): Promise<{ id: string }> {
    await sendEmail({
      to: message.to,
      subject: message.subject,
      body: htmlToText(message.html) || message.subject,
      html: message.html,
      attachments: message.attachments?.map((a) => ({ filename: a.filename, content: a.bytes, contentType: a.mimeType })),
    });
    // The shared sender doesn't surface the provider message id, and the port's id is advisory (the
    // caller marks the invoice sent regardless), so a stable recipient-keyed handle is sufficient.
    return { id: `email:${message.to}` };
  }
}
