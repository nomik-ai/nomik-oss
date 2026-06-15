// Extraction pipeline — main-content FIRST (strip boilerplate), then either token-aware markdown
// (no query) or query-relevant cited spans (query). ALL in-process Node — @mozilla/readability +
// linkedom + Turndown for HTML, unpdf for PDF, hand-rolled BM25 for relevance ranking. Chunk the
// CLEAN content, never the raw DOM. See AGNOSTIC-WEB-TOOLS-SPEC.md §6.4.
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { extractText, getDocumentProxy } from 'unpdf';
import { estimateTokens, sliceToTokenBudget, sliceGraphemes, words } from '@nomik/text';
import type { CitedSpan, WebFetchResult } from './types';

// Script-aware token estimate + grapheme-safe, token-budget truncation (@nomik/text): English is
// byte-identical to the old chars/4, but a CJK page is neither under-counted nor cut mid-character.
const tokens = (s: string): number => estimateTokens(s);
const clampTokens = (s: string, maxTokens: number): string =>
  sliceToTokenBudget(s, maxTokens, '\n\n…[truncated]');

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });

// `markdown` is the returned content (links preserved); `text` is the clean PLAIN-text rendering
// (Readability's textContent) used for CITATIONS — so quoted spans carry no markdown/link syntax.
interface Extracted { title?: string; markdown: string; text: string }

async function mainContent(url: string, html: string): Promise<Extracted> {
  const { document } = parseHTML(html);
  let title: string | undefined;
  let contentHtml = '';
  let text = '';
  try {
    // Readability mutates the document; pass it directly (linkedom's document is compatible).
    // Cast through any — the worker has no DOM lib, and linkedom's Document is structurally close.
    const article = new Readability(document as any).parse();
    title = article?.title ?? undefined;
    contentHtml = article?.content ?? '';
    text = article?.textContent ?? '';
  } catch {
    contentHtml = '';
  }
  // Fallback when Readability finds nothing (SPA shell, odd markup): take the <body>.
  if (!contentHtml || contentHtml.length < 200) {
    title = title || document.title || undefined;
    contentHtml = document.body?.innerHTML ?? html;
    text = document.body?.textContent ?? '';
  }
  return { title, markdown: turndown.turndown(contentHtml).trim(), text: text.replace(/\s+\n/g, '\n').trim() };
}

async function extractPdf(bytes: Buffer): Promise<Extracted> {
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(pdf, { mergePages: true });
  const md = (Array.isArray(text) ? text.join('\n\n') : text).trim();
  return { title: undefined, markdown: md, text: md }; // PDF text is already plain
}

interface Chunk { text: string; start: number; end: number }

// Paragraph-ish chunks targeting ~512 tokens, tracking offsets back into the source markdown.
function chunk(md: string, targetTokens = 512): Chunk[] {
  const paras = md.split(/\n{2,}/);
  const out: Chunk[] = [];
  let buf = '';
  let bufStart = 0;
  let cursor = 0;
  for (const p of paras) {
    const at = md.indexOf(p, cursor);
    const start = at >= 0 ? at : cursor;
    cursor = start + p.length;
    if (!buf) bufStart = start;
    buf = buf ? `${buf}\n\n${p}` : p;
    if (tokens(buf) >= targetTokens) {
      out.push({ text: buf, start: bufStart, end: cursor });
      buf = '';
    }
  }
  if (buf.trim()) out.push({ text: buf, start: bufStart, end: cursor });
  return out;
}

const STOP = new Set(['the', 'a', 'an', 'of', 'to', 'in', 'is', 'and', 'or', 'for', 'on', 'with', 'as', 'at', 'by', 'be']);
// English path UNCHANGED (BM25 ranking byte-identical): ASCII terms, ≥2 chars, STOP-filtered. Non-Latin
// scripts emit zero ASCII terms, so a CJK page/query ranked nothing — segment them and add the non-ASCII
// words so BM25 + cited-span selection work multilingually too.
const terms = (s: string): string[] => {
  const lower = s.toLowerCase();
  const ascii = (lower.match(/[a-z0-9]+/g) ?? []).filter((t) => t.length > 1 && !STOP.has(t));
  const nonAscii = /\P{ASCII}/u.test(s) ? words(lower).filter((w) => /\P{ASCII}/u.test(w)) : [];
  return [...ascii, ...nonAscii];
};

// Clean a quoted span. Citations are taken from PLAIN text, so this is mostly whitespace + footnote
// numbers; the markdown strips are a safety net for the Jina/markdown path.
const cleanSpan = (s: string): string =>
  s.replace(/\[\s*\\?\[\d+\\?\]\s*\]\([^)]*\)/g, '') // escaped footnote refs e.g. [\[1\]](cite note-…)
    .replace(/\[\d+\]\([^)]*\)/g, '')               // markdown footnote refs e.g. [1](…)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')            // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')         // links (incl. empty-text [](url)) → link text
    .replace(/\[\d+\]/g, '')                          // plain-text footnote numbers e.g. [24][25]
    .replace(/[#*`_>]/g, ' ')                         // md punctuation
    .replace(/\s+/g, ' ').trim();

// Sentence-precise cited spans (SOTA cited_text): from the top-ranked chunks, pick the SENTENCES that
// best match the query (term overlap, length-normalized), cleaned + deduped, with offsets into the
// markdown. Beats returning a 150-char chunk prefix — the quote is the exact grounding sentence.
function topSentences(query: string, chunks: Array<{ text: string; start: number }>, md: string, k: number): CitedSpan[] {
  const qset = new Set(terms(query));
  if (!qset.size) return [];
  const cands: Array<{ text: string; score: number; start: number }> = [];
  for (const c of chunks.slice(0, 4)) {
    for (const raw of c.text.split(/(?<=[.!?])\s+/)) {
      const s = raw.trim();
      if (s.length < 30 || s.length > 400) continue; // skip fragments + run-on/list blobs
      const st = terms(s);
      // Score by DISTINCT query-term coverage (primary) with a small density tiebreak. Coverage beats
      // density so a sentence answering MORE of the query outranks a short title hitting one term.
      const distinct = new Set(st.filter((t) => qset.has(t))).size;
      if (!distinct) continue;
      const density = st.filter((t) => qset.has(t)).length / Math.sqrt(st.length || 1);
      cands.push({ text: s, score: distinct * 10 + density, start: md.indexOf(s) });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  const out: CitedSpan[] = [];
  const seen = new Set<string>();
  for (const c of cands) {
    const text = sliceGraphemes(cleanSpan(c.text), 200);
    const key = text.slice(0, 60).toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(c.start >= 0 ? { text, startChar: c.start, endChar: c.start + c.text.length } : { text });
    if (out.length >= k) break;
  }
  return out;
}

// Hand-rolled BM25 over the chunk set — zero model, zero heavy dep. (Embedding rerank via
// transformers.js is the documented upgrade; BM25 is genuinely strong for query-anchored span
// selection.) Returns chunks sorted by descending relevance with their score attached.
function bm25(query: string, chunks: Chunk[]): Array<Chunk & { score: number }> {
  const k1 = 1.5;
  const b = 0.75;
  const docs = chunks.map((c) => terms(c.text));
  const avgLen = docs.reduce((n, d) => n + d.length, 0) / (docs.length || 1);
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const N = docs.length;
  const qTerms = [...new Set(terms(query))];
  return chunks
    .map((c, i) => {
      const d = docs[i];
      const tf = new Map<string, number>();
      for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1);
      let score = 0;
      for (const qt of qTerms) {
        const n = df.get(qt) ?? 0;
        if (!n) continue;
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        const f = tf.get(qt) ?? 0;
        score += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * (d.length / (avgLen || 1))));
      }
      return { ...c, score };
    })
    .sort((x, y) => y.score - x.score);
}

export async function extract(
  url: string,
  bytes: Buffer,
  contentType: string,
  opts: { query?: string; maxTokens: number },
): Promise<WebFetchResult> {
  const md = bytes.toString('utf8').trim();
  const { title, markdown, text } = contentType.includes('pdf')
    ? await extractPdf(bytes)
    : contentType.includes('markdown')
      ? { title: undefined, markdown: md, text: md } // already clean (e.g. Jina)
      : await mainContent(url, bytes.toString('utf8'));

  if (!opts.query) {
    return { url, title, content: clampTokens(markdown, opts.maxTokens), provider: 'readability', truncated: tokens(markdown) > opts.maxTokens };
  }

  const chunks = chunk(markdown);
  if (chunks.length === 0) {
    return { url, title, content: '', provider: 'readability', truncated: false };
  }
  const ranked = bm25(opts.query, chunks).filter((c) => c.score > 0).slice(0, 8);
  const top = ranked.length ? ranked : [{ ...chunks[0], score: 0 }];
  // Citations come from the PLAIN text (Readability textContent) — no markdown/link syntax to scrub,
  // so quoted spans are pristine prose. Strip plain-text footnote numbers ([24]) FIRST so they don't
  // glue adjacent sentences together at the splitter (`testing.[24] In…` → two sentences, not one).
  const citeBody = (text || markdown).replace(/\[\d+\](?!\()/g, '');
  let citations: CitedSpan[] = topSentences(opts.query, chunk(citeBody), citeBody, 3);
  if (!citations.length) citations = [{ text: sliceGraphemes(cleanSpan(top[0].text), 150), startChar: top[0].start, endChar: top[0].end }];
  const content = clampTokens(top.map((c) => c.text).join('\n\n…\n\n'), opts.maxTokens);
  return { url, title, content, citations, provider: 'readability', truncated: top.length < chunks.length };
}
