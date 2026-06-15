// 🟣 MOCK — real-document fixture pool (loader + deterministic picker + byte reader).
//
// The pool is generated once by scripts/mock/generate-documents.mjs into
// services/workspaces-api/mock-documents/ (real PDFs / PNGs / XLSX / PPTX / CSV
// with true-to-life sizes) + a manifest.json. doc-bearing mock entities reference
// a pooled file via a `DocRef`; hundreds of records share ~dozens of files so
// "a lot of data" × "real size" stays ~140 MB, not GBs.
//
// This module does ZERO heavy work at import: it lazily reads manifest.json once
// and reads a fixture's bytes only on download. If the pool was never generated,
// it fails SOFT — picks still return a DocRef (so list data is rich) and only the
// byte read throws a clear `not_found`. Reachable only behind the MOCK gate.

import { readFileSync, existsSync, statSync } from 'fs';
import path from 'path';
import { liveEnv } from '../../../../infrastructure/config/environment';

export interface DocRef {
  readonly documentId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

interface ManifestEntry extends DocRef {
  readonly category: string;
  readonly title: string;
  // The document's REAL extracted/printed text — what `pdftotext`/OCR/transcription
  // would yield. The generator already knows it, so it's stored here (deterministic,
  // zero runtime libs). A doc-read returns THIS, not a base64 blob a text agent
  // cannot round-trip through Bash. Capped + flagged when the source is huge.
  readonly text?: string;
  readonly textTruncated?: boolean;
}

/** The fixtures live at the service root (cwd in dev/jest/prod), overridable for ops. */
function documentsDir(): string {
  const override = liveEnv.mockDocumentsDir();
  if (override) return override;
  const cwdDir = path.join(process.cwd(), 'mock-documents');
  if (existsSync(path.join(cwdDir, 'manifest.json'))) return cwdDir;
  // Fallback: resolve relative to this module (src or dist mirror the same depth).
  return path.resolve(__dirname, '../../../../../mock-documents');
}

let MANIFEST: ManifestEntry[] | null = null;
let BY_CATEGORY: Map<string, ManifestEntry[]> | null = null;
let BY_ID: Map<string, ManifestEntry> | null = null;

function load(): { all: ManifestEntry[]; byCat: Map<string, ManifestEntry[]>; byId: Map<string, ManifestEntry> } {
  if (MANIFEST && BY_CATEGORY && BY_ID) return { all: MANIFEST, byCat: BY_CATEGORY, byId: BY_ID };
  const file = path.join(documentsDir(), 'manifest.json');
  let entries: ManifestEntry[] = [];
  try {
    if (existsSync(file)) entries = JSON.parse(readFileSync(file, 'utf8')) as ManifestEntry[];
  } catch {
    entries = [];
  }
  const byCat = new Map<string, ManifestEntry[]>();
  const byId = new Map<string, ManifestEntry>();
  for (const e of entries) {
    if (!byCat.has(e.category)) byCat.set(e.category, []);
    byCat.get(e.category)!.push(e);
    byId.set(e.documentId, e);
  }
  MANIFEST = entries;
  BY_CATEGORY = byCat;
  BY_ID = byId;
  return { all: entries, byCat, byId };
}

/** Deterministically pick a pooled document of a category (cycles by `seq`).
 *  Fail-soft: returns a synthetic DocRef when the pool is empty/un-generated, so
 *  list data stays rich; only `getDocumentBytes` will then surface not_found. */
export function pickDocument(category: string, seq: number): DocRef {
  const { byCat } = load();
  const pool = byCat.get(category) ?? [];
  if (pool.length === 0) {
    const ext = category === 'spreadsheet' ? 'xlsx' : category === 'deck' ? 'pptx' : category === 'image' ? 'png' : 'pdf';
    return { documentId: `doc_${category}_missing`, filename: `${category}.${ext}`, mimeType: 'application/octet-stream', sizeBytes: 0 };
  }
  const e = pool[Math.abs(seq) % pool.length];
  return { documentId: e.documentId, filename: e.filename, mimeType: e.mimeType, sizeBytes: e.sizeBytes };
}

/** Resolve a documentId's metadata (or null if unknown). */
export function lookupDocument(documentId: string): DocRef | null {
  const { byId } = load();
  const e = byId.get(documentId);
  return e ? { documentId: e.documentId, filename: e.filename, mimeType: e.mimeType, sizeBytes: e.sizeBytes } : null;
}

/** The document's real extracted/printed TEXT (what a reader gets), or null if the
 *  doc has no text layer (e.g. a pure photo) / the pool was never generated. This is
 *  the load-bearing read path: a text agent reads this directly instead of trying to
 *  re-transcribe a base64 blob into a shell. `truncated` ⇒ only the head is returned. */
export function getDocumentText(documentId: string): { text: string; truncated: boolean } | null {
  const { byId } = load();
  const e = byId.get(documentId);
  return e && typeof e.text === 'string' ? { text: e.text, truncated: e.textTruncated === true } : null;
}

/** Read a pooled document's raw bytes. Throws `not_found` if missing/un-generated. */
export function getDocumentBytes(documentId: string): { buffer: Buffer; mimeType: string; filename: string; sizeBytes: number } {
  const { byId } = load();
  const e = byId.get(documentId);
  if (!e) throw new Error(`not_found: no document ${documentId}`);
  const file = path.join(documentsDir(), e.filename);
  if (!existsSync(file)) {
    throw new Error(`not_found: document ${documentId} (${e.filename}) not generated — run scripts/mock/generate-documents.mjs`);
  }
  const buffer = readFileSync(file);
  return { buffer, mimeType: e.mimeType, filename: e.filename, sizeBytes: statSync(file).size };
}

/** The dev-route URL the UI/human fetches raw bytes from (real size, no base64 inflation). */
export function documentUrl(workspaceId: string, documentId: string): string {
  return `/v1/workspaces/${workspaceId}/connectors/mock/document/${documentId}`;
}
