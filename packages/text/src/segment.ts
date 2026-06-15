// Unicode-correct segmentation built on Intl.Segmenter (Node 20+ full-ICU, all modern browsers).
//
// This is the ONLY sanctioned way to split or shorten human/agent text. It replaces:
//   • `.split(' ')` / `.split(/\s+/)` / `[a-z]+` tokenization  → words()       (CJK/Thai aware)
//   • `.slice(0,n)` / `.substring(0,n)` on displayed text       → sliceGraphemes() (no mojibake)
// For ASCII input every function is byte-identical to the naive code-unit version (parity).
// See docs/specs/MULTILINGUAL-ROBUSTNESS.md §3.1.

type Granularity = 'grapheme' | 'word' | 'sentence';

// Intl.Segmenter construction is the only real cost — cache one per (locale, granularity).
const cache = new Map<string, Intl.Segmenter>();
function segmenter(locale: string | undefined, granularity: Granularity): Intl.Segmenter {
  const key = `${locale ?? ''}:${granularity}`;
  let s = cache.get(key);
  if (!s) {
    s = new Intl.Segmenter(locale, { granularity });
    cache.set(key, s);
  }
  return s;
}

/** Split into user-perceived characters (grapheme clusters): emoji ZWJ sequences, combining
 *  marks, and surrogate pairs each stay whole. */
export function graphemes(s: string): string[] {
  if (!s) return [];
  const out: string[] = [];
  for (const { segment } of segmenter(undefined, 'grapheme').segment(s)) out.push(segment);
  return out;
}

/** Word-like segments only (drops whitespace/punctuation runs). Correct for spaceless scripts
 *  (Chinese/Japanese/Thai) via ICU dictionaries — pass the user's `locale` for best results. */
export function words(s: string, locale?: string): string[] {
  if (!s) return [];
  const out: string[] = [];
  for (const seg of segmenter(locale, 'word').segment(s)) {
    if (seg.isWordLike) out.push(seg.segment);
  }
  return out;
}

/** Number of words (segment-based) — correct for scripts without inter-word spaces. */
export function countWords(s: string, locale?: string): number {
  return words(s, locale).length;
}

/** Sentence segments. Handles CJK terminators (。！？) and Latin (. ! ? …) per UAX #29. */
export function sentences(s: string, locale?: string): string[] {
  if (!s) return [];
  const out: string[] = [];
  for (const { segment } of segmenter(locale, 'sentence').segment(s)) out.push(segment);
  return out;
}

/** First `max` grapheme clusters of `s` — NEVER splits a glyph. For ASCII this equals
 *  `s.slice(0, max)` exactly. `max <= 0` ⇒ ''. */
export function sliceGraphemes(s: string, max: number): string {
  if (max <= 0) return '';
  if (!s) return s;
  // A string of length ≤ max code units cannot contain more than max graphemes — cheap parity path.
  if (s.length <= max) return s;
  let out = '';
  let n = 0;
  for (const { segment } of segmenter(undefined, 'grapheme').segment(s)) {
    if (n >= max) break;
    out += segment;
    n++;
  }
  return out;
}

/** Like {@link sliceGraphemes} but appends `ellipsis` only when the string was actually cut.
 *  When `s` already fits in `max` graphemes it is returned unchanged. */
export function truncateGraphemes(s: string, max: number, ellipsis = '…'): string {
  if (max <= 0) return '';
  if (!s || s.length <= max) return s; // length ≤ max ⇒ ≤ max graphemes ⇒ no cut
  const head = sliceGraphemes(s, max);
  // Only add the ellipsis if we genuinely dropped content (head shorter than the source).
  return head.length < s.length ? head + ellipsis : head;
}
