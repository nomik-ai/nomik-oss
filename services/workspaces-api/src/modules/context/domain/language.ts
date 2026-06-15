// 🟢 DOMAIN LAYER — the CHEAP tier, Principle 3 ("language is never a barrier"). A self-contained,
// zero-dependency language detector that runs over the WHOLE mailbox at metadata scope (subjects only).
// Pure TS, no sidecar, no model: a non-Latin SCRIPT check first, then a stopword-frequency vote for the
// major Latin-script languages. Short/ambiguous text → 'und' (honest emptiness, never a confident guess).
//
// This is the wide-but-rough pass; the frontier comprehension (P3) returns the exact per-thread language
// from the body. Both are honest about their confidence.

// Function words that are frequent + distinctive per language (en/fr/de/es/it/pt/nl — the inbox's likely
// set). Kept small + high-signal; a word shared across languages (e.g. "de") votes for several, so the
// winner needs a clear margin.
const STOPWORDS: Record<string, readonly string[]> = {
  en: ['the', 'and', 'you', 'for', 'your', 'with', 'this', 'that', 'have', 'from', 'are', 'will', 'please', 'about', 'we', 'our'],
  fr: ['le', 'la', 'les', 'des', 'une', 'pour', 'vous', 'votre', 'avec', 'dans', 'est', 'sur', 'bonjour', 'merci', 'nous', 'notre', 'cette'],
  de: ['der', 'die', 'das', 'und', 'für', 'ihre', 'mit', 'sie', 'ist', 'eine', 'auf', 'wir', 'nicht', 'haben', 'wird'],
  es: ['el', 'la', 'los', 'las', 'una', 'para', 'con', 'que', 'por', 'está', 'sus', 'gracias', 'nuestro', 'este'],
  it: ['il', 'la', 'che', 'per', 'una', 'con', 'del', 'sono', 'questo', 'grazie', 'nostro', 'sulla', 'dei'],
  pt: ['os', 'as', 'que', 'para', 'uma', 'com', 'não', 'sua', 'obrigado', 'nosso', 'está', 'pela'],
  nl: ['het', 'een', 'van', 'voor', 'uw', 'met', 'wij', 'niet', 'zijn', 'deze', 'ons', 'bedankt'],
};

/** Every function word, flattened — the cheap-tier tokenizer drops these before vectorizing subjects
 *  (one source of truth, so the stopword list and the language detector never drift apart). */
export const MULTILINGUAL_STOPWORDS: ReadonlySet<string> = new Set(Object.values(STOPWORDS).flat());

const SCRIPTS: Array<[string, RegExp]> = [
  ['ja', /[぀-ヿ]/], ['zh', /[一-鿿]/], ['ko', /[가-힯]/],
  ['ru', /[Ѐ-ӿ]/], ['ar', /[؀-ۿ]/], ['he', /[֐-׿]/], ['el', /[Ͱ-Ͽ]/],
];

/** Detect the dominant language of a set of short texts (a sender's subjects). ISO 639-1-ish, or 'und'. */
export function detectLanguage(texts: readonly string[]): string {
  const blob = texts.join(' ');
  for (const [lang, re] of SCRIPTS) if (re.test(blob)) return lang; // a non-Latin script is decisive

  const words = blob.toLowerCase().split(/[^a-zà-ÿ]+/).filter((w) => w.length > 1);
  if (words.length < 4) return 'und'; // too little signal to claim a language

  const score: Record<string, number> = {};
  for (const w of words) for (const lang in STOPWORDS) if (STOPWORDS[lang].includes(w)) score[lang] = (score[lang] ?? 0) + 1;

  const ranked = Object.entries(score).sort((a, b) => b[1] - a[1]);
  const top = ranked[0];
  if (!top || top[1] < 2) return 'und';                    // need a couple of real hits
  if (ranked[1] && ranked[1][1] >= top[1]) return 'und';   // a tie is not a confident call
  return top[0];
}
