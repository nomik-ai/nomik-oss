// Script-aware token estimation — replaces the English-only `chars / 4` heuristic everywhere.
//
// "4 chars ≈ 1 token" is an English-prose constant. Verified per-char token cost is ~3–5× higher
// for CJK and up to ~10–15× for the worst scripts, so chars/4 UNDER-counts non-Latin 2–4× →
// silent context-window overflow (400 context_length_exceeded). This estimator weights each char
// by its script (conservative coefficients that err HIGH, so a budget check is fail-safe) and is
// byte-identical to chars/4 for all-Latin/ASCII input (English parity — Latin coeff = 0.25).
//
// It is the zero-dep, SYNCHRONOUS default. The {@link TokenCounter} seam lets a provider-exact
// tokenizer (tiktoken / DeepSeek tokenizer.json / Gemma SP / Anthropic count_tokens) plug in where
// precision is worth a dep/await. See docs/specs/MULTILINGUAL-ROBUSTNESS.md §3.2 / §2.2 (Decision D2).

import { scriptOf, type Script } from './language';
import { graphemes } from './segment';

// tokens-per-char, conservative (the densest value across tokenizer generations — see spec §2.2).
const WEIGHTS: Record<Script, number> = {
  latin: 0.25, // = chars/4 — preserves the existing English estimate exactly
  greek: 0.3,
  cyrillic: 0.55,
  arabic: 0.9,
  hebrew: 1.1,
  devanagari: 1.1,
  thai: 1.05,
  hangul: 1.1,
  cjk: 1.0,
  emoji: 1.2,
  other: 0.6,
  unknown: 0.25,
};

/** Raw (un-rounded) token weight of a string — the accumulation primitive. */
function weigh(s: string): number {
  let sum = 0;
  for (const ch of s) sum += WEIGHTS[scriptOf(ch.codePointAt(0) ?? 0)];
  return sum;
}

/** A pluggable exact token counter for a specific provider/model. Implementations may be sync
 *  (offline tokenizer) or expose `countAsync` (e.g. the Anthropic count_tokens API). */
export interface TokenCounter {
  count(text: string): number;
  countAsync?(text: string): Promise<number>;
}

/** Estimate the token count of a string or JSON-serializable value. Objects (incl. message arrays)
 *  are stringified first — byte-identical to the legacy `JSON.stringify(x).length / 4` on ASCII.
 *  Always rounds up. */
export function estimateTokens(input: string | object): number {
  const s = typeof input === 'string' ? input : (JSON.stringify(input) ?? '');
  return Math.ceil(weigh(s));
}

/** Truncate `s` to fit an estimated token budget, cutting on grapheme boundaries (no mojibake).
 *  Script-correct: a CJK string is cut far sooner than a Latin one of the same length. For ASCII
 *  this keeps `maxTokens * 4` characters, matching the legacy `s.slice(0, maxTokens * 4)`. */
export function sliceToTokenBudget(s: string, maxTokens: number, ellipsis = ''): string {
  if (maxTokens <= 0) return ellipsis;
  if (!s) return s;
  if (weigh(s) <= maxTokens) return s;
  let out = '';
  let tok = 0;
  // Iterate grapheme clusters so we never split a glyph (emoji ZWJ / combining marks stay whole);
  // accumulate raw (un-rounded) per-grapheme weight.
  for (const g of graphemes(s)) {
    const w = weigh(g);
    if (tok + w > maxTokens) break;
    out += g;
    tok += w;
  }
  return out + ellipsis;
}

/** Keep the first AND last halves of `s` within a token budget, replacing the dropped middle with
 *  `marker`. Grapheme-safe at both ends. Preserves the earliest and most-recent content of a long
 *  passage (e.g. a condensed-history anchor) instead of only the head. */
export function clampTokensMiddle(s: string, maxTokens: number, marker = '\n…\n'): string {
  if (maxTokens <= 0) return '';
  if (!s || weigh(s) <= maxTokens) return s;
  const half = maxTokens / 2;
  const gs = graphemes(s); // segment once; derive both ends from it
  // Head: forward until the half-budget is spent. `i` is where the head stops.
  let head = '';
  let ht = 0;
  let i = 0;
  for (; i < gs.length; i++) {
    const w = weigh(gs[i]!);
    if (ht + w > half) break;
    head += gs[i]!;
    ht += w;
  }
  // Tail: backward, never crossing into the head (`j >= i`), so the two ends can't overlap.
  let tail = '';
  let tt = 0;
  for (let j = gs.length - 1; j >= i; j--) {
    const w = weigh(gs[j]!);
    if (tt + w > half) break;
    tail = gs[j]! + tail;
    tt += w;
  }
  return head + marker + tail;
}
