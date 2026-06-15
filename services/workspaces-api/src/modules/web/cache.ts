// Two-layer cache (AGNOSTIC-WEB-TOOLS-SPEC.md §8). Layer A = shared RAW page content keyed by URL,
// cross-tenant (public content is identical for all → dedups the herd). Layer B = tenant-derived
// (extracted spans / search results) keyed by workspace + query, NEVER shared (it's shaped by tenant
// input — OWASP Multi-Tenant). Redis via the platform factory, lazy-connect + fail-soft.
import { createHash } from 'node:crypto';
import { createRedisClient } from '@nomik/platform';
import type { RawDoc, WebFetchResult, WebSearchResult } from './types';

const sha1 = (s: string): string => createHash('sha1').update(s).digest('hex');
const RAW_TTL = 24 * 60 * 60;
const DERIVED_TTL = 60 * 60;

type RedisLike = { get(k: string): Promise<string | null>; set(...a: any[]): Promise<unknown> } | null;

export class WebCache {
  private client: RedisLike = null;
  private attempted = false;

  private redis(): RedisLike {
    if (!this.attempted) {
      this.attempted = true;
      this.client = createRedisClient({ purpose: 'web-cache', lazyConnect: true, disabledEnvVar: 'REDIS_WEB_CACHE_DISABLED' }) as RedisLike;
      (this.client as { on?: (e: string, cb: () => void) => void } | null)?.on?.('error', () => { /* fail-soft */ });
    }
    return this.client;
  }

  private async read<T>(key: string): Promise<T | null> {
    const c = this.redis();
    if (!c) return null;
    try { const raw = await c.get(key); return raw ? (JSON.parse(raw) as T) : null; } catch { return null; }
  }
  private async write(key: string, val: unknown, ttl: number): Promise<void> {
    const c = this.redis();
    if (!c) return;
    try { await c.set(key, JSON.stringify(val), 'EX', ttl); } catch { /* fail-soft */ }
  }

  // Layer A — shared raw content (cross-tenant). Bytes stored base64.
  async getRaw(url: string): Promise<RawDoc | null> {
    const v = await this.read<{ b64: string; contentType: string; finalUrl: string }>(`web:raw:${sha1(url)}`);
    return v ? { bytes: Buffer.from(v.b64, 'base64'), contentType: v.contentType, finalUrl: v.finalUrl } : null;
  }
  async setRaw(url: string, doc: RawDoc, ttl = RAW_TTL): Promise<void> {
    await this.write(`web:raw:${sha1(url)}`, { b64: doc.bytes.toString('base64'), contentType: doc.contentType, finalUrl: doc.finalUrl }, ttl);
  }

  // Layer B — tenant-derived (extracted fetch result), keyed by ws + url + query + budget.
  async getFetch(ws: string, url: string, query: string | undefined, maxTokens: number): Promise<WebFetchResult | null> {
    return this.read<WebFetchResult>(`web:ext:${ws}:${sha1(`${url}|${query ?? ''}|${maxTokens}`)}`);
  }
  async setFetch(ws: string, url: string, query: string | undefined, maxTokens: number, val: WebFetchResult): Promise<void> {
    await this.write(`web:ext:${ws}:${sha1(`${url}|${query ?? ''}|${maxTokens}`)}`, val, DERIVED_TTL);
  }

  // Search results — tenant-keyed (the query is tenant input). Shorter TTL for news.
  async getSearch(ws: string, key: string): Promise<WebSearchResult | null> {
    return this.read<WebSearchResult>(`web:srch:${ws}:${sha1(key)}`);
  }
  async setSearch(ws: string, key: string, val: WebSearchResult, ttl = DERIVED_TTL): Promise<void> {
    await this.write(`web:srch:${ws}:${sha1(key)}`, val, ttl);
  }
}
