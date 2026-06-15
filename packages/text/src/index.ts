// @nomik/text — language-agnostic text primitives. See docs/specs/MULTILINGUAL-ROBUSTNESS.md.
//
// Three pure, zero-dep, isomorphic modules:
//   • segment  — Unicode-correct grapheme/word/sentence segmentation + grapheme-safe truncation
//   • tokens   — script-aware token estimation (+ a TokenCounter seam for exact per-provider counts)
//   • language — script / RTL / FTS-config detection
//
// Design invariant: every function is byte-identical to its naive code-unit/chars-÷-4 predecessor
// on ASCII/English input (the no-regression contract — see test/text-test.ts).

export {
  graphemes,
  words,
  countWords,
  sentences,
  sliceGraphemes,
  truncateGraphemes,
} from './segment';

export {
  estimateTokens,
  sliceToTokenBudget,
  clampTokensMiddle,
  type TokenCounter,
} from './tokens';

export {
  scriptOf,
  dominantScript,
  isRTL,
  ftsConfig,
  type Script,
} from './language';
