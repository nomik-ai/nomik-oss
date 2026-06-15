// 🟢 DOMAIN LAYER — S1 cross-encoder reranker (SOTA roadmap §4.3 S1).
//
// RRF fusion (SearchKnowledgeUseCase) is cheap and recall-oriented but rank-only:
// it never reads the actual query↔document content. A cross-encoder reranker
// re-scores the top-CANDIDATE_K fused candidates by true relevance — Anthropic
// measured top-20 retrieval failure 5.7%→1.9% adding a reranker to contextual
// hybrid search (anthropic.com/news/contextual-retrieval). This is the single
// highest-ROI, lowest-risk lever above the fusion core.
//
// Contract — every implementation MUST honor all three:
//   • FAIL-OPEN — any inference error / provider outage / non-2xx / deadline abort
//     / unconfigured workspace returns the INPUT order's top-k unchanged. A
//     retrieval is NEVER thrown or lost because the reranker is unreachable. Same
//     posture as the embedding leg: the slow/remote thing can only IMPROVE ranking,
//     never break a search.
//   • PURE TOP-K — returns at most `k` hits, best-first, drawn ONLY from the input
//     (never invents, duplicates, or surfaces a row beyond the k clip).
//   • DEADLINE-BOUNDED — honors opts.deadlineMs so a slow reranker can't blow TTFT.
//
// Default wiring is the LOCAL cross-encoder — an in-process ONNX bge-reranker via
// Transformers.js. Reranking is ON by default and sovereign: no API key, no sidecar,
// no data leaves the process, runs on any arch (incl. arm64). KNOWLEDGE_RERANK=off
// reverts to the inert IdentityReranker; =voyage|cohere selects a hosted provider
// (per-workspace vault key).

import type { KnowledgeHit } from './types';

// Minimal structural ports — declared locally so the domain layer stays
// dependency-free (no @nomik/platform or application-layer imports). The concrete
// PostgresVaultRepository and winston Logger injected at the composition root
// satisfy these structurally.
export interface RerankVaultReader {
  getSecret(workspaceId: string, keyName: string): Promise<string | null>;
}
export interface RerankLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface Reranker {
  readonly name: string;
  /**
   * Re-order `hits` by query relevance and return the top `k`, best-first.
   * MUST be fail-open: on ANY failure return `hits.slice(0, k)` (never throw).
   */
  rerank(
    workspaceId: string,
    query: string,
    hits: KnowledgeHit[],
    k: number,
    opts?: { deadlineMs?: number }
  ): Promise<KnowledgeHit[]>;
}

// Default / fallback — inert passthrough that preserves exact RRF order. Selected
// whenever reranking is off or a hosted provider is unconfigured.
export class IdentityReranker implements Reranker {
  readonly name = 'identity';
  async rerank(_workspaceId: string, _query: string, hits: KnowledgeHit[], k: number): Promise<KnowledgeHit[]> {
    return hits.slice(0, Math.max(1, k));
  }
}

// ── Hosted cross-encoder (Voyage / Cohere over HTTP, per-workspace vault key) ────

export type RerankProvider = 'voyage' | 'cohere';

const DEFAULT_DEADLINE_MS = 700;   // hosted (network round-trip) budget
const LOCAL_DEADLINE_MS = 1500;    // local in-process CPU inference budget (Anthropic S1 spec)
// How much item text the cross-encoder sees per candidate. Cross-encoders attend
// over the head of the document; capping keeps the request payload + latency bounded.
const DOC_CHAR_CAP = 1024;

interface ProviderSpec {
  url: string;
  model: string;
  keyName: string;
  body(query: string, documents: string[], topK: number, model: string): unknown;
  // Parse provider JSON → [{index into `documents`, relevance score}]. Order-agnostic
  // (we re-sort by score), so a provider that returns unsorted results is fine.
  parse(json: unknown): Array<{ index: number; score: number }>;
}

const PROVIDERS: Record<RerankProvider, ProviderSpec> = {
  // Voyage rerank-2.5-lite — POST /v1/rerank → { data: [{ index, relevance_score }] }.
  voyage: {
    url: 'https://api.voyageai.com/v1/rerank',
    model: 'rerank-2.5-lite',
    keyName: 'VOYAGE_API_KEY',
    body: (query, documents, topK, model) => ({ query, documents, model, top_k: topK }),
    parse: (json) => {
      const data = (json as { data?: Array<{ index?: number; relevance_score?: number }> })?.data;
      if (!Array.isArray(data)) return [];
      return data
        .filter((d) => typeof d?.index === 'number')
        .map((d) => ({ index: d.index as number, score: typeof d.relevance_score === 'number' ? d.relevance_score : 0 }));
    }
  },
  // Cohere rerank-v3.5 — POST /v2/rerank → { results: [{ index, relevance_score }] }.
  cohere: {
    url: 'https://api.cohere.com/v2/rerank',
    model: 'rerank-v3.5',
    keyName: 'COHERE_API_KEY',
    body: (query, documents, topK, model) => ({ model, query, documents, top_n: topK }),
    parse: (json) => {
      const results = (json as { results?: Array<{ index?: number; relevance_score?: number }> })?.results;
      if (!Array.isArray(results)) return [];
      return results
        .filter((d) => typeof d?.index === 'number')
        .map((d) => ({ index: d.index as number, score: typeof d.relevance_score === 'number' ? d.relevance_score : 0 }));
    }
  }
};

// Flatten title+body into the text the cross-encoder scores. Title first (highest
// signal), whitespace-collapsed, head-capped.
function hitToDocument(hit: KnowledgeHit): string {
  const title = (hit.item.title ?? '').trim();
  const body = (hit.item.body ?? '').replace(/\s+/g, ' ').trim();
  const text = title ? `${title}\n${body}` : body;
  return text.slice(0, DOC_CHAR_CAP);
}

export class HostedCrossEncoderReranker implements Reranker {
  readonly name: string;
  private readonly spec: ProviderSpec;

  // Circuit breaker (free-tier resilience). After `breakerThreshold` consecutive
  // provider failures the circuit OPENS for `breakerCooldownMs`: rerank() returns RRF
  // order INSTANTLY (no network), so a sustained 429/quota/outage doesn't tax every
  // search with the round-trip+deadline. When the window expires one probe is allowed
  // through (half-open) — a success closes the circuit, another failure re-opens it.
  // Fail-open is preserved either way (the RESULT is always RRF order on failure; the
  // breaker only removes the latency). `breakerThreshold <= 0` disables it.
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;
  private readonly breakerThreshold: number;
  private readonly breakerCooldownMs: number;
  private readonly now: () => number;

  constructor(
    private readonly vault: RerankVaultReader,
    private readonly logger: RerankLogger,
    private readonly cfg: {
      provider: RerankProvider;
      deadlineMs: number;
      model?: string;
      breakerThreshold?: number;  // consecutive failures before opening; <=0 disables
      breakerCooldownMs?: number; // open-circuit window
      now?: () => number;         // injectable clock (tests)
    }
  ) {
    this.spec = PROVIDERS[cfg.provider];
    this.name = `xenc:${cfg.provider}`;
    this.breakerThreshold = cfg.breakerThreshold ?? 3;
    this.breakerCooldownMs = cfg.breakerCooldownMs ?? 30_000;
    this.now = cfg.now ?? Date.now;
  }

  private breakerOpen(): boolean {
    return this.breakerThreshold > 0 && this.circuitOpenUntil > 0 && this.now() < this.circuitOpenUntil;
  }
  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenUntil = 0; // fully closed
  }
  private recordFailure(): void {
    if (this.breakerThreshold <= 0) return;
    if (this.circuitOpenUntil > 0) {
      // half-open probe (window had expired) failed → re-open immediately
      this.circuitOpenUntil = this.now() + this.breakerCooldownMs;
      return;
    }
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.breakerThreshold) {
      this.circuitOpenUntil = this.now() + this.breakerCooldownMs;
      this.consecutiveFailures = 0;
      this.logger.warn('rerank: circuit opened (consecutive provider failures), serving RRF order', {
        provider: this.cfg.provider, cooldownMs: this.breakerCooldownMs
      });
    }
  }

  async rerank(
    workspaceId: string,
    query: string,
    hits: KnowledgeHit[],
    k: number,
    opts?: { deadlineMs?: number }
  ): Promise<KnowledgeHit[]> {
    const limit = Math.max(1, k);
    // Nothing to reorder (0/1 candidate, or empty query) — skip the network round-trip.
    if (hits.length <= 1 || !query.trim()) return hits.slice(0, limit);
    // Circuit open → fall back instantly, no network wait (free-tier rate-limit storm).
    if (this.breakerOpen()) return hits.slice(0, limit);

    const deadlineMs = opts?.deadlineMs ?? this.cfg.deadlineMs;
    try {
      // WS-ISO: the reranker key is per-workspace (vault), never host-env. An
      // unconfigured workspace fails open to RRF order.
      const key = await this.vault.getSecret(workspaceId, this.spec.keyName);
      if (!key) return hits.slice(0, limit);

      const documents = hits.map(hitToDocument);
      const model = this.cfg.model ?? this.spec.model;
      const topK = Math.min(limit, documents.length);

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), deadlineMs);
      let res: Response;
      try {
        res = await fetch(this.spec.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
          body: JSON.stringify(this.spec.body(query, documents, topK, model)),
          signal: ac.signal
        });
      } finally {
        clearTimeout(timer);
      }

      if (!res.ok) {
        // Clear provider-failure signal (429 rate-limit / quota / 5xx) — counts toward the breaker.
        this.logger.warn('rerank: provider non-2xx, using RRF order', { provider: this.cfg.provider, status: res.status });
        this.recordFailure();
        return hits.slice(0, limit);
      }

      const ranked = this.spec.parse(await res.json());
      if (ranked.length === 0) return hits.slice(0, limit); // 200 but no usable data — neutral (don't trip)
      ranked.sort((a, b) => b.score - a.score);

      const out: KnowledgeHit[] = [];
      const seen = new Set<number>();
      for (const r of ranked) {
        if (!Number.isInteger(r.index) || r.index < 0 || r.index >= hits.length || seen.has(r.index)) continue;
        seen.add(r.index);
        out.push({ item: hits[r.index].item, score: r.score });
        if (out.length >= limit) break;
      }
      if (out.length) { this.recordSuccess(); return out; } // provider healthy → close circuit
      return hits.slice(0, limit); // 200 but unusable indices — neutral
    } catch (err) {
      // Deadline abort (AbortError), DNS/connect failure, malformed JSON — all land
      // here and fail open. The reranker can only improve ranking, never break search.
      this.logger.warn('rerank: failed, using RRF order', {
        provider: this.cfg.provider,
        error: String((err as Error)?.message ?? err)
      });
      this.recordFailure();
      return hits.slice(0, limit);
    }
  }
}

// ── Local cross-encoder (in-process ONNX via Transformers.js) ────────────────────
// The DEFAULT reranker: a quantized bge-reranker ONNX runs IN-PROCESS — no sidecar, no
// network, no key, any arch (incl. arm64, where the amd64-only hosted rerank servers
// can't run). Model + tokenizer are lazy-loaded ONCE on first rerank and cached for the
// process lifetime. Same fail-open + deadline contract as the hosted path: a model
// load/inference failure or a missed deadline returns RRF order, never throws. The
// scorer is injectable so the contract is unit-testable without loading a real model.

// Scores each (query, document) pair → a relevance logit. Higher = more relevant.
export type CrossEncoderScoreFn = (query: string, documents: string[]) => Promise<number[]>;

// Lazy process-singleton model load. The first call downloads the quantized model into
// the HF cache; later calls reuse it. Kept module-level so a deadline race on the first
// (slow) load doesn't restart it. A failed load clears the slot so it can be retried.
let modelLoad: Promise<{ tokenizer: unknown; model: unknown }> | null = null;
function loadCrossEncoder(modelId: string): Promise<{ tokenizer: unknown; model: unknown }> {
  if (!modelLoad) {
    modelLoad = (async () => {
      const { AutoTokenizer, AutoModelForSequenceClassification } = await import('@huggingface/transformers');
      const tokenizer = await AutoTokenizer.from_pretrained(modelId);
      // q8 = int8-quantized weights: ~4× smaller + faster on CPU, negligible rerank-quality loss.
      const model = await AutoModelForSequenceClassification.from_pretrained(modelId, { dtype: 'q8' });
      return { tokenizer, model };
    })().catch((err) => { modelLoad = null; throw err; });
  }
  return modelLoad;
}

function transformersScorer(modelId: string): CrossEncoderScoreFn {
  return async (query, documents) => {
    const { tokenizer, model } = await loadCrossEncoder(modelId);
    // Cross-encoder: tokenize [query, doc] pairs as one batch, run sequence classification.
    const inputs = (tokenizer as (t: string[], o: unknown) => unknown)(
      new Array(documents.length).fill(query),
      { text_pair: documents, padding: true, truncation: true }
    );
    const { logits } = (await (model as (i: unknown) => Promise<{ logits: { tolist(): number[][] } }>)(inputs));
    // num_labels=1 → one logit per pair; tolist() = [[s0],[s1],…].
    return logits.tolist().map((row) => row[0]);
  };
}

// Resolve `p`, or reject after `ms`. The loser is abandoned, not cancelled — that's fine:
// the only background work is the model load, which we WANT to keep running for next time.
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`local rerank deadline ${ms}ms exceeded`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

export class LocalCrossEncoderReranker implements Reranker {
  readonly name = 'xenc:local';
  private readonly score: CrossEncoderScoreFn;
  private readonly deadlineMs: number;
  // Once the model fails to LOAD (missing dep / model), stop retrying for the process
  // lifetime — it can't fix itself mid-run and retrying taxes every search with the load
  // attempt. Inference/deadline failures don't latch (they may be a transient warmup miss).
  private loadFailed = false;

  constructor(
    private readonly logger: RerankLogger,
    cfg: { model?: string; deadlineMs?: number; score?: CrossEncoderScoreFn } = {}
  ) {
    this.score = cfg.score ?? transformersScorer(cfg.model ?? 'Xenova/bge-reranker-base');
    this.deadlineMs = cfg.deadlineMs ?? LOCAL_DEADLINE_MS;
  }

  async rerank(
    _workspaceId: string,
    query: string,
    hits: KnowledgeHit[],
    k: number,
    opts?: { deadlineMs?: number }
  ): Promise<KnowledgeHit[]> {
    const limit = Math.max(1, k);
    if (hits.length <= 1 || !query.trim() || this.loadFailed) return hits.slice(0, limit);
    const deadlineMs = opts?.deadlineMs ?? this.deadlineMs;
    try {
      const documents = hits.map(hitToDocument);
      // Race the scorer against the deadline. The first call also triggers the model load;
      // if that exceeds the budget this rerank falls back to RRF, but the load keeps running
      // so later searches get reranked.
      const scores = await withTimeout(this.score(query, documents), deadlineMs);
      if (!Array.isArray(scores) || scores.length !== documents.length) return hits.slice(0, limit);
      return scores
        .map((s, i) => ({ item: hits[i].item, score: Number.isFinite(s) ? s : -Infinity }))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      // A model-LOAD failure (missing dep / model) latches off; a transient inference or
      // deadline miss does not (the model may still be warming up).
      if (/Cannot find module|ERR_MODULE|from_pretrained|onnxruntime|Unsupported|no such file/i.test(msg)) {
        this.loadFailed = true;
        this.logger.warn('local rerank: model unavailable — disabled for this process, serving RRF order', { error: msg });
      } else {
        this.logger.warn('local rerank: failed, using RRF order', { error: msg });
      }
      return hits.slice(0, limit);
    }
  }
}

// Backend-selection options. PURE input — the env reads (KNOWLEDGE_RERANK*)
// live in infrastructure/config/environment.ts `appEnv.knowledge.rerank` (W8);
// the composition root (KnowledgeModule) passes them in. Domain stays env-free.
export interface RerankerSelection {
  /** local | on → in-process ONNX (default) · off|0|false|identity → disabled · voyage|cohere → hosted */
  mode: string;
  /** Per-call budget; undefined → backend default (local 1500ms / hosted 700ms). */
  deadlineMs?: number;
  /** Model id override (local: HF repo like Xenova/bge-reranker-base; hosted: provider model). */
  model?: string;
  /** Hosted: failures before the circuit opens (0 = breaker off). */
  breakerThreshold: number;
  /** Hosted: open-circuit window in ms (instant RRF while open). */
  breakerCooldownMs: number;
}

// Composition-root factory. Defaults to the in-process LOCAL cross-encoder so
// reranking is ON + sovereign out of the box (no key, no sidecar, no egress).
export function makeReranker(vault: RerankVaultReader, logger: RerankLogger, sel: RerankerSelection): Reranker {
  const mode = sel.mode;
  if (mode === 'off' || mode === '0' || mode === 'false' || mode === 'identity') {
    return new IdentityReranker();
  }
  if (mode === 'voyage' || mode === 'cohere') {
    return new HostedCrossEncoderReranker(vault, logger, {
      provider: mode,
      deadlineMs: sel.deadlineMs ?? DEFAULT_DEADLINE_MS,
      model: sel.model,
      breakerThreshold: sel.breakerThreshold,
      breakerCooldownMs: sel.breakerCooldownMs
    });
  }
  // '' | 'local' | 'on' (and anything unrecognized) → in-process local default.
  return new LocalCrossEncoderReranker(logger, { model: sel.model, deadlineMs: sel.deadlineMs });
}
