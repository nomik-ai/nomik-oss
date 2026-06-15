// 🟡 INFRASTRUCTURE — P3/G document text extraction. Turns an attachment's bytes into text so the pure
// domain extractors (attachment.ts) can mine money / dates / refs. PDF via `unpdf` (already a workspaces-api
// dependency — serverless-friendly pdf.js, the battle-tested choice over a custom parser); text/csv natively;
// html via the existing distiller's HTML strip. Images need OCR (no in-repo OCR → returns '' for now, so an
// image still becomes a `document` node, just without extracted text). Bytes are transient — never stored.

import { extractText, getDocumentProxy } from 'unpdf';
import { distillBody } from '../domain/bodyDistill';

const SHEET_MIME = /spreadsheet|csv|excel|ms-excel|officedocument\.spreadsheet/i;

/** Extract text from an attachment's bytes (best-effort; '' when not text-extractable, e.g. an image). The
 *  text is capped — the document extractors only need the signal-bearing head (amounts/dates live early). */
export async function parseDocumentText(bytes: Uint8Array, mimeType: string, opts?: { cap?: number }): Promise<string> {
  const cap = opts?.cap ?? 20_000;
  const mt = (mimeType || '').toLowerCase();
  try {
    if (mt.includes('pdf')) {
      const pdf = await getDocumentProxy(bytes);
      const { text } = await extractText(pdf, { mergePages: true });
      const joined = Array.isArray(text) ? text.join('\n') : text;
      return joined.slice(0, cap);
    }
    if (mt.startsWith('text/html')) return distillBody(new TextDecoder().decode(bytes), { cap }).text;
    if (mt.startsWith('text/') || SHEET_MIME.test(mt)) return new TextDecoder().decode(bytes).slice(0, cap);
  } catch { /* unparseable / corrupt → no text (the document node still records the file) */ }
  return '';
}
