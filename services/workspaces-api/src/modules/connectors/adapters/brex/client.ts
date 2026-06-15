// WS-CONNECTORS-SDK — Brex client helper. Direct REST against
// platform.brexapis.com. OAuth2 bearer auth on every call. The vault
// payload stores the OAuth access_token; refresh handling lands with the
// OAuth callback hook (handoff §9).

import type { ConnectorActionContext } from '../../types';

const BREX_BASE = 'https://platform.brexapis.com';

interface OAuthCredential { access_token?: string }

export interface BrexClient {
  request<T = any>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | undefined>; signal?: AbortSignal }): Promise<T>;
}

export type BrexClientFactory = (accessToken: string) => BrexClient;

function buildUrl(path: string, query?: Record<string, string | number | undefined>): string {
  const url = new URL(`${BREX_BASE}${path.startsWith('/') ? path : '/' + path}`);
  if (query) for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  return url.toString();
}

const defaultFactory: BrexClientFactory = (accessToken) => ({
  async request(path, init) {
    const r = await fetch(buildUrl(path, init?.query), {
      method: init?.method ?? 'GET',
      signal: init?.signal,
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
        ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return parseBrexResponse(r);
  },
});

let factory: BrexClientFactory = defaultFactory;
export function __setBrexClientFactory(f: BrexClientFactory | null): void {
  factory = f ?? defaultFactory;
}

async function parseBrexResponse(r: Response): Promise<any> {
  let body: any = null;
  try { body = await r.json(); } catch { /* fallthrough */ }
  if (!r.ok) {
    const msg = body?.message ?? body?.error ?? `Brex API error (HTTP ${r.status})`;
    const e = new Error(msg);
    (e as any).status = r.status;
    throw e;
  }
  return body ?? {};
}

export function getBrexClient(ctx: ConnectorActionContext): BrexClient {
  const cred = ctx.credential as OAuthCredential | null;
  if (!cred || typeof cred !== 'object') throw new Error('brex: missing credential');
  if (typeof cred.access_token !== 'string' || !cred.access_token) throw new Error('brex: missing access_token in binding credential');
  return factory(cred.access_token);
}
