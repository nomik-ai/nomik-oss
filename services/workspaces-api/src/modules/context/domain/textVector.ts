// 🟢 DOMAIN LAYER — the CHEAP tier: content similarity over subjects (TF-IDF), zero-dep, no sidecar, no
// model. This is the lexical "embedding" that lets context discovery bridge people who work on the SAME
// thing but never share a thread — co-participation alone can't link them. We stay at METADATA scope:
// subjects are headers, never the body (the frontier comprehension is the only body reader).
//
// TF-IDF + cosine is the textbook keyless short-text similarity. Neural embeddings would need a hosted
// API (no embeddings endpoint on the configured provider) or an in-process model download (~90MB — not
// lean), so for a subject line TF-IDF is the correct lean SOTA choice, and it's fully deterministic.

import { MULTILINGUAL_STOPWORDS } from './language';

/** A sparse, L2-normalized term vector (term → weight). Cosine of two of these is just their dot. */
export type Vector = Map<string, number>;

const RE_PREFIX = /^\s*(re|fwd?|fw|tr|aw|wg|rv)\s*:\s*/i; // strip reply/forward prefixes, any language
const RE_SPLIT = /[^a-z0-9à-ÿ]+/;

/** Subject → distinctive content tokens: lowercase, drop reply prefixes, stopwords, bare numbers and
 *  short fragments. Tokens shorter than 3 chars carry no topic signal; pure numbers are thread noise. */
export function tokenize(subject: string): string[] {
  let s = subject.toLowerCase();
  for (let prev = ''; prev !== s; ) { prev = s; s = s.replace(RE_PREFIX, ''); } // peel stacked "Re: Re:"
  return s
    .split(RE_SPLIT)
    .filter((t) => t.length >= 3 && !MULTILINGUAL_STOPWORDS.has(t) && !/^\d+$/.test(t));
}

/** Inverse document frequency over a corpus of token docs. Smoothed: ln((N+1)/(df+1)) + 1 — a term in
 *  every doc still gets a small positive weight, an unseen term never divides by zero. */
export function idf(docs: readonly string[][]): Map<string, number> {
  const df = new Map<string, number>();
  for (const doc of docs) for (const t of new Set(doc)) df.set(t, (df.get(t) ?? 0) + 1);
  const n = docs.length;
  const out = new Map<string, number>();
  for (const [t, d] of df) out.set(t, Math.log((n + 1) / (d + 1)) + 1);
  return out;
}

/** A token doc → L2-normalized TF-IDF vector. Empty (no tokens / all OOV) → empty vector (cosine 0). */
export function vectorize(tokens: readonly string[], idfMap: Map<string, number>): Vector {
  const tf = new Map<string, number>();
  for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
  const v: Vector = new Map();
  let norm = 0;
  for (const [t, f] of tf) {
    const w = (1 + Math.log(f)) * (idfMap.get(t) ?? 0); // sublinear tf × idf
    if (w > 0) { v.set(t, w); norm += w * w; }
  }
  if (norm === 0) return v;
  const inv = 1 / Math.sqrt(norm);
  for (const [t, w] of v) v.set(t, w * inv);
  return v;
}

/** Cosine of two L2-normalized sparse vectors (= dot product). Iterates the smaller for speed. */
export function cosine(a: Vector, b: Vector): number {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  let dot = 0;
  for (const [t, w] of small) { const o = big.get(t); if (o) dot += w * o; }
  return dot;
}

/** The k highest-weight terms of a vector — a human-legible topic signature for a cluster. */
export function topTerms(v: Vector, k = 5): string[] {
  return [...v.entries()].sort((x, y) => y[1] - x[1]).slice(0, k).map(([t]) => t);
}
