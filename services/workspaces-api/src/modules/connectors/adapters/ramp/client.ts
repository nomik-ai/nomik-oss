// WS-CONNECTORS-SDK — Ramp client helper. Direct REST against
// api.ramp.com/developer/v1. OAuth2 bearer auth on every call.

import type { ConnectorActionContext } from '../../types';

const RAMP_BASE = 'https://api.ramp.com/developer/v1';

interface OAuthCredential { access_token?: string }

export interface RampClient {
  request<T = any>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | undefined>; signal?: AbortSignal }): Promise<T>;
}

export type RampClientFactory = (accessToken: string) => RampClient;

function buildUrl(path: string, query?: Record<string, string | number | undefined>): string {
  const url = new URL(`${RAMP_BASE}${path.startsWith('/') ? path : '/' + path}`);
  if (query) for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  return url.toString();
}

const defaultFactory: RampClientFactory = (accessToken) => ({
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
    return parseRampResponse(r);
  },
});

let factory: RampClientFactory = defaultFactory;
export function __setRampClientFactory(f: RampClientFactory | null): void {
  factory = f ?? defaultFactory;
}

async function parseRampResponse(r: Response): Promise<any> {
  let body: any = null;
  try { body = await r.json(); } catch { /* fallthrough */ }
  if (!r.ok) {
    const msg = body?.error_v2?.message ?? body?.message ?? body?.error_description ?? `Ramp API error (HTTP ${r.status})`;
    const e = new Error(msg);
    (e as any).status = r.status;
    (e as any).code = body?.error_v2?.notes ?? body?.error;
    throw e;
  }
  return body ?? {};
}

export function getRampClient(ctx: ConnectorActionContext): RampClient {
  const cred = ctx.credential as OAuthCredential | null;
  if (!cred || typeof cred !== 'object') throw new Error('ramp: missing credential');
  if (typeof cred.access_token !== 'string' || !cred.access_token) throw new Error('ramp: missing access_token in binding credential');
  return factory(cred.access_token);
}
