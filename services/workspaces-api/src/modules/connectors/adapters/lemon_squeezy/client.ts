// WS-CONNECTORS-SDK — Lemon Squeezy client helper. Direct REST against
// api.lemonsqueezy.com. Bearer auth on every call. Lemon Squeezy speaks
// JSON:API — most list/get/create endpoints return { data, included,
// links, meta } envelopes.

import type { ConnectorActionContext } from '../../types';

const LS_BASE = 'https://api.lemonsqueezy.com/v1';

interface ApiKeyCredential { apiKey?: string }

export interface LemonSqueezyClient {
  request<T = any>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | undefined>; signal?: AbortSignal }): Promise<T>;
}

export type LemonSqueezyClientFactory = (apiKey: string) => LemonSqueezyClient;

function buildUrl(path: string, query?: Record<string, string | number | undefined>): string {
  const url = new URL(`${LS_BASE}${path.startsWith('/') ? path : '/' + path}`);
  if (query) for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  return url.toString();
}

const defaultFactory: LemonSqueezyClientFactory = (apiKey) => ({
  async request(path, init) {
    const r = await fetch(buildUrl(path, init?.query), {
      method: init?.method ?? 'GET',
      signal: init?.signal,
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/vnd.api+json',
        ...(init?.body !== undefined ? { 'content-type': 'application/vnd.api+json' } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return parseLsResponse(r);
  },
});

let factory: LemonSqueezyClientFactory = defaultFactory;
export function __setLemonSqueezyClientFactory(f: LemonSqueezyClientFactory | null): void {
  factory = f ?? defaultFactory;
}

async function parseLsResponse(r: Response): Promise<any> {
  let body: any = null;
  try { body = await r.json(); } catch { /* fallthrough */ }
  if (!r.ok) {
    const errs = body?.errors;
    const msg = Array.isArray(errs) && errs.length
      ? errs.map((e: any) => e?.detail ?? e?.title ?? JSON.stringify(e)).join('; ')
      : `Lemon Squeezy API error (HTTP ${r.status})`;
    const e = new Error(msg);
    (e as any).status = r.status;
    (e as any).errors = errs;
    throw e;
  }
  return body ?? {};
}

export function getLemonSqueezyClient(ctx: ConnectorActionContext): LemonSqueezyClient {
  const cred = ctx.credential as ApiKeyCredential | null;
  if (!cred || typeof cred !== 'object') throw new Error('lemon_squeezy: missing credential');
  if (typeof cred.apiKey !== 'string' || !cred.apiKey) throw new Error('lemon_squeezy: missing apiKey in binding credential');
  return factory(cred.apiKey);
}
