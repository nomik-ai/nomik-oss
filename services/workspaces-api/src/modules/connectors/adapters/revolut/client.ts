// WS-CONNECTORS-SDK — Revolut Business client helper. Direct REST against
// b2b.revolut.com (or sandbox-b2b.revolut.com when env=sandbox in the vault
// payload). OAuth 2.0 bearer-auth on every call.

import type { ConnectorActionContext } from '../../types';

interface OAuthCredential {
  access_token?: string;
  // env=sandbox routes to sandbox-b2b.revolut.com. Defaults to production.
  env?: 'sandbox' | 'production';
}

export interface RevolutClient {
  request<T = any>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | undefined>; signal?: AbortSignal }): Promise<T>;
}

export type RevolutClientFactory = (accessToken: string, env: 'sandbox' | 'production') => RevolutClient;

function baseUrl(env: 'sandbox' | 'production'): string {
  return env === 'sandbox' ? 'https://sandbox-b2b.revolut.com/api/1.0' : 'https://b2b.revolut.com/api/1.0';
}

function buildUrl(base: string, path: string, query?: Record<string, string | number | undefined>): string {
  const url = new URL(`${base}${path.startsWith('/') ? path : '/' + path}`);
  if (query) for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  return url.toString();
}

const defaultFactory: RevolutClientFactory = (accessToken, env) => ({
  async request(path, init) {
    const r = await fetch(buildUrl(baseUrl(env), path, init?.query), {
      method: init?.method ?? 'GET',
      signal: init?.signal,
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
        ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return parseRevolutResponse(r);
  },
});

let factory: RevolutClientFactory = defaultFactory;

export function __setRevolutClientFactory(f: RevolutClientFactory | null): void {
  factory = f ?? defaultFactory;
}

async function parseRevolutResponse(r: Response): Promise<any> {
  let body: any = null;
  try { body = await r.json(); } catch { /* fallthrough */ }
  if (!r.ok) {
    const msg = body?.message ?? body?.error_message ?? `Revolut Business error (HTTP ${r.status})`;
    const e = new Error(msg);
    (e as any).status = r.status;
    (e as any).code = body?.code ?? body?.error_code;
    throw e;
  }
  return body ?? {};
}

export function getRevolutClient(ctx: ConnectorActionContext): RevolutClient {
  const cred = ctx.credential as OAuthCredential | null;
  if (!cred || typeof cred !== 'object') {
    throw new Error('revolut: missing credential');
  }
  if (typeof cred.access_token !== 'string' || !cred.access_token) {
    throw new Error('revolut: missing access_token in binding credential');
  }
  const env = cred.env === 'sandbox' ? 'sandbox' : 'production';
  return factory(cred.access_token, env);
}
