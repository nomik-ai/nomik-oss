// Read tool — in-process filesystem read. The CLI replacement for `Read`.
// Output format matches what the Claude CLI emits: line-numbered text with the format
// `<5-space-padded line number><tab><line text>`, so models trained on the CLI's transcripts
// see byte-identical input shape.
//
// D-HEAL-17 — DOCUMENTS read as TEXT in one call. PDFs/e-books are extracted via PyMuPDF (`fitz`,
// pre-installed in the sandbox image — infra/docker/Dockerfile.sandbox) instead of returning
// binary garbage. Before this, an agent handed a `/workspace/.../deck.pdf` fumbled 6 calls
// (try pdfplumber → fail → try fitz → fail → pip install → read). Now: one `Read`. The tool's
// DESCRIPTION advertises this so the model reaches for Read, not ad-hoc Python.

import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { extname } from 'node:path';
import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult, textResult } from './types';
import { resolveJailedPath, JailEscapeError } from './jail';

const execFileP = promisify(execFile);

/** Hard cap on file size we'll read in one call (text files only). Larger files: model should request
 *  a range (offset/limit) or use Glob+Grep to narrow first. Matches the CLI's ~2000-line default page. */
const MAX_BYTES_DEFAULT = 256 * 1024;  // 256 KB

// Document formats PyMuPDF can extract text from. The model just Reads the path; we extract.
const DOC_EXT = new Set(['.pdf', '.epub', '.xps', '.fb2', '.cbz', '.mobi']);

interface ReadInput {
  file_path: string;
  /** 1-indexed starting line. Default: 1. */
  offset?: number;
  /** Number of lines to read. Default: 2000 (matches CLI). */
  limit?: number;
}

/** Extract a document's text via PyMuPDF (pre-installed). Throws with actionable guidance if the
 *  extractor is missing (so the agent gets a clear next step instead of a binary dump). */
async function extractDocText(abs: string): Promise<string> {
  const script = 'import sys,fitz\nd=fitz.open(sys.argv[1])\nprint(chr(10).join((p.get_text() or "") for p in d))';
  try {
    const { stdout } = await execFileP('python3', ['-c', script, abs], { maxBuffer: 24 * 1024 * 1024, timeout: 45_000 });
    if (!stdout.trim()) return '[document has no extractable text — it is likely scanned images; OCR is not available in this sandbox]';
    return stdout;
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    throw new Error(`document text-extraction failed via PyMuPDF (it is pre-installed; if missing run \`pip install pymupdf\`). ${m}`);
  }
}

export const ReadTool: Tool = {
  name: 'Read',  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: [
    'Read a file from the local filesystem. Returns text with line numbers in the format',
    '`<line-number>\\t<line>`. Use offset+limit to page large files (default: first 2000 lines).',
    'PDFs and e-books (.pdf, .epub, .xps, .fb2, .cbz, .mobi) are AUTOMATICALLY extracted to text —',
    'just Read them by path; do NOT write your own pdf/python extraction. For images or other binary',
    'types, use Bash with file-type tooling. file_path must be absolute OR relative to the working dir.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      file_path: { type: 'string', description: 'Absolute path or relative-to-cwd path' },
      offset: { type: 'integer', minimum: 1, description: '1-indexed start line; default 1' },
      limit: { type: 'integer', minimum: 1, description: 'Number of lines to read; default 2000' },
    },
    required: ['file_path'],
  },
  async execute(rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as ReadInput;
    if (!input?.file_path) return errorResult('Read: file_path is required');

    let abs: string;
    try {
      abs = await resolveJailedPath(input.file_path, ctx.cwd);
    } catch (err) {
      if (err instanceof JailEscapeError) return errorResult(`Read: ${err.message}`);
      throw err;
    }
    const ext = extname(abs).toLowerCase();

    let raw: string;
    try {
      if (DOC_EXT.has(ext)) {
        // D-HEAL-17: extract document text (no byte cap — the extracted TEXT is paged by lines below).
        raw = await extractDocText(abs);
      } else {
        const buf = await readFile(abs);
        if (buf.byteLength > MAX_BYTES_DEFAULT && !input.limit) {
          return errorResult(
            `Read: file is ${buf.byteLength} bytes (>${MAX_BYTES_DEFAULT}). Re-call with an explicit limit, or use Bash+head/grep to narrow.`,
          );
        }
        raw = buf.toString('utf8');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return errorResult(`Read: ${msg}`);
    }

    const lines = raw.split('\n');
    const offset = Math.max(1, input.offset ?? 1);
    const limit = Math.max(1, input.limit ?? 2000);
    const start = offset - 1;
    const end = Math.min(lines.length, start + limit);
    const slice = lines.slice(start, end);

    // CLI format: `<5-space-padded line number><tab><line text>`. Models trained on the CLI's
    // transcript see this exact shape — keep byte-identical for prompt-cache friendliness.
    const numbered = slice.map((line, idx) => `${String(offset + idx).padStart(5, ' ')}\t${line}`).join('\n');

    // Truncation marker — the model needs to know whether it saw the whole file or just a slice.
    const truncated = end < lines.length
      ? `\n\n[file has ${lines.length} lines total; showing lines ${offset}-${end}]`
      : '';

    return textResult(numbered + truncated);
  },
};
