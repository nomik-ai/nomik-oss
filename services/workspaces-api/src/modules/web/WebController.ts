// Presentation — web/search, web/fetch, web/research handlers. Cache → resilience-wrapped provider
// call → extract → respond. Workspace scoping + auth come from the middleware chain (req.ctx /
// req.principal). See AGNOSTIC-WEB-TOOLS-SPEC.md §6.2.
import type { Response } from 'express';
import { ApiResponse, type AuthzRequest, type Logger } from '@nomik/platform';
import { WebError, type FetchProvider, type SearchProvider } from './types';
import { assertPublicUrl } from './ssrf';
import { extract } from './extract';
import { withHost } from './resilience';
import { WebCache } from './cache';
import type { Robots } from './robots';

const clamp = (n: number, lo: number, hi: number): number => (Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo);

export interface WebControllerDeps {
  search: SearchProvider;
  fetcher: FetchProvider;
  jinaFallback?: FetchProvider;
  cache: WebCache;
  robots: Robots;
  logger: Logger;
  searxngHost: string;
}

export class WebController {
  constructor(private readonly d: WebControllerDeps) {}

  private fail(res: Response, e: unknown): void {
    if (e instanceof WebError) {
      res.status(e.status).json(ApiResponse.problemDetails(e.code.replace(/_/g, '-'), 'Web Error', e.status, e.message, res.req.path, { code: e.code }));
      return;
    }
    this.d.logger.error('web: unexpected error', { err: e instanceof Error ? e.message : String(e) });
    res.status(500).json(ApiResponse.problemDetails('web-internal-error', 'Internal Server Error', 500, 'Web request failed', res.req.path, { code: 'web_internal_error' }));
  }

  async search(req: AuthzRequest, res: Response): Promise<void> {
    try {
      const ws = req.ctx?.workspaceId;
      if (!ws) { res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'workspace context required', req.path, { code: 'UNAUTHORIZED' })); return; }
      const query = String(req.body?.query ?? '').trim();
      if (!query) { res.status(400).json(ApiResponse.problemDetails('invalid-request', 'Bad Request', 400, 'query is required', req.path, { code: 'invalid_request' })); return; }
      const numResults = clamp(Number(req.body?.num_results ?? 5), 1, 20);
      const mode: 'auto' | 'keyword' | 'neural' = ['keyword', 'neural'].includes(req.body?.mode) ? req.body.mode : 'auto';
      const topic = req.body?.topic === 'news' ? 'news' : 'general';
      const maxAgeDays = req.body?.max_age_days ? clamp(Number(req.body.max_age_days), 1, 3650) : undefined;
      const userLocation = (req.body?.user_location && typeof req.body.user_location === 'object') ? req.body.user_location : undefined;

      const cacheKey = `${query}|${numResults}|${mode}|${topic}|${maxAgeDays ?? ''}|${userLocation?.country ?? ''}`;
      const cached = await this.d.cache.getSearch(ws, cacheKey);
      if (cached) { res.json(ApiResponse.success({ ...cached, cached: true })); return; }

      const result = await withHost(this.d.searxngHost, () => this.d.search.search(query, { numResults, mode, topic, maxAgeDays, userLocation }));
      await this.d.cache.setSearch(ws, cacheKey, result, topic === 'news' ? 600 : undefined);
      res.json(ApiResponse.success(result));
    } catch (e) { this.fail(res, e); }
  }

  async fetch(req: AuthzRequest, res: Response): Promise<void> {
    try {
      const ws = req.ctx?.workspaceId;
      if (!ws) { res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'workspace context required', req.path, { code: 'UNAUTHORIZED' })); return; }
      const query = typeof req.body?.query === 'string' ? req.body.query : undefined;
      const maxTokens = clamp(Number(req.body?.max_content_tokens ?? 6000), 256, 32000);

      const url = await assertPublicUrl(String(req.body?.url ?? '')); // throws WebError on SSRF / bad URL
      if (!(await this.d.robots.allowed(url.href))) {
        res.status(403).json(ApiResponse.problemDetails('blocked-by-robots', 'Forbidden', 403, `${url.hostname} disallows automated access in its robots.txt. Use web_search to find this information instead.`, req.path, { code: 'blocked_by_robots' })); return;
      }

      const cachedExt = await this.d.cache.getFetch(ws, url.href, query, maxTokens);
      if (cachedExt) { res.json(ApiResponse.success({ ...cachedExt, cached: true })); return; }

      let raw = await this.d.cache.getRaw(url.href);
      let primaryErr: unknown;
      if (!raw) {
        try {
          raw = await withHost(url.hostname, () => this.d.fetcher.fetchRaw(url.href));
          await this.d.cache.setRaw(url.href, raw);
        } catch (e) {
          // Primary (direct) fetch failed — most often a bot-block (403/999, e.g. LinkedIn). Fall
          // through to the Jina renderer below, which gets past many such walls. Remember the error
          // so we can report it actionably if Jina also fails.
          primaryErr = e;
        }
      }

      let out = raw ? await extract(url.href, raw.bytes, raw.contentType, { query, maxTokens }) : undefined;

      // Jina fallback (renders like a browser, OCRs PDFs) — triggered when the direct fetch FAILED
      // (bot-block) OR succeeded but extracted near-nothing (JS-heavy page).
      const needFallback = this.d.jinaFallback && (!raw || (out!.content.trim().length < 200 && !raw.contentType.includes('pdf')));
      if (needFallback) {
        try {
          const jraw = await withHost(url.hostname, () => this.d.jinaFallback!.fetchRaw(url.href));
          const jout = await extract(url.href, jraw.bytes, jraw.contentType, { query, maxTokens });
          if (!out || jout.content.trim().length > out.content.trim().length) {
            out = { ...jout, provider: 'jina' };
            await this.d.cache.setRaw(url.href, jraw);
          }
        } catch { /* keep whatever we have (possibly nothing) */ }
      }

      if (!out || !out.content.trim()) {
        // Nothing fetchable — the site blocks automated access (bot wall / login required). Tell the
        // agent so it can pivot to web_search instead of retrying a wall it can't pass.
        const status = (primaryErr as { status?: number })?.status ?? 422;
        throw new WebError('fetch_blocked', `Could not retrieve ${url.hostname} — it blocks automated access (bot wall or login required). Use web_search to find this information instead.`, status >= 400 && status < 500 ? 422 : 502);
      }

      await this.d.cache.setFetch(ws, url.href, query, maxTokens, out);
      res.json(ApiResponse.success(out));
    } catch (e) { this.fail(res, e); }
  }

  // OPTIONAL — deep research is served by the agent's own turn loop in v1. The route exists so the
  // contract is fixed; it 501s until a ResearchProvider is configured. See spec §4.3.
  async research(req: AuthzRequest, res: Response): Promise<void> {
    res.status(501).json(ApiResponse.problemDetails('research-not-enabled', 'Not Implemented', 501, 'web_research is not enabled; use web_search + web_fetch', req.path, { code: 'research_not_enabled' }));
  }
}
