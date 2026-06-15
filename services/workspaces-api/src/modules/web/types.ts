// Domain types for the `web` module — agnostic web_search + web_fetch backed by self-hosted
// SearXNG + in-process Node extraction. See docs/specs/AGNOSTIC-WEB-TOOLS-SPEC.md.

/** A verbatim source quote that grounds a claim — the SOTA "cited span" (Anthropic cited_text
 *  parity). `startChar`/`endChar` are offsets into the returned content when known. */
export interface CitedSpan {
  text: string;
  startChar?: number;
  endChar?: number;
}

/** A search/fetch source, shared across every engine so the UI renders citations uniformly. */
export interface WebSource {
  url: string;
  title: string;
  publishedDate?: string;
  /** Relevance (SearXNG merge score / BM25 rerank) — drives ordering + UI confidence. */
  score?: number;
  citations?: CitedSpan[];
}

export interface WebSearchHit extends WebSource {
  snippet: string;
}

export interface WebSearchResult {
  results: WebSearchHit[];
  provider: string;
  mode: string;
  /** 0 on the free path (SearXNG); non-zero only if a paid failover ever serves the call. */
  costUsd: number;
}

export interface WebFetchResult {
  url: string;
  title?: string;
  content: string;
  citations?: CitedSpan[];
  provider: string;
  truncated: boolean;
}

export interface SearchOpts {
  numResults: number;
  mode: 'auto' | 'keyword' | 'neural';
  topic?: 'general' | 'news';
  maxAgeDays?: number;
  userLocation?: { country?: string; city?: string; region?: string; timezone?: string };
}

/** Raw bytes from the network read, handed to the extractor. */
export interface RawDoc {
  bytes: Buffer;
  contentType: string;
  finalUrl: string;
}

export interface SearchProvider {
  readonly name: string;
  search(query: string, opts: SearchOpts): Promise<WebSearchResult>;
}

export interface FetchProvider {
  readonly name: string;
  fetchRaw(url: string): Promise<RawDoc>;
}

/** A web-module error carrying a stable machine code (surfaced as the RFC-9457 `code`). */
export class WebError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) {
    super(message);
    this.name = 'WebError';
  }
}
