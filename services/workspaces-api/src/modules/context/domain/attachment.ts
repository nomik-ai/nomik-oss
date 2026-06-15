// 🟢 DOMAIN LAYER — P3/G attachments as first-class. The artifacts of a working life — invoices, contracts,
// statements, IDs — arrive as attachments the scan used to discard. This layer is PURE: classify a document
// by EVIDENCE (mime is the strong, language-independent signal; the filename word is a weak fallback),
// extract the structural facts that move the picture (money amounts + dates + reference numbers), and decide
// its sensitivity. No I/O, no model — the parse (bytes→text) is infrastructure; the meaning is comprehension.

import { extractAmounts } from './senderSignals';
import type { SweepSensitivity } from './sweep';

export type DocumentKind = 'invoice' | 'contract' | 'quote' | 'statement' | 'receipt' | 'report' | 'id' | 'image' | 'sheet' | 'other';

export interface AttachmentMeta {
  attachmentId: string;
  filename: string;
  mimeType: string;
  size: number;
}

export interface DocFacts {
  amounts: string[]; // normalized money tokens ("4800eur") — the REAL source of the money layer
  dates: string[];   // ISO / numeric dates found in the document (due dates, expiry)
  refs: string[];    // invoice / reference numbers (INV-1042, #1042, Facture 2026-001)
}

// Filename word hints — the WEAK fallback (mime is the strong signal). Multilingual, DATA not prose; a hit
// only refines a generic mime (application/pdf) into a kind. Order matters: most specific first.
const FILENAME_KIND: Array<[RegExp, DocumentKind]> = [
  [/\b(invoice|facture|rechnung|fattura|factura|faktura)\b|\binv[-_ ]?\d/i, 'invoice'],
  [/\b(contract|contrat|vertrag|contrato|bail|lease|agreement|nda)\b/i, 'contract'],
  [/\b(statement|relev[ée]|kontoauszug|estratto)\b/i, 'statement'],
  [/\b(receipt|re[çc]u|quittung|ricevuta|recibo)\b/i, 'receipt'],
  [/\b(quote|devis|angebot|preventivo|presupuesto|estimate)\b/i, 'quote'],
  [/\b(passport|passeport|reisepass|id[-_ ]?card|carte[-_ ]?identit|cni|permis|license|licence)\b/i, 'id'],
  [/\b(report|rapport|bericht|relazione)\b/i, 'report'],
];

const SHEET_MIME = /spreadsheet|csv|excel|ms-excel|officedocument\.spreadsheet/i;

/** Classify an attachment into a document kind — mime first (language-independent), filename word as a weak
 *  refiner of a generic PDF/binary. An image is `image`; a spreadsheet/csv is `sheet`. */
export function classifyDocument(filename: string, mimeType: string): DocumentKind {
  const mt = (mimeType || '').toLowerCase();
  if (mt.startsWith('image/')) return 'image';
  if (SHEET_MIME.test(mt) || /\.(csv|tsv|xlsx?|ods)$/i.test(filename)) return 'sheet';
  for (const [re, kind] of FILENAME_KIND) if (re.test(filename)) return kind;
  return mt.includes('pdf') || /\.pdf$/i.test(filename) ? 'report' : 'other';
}

const DATE_RE = /\b(\d{4}-\d{2}-\d{2}|\d{1,2}[/.]\d{1,2}[/.]\d{2,4})\b/g;
const REF_RE = /\b(?:inv|invoice|facture|fact|ref|n[°o])[-_ .#]*([a-z]?\d[\d-]{2,})\b|#(\d{3,})\b/gi;

/** Extract the structural facts a document carries — the REAL, reliable source of the money + deadline +
 *  urgency layers (an invoice PDF, not a subject-word guess). Pure; reuses the language-agnostic money parser. */
export function extractDocFacts(text: string): DocFacts {
  const amounts = [...new Set(extractAmounts(text || ''))];
  const dates = [...new Set([...(text || '').matchAll(DATE_RE)].map((m) => m[1]))].slice(0, 12);
  const refs = [...new Set([...(text || '').matchAll(REF_RE)].map((m) => (m[1] || m[2] || '').trim()).filter(Boolean))].slice(0, 8);
  return { amounts, dates, refs };
}

/** A document's sensitivity tier (D5 — uncertain → stricter). An ID/medical doc is owner-only (§10.4-a);
 *  an invoice/statement/receipt is financial; everything else normal. Over-flagging is the safe error. */
export function documentSensitivity(kind: DocumentKind): SweepSensitivity {
  if (kind === 'id') return 'sensitive';
  if (kind === 'invoice' || kind === 'statement' || kind === 'receipt' || kind === 'quote') return 'financial';
  return 'normal';
}

const MAX_PARSE_BYTES = 8 * 1024 * 1024; // 8 MB — skip the giant attachment (stay lean; bound the parse)

/** Is this attachment worth fetching + parsing? PDFs + text/csv/html are parseable in-repo (unpdf + native);
 *  images need OCR (deferred — no in-repo OCR), so they become a `document` node WITHOUT extracted text. */
export function isParseable(a: AttachmentMeta): boolean {
  const mt = a.mimeType.toLowerCase();
  return a.size > 0 && a.size <= MAX_PARSE_BYTES && (mt.includes('pdf') || mt.startsWith('text/') || SHEET_MIME.test(mt));
}
