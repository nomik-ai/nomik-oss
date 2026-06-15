// WS-CONNECTORS-SDK — Wise client helper. Direct REST against
// api.wise.com (or api.sandbox.transferwise.tech when env=sandbox). Bearer
// auth on every call. profileId is captured in the binding's vault payload
// so individual actions don't need to specify it.

import type { ConnectorActionContext } from '../../types';

interface ApiKeyCredential {
  token?: string;
  profileId?: string | number;
  env?: 'sandbox' | 'production';
}

export interface WiseClient {
  request<T = any>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | undefined>; signal?: AbortSignal }): Promise<T>;
  /** Default profile id from the binding's vault payload. Actions can
   *  override per-call via input; otherwise this is the fall-through. */
  defaultProfileId: number | undefined;
}

export type WiseClientFactory = (token: string, profileId: number | undefined, env: 'sandbox' | 'production') => WiseClient;

function baseUrl(env: 'sandbox' | 'production'): string {
  return env === 'sandbox' ? 'https://api.sandbox.transferwise.tech' : 'https://api.wise.com';
}

function buildUrl(base: string, path: string, query?: Record<string, string | number | undefined>): string {
  const url = new URL(`${base}${path.startsWith('/') ? path : '/' + path}`);
  if (query) for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  return url.toString();
}

const defaultFactory: WiseClientFactory = (token, profileId, env) => ({
  defaultProfileId: profileId,
  async request(path, init) {
    const r = await fetch(buildUrl(baseUrl(env), path, init?.query), {
      method: init?.method ?? 'GET',
      signal: init?.signal,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return parseWiseResponse(r);
  },
});

let factory: WiseClientFactory = defaultFactory;

export function __setWiseClientFactory(f: WiseClientFactory | null): void {
  factory = f ?? defaultFactory;
}

async function parseWiseResponse(r: Response): Promise<any> {
  let body: any = null;
  try { body = await r.json(); } catch { /* fallthrough */ }
  if (!r.ok) {
    const errs = body?.errors;
    const msg = Array.isArray(errs) && errs.length
      ? errs.map((e: any) => e?.message ?? e?.code ?? JSON.stringify(e)).join('; ')
      : (body?.error ?? `Wise API error (HTTP ${r.status})`);
    const e = new Error(msg);
    (e as any).status = r.status;
    (e as any).errors = errs;
    throw e;
  }
  return body ?? {};
}

export function getWiseClient(ctx: ConnectorActionContext): WiseClient {
  const cred = ctx.credential as ApiKeyCredential | null;
  if (!cred || typeof cred !== 'object') {
    throw new Error('wise: missing credential');
  }
  if (typeof cred.token !== 'string' || !cred.token) {
    throw new Error('wise: missing token in binding credential');
  }
  const env = cred.env === 'sandbox' ? 'sandbox' : 'production';
  const pid = typeof cred.profileId === 'number'
    ? cred.profileId
    : typeof cred.profileId === 'string' && cred.profileId
      ? Number(cred.profileId)
      : undefined;
  return factory(cred.token, Number.isFinite(pid) ? pid : undefined, env);
}
