// WS-CONNECTORS-SDK — Mercury client helper. Direct REST against
// api.mercury.com/api/v1. Bearer auth on every call.

import type { ConnectorActionContext } from '../../types';

const MERCURY_BASE = 'https://api.mercury.com/api/v1';

interface ApiKeyCredential { token?: string }

export interface MercuryClient {
  request<T = any>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | undefined>; signal?: AbortSignal }): Promise<T>;
}

export type MercuryClientFactory = (token: string) => MercuryClient;

function buildUrl(path: string, query?: Record<string, string | number | undefined>): string {
  const url = new URL(`${MERCURY_BASE}${path.startsWith('/') ? path : '/' + path}`);
  if (query) for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  return url.toString();
}

const defaultFactory: MercuryClientFactory = (token) => ({
  async request(path, init) {
    const r = await fetch(buildUrl(path, init?.query), {
      method: init?.method ?? 'GET',
      signal: init?.signal,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return parseMercuryResponse(r);
  },
});

let factory: MercuryClientFactory = defaultFactory;
export function __setMercuryClientFactory(f: MercuryClientFactory | null): void {
  factory = f ?? defaultFactory;
}

async function parseMercuryResponse(r: Response): Promise<any> {
  let body: any = null;
  try { body = await r.json(); } catch { /* fallthrough */ }
  if (!r.ok) {
    const msg = body?.errors?.[0]?.message ?? body?.message ?? `Mercury API error (HTTP ${r.status})`;
    const e = new Error(msg);
    (e as any).status = r.status;
    throw e;
  }
  return body ?? {};
}

export function getMercuryClient(ctx: ConnectorActionContext): MercuryClient {
  const cred = ctx.credential as ApiKeyCredential | null;
  if (!cred || typeof cred !== 'object') throw new Error('mercury: missing credential');
  if (typeof cred.token !== 'string' || !cred.token) throw new Error('mercury: missing token in binding credential');
  return factory(cred.token);
}
