// Script & language detection — cheap, zero-dep, Unicode-range based.
//
// Script detection is sufficient for EVERY language-aware decision in the runtime:
// choosing a Postgres FTS regconfig, deciding "is this CJK so skip the English tokenizer",
// rendering direction (RTL), and weighting token estimates. A full language-ID library
// (franc/CLD3) is intentionally NOT used — we only need the writing system, not the ISO-639
// language name. See docs/specs/MULTILINGUAL-ROBUSTNESS.md §3.3 (Decision D4).

/** A writing system bucket. Granular enough to drive every decision; `cjk` groups Han + Kana
 *  (Hangul is split out because it tokenizes slightly heavier). `other` = symbols/emoji/unmatched
 *  non-Latin; `unknown` = no letters at all (e.g. digits/punctuation only). */
export type Script =
  | 'latin' | 'greek' | 'cyrillic' | 'hebrew' | 'arabic'
  | 'devanagari' | 'thai' | 'hangul' | 'cjk' | 'emoji' | 'other' | 'unknown';

/** Classify a single Unicode code point into a {@link Script}. Hot path (called per char by the
 *  token estimator) — pure numeric range checks, no regex. ASCII/Latin/Latin-Extended (incl.
 *  digits, punctuation, whitespace) all map to `latin` so the all-Latin path weighs exactly like
 *  the legacy chars/4 estimate (English parity). */
export function scriptOf(cp: number): Script {
  // Latin & common (ASCII + Latin-1 + Latin Extended A/B + IPA) — the default bucket.
  if (cp <= 0x024f) return 'latin';
  if (cp >= 0x0370 && cp <= 0x03ff) return 'greek';
  if ((cp >= 0x0400 && cp <= 0x04ff) || (cp >= 0x0500 && cp <= 0x052f)) return 'cyrillic';
  if (cp >= 0x0590 && cp <= 0x05ff) return 'hebrew';
  if ((cp >= 0x0600 && cp <= 0x06ff) || (cp >= 0x0750 && cp <= 0x077f) || (cp >= 0x08a0 && cp <= 0x08ff)) return 'arabic';
  if (cp >= 0x0900 && cp <= 0x097f) return 'devanagari';
  if (cp >= 0x0e00 && cp <= 0x0e7f) return 'thai';
  // Hangul: Jamo, compatibility Jamo, syllables.
  if ((cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0x3130 && cp <= 0x318f) || (cp >= 0xac00 && cp <= 0xd7af)) return 'hangul';
  // CJK: symbols/punct, Hiragana, Katakana, Unified Ideographs + Ext-A, compatibility ideographs, and
  // the Supplementary/Tertiary Ideographic Planes (0x20000–0x3FFFF = all Ext-B…I + compat — future-proof).
  if (
    (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0x3040 && cp <= 0x309f) || (cp >= 0x30a0 && cp <= 0x30ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x3ffff)
  ) return 'cjk';
  // Emoji & pictographic symbols (SMP pictographs incl. flags/regional-indicators, dingbats, misc
  // symbols, arrows).
  if (
    (cp >= 0x1f000 && cp <= 0x1faff) ||
    (cp >= 0x2600 && cp <= 0x27bf) || (cp >= 0x2b00 && cp <= 0x2bff) || (cp >= 0x2190 && cp <= 0x21ff)
  ) return 'emoji';
  return 'other';
}

// Hoisted: a regex literal re-tested per character; compile it once.
const LETTER = /\p{L}/u;

/** The dominant writing system of `s`, counting LETTERS only (punctuation/digits/whitespace
 *  ignored), so "hello, 世界!" weighs the words not the comma. Returns `unknown` when there are no
 *  letters. */
export function dominantScript(s: string): Script {
  const counts = new Map<Script, number>();
  for (const ch of s) {
    if (!LETTER.test(ch)) continue; // letters only
    const sc = scriptOf(ch.codePointAt(0) ?? 0);
    counts.set(sc, (counts.get(sc) ?? 0) + 1);
  }
  let best: Script = 'unknown';
  let bestN = 0;
  for (const [sc, n] of counts) {
    if (n > bestN) {
      best = sc;
      bestN = n;
    }
  }
  return best;
}

/** True when the text is dominantly right-to-left (Arabic/Hebrew) — drives `dir="auto"`/`rtl`. */
export function isRTL(s: string): boolean {
  const d = dominantScript(s);
  return d === 'arabic' || d === 'hebrew';
}

/** The Postgres text-search `regconfig` to use for `s`. Latin (and no-letter) text gets the
 *  English stemmer it has today; everything else gets `simple` (lowercase only, no English
 *  stemming/stopwords that would mangle it). CJK lexical retrieval should use the embedder's
 *  sparse leg, not FTS — see spec §5.B / REFACTOR-4. */
export function ftsConfig(s: string): 'english' | 'simple' {
  const d = dominantScript(s);
  return d === 'latin' || d === 'unknown' ? 'english' : 'simple';
}
