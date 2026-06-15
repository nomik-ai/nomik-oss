// Application wiring for the `web` module. Constructs the free default stack (SearXNG + self-hosted
// fetch + Jina fallback + two-layer cache + robots) and exposes the controller. No DB tables, no
// migration. See AGNOSTIC-WEB-TOOLS-SPEC.md §6.5.
import type { Database, Logger } from '@nomik/platform';
import { WebController } from './WebController';
import { SearxngProvider, SelfHostFetch, JinaFetch } from './providers';
import { WebCache } from './cache';
import { makeRobots } from './robots';
import { appEnv } from '../../infrastructure/config/environment';

export interface WebModuleOpts {
  searxngUrl?: string;
  userAgent?: string;
}

export class WebModule {
  readonly controller: WebController;

  constructor(_db: Database, logger: Logger, opts: WebModuleOpts = {}) {
    // Browser-compatible-but-identifiable wire UA (Googlebot pattern) — honest + robots-respecting,
    // yet passes naive UA filters that 403 an unknown "NomikAgent/1.0". robots rules are matched
    // against the `nomikagent` token regardless of the Mozilla wrapper.
    const userAgent = opts.userAgent || appEnv.web.userAgent;
    const botToken = 'nomikagent';
    // The container passes appConfig.search.searxngUrl — no env fallback here on
    // purpose (a hidden second config path); empty = web search disabled.
    const searxngUrl = opts.searxngUrl || '';
    let searxngHost = 'searxng';
    try { if (searxngUrl) searxngHost = new URL(searxngUrl).hostname; } catch { /* keep default */ }

    this.controller = new WebController({
      search: new SearxngProvider(searxngUrl, userAgent),
      fetcher: new SelfHostFetch(userAgent),
      jinaFallback: new JinaFetch(),
      cache: new WebCache(),
      robots: makeRobots(userAgent, botToken),
      logger,
      searxngHost,
    });

    if (!searxngUrl) logger.warn('web module: SEARXNG_URL not set — web_search will return search_unavailable until configured');
  }
}
