// WS-CONNECTORS-SDK — Paddle client helper. Direct REST against
// api.paddle.com (or sandbox-api.paddle.com). Bearer auth. Paddle Billing
// v2 — the modern endpoint set (vs the legacy "Classic" API).

import type { ConnectorActionContext } from '../../types';

interface ApiKeyCredential {
  apiKey?: string;
  env?: 'sandbox' | 'production';
}

export interface PaddleClient {
  request<T = any>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | undefined>; signal?: AbortSignal }): Promise<T>;
}

export type PaddleClientFactory = (apiKey: string, env: 'sandbox' | 'production') => PaddleClient;

function baseUrl(env: 'sandbox' | 'production'): string {
  return env === 'sandbox' ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com';
}

function buildUrl(base: string, path: string, query?: Record<string, string | number | undefined>): string {
  const url = new URL(`${base}${path.startsWith('/') ? path : '/' + path}`);
  if (query) for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  return url.toString();
}

const defaultFactory: PaddleClientFactory = (apiKey, env) => ({
  async request(path, init) {
    const r = await fetch(buildUrl(baseUrl(env), path, init?.query), {
      method: init?.method ?? 'GET',
      signal: init?.signal,
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
        ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return parsePaddleResponse(r);
  },
});

let factory: PaddleClientFactory = defaultFactory;
export function __setPaddleClientFactory(f: PaddleClientFactory | null): void {
  factory = f ?? defaultFactory;
}

async function parsePaddleResponse(r: Response): Promise<any> {
  let body: any = null;
  try { body = await r.json(); } catch { /* fallthrough */ }
  if (!r.ok) {
    const err = body?.error;
    const msg = err?.detail ?? err?.code ?? body?.message ?? `Paddle API error (HTTP ${r.status})`;
    const e = new Error(msg);
    (e as any).status = r.status;
    (e as any).code = err?.code;
    (e as any).errors = err?.errors;
    throw e;
  }
  return body ?? {};
}

export function getPaddleClient(ctx: ConnectorActionContext): PaddleClient {
  const cred = ctx.credential as ApiKeyCredential | null;
  if (!cred || typeof cred !== 'object') throw new Error('paddle: missing credential');
  if (typeof cred.apiKey !== 'string' || !cred.apiKey) throw new Error('paddle: missing apiKey in binding credential');
  const env = cred.env === 'sandbox' ? 'sandbox' : 'production';
  return factory(cred.apiKey, env);
}
