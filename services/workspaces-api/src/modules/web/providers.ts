// Providers — v1 ships SearXNG (search) + SelfHostFetch (fetch), both free. Behind the
// SearchProvider/FetchProvider interfaces so a paid failover (Brave/Tavily/Exa) or a JS-render
// fallback (Jina free tier) drops in without touching callers. See AGNOSTIC-WEB-TOOLS-SPEC.md §6.1.
import { safeFetch } from './ssrf';
import { WebError, type FetchProvider, type RawDoc, type SearchOpts, type SearchProvider, type WebSearchResult } from './types';

// Minimal country→SearXNG language hint for the common locales; omitted otherwise.
const LANG: Record<string, string> = { US: 'en-US', GB: 'en-GB', FR: 'fr-FR', DE: 'de-DE', ES: 'es-ES', IT: 'it-IT', BR: 'pt-BR', JP: 'ja-JP' };

/** SearXNG self-hosted metasearch — free, no keys. Aggregates the engines configured in its
 *  settings.yml (Google excluded). 'neural'/'auto' fall back to SearXNG's own merge ranking in v1
 *  (embedding rerank is the documented upgrade); the snippet doubles as the coarse citation. */
export class SearxngProvider implements SearchProvider {
  readonly name = 'searxng';
  constructor(private readonly baseUrl: string, private readonly userAgent: string) {}

  async search(query: string, opts: SearchOpts): Promise<WebSearchResult> {
    if (!this.baseUrl) throw new WebError('search_unavailable', 'SEARXNG_URL is not configured', 503);
    const u = new URL('/search', this.baseUrl);
    u.searchParams.set('q', query);
    u.searchParams.set('format', 'json');
    u.searchParams.set('safesearch', '1');
    if (opts.topic === 'news') u.searchParams.set('categories', 'news');
    if (opts.maxAgeDays) {
      u.searchParams.set('time_range', opts.maxAgeDays <= 1 ? 'day' : opts.maxAgeDays <= 7 ? 'week' : opts.maxAgeDays <= 31 ? 'month' : 'year');
    }
    const lang = opts.userLocation?.country ? LANG[opts.userLocation.country.toUpperCase()] : undefined;
    if (lang) u.searchParams.set('language', lang);

    const res = await fetch(u, { headers: { accept: 'application/json', 'user-agent': this.userAgent }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new WebError('search_provider_error', `SearXNG returned ${res.status}`, res.status === 429 ? 429 : 502);
    const body = await res.json() as { results?: Array<Record<string, unknown>> };
    const results = (body.results ?? []).slice(0, opts.numResults).map((r) => {
      const content = typeof r.content === 'string' ? r.content : '';
      return {
        title: String(r.title ?? r.url ?? ''),
        url: String(r.url ?? ''),
        snippet: content,
        publishedDate: typeof r.publishedDate === 'string' ? r.publishedDate : undefined,
        score: typeof r.score === 'number' ? r.score : undefined,
        citations: content ? [{ text: content.slice(0, 150) }] : undefined,
      };
    }).filter((r) => r.url);
    return { provider: this.name, mode: opts.mode === 'keyword' ? 'keyword' : 'auto', costUsd: 0, results };
  }
}

/** Free self-hosted fetch — SSRF-pinned network read. Extraction happens in extract.ts. */
export class SelfHostFetch implements FetchProvider {
  readonly name = 'selfhost';
  constructor(private readonly userAgent: string, private readonly maxBytes = 5 * 1024 * 1024) {}

  async fetchRaw(url: string): Promise<RawDoc> {
    const r = await safeFetch(url, { maxBytes: this.maxBytes, timeoutMs: 20_000, userAgent: this.userAgent });
    if (r.status < 200 || r.status >= 300) throw new WebError('fetch_failed', `Upstream returned ${r.status}`, r.status >= 500 ? r.status : 502);
    return { bytes: Buffer.from(await r.arrayBuffer()), contentType: r.headers.get('content-type') ?? 'text/html', finalUrl: r.url };
  }
}

/** Optional JS-render / OCR overflow via the Jina free tier (no key). Returns clean markdown, so
 *  the extractor treats it as already-extracted text. Wired only as a fallback in the controller. */
export class JinaFetch implements FetchProvider {
  readonly name = 'jina';
  async fetchRaw(url: string): Promise<RawDoc> {
    const r = await fetch(`https://r.jina.ai/${url}`, { headers: { accept: 'text/markdown', 'x-return-format': 'markdown' }, signal: AbortSignal.timeout(25_000) });
    if (!r.ok) throw new WebError('fetch_failed', `Jina returned ${r.status}`, r.status >= 500 ? r.status : 502);
    return { bytes: Buffer.from(await r.arrayBuffer()), contentType: 'text/markdown', finalUrl: url };
  }
}
