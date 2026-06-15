// WS-CONNECTORS-SDK — Qonto client helper. Qonto has no first-party Node
// SDK; this is a thin REST wrapper around thirdparty.qonto.com/v2/. Auth is
// the documented `<login>:<secret_key>` raw header (NOT HTTP Basic).

import type { ConnectorActionContext } from '../../types';

const QONTO_BASE = 'https://thirdparty.qonto.com/v2';

interface ApiKeyCredential {
  login?: string;
  secretKey?: string;
}

export interface QontoClient {
  request<T = any>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | undefined>; signal?: AbortSignal }): Promise<T>;
}

export type QontoClientFactory = (login: string, secretKey: string) => QontoClient;

function buildUrl(path: string, query?: Record<string, string | number | undefined>): string {
  const url = new URL(`${QONTO_BASE}${path.startsWith('/') ? path : '/' + path}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

const defaultFactory: QontoClientFactory = (login, secretKey) => ({
  async request(path, init) {
    const r = await fetch(buildUrl(path, init?.query), {
      method: init?.method ?? 'GET',
      signal: init?.signal,
      headers: {
        authorization: `${login}:${secretKey}`,
        accept: 'application/json',
        ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return parseQontoResponse(r);
  },
});

let factory: QontoClientFactory = defaultFactory;

export function __setQontoClientFactory(f: QontoClientFactory | null): void {
  factory = f ?? defaultFactory;
}

async function parseQontoResponse(r: Response): Promise<any> {
  let body: any = null;
  try { body = await r.json(); } catch { /* fallthrough */ }
  if (!r.ok) {
    const errs = body?.errors;
    const msg = Array.isArray(errs) && errs.length
      ? errs.map((e: any) => e?.detail ?? e?.code ?? JSON.stringify(e)).join('; ')
      : `Qonto API error (HTTP ${r.status})`;
    const e = new Error(msg);
    (e as any).status = r.status;
    (e as any).errors = errs;
    throw e;
  }
  return body ?? {};
}

export function getQontoClient(ctx: ConnectorActionContext): QontoClient {
  const cred = ctx.credential as ApiKeyCredential | null;
  if (!cred || typeof cred !== 'object') {
    throw new Error('qonto: missing credential');
  }
  if (typeof cred.login !== 'string' || !cred.login) {
    throw new Error('qonto: missing login in binding credential');
  }
  if (typeof cred.secretKey !== 'string' || !cred.secretKey) {
    throw new Error('qonto: missing secretKey in binding credential');
  }
  return factory(cred.login, cred.secretKey);
}
