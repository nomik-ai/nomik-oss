// 🟡 INFRASTRUCTURE LAYER - WS6 EmbeddingService.
//
// Single-compute embedding, local-first. The free, key-less local leg (Ollama
// nomic-embed-text, 768 dims) is the default; the hosted leg (OpenAI
// text-embedding-3-small, 1536 dims) runs ONLY when the workspace has a key in
// its vault. We compute ONE vector per call — the side the workspace's key state
// selects — never both. (The prior design ran both providers in parallel and
// discarded the non-preferred result: wasted compute + a near-dead second column
// on every keyed write.)
//
// Hosted failure falls back to local so a write is never lost. If the active leg
// fails with no fallback, the write still succeeds WITHOUT an embedding —
// keyword/FTS search still finds the item; vector search misses it until a
// background re-embed succeeds. Better than blocking a write on an embed outage.
// The repo routes each vector to its native column (1536 → embedding, 768 →
// embedding_local) by length, so a workspace can switch providers without a
// padding/space mismatch.
//
// WS3 metering: each embed call SHOULD emit a `cost_event` (mode='managed' for
// hosted, 'local' for Ollama). For day 1 we log only; WS3 wiring is a follow-up.
//
// WS-ISO bullet #3 (provider-key purge): the hosted leg's API key is
// per-workspace and lives in `workspace.vault_secrets`. The use case resolves
// it via PostgresVaultRepository.getSecret(workspaceId, key-name) and passes
// it per call. No host-env provider-key reads on the workspaces-api host —
// same discipline as runtime-api (caca1c0). The test:provider-key-purge CI
// gate enforces this from outside.

import type { Logger } from 'winston';
import { estimateTokens } from '@nomik/text';
import { appEnv } from '../../../infrastructure/config/environment';

// BGE-M3's native context window. We embed with num_ctx=8192 + truncate=true (the /api/embed endpoint
// trims overflow instead of erroring like the legacy endpoint), but truncation drops the doc's TAIL —
// so we warn when an input exceeds the window, turning a SILENT partial-embed into an observable one.
const BGE_M3_CTX_TOKENS = 8192;

// MULTILINGUAL Phase 3b (D1) — the multilingual local model. 1024-d native (BGE-M3 dense). Routes to
// knowledge_item.embedding_m3 (migration 268). BGE-M3 DENSE retrieval needs NO query/passage prefix
// (its model card: prefixes apply to the sparse/ColBERT heads, not dense), so composeItemText stays
// identity — confirmed against the BGE-M3 card. Exported so the backfill + eval pin the same name.
export const BGE_M3_MODEL = 'bge-m3';
// The English-only local default (768-d). Named so the reverse backfill can force it explicitly when
// the live default has been flipped to bge-m3 (rollback-safety re-embed).
export const NOMIC_MODEL = 'nomic-embed-text';

export interface EmbeddingServiceConfig {
  openaiModel?: string; // default 'text-embedding-3-small'
  openaiUrl?: string;   // default 'https://api.openai.com/v1/embeddings'
  // Ollama local endpoint (the sidecar in docker-compose). OLLAMA_URL env
  // override allowed because it's an INFRA endpoint, not a credential.
  ollamaUrl?: string;   // default 'http://localhost:11434/api/embeddings'
  ollamaModel?: string; // default 'nomic-embed-text'
  // Per-fetch hard ceiling. A query-time embed is a synchronous step inside an
  // HTTP handler that holds a workspace-scoped DB client for the request's
  // lifetime; an unbounded fetch that stalls (Ollama saturated under concurrent
  // fleet load, hosted provider hanging the socket) pins that client until the
  // platform reaper destroys it at SCOPED_CLIENT_MAX_HOLD_MS. Bounding the embed
  // makes the handler always settle so the client always releases — root-cause
  // side of TL-workspaces-api-db-pool-leak. Default 10s; EMBED_TIMEOUT_MS overrides.
  timeoutMs?: number;   // default 10000
}

// Per-call options. The hosted leg's OPENAI_API_KEY is per-workspace; the use
// case resolves it from the vault before each embed and passes it here. A
// missing/null key skips the hosted leg (local Ollama leg still runs).
export interface EmbeddingCallOptions {
  openaiApiKey?: string | null;
  // MULTILINGUAL Phase 3b — force a specific LOCAL model for this call, overriding the configured
  // default (appEnv.knowledge.embedder / KNOWLEDGE_EMBEDDER). The m3 backfill uses this to produce
  // bge-m3 (1024-d) vectors while the live default is still nomic-embed-text (so live writes/queries
  // keep working on the old space until the eval-gated cutover). Only affects the local Ollama leg.
  localModel?: string;
}

/**
 * Canonical item → embedding-text composition. Single source of truth so anything that needs to
 * reproduce an item's embedding input (e.g. the retrieval-eval harness / recorded fixtures)
 * embeds the byte-identical string production does.
 */
export function composeItemText(body: string, title?: string | null): string {
  return [title, body].filter(Boolean).join('\n\n').trim();
}

export class EmbeddingService {
  private readonly cfg: Required<EmbeddingServiceConfig>;

  constructor(private readonly logger: Logger, cfg: EmbeddingServiceConfig = {}) {
    this.cfg = {
      openaiModel: cfg.openaiModel || 'text-embedding-3-small',
      openaiUrl: cfg.openaiUrl || 'https://api.openai.com/v1/embeddings',
      ollamaUrl: cfg.ollamaUrl || appEnv.knowledge.ollamaUrl,
      // Phase 3b: the configured local model (KNOWLEDGE_EMBEDDER). Default nomic-embed-text (768)
      // until cutover; bge-m3 (1024) once flipped. A per-call opts.localModel still overrides.
      ollamaModel: cfg.ollamaModel || appEnv.knowledge.embedder,
      timeoutMs: cfg.timeoutMs ?? (Number(process.env.EMBED_TIMEOUT_MS) || 10000)
    };
  }

  // Phase 3b (Gap 2) — is the active LOCAL embedder the multilingual one (bge-m3)? Lets the search use
  // case route a non-Latin query to the multilingual space even on a keyed workspace (where it would
  // otherwise hit the English-biased OpenAI leg). Reads the resolved config, no env peek at the call site.
  isMultilingual(): boolean {
    return this.cfg.ollamaModel === BGE_M3_MODEL;
  }

  // Item-write embedding: one vector from the active provider.
  // Returns null on a complete failure — the write proceeds without an
  // embedding (keyword search still finds it; vector search misses it until
  // a background re-embed succeeds).
  async embedItem(body: string, title?: string | null, opts: EmbeddingCallOptions = {}): Promise<number[] | null> {
    const text = composeItemText(body, title);
    if (!text) return null;
    return this.embed(text, opts);
  }

  // Query-time embedding. Same path so cold-start cases still hit SOMETHING; the
  // SearchKnowledgeUseCase tolerates a null vector (keyword leg still runs).
  async embedQuery(query: string, opts: EmbeddingCallOptions = {}): Promise<number[] | null> {
    if (!query.trim()) return null;
    return this.embed(query.trim(), opts);
  }

  // Local-first single-compute: hosted (OpenAI) only when the workspace has a key,
  // otherwise the free local leg. Hosted failure falls back to local; both failing
  // → null (the write/query degrades to FTS).
  private async embed(text: string, opts: EmbeddingCallOptions): Promise<number[] | null> {
    if (opts.openaiApiKey) {
      try {
        return await this.embedHosted(text, opts.openaiApiKey);
      } catch (err) {
        this.logger.warn('Hosted embedding failed, falling back to local', { error: String((err as Error)?.message ?? err) });
      }
    }
    try {
      return await this.embedLocal(text, opts.localModel || this.cfg.ollamaModel);
    } catch (err) {
      this.logger.debug('Local embedding failed (Ollama not running?)', { error: String((err as Error)?.message ?? err) });
      return null;
    }
  }

  private async embedHosted(text: string, openaiApiKey: string): Promise<number[]> {
    const res = await fetch(this.cfg.openaiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${openaiApiKey}` },
      body: JSON.stringify({ input: text, model: this.cfg.openaiModel }),
      signal: AbortSignal.timeout(this.cfg.timeoutMs)
    });
    if (!res.ok) throw new Error(`OpenAI embeddings ${res.status}: ${await res.text().catch(() => '')}`);
    const body = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
    const vec = body.data?.[0]?.embedding;
    if (!Array.isArray(vec)) throw new Error('OpenAI embeddings returned no vector');
    return vec; // native OpenAI dims (1536) — stored in knowledge_item.embedding
  }

  private async embedLocal(text: string, model: string): Promise<number[]> {
    // bge-m3 (long-context multilingual) needs the NEWER /api/embed endpoint: it honors num_ctx (so we
    // use bge-m3's native 8192 ctx, not ollama's 2048 default) and truncate=true (auto-trims overflow
    // instead of ERRORing — the legacy /api/embeddings throws "input length exceeds the context length"
    // on a long skill body, silently dropping it from the vector leg). nomic-embed-text stays on the
    // LEGACY endpoint, BYTE-IDENTICAL (prime directive: no English-path regression; its stored
    // embedding_local vectors were computed there, and the two endpoints agree for short inputs).
    const vec = model === BGE_M3_MODEL ? await this.embedOllamaEmbed(text, model) : await this.embedOllamaLegacy(text, model);
    // D-BUG-2: return the NATIVE local dims — never zero-pad across spaces. A padded vector is
    // geometric nonsense when cosine-compared in another space. The repo routes by length: nomic-768
    // → embedding_local, bge-m3-1024 → embedding_m3, and search compares only within that space.
    return vec;
  }

  private async embedOllamaLegacy(text: string, model: string): Promise<number[]> {
    const res = await fetch(this.cfg.ollamaUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt: text }),
      signal: AbortSignal.timeout(this.cfg.timeoutMs)
    });
    if (!res.ok) throw new Error(`Ollama embeddings ${res.status}`);
    const body = (await res.json()) as { embedding?: number[] };
    const vec = body.embedding;
    if (!Array.isArray(vec)) throw new Error('Ollama returned no embedding');
    return vec;
  }

  private async embedOllamaEmbed(text: string, model: string): Promise<number[]> {
    // Derive /api/embed from the configured ollamaUrl. Swap an `/api/embeddings` segment wherever it
    // sits (handles a reverse-proxy path prefix); if the URL carries no such segment, resolve /api/embed
    // against its origin. Robust to trailing slashes and non-default OLLAMA_URL.
    const cfgUrl = this.cfg.ollamaUrl;
    const url = /\/api\/embeddings\b/.test(cfgUrl)
      ? cfgUrl.replace(/\/api\/embeddings\b/, '/api/embed')
      : new URL('/api/embed', cfgUrl).toString();
    // Observability: bge-m3 silently tail-truncates beyond its window. estimateTokens errs HIGH (safe
    // direction — warns at/just-before real truncation, never misses it).
    if (estimateTokens(text) > BGE_M3_CTX_TOKENS) {
      this.logger.warn('bge-m3 embed input exceeds the context window — tail truncated', { model, ctxTokens: BGE_M3_CTX_TOKENS });
    }
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: text, truncate: true, options: { num_ctx: 8192 } }),
      signal: AbortSignal.timeout(this.cfg.timeoutMs)
    });
    if (!res.ok) throw new Error(`Ollama embed ${res.status}`);
    const body = (await res.json()) as { embeddings?: number[][] };
    const vec = body.embeddings?.[0];
    if (!Array.isArray(vec)) throw new Error('Ollama /api/embed returned no embedding');
    return vec;
  }
}
