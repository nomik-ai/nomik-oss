// Deterministic embedding source for the retrieval eval — no network, no key, no Ollama.
//
// Two modes, selected by EVAL_EMBED (default 'synthetic'):
//
//   'synthetic' — a deterministic bag-of-words hashing embedder. Shared tokens map to shared
//     dimensions, so semantically-overlapping texts get higher cosine. This is NOT OpenAI-quality;
//     it is a STRUCTURAL/REGRESSION oracle: it exercises the full vector→RRF→scope→temporal
//     pipeline deterministically and catches ranking/scope/pipeline regressions. It does NOT
//     measure absolute semantic recall vs a real model.
//
//   'replay' — reads recorded real vectors from a fixtures JSON keyed by sha256(text). Produces
//     absolute-quality numbers, but requires a one-time recording with a real provider
//     (EVAL_EMBED=record + OPENAI_API_KEY, written by the runner). A missing key throws — the
//     gate is never silently green without fixtures.
//
// Either way the output is a 1536-dim L2-normalized vector, matching knowledge_item.embedding.

import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';

export const EVAL_DIMS = 1536;

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
}

function l2normalize(v: Float64Array): number[] {
  let norm = 0;
  for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  const out = new Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / norm;
  return out;
}

/**
 * Deterministic synthetic embedding. Each token is hashed to a small, fixed set of dimensions
 * with signed weights; identical tokens always hit the same dimensions, so cosine reflects
 * lexical/semantic overlap. Stable across machines and runs (sha256-seeded, pure integer math).
 */
export function syntheticEmbed(text: string): number[] {
  const v = new Float64Array(EVAL_DIMS);
  const tokens = tokenize(text);
  if (tokens.length === 0) return Array.from(v); // zero vector — never recall-worthy
  for (const tok of tokens) {
    const h = createHash('sha256').update(tok).digest();
    // spread each token across 6 dimensions for a smoother space
    for (let j = 0; j < 6; j++) {
      const off = j * 4;
      const dim = h.readUInt32BE(off % 28) % EVAL_DIMS;
      const sign = (h[off % 32] & 1) === 0 ? 1 : -1;
      const mag = 1 + (h[(off + 1) % 32] % 8); // 1..8
      v[dim] += sign * mag;
    }
  }
  return l2normalize(v);
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export interface EvalEmbedder {
  mode: string;
  embed(text: string): number[];
}

/** Build the embedder selected by EVAL_EMBED (default 'synthetic'). */
export function makeEvalEmbedder(opts: { fixturesPath?: string } = {}): EvalEmbedder {
  const mode = process.env.EVAL_EMBED || 'synthetic';
  if (mode === 'replay') {
    const path = opts.fixturesPath || process.env.EVAL_FIXTURES;
    if (!path || !existsSync(path)) {
      throw new Error(
        `EVAL_EMBED=replay but no fixtures at ${path ?? '(EVAL_FIXTURES unset)'}. ` +
          `Record them first: EVAL_EMBED=record OPENAI_API_KEY=… pnpm run test:retrieval-eval`
      );
    }
    const map: Record<string, number[]> = JSON.parse(readFileSync(path, 'utf8'));
    return {
      mode: 'replay',
      embed(text: string): number[] {
        const v = map[sha256(text)];
        if (!v) throw new Error(`replay fixture missing for text sha ${sha256(text)} — re-record fixtures`);
        // accept any real provider's native dims (1536 OpenAI / 1024 bge-m3 / 768 Ollama-nomic) — the repo routes by length.
        if (v.length !== 1536 && v.length !== 1024 && v.length !== 768) throw new Error(`fixture dim ${v.length} not in {768,1024,1536}`);
        return v;
      },
    };
  }
  // default: synthetic
  return { mode: 'synthetic', embed: syntheticEmbed };
}
